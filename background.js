
// [Session Mgmt] Load the pure session rules (SESSION_CONFIG, evaluateFeedEntry, ...).
importScripts("session-manager.js");
// [Task Vault] Load IndexedDB caching helpers for micro-tasks (initTaskVault, getAvailableTask, ...).
importScripts("task-vault.js");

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
const TASK_PREFETCH_ALARM = "scrollshift_task_prefetch";
const MAX_EVENT_LOG_ENTRIES = 500;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
    const newSessionId = crypto.randomUUID();
    const state = await loadSessionState();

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
        task: sanitizeTaskForContentScript(result.decision.task)
    };
}

async function handleFeedHeartbeat(message, tabId) {
    const state = await loadSessionState();
    const result = recordFeedHeartbeat(state, {
        tabId,
        feedType: message.feedType,
        now: Date.now()
    });

    await saveSessionState(result.state);

    return { registered: result.registered };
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
                const syncResult = await prefetchTasksFromBackend();
                const allTasks = await getAllTasks();
                const availableCount = allTasks.filter(
                    (t) => t.cache_status === TASK_CACHE_STATUS.AVAILABLE
                ).length;
                sendResponse({ ok: true, connected: true, config, syncResult, availableCount });
            })
            .catch((error) => sendResponse({ ok: false, error: String(error) }));
        return true;
    }

    if (message.type === "SYNC_TASKS_NOW") {
        prefetchTasksFromBackend()
            .then(async (syncResult) => {
                const allTasks = await getAllTasks();
                const availableCount = allTasks.filter(
                    (t) => t.cache_status === TASK_CACHE_STATUS.AVAILABLE
                ).length;
                sendResponse({ ok: true, connected: true, syncResult, availableCount });
            })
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
        Promise.all([loadSyncConfig(), initTaskVault().then(() => getAllTasks())])
            .then(([syncConfig, allTasks]) => {
                const availableCount = allTasks.filter(
                    (t) => t.cache_status === TASK_CACHE_STATUS.AVAILABLE
                ).length;
                sendResponse({
                    ok: true,
                    connected: Boolean(syncConfig),
                    syncConfig,
                    availableCount,
                    totalCached: allTasks.length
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

// Periodic asynchronous task pre-fetching via chrome.alarms (never blocks live interception).
if (chrome.alarms) {
    chrome.runtime.onInstalled.addListener(() => {
        chrome.alarms.create(TASK_PREFETCH_ALARM, { periodInMinutes: 30 });
    });

    chrome.alarms.onAlarm.addListener((alarm) => {
        if (alarm?.name === TASK_PREFETCH_ALARM) {
            prefetchTasksFromBackend().catch((error) => {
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
