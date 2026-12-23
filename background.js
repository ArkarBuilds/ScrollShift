
// [Session Mgmt] Load the pure session rules (SESSION_CONFIG, evaluateFeedEntry, ...).
importScripts("session-manager.js");
// [Task Vault] Load IndexedDB caching helpers for micro-tasks (initTaskVault, getAvailableTask, ...).
importScripts("task-vault.js");
// [Schedule Enforcement] Load centralised schedule-aware hard-block rules (WP3).
importScripts("schedule-enforcer.js");

chrome.runtime.onInstalled.addListener(() => {
    console.log("Unified Digital Self-Control installed!");

    initTaskVault()
        .then((summary) => {
            console.log("[Background][TaskVault] Initialised:", summary);
        })
        .catch((error) => {
            console.error("[Background][TaskVault] Failed to initialise on install:", error);
        });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {

    console.log("[Background] Received message:", message);
    
    if (message.type === "TARGET_FEED_DETECTED") {

        console.log(
            "[Background] Target feed detected:", 
            message.feedType
        );

        console.log(
            "[Background] URL:",
            message.url
        );

        sendResponse({
            received: true,
            feedType: message.feedType
        });
    }

});

// ---------------------------------------------------------------------------
// [Session Mgmt] Targeted feed engagement sessions
//
// The service worker is the single owner of session state. State lives in
// chrome.storage.local so it survives page reloads, service-worker shutdowns
// and browser restarts. Every read-modify-write runs through a promise queue
// so simultaneous messages from several tabs cannot create duplicate sessions.
// ---------------------------------------------------------------------------

const SESSION_STATE_KEY = "feedSessionState";
const EVENT_LOG_KEY = "eventLog";
const SYNC_CONFIG_KEY = "syncConfig";
const SCHEDULE_CACHE_KEY = "scheduleCache";
const TASK_PREFETCH_ALARM = "scrollshift_task_prefetch";
const MAX_EVENT_LOG_ENTRIES = 500;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Deduplicates hard_blocked telemetry per (commitment eventId + feedType) while active.
const reportedHardBlockKeys = new Set();

let sessionQueue = Promise.resolve();

function withSessionLock(work) {
    const run = sessionQueue.then(work);
    // Keep the queue alive even if one operation fails.
    sessionQueue = run.catch(() => {});
    return run;
}

async function loadSessionState() {
    const stored = await chrome.storage.local.get(SESSION_STATE_KEY);
    return stored[SESSION_STATE_KEY] || createEmptySessionState();
}

async function saveSessionState(state) {
    await chrome.storage.local.set({ [SESSION_STATE_KEY]: state });
}

// Intervention presentation, resumption, completion and dismissal are stored as
// separate events. Only the feed type is kept (no URLs) to limit collected data.
async function appendEvents(events) {
    if (!events || events.length === 0) {
        return;
    }

    const stored = await chrome.storage.local.get(EVENT_LOG_KEY);
    const log = Array.isArray(stored[EVENT_LOG_KEY]) ? stored[EVENT_LOG_KEY] : [];

    for (const event of events) {
        log.push({ eventId: crypto.randomUUID(), ...event });
        console.log("[Background][Session] Event:", event.type, event);
    }

    await chrome.storage.local.set({
        [EVENT_LOG_KEY]: log.slice(-MAX_EVENT_LOG_ENTRIES)
    });
}

// ---------------------------------------------------------------------------
// [Task Vault] Task retrieval, status updates & WP2 pre-fetch scaffold
// ---------------------------------------------------------------------------

async function selectCandidateTaskForNewSession() {
    try {
        await initTaskVault();
        const cachedTask = await getAvailableTask();

        if (cachedTask) {
            return { task: cachedTask, fromVault: true };
        }

        console.warn("[Background][TaskVault] No available cached task; using local fallback.");
    } catch (error) {
        console.error("[Background][TaskVault] Failed to retrieve cached task; using local fallback:", error);
    }

    return { task: getLocalFallbackTask(), fromVault: false };
}

async function syncResolvedTaskStatus(taskId, outcome, now) {
    if (!taskId) {
        return;
    }

    const vaultStatus = outcome === INTERVENTION_STATUS.COMPLETED
        ? TASK_CACHE_STATUS.COMPLETED
        : TASK_CACHE_STATUS.DISMISSED;

    try {
        await initTaskVault();
        const existing = await getTask(taskId);

        // Preserve prior completed/dismissed history if a fallback task was reused.
        if (
            !existing ||
            (existing.cache_status !== TASK_CACHE_STATUS.CONSUMED &&
                existing.cache_status !== TASK_CACHE_STATUS.AVAILABLE)
        ) {
            return;
        }

        await markTaskStatus(taskId, vaultStatus, now);
    } catch (error) {
        console.error("[Background][TaskVault] Failed to update task status:", taskId, vaultStatus, error);
    }
}

// ---------------------------------------------------------------------------
// [Task Vault] Backend synchronization config & WP2 async pre-fetching
// ---------------------------------------------------------------------------

async function loadSyncConfig() {
    const stored = await chrome.storage.local.get(SYNC_CONFIG_KEY);
    const config = stored[SYNC_CONFIG_KEY];
    if (!config || !config.backendUrl || !config.userId) {
        return null;
    }
    return {
        backendUrl: String(config.backendUrl).replace(/\/+$/, ""),
        userId: String(config.userId).trim()
    };
}

async function saveSyncConfig({ backendUrl, userId }) {
    const normalized = {
        backendUrl: String(backendUrl || "").trim().replace(/\/+$/, ""),
        userId: String(userId || "").trim()
    };
    await chrome.storage.local.set({ [SYNC_CONFIG_KEY]: normalized });
    return normalized;
}

async function loadScheduleCache() {
    const stored = await chrome.storage.local.get(SCHEDULE_CACHE_KEY);
    return stored[SCHEDULE_CACHE_KEY] || null;
}

async function saveScheduleCache(cache) {
    await chrome.storage.local.set({ [SCHEDULE_CACHE_KEY]: cache });
    return cache;
}

async function getCurrentScheduleEnforcement(now = Date.now()) {
    const [scheduleCache, syncConfig] = await Promise.all([
        loadScheduleCache(),
        loadSyncConfig()
    ]);
    return evaluateScheduleEnforcement(scheduleCache, now, {
        expectedUserId: syncConfig?.userId || null
    });
}

async function reconcileActiveFeedTabsWithSchedule() {
    const now = Date.now();
    const [state, enforcement] = await Promise.all([
        loadSessionState(),
        getCurrentScheduleEnforcement(now)
    ]);

    for (const tabId of Object.keys(state.activeTabs || {})) {
        chrome.tabs.sendMessage(Number(tabId), {
            type: "SCHEDULE_ENFORCEMENT_UPDATED",
            enforcementMode: enforcement.mode,
            hardBlock: enforcement.hardBlock,
            scheduleState: enforcement.scheduleState,
            commitment: enforcement.commitment,
            timezone: enforcement.timezone
        }).catch(() => {});
    }
}

/**
 * Synchronises the user's latest Allocated & Unallocated schedule blocks from
 * GET /api/schedule into chrome.storage.local for offline-capable hard-blocking.
 * On network/API failure, preserves the existing cached schedule intact.
 */
async function syncScheduleFromBackend() {
    const syncConfig = await loadSyncConfig();
    if (!syncConfig || typeof fetch !== "function") {
        return { status: "not_configured", blockCount: 0 };
    }

    // Fetch from 24 hours ago so midnight-crossing commitments starting yesterday are included.
    const fromIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

    try {
        const response = await fetch(
            `${syncConfig.backendUrl}/api/schedule?from=${encodeURIComponent(fromIso)}`,
            {
                method: "GET",
                headers: {
                    Accept: "application/json",
                    "x-user-id": syncConfig.userId
                }
            }
        );

        if (!response.ok) {
            console.warn("[Background][Schedule] Backend schedule sync failed with HTTP", response.status);
            return { status: "sync_failed", httpStatus: response.status, preservedCache: true };
        }

        const data = await response.json();
        const cache = buildScheduleCache({
            userId: syncConfig.userId,
            timezone: data?.timezone || null,
            blocks: Array.isArray(data?.blocks) ? data.blocks : [],
            syncedAt: Date.now()
        });

        await saveScheduleCache(cache);
        await reconcileActiveFeedTabsWithSchedule();

        return {
            status: "synced",
            blockCount: cache.blocks.length,
            timezone: cache.timezone,
            syncedAt: cache.syncedAt
        };
    } catch (error) {
        console.warn("[Background][Schedule] Offline or unreachable backend during schedule sync:", error);
        return { status: "offline", preservedCache: true };
    }
}

async function recordHardBlockTelemetry({ feedType, commitment, displayed = true, now = Date.now() }) {
    const syncConfig = await loadSyncConfig();
    const dedupeKey = `${commitment?.eventId || "active"}:${feedType || "TARGET_FEED"}`;
    const isDuplicate = reportedHardBlockKeys.has(dedupeKey);
    reportedHardBlockKeys.add(dedupeKey);

    await appendEvents([
        {
            type: "HARD_BLOCK_DISPLAYED",
            interventionType: "hard_block",
            displayed: Boolean(displayed),
            userId: syncConfig?.userId || null,
            feedType: feedType || "TARGET_FEED",
            commitment: commitment
                ? {
                      eventId: commitment.eventId || null,
                      startTime: commitment.startTime || null,
                      endTime: commitment.endTime || null,
                      timeRangeLabel: commitment.timeRangeLabel || null
                  }
                : null,
            timestamp: now
        }
    ]);

    if (isDuplicate || !syncConfig || typeof fetch !== "function") {
        return { recorded: true, syncedToBackend: false, deduplicated: isDuplicate };
    }

    try {
        await fetch(`${syncConfig.backendUrl}/api/telemetry/events`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "x-user-id": syncConfig.userId
            },
            body: JSON.stringify({
                taskId: null,
                targetUrl: feedType || "TARGET_FEED",
                triggerTimestamp: new Date(now).toISOString(),
                interactionStatus: "hard_blocked",
                responseLatencyMs: null
            })
        });
        return { recorded: true, syncedToBackend: true, deduplicated: false };
    } catch (error) {
        console.warn("[Background][Schedule] Could not sync hard_blocked telemetry (offline safe):", error);
        return { recorded: true, syncedToBackend: false, deduplicated: false };
    }
}

// Fetches available Gemini-generated micro-tasks asynchronously from the WP2 backend
// and caches them in IndexedDB. Never blocks live feed interception; fails safely offline.
async function prefetchTasksFromBackend(fetchedTasks = null) {
    await initTaskVault();

    if (Array.isArray(fetchedTasks) && fetchedTasks.length > 0) {
        const summary = await upsertTasks(fetchedTasks, { source: TASK_SOURCE.BACKEND });
        console.log("[Background][TaskVault] Synced backend tasks:", summary);
        return { status: "synced", ...summary };
    }

    const syncConfig = await loadSyncConfig();
    if (!syncConfig || typeof fetch !== "function") {
        return { status: "not_configured", inserted: 0, updated: 0, skipped: 0 };
    }

    try {
        const response = await fetch(`${syncConfig.backendUrl}/api/tasks/sync`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "x-user-id": syncConfig.userId
            },
            body: JSON.stringify({ limit: 10 })
        });

        if (!response.ok) {
            console.warn("[Background][TaskVault] Backend sync failed with HTTP", response.status);
            return { status: "sync_failed", httpStatus: response.status, inserted: 0, updated: 0, skipped: 0 };
        }

        const data = await response.json();
        const tasks = Array.isArray(data?.tasks) ? data.tasks : [];
        const resolvedTasks = Array.isArray(data?.resolvedTasks) ? data.resolvedTasks : [];
        const now = Date.now();

        let reconciled = 0;
        for (const item of resolvedTasks) {
            if (
                item?.task_id &&
                (item.status === TASK_CACHE_STATUS.COMPLETED ||
                    item.status === TASK_CACHE_STATUS.DISMISSED)
            ) {
                try {
                    const updatedLocally = await markTaskStatus(item.task_id, item.status, now);
                    if (updatedLocally) {
                        reconciled += 1;
                    }
                } catch (error) {
                    console.warn("[Background][TaskVault] Failed to reconcile resolved task:", error);
                }
            }
        }

        if (tasks.length === 0) {
            return { status: "synced", inserted: 0, updated: 0, skipped: 0, reconciled };
        }

        const summary = await upsertTasks(tasks, { source: TASK_SOURCE.BACKEND });
        console.log("[Background][TaskVault] Prefetched tasks from backend:", {
            ...summary,
            reconciled
        });
        return { status: "synced", ...summary, reconciled };
    } catch (error) {
        console.warn("[Background][TaskVault] Offline or unreachable backend during prefetch:", error);
        return { status: "offline", inserted: 0, updated: 0, skipped: 0 };
    }
}

async function syncTaskOutcomeToBackend({ taskId, outcome, feedType, responseLatencyMs }) {
    const syncConfig = await loadSyncConfig();
    if (!syncConfig || typeof fetch !== "function") {
        return;
    }

    const headers = {
        "Content-Type": "application/json",
        "x-user-id": syncConfig.userId
    };

    const isBackendUuid = typeof taskId === "string" && UUID_PATTERN.test(taskId);

    try {
        if (isBackendUuid) {
            await fetch(`${syncConfig.backendUrl}/api/tasks/${encodeURIComponent(taskId)}/status`, {
                method: "PATCH",
                headers,
                body: JSON.stringify({ status: outcome })
            });
        }

        await fetch(`${syncConfig.backendUrl}/api/telemetry/events`, {
            method: "POST",
            headers,
            body: JSON.stringify({
                taskId: isBackendUuid ? taskId : null,
                targetUrl: feedType || "TARGET_FEED",
                interactionStatus: outcome,
                responseLatencyMs: Number.isFinite(responseLatencyMs) ? Math.max(0, Math.round(responseLatencyMs)) : null
            })
        });
    } catch (error) {
        console.warn("[Background][TaskVault] Could not sync outcome to backend (offline safe):", error);
    }
}

function sanitizeTaskForContentScript(task) {
    if (!task || typeof task !== "object") {
        return task;
    }
    const sanitized = { ...task };
    delete sanitized.expected_answer;
    delete sanitized.accepted_answers;
    delete sanitized.evaluation_criteria;
    return sanitized;
}

async function handleFeedEntered(message, tabId) {
    const now = Date.now();
    const enforcement = await getCurrentScheduleEnforcement(now);
    const state = await loadSessionState();

    // Schedule-aware hard-block: during an active Allocated commitment, block immediately
    // without consuming any micro-task from IndexedDB.
    if (enforcement.hardBlock) {
        const nextState = {
            session: state.session ? structuredClone(state.session) : null,
            activeTabs: {
                ...(state.activeTabs ? structuredClone(state.activeTabs) : {}),
                [String(tabId)]: { feedType: message.feedType, lastSeenAt: now }
            }
        };
        await saveSessionState(nextState);

        return {
            showIntervention: true,
            enforcementMode: ENFORCEMENT_MODE.HARD_BLOCK,
            hardBlock: true,
            scheduleState: enforcement.scheduleState,
            commitment: enforcement.commitment,
            timezone: enforcement.timezone,
            isNewSession: false,
            resumed: false,
            sessionId: null,
            task: null
        };
    }

    const newSessionId = crypto.randomUUID();

    // Check session rules first without touching IndexedDB so a task is only
    // retrieved and consumed when a genuinely new session needs one.
    const preview = evaluateFeedEntry(state, {
        tabId,
        feedType: message.feedType,
        now,
        candidateTask: null,
        newSessionId
    });

    let result = preview;
    let selectedFromVault = false;

    if (preview.decision.isNewSession) {
        const selected = await selectCandidateTaskForNewSession();
        selectedFromVault = selected.fromVault;

        result = evaluateFeedEntry(state, {
            tabId,
            feedType: message.feedType,
            now,
            candidateTask: selected.task,
            newSessionId
        });
    }

    await saveSessionState(result.state);
    await appendEvents(result.events);

    // Only mark the task consumed after the new session is accepted and persisted.
    if (
        selectedFromVault &&
        result.decision.isNewSession &&
        result.decision.showIntervention &&
        result.decision.task
    ) {
        try {
            await markTaskStatus(result.decision.task.task_id, TASK_CACHE_STATUS.CONSUMED, now);
        } catch (error) {
            console.error("[Background][TaskVault] Failed to mark task consumed:", error);
        }
    }

    return {
        ...result.decision,
        enforcementMode: ENFORCEMENT_MODE.MICRO_TASK,
        hardBlock: false,
        scheduleState: enforcement.scheduleState,
        commitment: null,
        timezone: enforcement.timezone,
        task: sanitizeTaskForContentScript(result.decision.task)
    };
}

async function handleFeedHeartbeat(message, tabId) {
    const now = Date.now();
    const [state, enforcement] = await Promise.all([
        loadSessionState(),
        getCurrentScheduleEnforcement(now)
    ]);
    const result = recordFeedHeartbeat(state, {
        tabId,
        feedType: message.feedType,
        now
    });

    await saveSessionState(result.state);

    return {
        registered: result.registered,
        enforcementMode: enforcement.mode,
        hardBlock: enforcement.hardBlock,
        scheduleState: enforcement.scheduleState,
        commitment: enforcement.commitment,
        timezone: enforcement.timezone
    };
}

async function handleFeedExited(tabId) {
    const state = await loadSessionState();
    const result = recordFeedExit(state, { tabId, now: Date.now() });

    // Closing or leaving a tab that was never on a feed needs no storage write.
    if (result.wasRegistered) {
        await saveSessionState(result.state);
    }

    return { ok: true };
}

async function finalizeCompletedTaskLocally({ state, sessionId, taskId, senderTabId, now }) {
    const result = resolveIntervention(state, {
        sessionId,
        taskId,
        outcome: INTERVENTION_STATUS.COMPLETED,
        now
    });

    if (result.accepted) {
        await saveSessionState(result.state);
        await appendEvents(result.events);
        await syncResolvedTaskStatus(taskId, INTERVENTION_STATUS.COMPLETED, now);

        for (const tabId of Object.keys(result.state.activeTabs)) {
            if (tabId === String(senderTabId)) {
                continue;
            }
            chrome.tabs.sendMessage(Number(tabId), {
                type: "INTERVENTION_RESOLVED",
                sessionId
            }).catch(() => {});
        }
    }

    return result;
}

async function handleSubmitTaskAnswer(message, senderTabId) {
    const submittedAnswer = typeof message.submittedAnswer === "string"
        ? message.submittedAnswer.trim()
        : "";
    const taskId = message.taskId;
    const sessionId = message.sessionId;

    if (!submittedAnswer) {
        return {
            ok: true,
            outcome: "incorrect",
            isCorrect: false,
            feedback: "Please select or enter an answer first."
        };
    }

    const now = Date.now();
    const state = await loadSessionState();
    const isBackendUuid = typeof taskId === "string" && UUID_PATTERN.test(taskId);

    // Compute latency from when the intervention was presented in this session.
    const presentedAt = state?.session?.intervention?.presentedAt;
    const responseLatencyMs = Number.isFinite(presentedAt) ? Math.max(0, now - presentedAt) : null;

    if (isBackendUuid) {
        const syncConfig = await loadSyncConfig();
        if (!syncConfig || typeof fetch !== "function") {
            return {
                ok: true,
                outcome: "uncertain",
                isCorrect: false,
                feedback:
                    "Connect ScrollShift in your dashboard to verify this exercise, or dismiss to continue."
            };
        }

        try {
            const response = await fetch(
                `${syncConfig.backendUrl}/api/tasks/${encodeURIComponent(taskId)}/evaluate`,
                {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        "x-user-id": syncConfig.userId
                    },
                    body: JSON.stringify({
                        submittedAnswer,
                        source: "extension",
                        targetUrl: message.feedType || state?.session?.feedType || "TARGET_FEED",
                        responseLatencyMs
                    })
                }
            );

            let data = {};
            try {
                data = await response.json();
            } catch {
                data = {};
            }

            if (response.status === 409) {
                const code = data?.error?.code;
                const resolvedStatus =
                    code === "TASK_ALREADY_COMPLETED"
                        ? INTERVENTION_STATUS.COMPLETED
                        : INTERVENTION_STATUS.DISMISSED;
                await syncResolvedTaskStatus(taskId, resolvedStatus, now);
                const resolution = resolveIntervention(state, {
                    sessionId,
                    taskId,
                    outcome: resolvedStatus,
                    now
                });
                if (resolution.accepted) {
                    await saveSessionState(resolution.state);
                }
                return {
                    ok: false,
                    outcome: "already_resolved",
                    isCorrect: false,
                    feedback: data?.error?.message || "This exercise has already been resolved."
                };
            }

            if (!response.ok) {
                return {
                    ok: true,
                    outcome: "uncertain",
                    isCorrect: false,
                    feedback: "We couldn't verify your answer right now. Please try again in a moment."
                };
            }

            if (data.isCorrect === true) {
                await finalizeCompletedTaskLocally({
                    state,
                    sessionId,
                    taskId,
                    senderTabId,
                    now
                });
                return {
                    ok: true,
                    outcome: "correct",
                    isCorrect: true,
                    feedback: data.feedback || "Correct! Micro-task completed.",
                    explanation: data.explanation ?? null,
                    reflectionPrompt: data.reflectionPrompt ?? null
                };
            }

            return {
                ok: true,
                outcome: data.outcome || "incorrect",
                isCorrect: false,
                feedback: data.feedback || "Not quite — try again or dismiss to continue.",
                explanation: null,
                reflectionPrompt: null
            };
        } catch (error) {
            console.warn("[Background][Evaluate] Could not reach backend to evaluate answer:", error);
            return {
                ok: true,
                outcome: "uncertain",
                isCorrect: false,
                feedback:
                    "Could not reach ScrollShift to verify your answer right now. Please try again or dismiss to continue."
            };
        }
    }

    // Offline bundled seed task (multiple-choice fallback only): deterministic exact option check.
    let localTask = null;
    try {
        await initTaskVault();
        localTask = await getTask(taskId);
    } catch {
        localTask = null;
    }
    if (!localTask) {
        localTask = LOCAL_SEED_TASKS.find((t) => t.task_id === taskId) || null;
    }
    if (!localTask || typeof localTask.expected_answer !== "string") {
        return {
            ok: true,
            outcome: "uncertain",
            isCorrect: false,
            feedback: "This exercise could not be verified locally. You may dismiss to continue."
        };
    }

    const expected = localTask.expected_answer.trim();
    const isCorrect = submittedAnswer === expected || submittedAnswer.toLowerCase() === expected.toLowerCase();

    if (isCorrect) {
        await finalizeCompletedTaskLocally({
            state,
            sessionId,
            taskId,
            senderTabId,
            now
        });
        return {
            ok: true,
            outcome: "correct",
            isCorrect: true,
            feedback: "Correct! Micro-task completed.",
            explanation: localTask.explanation ?? null,
            reflectionPrompt: localTask.reflection_prompt ?? null
        };
    }

    return {
        ok: true,
        outcome: "incorrect",
        isCorrect: false,
        feedback: "Not quite. Review the options carefully and try again.",
        explanation: null,
        reflectionPrompt: null
    };
}

async function handleTaskOutcome(message, senderTabId) {
    const outcome = message.type === "TASK_COMPLETED"
        ? INTERVENTION_STATUS.COMPLETED
        : INTERVENTION_STATUS.DISMISSED;
    const now = Date.now();

    // Prevent normal Week 1-3 dismissal/completion bypass while an allocated commitment hard-block is active.
    const enforcement = await getCurrentScheduleEnforcement(now);
    if (enforcement.hardBlock) {
        return { accepted: false, hardBlocked: true };
    }

    const state = await loadSessionState();
    const result = resolveIntervention(state, {
        sessionId: message.sessionId,
        taskId: message.taskId,
        outcome,
        now
    });

    if (result.accepted) {
        await saveSessionState(result.state);
        await appendEvents(result.events);
        await syncResolvedTaskStatus(message.taskId, outcome, now);

        // Asynchronously report outcome to WP2 backend (fire-and-forget, offline safe).
        const resolvedEvent = result.events[0] || {};
        syncTaskOutcomeToBackend({
            taskId: message.taskId,
            outcome,
            feedType: resolvedEvent.feedType,
            responseLatencyMs: resolvedEvent.responseLatencyMs
        }).catch(() => {});

        // Close the same pending overlay in any other visible feed tab.
        for (const tabId of Object.keys(result.state.activeTabs)) {
            if (tabId === String(senderTabId)) {
                continue;
            }

            chrome.tabs.sendMessage(Number(tabId), {
                type: "INTERVENTION_RESOLVED",
                sessionId: message.sessionId
            }).catch(() => {});
        }
    }

    return { accepted: result.accepted };
}

const ALLOWED_DASHBOARD_ORIGINS = new Set([
    "http://localhost:5173",
    "http://127.0.0.1:5173"
]);

function isTrustedDashboardSender(sender) {
    const rawUrl = sender?.url || sender?.tab?.url || "";
    try {
        return ALLOWED_DASHBOARD_ORIGINS.has(new URL(rawUrl).origin);
    } catch {
        return false;
    }
}

function handleDashboardBridgeMessage(message, sendResponse) {
    if (message.type === "CONFIGURE_SYNC") {
        saveSyncConfig({
            backendUrl: message.backendUrl,
            userId: message.userId
        })
            .then(async (config) => {
                const [syncResult, scheduleResult] = await Promise.all([
                    prefetchTasksFromBackend(),
                    syncScheduleFromBackend()
                ]);
                const allTasks = await getAllTasks();
                const availableCount = allTasks.filter(
                    (t) => t.cache_status === TASK_CACHE_STATUS.AVAILABLE
                ).length;
                sendResponse({
                    ok: true,
                    connected: true,
                    config,
                    syncResult,
                    scheduleResult,
                    availableCount
                });
            })
            .catch((error) => sendResponse({ ok: false, error: String(error) }));
        return true;
    }

    if (message.type === "SYNC_TASKS_NOW") {
        Promise.all([prefetchTasksFromBackend(), syncScheduleFromBackend()])
            .then(async ([syncResult, scheduleResult]) => {
                const allTasks = await getAllTasks();
                const availableCount = allTasks.filter(
                    (t) => t.cache_status === TASK_CACHE_STATUS.AVAILABLE
                ).length;
                sendResponse({
                    ok: true,
                    connected: true,
                    syncResult,
                    scheduleResult,
                    availableCount
                });
            })
            .catch((error) => sendResponse({ ok: false, error: String(error) }));
        return true;
    }

    if (message.type === "SYNC_SCHEDULE_NOW") {
        syncScheduleFromBackend()
            .then((scheduleResult) => sendResponse({ ok: true, scheduleResult }))
            .catch((error) => sendResponse({ ok: false, error: String(error) }));
        return true;
    }

    if (message.type === "TASK_STATUS_UPDATED") {
        const status =
            message.status === TASK_CACHE_STATUS.COMPLETED ||
            message.status === TASK_CACHE_STATUS.DISMISSED
                ? message.status
                : null;

        if (!message.taskId || !status) {
            sendResponse({ ok: false, error: "Invalid taskId or status" });
            return false;
        }

        initTaskVault()
            .then(() => markTaskStatus(message.taskId, status, Date.now()))
            .then((updatedLocally) => sendResponse({ ok: true, updatedLocally }))
            .catch((error) => sendResponse({ ok: false, error: String(error) }));
        return true;
    }

    if (message.type === "GET_EXTENSION_STATUS") {
        Promise.all([
            loadSyncConfig(),
            initTaskVault().then(() => getAllTasks()),
            loadScheduleCache()
        ])
            .then(async ([syncConfig, allTasks, existingScheduleCache]) => {
                let scheduleCache = existingScheduleCache;
                if (
                    syncConfig &&
                    !isScheduleCacheUsable(scheduleCache, Date.now(), {
                        expectedUserId: syncConfig.userId
                    })
                ) {
                    const syncResult = await syncScheduleFromBackend();
                    if (syncResult?.status === "synced") {
                        scheduleCache = await loadScheduleCache();
                    }
                }

                const availableCount = allTasks.filter(
                    (t) => t.cache_status === TASK_CACHE_STATUS.AVAILABLE
                ).length;
                sendResponse({
                    ok: true,
                    connected: Boolean(syncConfig),
                    syncConfig,
                    availableCount,
                    totalCached: allTasks.length,
                    scheduleSynced: Boolean(scheduleCache),
                    cachedScheduleBlocks: scheduleCache?.blocks?.length || 0
                });
            })
            .catch((error) => sendResponse({ ok: false, error: String(error) }));
        return true;
    }

    return false;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || typeof message.type !== "string") {
        return false;
    }

    if (
        (message.type === "CONFIGURE_SYNC" ||
            message.type === "SYNC_TASKS_NOW" ||
            message.type === "SYNC_SCHEDULE_NOW" ||
            message.type === "TASK_STATUS_UPDATED" ||
            message.type === "GET_EXTENSION_STATUS") &&
        isTrustedDashboardSender(sender)
    ) {
        return handleDashboardBridgeMessage(message, sendResponse);
    }

    const tabId = sender.tab ? sender.tab.id : undefined;

    if (tabId === undefined) {
        return false;
    }

    let work;

    switch (message.type) {
        case "FEED_ENTERED":
            work = () => handleFeedEntered(message, tabId);
            break;
        case "FEED_HEARTBEAT":
            work = () => handleFeedHeartbeat(message, tabId);
            break;
        case "FEED_EXITED":
            work = () => handleFeedExited(tabId);
            break;
        case "HARD_BLOCK_DISPLAYED":
            work = () =>
                recordHardBlockTelemetry({
                    feedType: message.feedType,
                    commitment: message.commitment || null,
                    displayed: message.displayed !== false,
                    now: Date.now()
                });
            break;
        case "SUBMIT_TASK_ANSWER":
            work = () => handleSubmitTaskAnswer(message, tabId);
            break;
        case "TASK_COMPLETED":
        case "TASK_DISMISSED":
            work = () => handleTaskOutcome(message, tabId);
            break;
        default:
            return false;
    }

    withSessionLock(work)
        .then((response) => sendResponse(response))
        .catch((error) => {
            console.error("[Background][Session] Failed to handle", message.type, error);
            sendResponse({ error: String(error) });
        });

    // Keep the message channel open for the async response.
    return true;
});

// A closed tab may not deliver its own exit message, so treat closing as an exit.
chrome.tabs.onRemoved.addListener((tabId) => {
    withSessionLock(() => handleFeedExited(tabId)).catch((error) => {
        console.error("[Background][Session] Failed to handle tab removal", error);
    });
});

// Periodic asynchronous task & schedule pre-fetching via chrome.alarms (never blocks live interception).
if (chrome.alarms) {
    chrome.runtime.onInstalled.addListener(() => {
        chrome.alarms.create(TASK_PREFETCH_ALARM, { periodInMinutes: 30 });
        syncScheduleFromBackend().catch(() => {});
    });

    if (chrome.runtime.onStartup) {
        chrome.runtime.onStartup.addListener(() => {
            syncScheduleFromBackend().catch(() => {});
        });
    }

    chrome.alarms.onAlarm.addListener((alarm) => {
        if (alarm?.name === TASK_PREFETCH_ALARM) {
            Promise.all([prefetchTasksFromBackend(), syncScheduleFromBackend()]).catch((error) => {
                console.warn("[Background][TaskVault] Periodic prefetch error:", error);
            });
        }
    });
}

// Allow the ScrollShift React dashboard to configure sync credentials and trigger task sync.
if (chrome.runtime.onMessageExternal) {
    chrome.runtime.onMessageExternal.addListener((message, sender, sendResponse) => {
        if (!message || typeof message.type !== "string") {
            return false;
        }

        return handleDashboardBridgeMessage(message, sendResponse);
    });
}
