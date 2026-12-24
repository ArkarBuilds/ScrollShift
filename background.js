
// [Session Mgmt] Load runtime origin config and pure session rules.
importScripts("extension-config.js");
importScripts("session-manager.js");
// [Task Vault] Load IndexedDB caching helpers for micro-tasks (initTaskVault, getAvailableTask, ...).
importScripts("task-vault.js");
// [Schedule Enforcement] Load centralised schedule-aware hard-block rules (WP3).
importScripts("schedule-enforcer.js");
// [Behavioural Progression] Load centralised progression resolver + offline defaults (WP3 Batch 2).
importScripts("progression-config.js");
// [Workspace Launcher] Load VS Code protocol URI validation & launch-outcome constants (WP3 Batch 4).
importScripts("workspace-launcher.js");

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

    const logSafeMessage =
        message && typeof message === "object" && "authToken" in message
            ? { ...message, authToken: "[REDACTED]" }
            : message;
    console.log("[Background] Received message:", logSafeMessage);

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
const PENDING_ACTIONS_KEY = "pendingSyncActions";
const PENDING_ACTIONS_BY_USER_KEY = "pendingSyncActionsByUser";
const QUARANTINED_ACTIONS_KEY = "quarantinedSyncActions";
const REPORTED_HARD_BLOCK_KEY = "reportedHardBlockKeys";
const TASK_PREFETCH_ALARM = "scrollshift_task_prefetch";
const MAX_EVENT_LOG_ENTRIES = 500;
// A pass stops after this many transient failures in a row, so a down server is not hammered.
const MAX_CONSECUTIVE_SYNC_FAILURES = 3;
const BASE_RETRY_BACKOFF_MS = 5_000;
const MAX_RETRY_BACKOFF_MS = 5 * 60 * 1000;
const SYNC_FETCH_TIMEOUT_MS = 8_000;
// Free-text answers may wait on Gemini. Kept under the 30 s after which Chrome may stop the worker.
const EVALUATE_FETCH_TIMEOUT_MS = 25_000;
const UNCONFIRMED_SUBMISSION_KEY = "unconfirmedSubmission";
const HARD_BLOCK_DEDUPE_TTL_MS = 24 * 60 * 60 * 1000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Deduplicates hard_blocked telemetry per (commitment eventId + feedType) while active.
// Persisted in chrome.storage.local so MV3 service worker restarts do not duplicate events.
const reportedHardBlockKeys = new Set();

let sessionQueue = Promise.resolve();
let syncQueueLock = Promise.resolve();
let inFlightFlushPromise = null;

function withSessionLock(work) {
    const run = sessionQueue.then(work);
    // Keep the queue alive even if one operation fails.
    sessionQueue = run.catch(() => {});
    return run;
}

function withSyncQueueLock(work) {
    const run = syncQueueLock.then(work);
    syncQueueLock = run.catch(() => {});
    return run;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = SYNC_FETCH_TIMEOUT_MS) {
    if (typeof AbortController === "undefined") {
        return fetch(url, options);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { ...options, signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
}

// Like fetchWithTimeout, but the limit also covers reading the body. "data" is null if it is not JSON.
async function fetchJsonWithTimeout(url, options = {}, timeoutMs = SYNC_FETCH_TIMEOUT_MS) {
    const controller = typeof AbortController === "undefined" ? null : new AbortController();
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
        const response = await fetch(url, controller ? { ...options, signal: controller.signal } : options);
        let data = null;
        try {
            data = await response.json();
        } catch (error) {
            if (controller?.signal.aborted) {
                throw error;
            }
        }
        return { response, data };
    } finally {
        if (timer !== null) {
            clearTimeout(timer);
        }
    }
}

async function loadReportedHardBlockMap(now = Date.now()) {
    const stored = await chrome.storage.local.get(REPORTED_HARD_BLOCK_KEY);
    const raw = stored[REPORTED_HARD_BLOCK_KEY];
    const clean = {};
    if (raw && typeof raw === "object") {
        for (const [key, expiresAt] of Object.entries(raw)) {
            if (Number.isFinite(expiresAt) && expiresAt > now) {
                clean[key] = expiresAt;
                reportedHardBlockKeys.add(key);
            }
        }
    }
    return clean;
}

async function markHardBlockReported(dedupeKey, now = Date.now(), expiresAt = null) {
    reportedHardBlockKeys.add(dedupeKey);
    const map = await loadReportedHardBlockMap(now);
    const targetExpiry =
        Number.isFinite(expiresAt) && expiresAt > now
            ? expiresAt
            : now + HARD_BLOCK_DEDUPE_TTL_MS;
    map[dedupeKey] = targetExpiry;
    await chrome.storage.local.set({ [REPORTED_HARD_BLOCK_KEY]: map });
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
// [Durable Sync Queue] Account-isolated, mutex-serialized idempotent pending actions
// ---------------------------------------------------------------------------

async function loadPendingActions() {
    const stored = await chrome.storage.local.get(PENDING_ACTIONS_KEY);
    return Array.isArray(stored[PENDING_ACTIONS_KEY]) ? stored[PENDING_ACTIONS_KEY] : [];
}

async function savePendingActions(actions) {
    await chrome.storage.local.set({ [PENDING_ACTIONS_KEY]: actions });
    return actions;
}

async function loadPendingActionsByUser() {
    const stored = await chrome.storage.local.get(PENDING_ACTIONS_BY_USER_KEY);
    const raw = stored[PENDING_ACTIONS_BY_USER_KEY];
    return raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};
}

async function savePendingActionsByUser(byUser) {
    await chrome.storage.local.set({ [PENDING_ACTIONS_BY_USER_KEY]: byUser });
    return byUser;
}

async function quarantineAction(item, reason, errorMessage = null, now = Date.now()) {
    const stored = await chrome.storage.local.get(QUARANTINED_ACTIONS_KEY);
    const list = Array.isArray(stored[QUARANTINED_ACTIONS_KEY])
        ? stored[QUARANTINED_ACTIONS_KEY]
        : [];
    list.push({
        actionId: item.actionId || null,
        userId: item.userId || null,
        type: item.type || "UNKNOWN",
        reason,
        error: errorMessage ? String(errorMessage).slice(0, 300) : null,
        quarantinedAt: now,
        attempts: Number(item.attempts) || 0,
        payload: item
    });
    await chrome.storage.local.set({
        // Never trimmed: telemetry is not silently deleted.
        [QUARANTINED_ACTIONS_KEY]: list
    });
}

function mergeActionsById(targetList, incomingList) {
    const seen = new Set(targetList.map((a) => a.actionId).filter(Boolean));
    const merged = [...targetList];
    for (const item of incomingList) {
        if (item?.actionId && seen.has(item.actionId)) {
            continue;
        }
        if (item?.actionId) {
            seen.add(item.actionId);
        }
        merged.push(item);
    }
    return merged;
}

async function stashPendingActionsForUser(userId) {
    return withSyncQueueLock(async () => {
        const currentQueue = await loadPendingActions();
        if (currentQueue.length === 0) {
            return;
        }
        const byUser = await loadPendingActionsByUser();
        for (const item of currentQueue) {
            const ownerId = item?.userId || userId || "__unassigned__";
            const existing = Array.isArray(byUser[ownerId]) ? byUser[ownerId] : [];
            byUser[ownerId] = mergeActionsById(existing, [item]);
        }
        await savePendingActionsByUser(byUser);
        await savePendingActions([]);
    });
}

async function restorePendingActionsForUser(userId) {
    if (!userId) {
        return;
    }
    return withSyncQueueLock(async () => {
        const byUser = await loadPendingActionsByUser();
        const stashed = Array.isArray(byUser[userId]) ? byUser[userId] : [];
        if (stashed.length === 0) {
            return;
        }
        const currentQueue = await loadPendingActions();
        const revived = stashed.map((item) => ({
            ...item,
            status: "pending_sync",
            nextRetryAt: 0
        }));
        const merged = mergeActionsById(currentQueue, revived);
        delete byUser[userId];
        await savePendingActionsByUser(byUser);
        await savePendingActions(merged);
    });
}

async function enqueuePendingAction(action) {
    return withSyncQueueLock(async () => {
        const queue = await loadPendingActions();
        if (action.actionId && queue.some((item) => item.actionId === action.actionId)) {
            return queue;
        }
        queue.push({
            attempts: 0,
            nextRetryAt: 0,
            status: "pending_sync",
            ...action
        });
        return savePendingActions(queue);
    });
}

function classifyHttpStatus(status) {
    if (status >= 200 && status < 300) {
        return "ok";
    }
    if (status === 401 || status === 403) {
        return "auth_required";
    }
    if (status === 400 || status === 422) {
        return "permanent_invalid";
    }
    return "retryable";
}

// Only the backend saying the task does not exist is permanent. A bare 404 can come from a
// proxy or a half-deployed host, so those are retried.
async function isMissingTaskResponse(response) {
    if (response.status !== 404 || typeof response.json !== "function") {
        return false;
    }
    const data = await response.json().catch(() => null);
    return data?.error?.code === "TASK_NOT_FOUND";
}

async function processSinglePendingAction(item, syncConfig, headers, now) {
    if (item.type === "TASK_DISMISSED") {
        const isBackendUuid = typeof item.taskId === "string" && UUID_PATTERN.test(item.taskId);
        if (isBackendUuid) {
            const statusRes = await fetchWithTimeout(
                `${syncConfig.backendUrl}/api/tasks/${encodeURIComponent(item.taskId)}/status`,
                {
                    method: "PATCH",
                    headers,
                    body: JSON.stringify({ status: "dismissed" })
                }
            );
            const cls = classifyHttpStatus(statusRes.status);
            if (cls === "auth_required") {
                return { outcome: "auth_required", error: `Status HTTP ${statusRes.status}` };
            }
            if (cls === "retryable" && statusRes.status !== 404 && statusRes.status !== 409) {
                return { outcome: "retry", error: `Status HTTP ${statusRes.status}` };
            }
        }

        const telRes = await fetchWithTimeout(`${syncConfig.backendUrl}/api/telemetry/events`, {
            method: "POST",
            headers,
            body: JSON.stringify({
                clientEventId: item.clientEventId || item.actionId,
                taskId: isBackendUuid ? item.taskId : null,
                targetUrl: item.feedType || "TARGET_FEED",
                triggerTimestamp: new Date(item.timestamp || now).toISOString(),
                interactionStatus: "dismissed",
                shapingWeek: item.shapingWeek || null,
                responseLatencyMs: Number.isFinite(item.responseLatencyMs)
                    ? Math.max(0, Math.round(item.responseLatencyMs))
                    : null
            })
        });
        const cls = classifyHttpStatus(telRes.status);
        if (cls === "ok") {
            return { outcome: "flushed" };
        }
        if (cls === "auth_required") {
            return { outcome: "auth_required", error: `Telemetry HTTP ${telRes.status}` };
        }
        if (cls === "permanent_invalid" || (await isMissingTaskResponse(telRes))) {
            return { outcome: "quarantine", error: `Telemetry HTTP ${telRes.status}` };
        }
        return { outcome: "retry", error: `Telemetry HTTP ${telRes.status}` };
    }

    if (item.type === "TASK_BYPASSED" || item.type === "TASK_COMPLETED") {
        const isBackendUuid = typeof item.taskId === "string" && UUID_PATTERN.test(item.taskId);
        const interactionStatus = item.type === "TASK_COMPLETED" ? "completed" : "bypassed";
        const telRes = await fetchWithTimeout(`${syncConfig.backendUrl}/api/telemetry/events`, {
            method: "POST",
            headers,
            body: JSON.stringify({
                clientEventId: item.clientEventId || item.actionId,
                taskId: isBackendUuid ? item.taskId : null,
                targetUrl: item.feedType || "TARGET_FEED",
                triggerTimestamp: new Date(item.timestamp || now).toISOString(),
                interactionStatus,
                shapingWeek: item.shapingWeek || null,
                responseLatencyMs: Number.isFinite(item.responseLatencyMs)
                    ? Math.max(0, Math.round(item.responseLatencyMs))
                    : null
            })
        });
        const cls = classifyHttpStatus(telRes.status);
        if (cls === "ok") {
            return { outcome: "flushed" };
        }
        if (cls === "auth_required") {
            return { outcome: "auth_required", error: `Telemetry HTTP ${telRes.status}` };
        }
        if (cls === "permanent_invalid" || (await isMissingTaskResponse(telRes))) {
            return { outcome: "quarantine", error: `Telemetry HTTP ${telRes.status}` };
        }
        return { outcome: "retry", error: `Telemetry HTTP ${telRes.status}` };
    }

    if (item.type === "POST_TASK_ACTION") {
        const isBackendUuid = typeof item.taskId === "string" && UUID_PATTERN.test(item.taskId);
        if (!isBackendUuid) {
            return { outcome: "flushed" };
        }
        const postRes = await fetchWithTimeout(
            `${syncConfig.backendUrl}/api/tasks/${encodeURIComponent(item.taskId)}/post-task`,
            {
                method: "POST",
                headers,
                body: JSON.stringify({
                    action: item.action,
                    justificationText: item.justificationText || null
                })
            }
        );
        const cls = classifyHttpStatus(postRes.status);
        if (cls === "ok") {
            return { outcome: "flushed" };
        }
        if (cls === "auth_required") {
            return { outcome: "auth_required", error: `Post-task HTTP ${postRes.status}` };
        }
        if (cls === "permanent_invalid" || (await isMissingTaskResponse(postRes))) {
            return { outcome: "quarantine", error: `Post-task HTTP ${postRes.status}` };
        }
        return { outcome: "retry", error: `Post-task HTTP ${postRes.status}` };
    }

    if (item.type === "REFLECTION_EVENT") {
        const refRes = await fetchWithTimeout(`${syncConfig.backendUrl}/api/telemetry/reflections`, {
            method: "POST",
            headers,
            body: JSON.stringify({
                reflectionId: item.reflectionId,
                shapingWeek: item.shapingWeek || 1,
                targetFeed: item.targetFeed || "TARGET_FEED",
                continuousDurationMs: item.continuousDurationMs || 0,
                requireTaskPivot: Boolean(item.requireTaskPivot),
                responseChoice: item.responseChoice ?? null,
                triggeredAt: item.triggeredAt,
                respondedAt: item.respondedAt ?? null
            })
        });
        const cls = classifyHttpStatus(refRes.status);
        if (cls === "ok") {
            return { outcome: "flushed" };
        }
        if (cls === "auth_required") {
            return { outcome: "auth_required", error: `Reflection HTTP ${refRes.status}` };
        }
        if (cls === "permanent_invalid") {
            return { outcome: "quarantine", error: `Reflection HTTP ${refRes.status}` };
        }
        return { outcome: "retry", error: `Reflection HTTP ${refRes.status}` };
    }

    if (item.type === "WORKSPACE_LAUNCH_EVENT") {
        const isBackendUuid = typeof item.taskId === "string" && UUID_PATTERN.test(item.taskId);
        const wsRes = await fetchWithTimeout(
            `${syncConfig.backendUrl}/api/telemetry/workspace-launches`,
            {
                method: "POST",
                headers,
                body: JSON.stringify({
                    launchId: item.launchId,
                    taskId: isBackendUuid ? item.taskId : null,
                    sessionId: item.sessionId ?? null,
                    shapingWeek: item.shapingWeek || 1,
                    targetFeed: item.targetFeed ?? null,
                    workspaceUri: item.workspaceUri || DEFAULT_WORKSPACE_URI,
                    launchSource: item.launchSource || "post_task_overlay",
                    launchOutcome: item.launchOutcome,
                    failureReason: item.failureReason ?? null,
                    initiatedAt: item.initiatedAt,
                    resolvedAt: item.resolvedAt ?? null,
                    returnedAt: item.returnedAt ?? null
                })
            }
        );
        const cls = classifyHttpStatus(wsRes.status);
        if (cls === "ok") {
            return { outcome: "flushed" };
        }
        if (cls === "auth_required") {
            return { outcome: "auth_required", error: `Workspace launch HTTP ${wsRes.status}` };
        }
        if (cls === "permanent_invalid") {
            return { outcome: "quarantine", error: `Workspace launch HTTP ${wsRes.status}` };
        }
        return { outcome: "retry", error: `Workspace launch HTTP ${wsRes.status}` };
    }

    if (item.type === "HARD_BLOCK_TELEMETRY") {
        const telRes = await fetchWithTimeout(`${syncConfig.backendUrl}/api/telemetry/events`, {
            method: "POST",
            headers,
            body: JSON.stringify({
                clientEventId: item.clientEventId || item.actionId,
                taskId: null,
                targetUrl: item.feedType || "TARGET_FEED",
                triggerTimestamp: new Date(item.timestamp || now).toISOString(),
                interactionStatus: "hard_blocked",
                responseLatencyMs: null
            })
        });
        const cls = classifyHttpStatus(telRes.status);
        if (cls === "ok") {
            return { outcome: "flushed" };
        }
        if (cls === "auth_required") {
            return { outcome: "auth_required", error: `Telemetry HTTP ${telRes.status}` };
        }
        if (cls === "permanent_invalid") {
            return { outcome: "quarantine", error: `Telemetry HTTP ${telRes.status}` };
        }
        return { outcome: "retry", error: `Telemetry HTTP ${telRes.status}` };
    }

    if (item.type === "TELEMETRY_SESSION") {
        const sesRes = await fetchWithTimeout(`${syncConfig.backendUrl}/api/telemetry/sessions`, {
            method: "POST",
            headers,
            body: JSON.stringify({
                clientSessionId: item.clientSessionId || item.actionId,
                startTimestamp: item.startTimestamp,
                endTimestamp: item.endTimestamp || null,
                t1DistractionMin: Number(item.t1DistractionMin) || 0,
                t2EducationalMin: Number(item.t2EducationalMin) || 0,
                t3WorkspaceMin: Number(item.t3WorkspaceMin) || 0,
                wlrFlag: Boolean(item.wlrFlag)
            })
        });
        const cls = classifyHttpStatus(sesRes.status);
        if (cls === "ok") {
            return { outcome: "flushed" };
        }
        if (cls === "auth_required") {
            return { outcome: "auth_required", error: `Telemetry session HTTP ${sesRes.status}` };
        }
        if (cls === "permanent_invalid") {
            return { outcome: "quarantine", error: `Telemetry session HTTP ${sesRes.status}` };
        }
        return { outcome: "retry", error: `Telemetry session HTTP ${sesRes.status}` };
    }

    return { outcome: "quarantine", error: `Unknown pending action type: ${item.type}` };
}

async function flushPendingActions({ force = false } = {}) {
    if (inFlightFlushPromise) {
        return inFlightFlushPromise;
    }

    const run = withSyncQueueLock(async () => {
        const syncConfig = await loadSyncConfig();
        if (!syncConfig || typeof fetch !== "function") {
            return { flushed: 0, remaining: 0, quarantined: 0, status: "not_configured" };
        }

        const queue = await loadPendingActions();
        if (queue.length === 0) {
            return { flushed: 0, remaining: 0, quarantined: 0, status: "empty" };
        }

        const now = Date.now();
        const remaining = [];
        const byUserAdditions = {};
        let flushed = 0;
        let quarantined = 0;
        let authPaused = false;
        let failureStreak = 0;

        const headers = {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${syncConfig.authToken}`
        };

        const ordered = [...queue].sort((a, b) => (Number(a.attempts) || 0) - (Number(b.attempts) || 0));
        for (const item of ordered) {
            // Strict account isolation: NEVER upload another user's queued telemetry with the
            // active account's token, and preserve their queue under their own bucket instead of deleting it.
            if (item.userId && item.userId !== syncConfig.userId) {
                if (!byUserAdditions[item.userId]) {
                    byUserAdditions[item.userId] = [];
                }
                byUserAdditions[item.userId].push(item);
                continue;
            }
            if (!item.userId) {
                await quarantineAction(item, "missing_user_id", "Queued action has no userId owner", now);
                quarantined += 1;
                continue;
            }

            if (
                authPaused ||
                failureStreak >= MAX_CONSECUTIVE_SYNC_FAILURES ||
                (item.status === "auth_required" && !force)
            ) {
                remaining.push(item);
                continue;
            }

            if (!force && Number.isFinite(item.nextRetryAt) && now < item.nextRetryAt) {
                remaining.push(item);
                continue;
            }

            let result;
            try {
                result = await processSinglePendingAction(item, syncConfig, headers, now);
            } catch (error) {
                result = { outcome: "retry", error: String(error) };
            }

            failureStreak = result.outcome === "retry" ? failureStreak + 1 : 0;

            if (result.outcome === "flushed") {
                flushed += 1;
            } else if (result.outcome === "auth_required") {
                authPaused = true;
                remaining.push({
                    ...item,
                    status: "auth_required",
                    lastError: result.error
                });
            } else if (result.outcome === "quarantine") {
                await quarantineAction(item, "permanent_invalid", result.error, now);
                quarantined += 1;
            } else {
                // Transient failures are retried for as long as it takes.
                const attempts = (Number(item.attempts) || 0) + 1;
                const backoffMs = Math.min(
                    MAX_RETRY_BACKOFF_MS,
                    BASE_RETRY_BACKOFF_MS * 3 ** (attempts - 1)
                );
                remaining.push({
                    ...item,
                    attempts,
                    status: "pending_sync",
                    nextRetryAt: now + backoffMs,
                    lastError: result.error
                });
            }
        }

        if (Object.keys(byUserAdditions).length > 0) {
            const byUser = await loadPendingActionsByUser();
            for (const [ownerId, items] of Object.entries(byUserAdditions)) {
                const existing = Array.isArray(byUser[ownerId]) ? byUser[ownerId] : [];
                byUser[ownerId] = mergeActionsById(existing, items);
            }
            await savePendingActionsByUser(byUser);
        }

        await savePendingActions(remaining);
        if (authPaused) setReconnectNeeded(true);
        return {
            flushed,
            remaining: remaining.length,
            quarantined,
            status: authPaused ? "auth_required" : "processed"
        };
    });

    const wrapped = run.finally(() => {
        if (inFlightFlushPromise === wrapped) {
            inFlightFlushPromise = null;
        }
    });
    inFlightFlushPromise = wrapped;
    return wrapped;
}

// ---------------------------------------------------------------------------
// [Task Vault] Task retrieval, user isolation & status updates
// ---------------------------------------------------------------------------

async function selectCandidateTaskForNewSession() {
    const syncConfig = await loadSyncConfig();
    const isConnectedAccount = Boolean(syncConfig?.userId);

    try {
        await initTaskVault();

        if (isConnectedAccount) {
            // Connected users MUST only receive their own PostgreSQL-synced tasks —
            // never bundled JS demonstration seed tasks.
            let cachedTask = await getAvailableTask({
                userId: syncConfig.userId,
                targetDomain: syncConfig.targetDomain || undefined,
                allowSeedFallback: false
            });

            if (!cachedTask) {
                // Local cache is empty for this user: attempt a fast backend sync before giving up.
                const syncResult = await prefetchTasksFromBackend();
                if (syncResult?.status === "synced") {
                    cachedTask = await getAvailableTask({
                        userId: syncConfig.userId,
                        targetDomain: syncConfig.targetDomain || undefined,
                        allowSeedFallback: false
                    });
                }
            }

            if (cachedTask) {
                return { task: cachedTask, fromVault: true };
            }

            console.warn(
                "[Background][TaskVault] No backend tasks currently available for connected user; refusing demo fallback."
            );
            return { task: null, fromVault: false };
        }

        // Unconfigured or offline without backend tasks: never invent hardcoded fallback tasks.
        const cachedTask = await getAvailableTask({ allowSeedFallback: false });
        if (cachedTask) {
            return { task: cachedTask, fromVault: true };
        }
    } catch (error) {
        console.error("[Background][TaskVault] Failed to retrieve cached task:", error);
    }

    return { task: null, fromVault: false };
}

async function syncResolvedTaskStatus(taskId, outcome, now) {
    if (!taskId) {
        return;
    }

    const vaultStatus =
        outcome === INTERVENTION_STATUS.COMPLETED
            ? TASK_CACHE_STATUS.COMPLETED
            : outcome === INTERVENTION_STATUS.BYPASSED
                ? TASK_CACHE_STATUS.AVAILABLE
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

        if (outcome === INTERVENTION_STATUS.BYPASSED) {
            await markTaskSkipped(taskId, now);
        } else {
            await markTaskStatus(taskId, vaultStatus, now);
        }
    } catch (error) {
        console.error("[Background][TaskVault] Failed to update task status:", taskId, vaultStatus, error);
    }
}

// ---------------------------------------------------------------------------
// [Sign-in upkeep] Renew the extension token before it lapses, and say so if it has.
// ---------------------------------------------------------------------------

function readTokenTimes(token) {
    try {
        const part = String(token).split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
        const { iat, exp } = JSON.parse(atob(part));
        return Number.isFinite(iat) && Number.isFinite(exp) ? { issuedMs: iat * 1000, expiresMs: exp * 1000 } : null;
    } catch {
        return null;
    }
}

// Queued telemetry is kept either way; the badge tells the participant why it is not uploading.
function setReconnectNeeded(needed) {
    if (!chrome.action) return;
    chrome.action.setBadgeText({ text: needed ? "!" : "" });
    chrome.action.setBadgeBackgroundColor?.({ color: "#b45309" });
    chrome.action.setTitle?.({
        title: needed ? "ScrollShift: sign-in expired. Click to open the dashboard and reconnect." : "ScrollShift"
    });
}

async function maintainSession(now = Date.now()) {
    const config = await loadSyncConfig();
    const times = config ? readTokenTimes(config.authToken) : null;
    if (!times) return;
    if (now >= times.expiresMs) {
        setReconnectNeeded(true);
        return;
    }
    // Renew from half way through the token's life.
    if (now < times.issuedMs + (times.expiresMs - times.issuedMs) / 2) return;

    const { response, data } = await fetchJsonWithTimeout(`${config.backendUrl}/api/auth/renew`, {
        method: "POST",
        headers: { "Authorization": `Bearer ${config.authToken}` }
    });
    if (response.status === 401 || response.status === 403) {
        setReconnectNeeded(true);
        return;
    }
    if (!response.ok || !data?.authToken) return;
    const stored = (await chrome.storage.local.get(SYNC_CONFIG_KEY))[SYNC_CONFIG_KEY];
    // Do not overwrite an account switch or disconnect that happened meanwhile.
    if (stored?.authToken !== config.authToken) return;
    await chrome.storage.local.set({ [SYNC_CONFIG_KEY]: { ...stored, authToken: data.authToken } });
    setReconnectNeeded(false);
}

/** The account was deleted on the server: remove what this browser still holds for it. */
async function forgetDeletedAccount(userId) {
    const config = await loadSyncConfig();
    if (config?.userId === userId) {
        await clearUserScopedExtensionState({ clearConfig: true, preservePendingForUserId: userId });
        await chrome.storage.local.set({ [EVENT_LOG_KEY]: [] });
    }
    await withSyncQueueLock(async () => {
        const byUser = await loadPendingActionsByUser();
        delete byUser[userId];
        await savePendingActionsByUser(byUser);
        await savePendingActions((await loadPendingActions()).filter((item) => item.userId !== userId));
        const held = (await chrome.storage.local.get(QUARANTINED_ACTIONS_KEY))[QUARANTINED_ACTIONS_KEY];
        if (Array.isArray(held)) {
            await chrome.storage.local.set({
                [QUARANTINED_ACTIONS_KEY]: held.filter((item) => item.userId !== userId)
            });
        }
    });
    setReconnectNeeded(false);
}

chrome.action?.onClicked?.addListener(() => {
    const [dashboard] = ALLOWED_DASHBOARD_ORIGINS;
    if (dashboard) chrome.tabs.create({ url: dashboard });
});

// ---------------------------------------------------------------------------
// [Sync Config & Schedule Cache] User identity, schedule sync & notifications
// ---------------------------------------------------------------------------

async function loadSyncConfig() {
    const stored = await chrome.storage.local.get(SYNC_CONFIG_KEY);
    const config = stored[SYNC_CONFIG_KEY];
    if (!config || !config.backendUrl || !config.userId || !config.authToken) {
        return null;
    }
    const shapingWeek = normalizeExtensionShapingWeek(config.shapingWeek ?? 1);
    const shapingWeekProfile =
        config.shapingWeekProfile && typeof config.shapingWeekProfile === "object"
            ? resolveProgressionProfile({
                  shapingWeek,
                  backendProfile: config.shapingWeekProfile
              })
            : null;
    return {
        backendUrl: String(config.backendUrl).replace(/\/+$/, ""),
        userId: String(config.userId).trim(),
        authToken: String(config.authToken).trim(),
        targetDomain:
            typeof config.targetDomain === "string" && config.targetDomain.trim()
                ? config.targetDomain.trim()
                : null,
        shapingWeek,
        shapingWeekProfile,
        preferredWorkspaceUri:
            typeof config.preferredWorkspaceUri === "string" && config.preferredWorkspaceUri.trim()
                ? config.preferredWorkspaceUri.trim()
                : null
    };
}

function sanitizeSyncConfigForDashboard(config) {
    if (!config) {
        return null;
    }
    const { authToken: _omitted, ...safeConfig } = config;
    return safeConfig;
}

async function saveSyncConfig({
    backendUrl,
    userId,
    authToken,
    targetDomain,
    shapingWeek,
    shapingWeekProfile = null,
    preferredWorkspaceUri
}) {
    const existing = await loadSyncConfig();
    const resolvedAuthToken =
        authToken !== undefined
            ? String(authToken || "").trim()
            : existing?.authToken ?? "";
    const resolvedDomain =
        targetDomain !== undefined
            ? (typeof targetDomain === "string" && targetDomain.trim() ? targetDomain.trim() : null)
            : existing?.targetDomain ?? null;
    const resolvedWeek = normalizeExtensionShapingWeek(
        shapingWeekProfile && shapingWeekProfile.week !== undefined
            ? shapingWeekProfile.week
            : shapingWeek ?? 1
    );
    const resolvedWorkspaceUri =
        preferredWorkspaceUri !== undefined
            ? (typeof preferredWorkspaceUri === "string" && preferredWorkspaceUri.trim()
                  ? preferredWorkspaceUri.trim()
                  : null)
            : existing?.preferredWorkspaceUri ?? null;
    const normalized = {
        backendUrl: String(backendUrl || "").trim().replace(/\/+$/, ""),
        userId: String(userId || "").trim(),
        authToken: resolvedAuthToken,
        targetDomain: resolvedDomain,
        shapingWeek: resolvedWeek,
        shapingWeekProfile:
            shapingWeekProfile && typeof shapingWeekProfile === "object"
                ? resolveProgressionProfile({
                      shapingWeek: resolvedWeek,
                      backendProfile: shapingWeekProfile
                  })
                : null,
        preferredWorkspaceUri: resolvedWorkspaceUri
    };
    await chrome.storage.local.set({ [SYNC_CONFIG_KEY]: normalized });
    return normalized;
}

function getActiveProgression(syncConfig, overrideWeek = null, overrideBackendProfile = null) {
    return resolveProgressionProfile({
        shapingWeek: overrideWeek ?? syncConfig?.shapingWeek ?? 1,
        backendProfile: overrideBackendProfile ?? syncConfig?.shapingWeekProfile ?? null
    });
}

async function clearUserScopedExtensionState({ clearConfig = false, preservePendingForUserId = null } = {}) {
    if (preservePendingForUserId) {
        await stashPendingActionsForUser(preservePendingForUserId);
    } else {
        const existingConfig = await loadSyncConfig();
        await stashPendingActionsForUser(existingConfig?.userId || null);
    }
    reportedHardBlockKeys.clear();
    const updates = {
        [SCHEDULE_CACHE_KEY]: null,
        [SESSION_STATE_KEY]: createEmptySessionState(),
        [REPORTED_HARD_BLOCK_KEY]: {}
    };
    if (clearConfig) {
        updates[SYNC_CONFIG_KEY] = null;
    }
    await chrome.storage.local.set(updates);
    try {
        await initTaskVault();
        await clearBackendTasks();
    } catch (error) {
        console.warn("[Background][TaskVault] Failed to clear backend tasks:", error);
    }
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

function notifyOpenDashboardTabs(message) {
    if (!chrome.tabs || typeof chrome.tabs.query !== "function") {
        return;
    }
    try {
        const patterns = EXT_CONFIG.DASHBOARD_TAB_PATTERNS;
        if (!Array.isArray(patterns) || patterns.length === 0) {
            return;
        }
        chrome.tabs.query(
            { url: patterns },
            (tabs) => {
                if (!Array.isArray(tabs)) return;
                for (const tab of tabs) {
                    if (tab?.id !== undefined) {
                        chrome.tabs.sendMessage(tab.id, message).catch(() => {});
                    }
                }
            }
        );
    } catch {
        // Non-fatal if tabs.query is unavailable in test harnesses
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
        const { response, data } = await fetchJsonWithTimeout(
            `${syncConfig.backendUrl}/api/schedule?from=${encodeURIComponent(fromIso)}`,
            {
                method: "GET",
                headers: {
                    Accept: "application/json",
                    "Authorization": `Bearer ${syncConfig.authToken}`
                }
            }
        );

        if (!response.ok) {
            console.warn("[Background][Schedule] Backend schedule sync failed with HTTP", response.status);
            return { status: "sync_failed", httpStatus: response.status, preservedCache: true };
        }

        if (!data) {
            throw new Error("Schedule response was not valid JSON");
        }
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
    const activeMap = await loadReportedHardBlockMap(now);
    const isDuplicate =
        reportedHardBlockKeys.has(dedupeKey) ||
        (Number.isFinite(activeMap[dedupeKey]) && activeMap[dedupeKey] > now);

    const parsedEnd = commitment?.endTime ? Date.parse(commitment.endTime) : NaN;
    const dedupeExpiry = Number.isFinite(parsedEnd) && parsedEnd > now ? parsedEnd : null;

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

    const clientEventId = `hard_block:${syncConfig.userId}:${dedupeKey}`;
    try {
        const response = await fetchWithTimeout(`${syncConfig.backendUrl}/api/telemetry/events`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${syncConfig.authToken}`
            },
            body: JSON.stringify({
                clientEventId,
                taskId: null,
                targetUrl: feedType || "TARGET_FEED",
                triggerTimestamp: new Date(now).toISOString(),
                interactionStatus: "hard_blocked",
                responseLatencyMs: null
            })
        });
        const cls = classifyHttpStatus(response.status);
        if (cls !== "ok") {
            if (cls === "permanent_invalid") {
                await quarantineAction(
                    {
                        actionId: clientEventId,
                        clientEventId,
                        type: "HARD_BLOCK_TELEMETRY",
                        userId: syncConfig.userId,
                        feedType: feedType || "TARGET_FEED",
                        timestamp: now
                    },
                    "permanent_invalid",
                    `HTTP ${response.status}`,
                    now
                );
                return { recorded: true, syncedToBackend: false, quarantined: true, deduplicated: false };
            }
            throw new Error(`HTTP ${response.status}`);
        }
        await markHardBlockReported(dedupeKey, now, dedupeExpiry);
        return { recorded: true, syncedToBackend: true, deduplicated: false };
    } catch (error) {
        console.warn("[Background][Schedule] Queuing hard_blocked telemetry for retry (offline safe):", error);
        await markHardBlockReported(dedupeKey, now, dedupeExpiry);
        await enqueuePendingAction({
            actionId: clientEventId,
            clientEventId,
            type: "HARD_BLOCK_TELEMETRY",
            userId: syncConfig.userId,
            feedType: feedType || "TARGET_FEED",
            timestamp: now
        });
        return { recorded: true, syncedToBackend: false, pendingSync: true, deduplicated: false };
    }
}

// Fetches available Gemini-generated micro-tasks asynchronously from the WP2 backend
// and authoritatively reconciles IndexedDB against PostgreSQL.
// Quick retries after an empty or failed sync, so recovery does not wait for the 15-minute alarm.
// The attempt count is stored because Chrome may stop the worker between retries.
const REPLENISHMENT_RETRY_ALARM = "scrollshift_replenishment_retry";
const REPLENISHMENT_RETRY_KEY = "replenishmentRetry";
const REPLENISHMENT_RETRY_DELAYS_MS = [3500, 10_000, 30_000, 60_000, 120_000];
// With tasks still cached there is no hurry: just the first two, to pick up a batch being generated.
const MAX_TOP_UP_RETRIES = 2;
const MIN_ALARM_DELAY_MS = 30_000;
let replenishmentRetryTimer = null;

async function clearReplenishmentSyncRetry() {
    if (replenishmentRetryTimer !== null) {
        clearTimeout(replenishmentRetryTimer);
        replenishmentRetryTimer = null;
    }
    chrome.alarms?.clear?.(REPLENISHMENT_RETRY_ALARM);
    await chrome.storage.local.set({ [REPLENISHMENT_RETRY_KEY]: null });
}

async function scheduleReplenishmentSyncRetry({ fromRetry, maxAttempts = REPLENISHMENT_RETRY_DELAYS_MS.length }) {
    const stored = await chrome.storage.local.get(REPLENISHMENT_RETRY_KEY);
    const retry = stored[REPLENISHMENT_RETRY_KEY];
    const now = Date.now();
    // A sync from elsewhere joins the pending retry; once none is pending it starts a fresh series.
    if (replenishmentRetryTimer !== null || (!fromRetry && retry?.nextAt > now)) {
        return;
    }
    const attempt = fromRetry ? retry?.attempt || 0 : 0;
    if (attempt >= maxAttempts) {
        return;
    }
    const delayMs = REPLENISHMENT_RETRY_DELAYS_MS[attempt];
    await chrome.storage.local.set({
        [REPLENISHMENT_RETRY_KEY]: { attempt: attempt + 1, nextAt: now + delayMs }
    });
    if (delayMs >= MIN_ALARM_DELAY_MS && chrome.alarms) {
        chrome.alarms.create(REPLENISHMENT_RETRY_ALARM, { when: now + delayMs });
        return;
    }
    replenishmentRetryTimer = setTimeout(() => {
        replenishmentRetryTimer = null;
        prefetchTasksFromBackend(null, { fromRetry: true }).catch(() => {});
    }, delayMs);
}

async function retryIfNoCachedTask(syncConfig, fromRetry) {
    const cached = await getAvailableTask({ userId: syncConfig.userId, allowSeedFallback: false });
    if (!cached) {
        await scheduleReplenishmentSyncRetry({ fromRetry });
    }
}

async function prefetchTasksFromBackend(fetchedTasks = null, { fromRetry = false } = {}) {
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

    // Flush any pending offline dismissals/telemetry BEFORE reading authoritative backend inventory.
    await flushPendingActions({ force: true }).catch(() => {});

    try {
        const { response, data } = await fetchJsonWithTimeout(`${syncConfig.backendUrl}/api/tasks/sync`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${syncConfig.authToken}`
            },
            body: JSON.stringify({ limit: 15 })
        });

        if (!response.ok) {
            console.warn("[Background][TaskVault] Backend sync failed with HTTP", response.status);
            if (classifyHttpStatus(response.status) === "retryable") {
                await retryIfNoCachedTask(syncConfig, fromRetry);
            }
            return { status: "sync_failed", httpStatus: response.status, inserted: 0, updated: 0, skipped: 0 };
        }

        if (!data) {
            throw new Error("Task sync response was not valid JSON");
        }
        const tasks = Array.isArray(data?.tasks) ? data.tasks : [];
        const availableTaskIds = Array.isArray(data?.availableTaskIds) ? data.availableTaskIds : null;
        const resolvedTasks = Array.isArray(data?.resolvedTasks) ? data.resolvedTasks : [];
        if (
            data?.targetDomain !== undefined ||
            (data?.shapingWeek !== undefined && data?.shapingWeek !== null) ||
            data?.shapingWeekProfile ||
            data?.preferredWorkspaceUri !== undefined
        ) {
            await saveSyncConfig({
                backendUrl: syncConfig.backendUrl,
                userId: syncConfig.userId,
                targetDomain: data?.targetDomain,
                shapingWeek: data?.shapingWeek ?? syncConfig.shapingWeek,
                shapingWeekProfile: data?.shapingWeekProfile ?? null,
                preferredWorkspaceUri: data?.preferredWorkspaceUri ?? null
            });
        }
        const now = Date.now();

        const pendingActions = await loadPendingActions();
        const pendingDismissedIds = new Set(
            pendingActions
                .filter((a) => a.type === "TASK_DISMISSED" && a.taskId)
                .map((a) => String(a.taskId))
        );

        const reconcileSummary = await reconcileBackendVault({
            userId: syncConfig.userId,
            availableTaskIds,
            resolvedTasks,
            protectedTaskIds: Array.from(pendingDismissedIds),
            now
        });

        // Do not re-insert tasks that are locally pending dismissal offline.
        const eligibleTasks = tasks
            .filter((t) => t?.task_id && !pendingDismissedIds.has(String(t.task_id)))
            .map((t) => ({
                ...t,
                user_id: t.user_id || syncConfig.userId
            }));

        if (eligibleTasks.length === 0) {
            await scheduleReplenishmentSyncRetry({ fromRetry });
            return {
                status: "synced",
                inserted: 0,
                updated: 0,
                skipped: 0,
                ...reconcileSummary
            };
        }

        if (data.replenishmentInProgress) {
            await scheduleReplenishmentSyncRetry({ fromRetry, maxAttempts: MAX_TOP_UP_RETRIES });
        } else {
            await clearReplenishmentSyncRetry();
        }

        const summary = await upsertTasks(eligibleTasks, { source: TASK_SOURCE.BACKEND, now });
        console.log("[Background][TaskVault] Prefetched & reconciled tasks from backend:", {
            ...summary,
            ...reconcileSummary
        });
        return { status: "synced", ...summary, ...reconcileSummary };
    } catch (error) {
        console.warn("[Background][TaskVault] Offline or unreachable backend during prefetch:", error);
        await retryIfNoCachedTask(syncConfig, fromRetry).catch(() => {});
        return { status: "offline", inserted: 0, updated: 0, skipped: 0 };
    }
}

async function syncTaskOutcomeToBackend({
    taskId,
    outcome,
    feedType,
    responseLatencyMs,
    shapingWeek = null,
    timestamp = Date.now()
}) {
    const syncConfig = await loadSyncConfig();
    if (!syncConfig || typeof fetch !== "function") {
        return { synced: false, configured: false };
    }

    const headers = {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${syncConfig.authToken}`
    };

    const isBackendUuid = typeof taskId === "string" && UUID_PATTERN.test(taskId);
    const shouldUpdateMicroTaskRow =
        outcome === INTERVENTION_STATUS.COMPLETED || outcome === INTERVENTION_STATUS.DISMISSED;
    const actionType =
        outcome === INTERVENTION_STATUS.BYPASSED
            ? "TASK_BYPASSED"
            : outcome === INTERVENTION_STATUS.COMPLETED
              ? "TASK_COMPLETED"
              : "TASK_DISMISSED";
    const actionPrefix =
        outcome === INTERVENTION_STATUS.BYPASSED
            ? "bypass"
            : outcome === INTERVENTION_STATUS.COMPLETED
              ? "ext_completed"
              : "dismiss";
    const clientEventId =
        outcome === INTERVENTION_STATUS.COMPLETED && isBackendUuid
            ? `ext_completed:${taskId}`
            : `${actionPrefix}:${syncConfig.userId}:${taskId || timestamp}`;

    try {
        if (isBackendUuid && shouldUpdateMicroTaskRow) {
            const statusRes = await fetchWithTimeout(
                `${syncConfig.backendUrl}/api/tasks/${encodeURIComponent(taskId)}/status`,
                {
                    method: "PATCH",
                    headers,
                    body: JSON.stringify({ status: outcome })
                }
            );
            if (!statusRes.ok && statusRes.status !== 404 && statusRes.status !== 409) {
                throw new Error(`Status update HTTP ${statusRes.status}`);
            }
        }

        const telRes = await fetchWithTimeout(`${syncConfig.backendUrl}/api/telemetry/events`, {
            method: "POST",
            headers,
            body: JSON.stringify({
                clientEventId,
                taskId: isBackendUuid ? taskId : null,
                targetUrl: feedType || "TARGET_FEED",
                triggerTimestamp: new Date(timestamp).toISOString(),
                interactionStatus: outcome,
                shapingWeek: shapingWeek || syncConfig.shapingWeek || null,
                responseLatencyMs: Number.isFinite(responseLatencyMs) ? Math.max(0, Math.round(responseLatencyMs)) : null
            })
        });
        const cls = classifyHttpStatus(telRes.status);
        if (cls !== "ok") {
            if (cls === "permanent_invalid") {
                await quarantineAction(
                    {
                        actionId: clientEventId,
                        clientEventId,
                        type: actionType,
                        userId: syncConfig.userId,
                        taskId: taskId || null,
                        feedType: feedType || "TARGET_FEED",
                        shapingWeek: shapingWeek || syncConfig.shapingWeek || null,
                        responseLatencyMs,
                        timestamp
                    },
                    "permanent_invalid",
                    `Telemetry HTTP ${telRes.status}`,
                    timestamp
                );
                return { synced: false, configured: true, quarantined: true };
            }
            throw new Error(`Telemetry HTTP ${telRes.status}`);
        }

        return { synced: true, configured: true };
    } catch (error) {
        console.warn("[Background][TaskVault] Could not sync outcome to backend; queueing for retry:", error);
        const isQueueable =
            outcome === INTERVENTION_STATUS.DISMISSED ||
            outcome === INTERVENTION_STATUS.BYPASSED ||
            outcome === INTERVENTION_STATUS.COMPLETED;
        if (isQueueable) {
            await enqueuePendingAction({
                actionId: clientEventId,
                clientEventId,
                type: actionType,
                userId: syncConfig.userId,
                taskId: taskId || null,
                feedType: feedType || "TARGET_FEED",
                shapingWeek: shapingWeek || syncConfig.shapingWeek || null,
                responseLatencyMs,
                timestamp
            });
        }
        return { synced: false, configured: true, queued: isQueueable };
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
    const syncConfig = await loadSyncConfig();
    let scheduleCache = await loadScheduleCache();

    // If a user is connected and their cached schedule is missing or stale, refresh once
    // before making the enforcement decision so hard-blocks never silently miss due to cold cache.
    if (
        syncConfig &&
        !isScheduleCacheUsable(scheduleCache, now, { expectedUserId: syncConfig.userId })
    ) {
        const refreshed = await syncScheduleFromBackend();
        if (refreshed?.status === "synced") {
            scheduleCache = await loadScheduleCache();
        }
    }

    const enforcement = evaluateScheduleEnforcement(scheduleCache, now, {
        expectedUserId: syncConfig?.userId || null
    });
    const preProgression = getActiveProgression(syncConfig);
    const state = await loadSessionState();

    // Schedule-aware hard-block: during an active Allocated commitment, block immediately
    // without consuming any micro-task from IndexedDB or accumulating distraction streak.
    if (enforcement.hardBlock) {
        const nextState = {
            session: state.session ? structuredClone(state.session) : null,
            activeTabs: {
                ...(state.activeTabs ? structuredClone(state.activeTabs) : {}),
                [String(tabId)]: { feedType: message.feedType, lastSeenAt: now, measuring: false }
            },
            reflectionStreak: state.reflectionStreak
                ? { ...structuredClone(state.reflectionStreak), lastTickAt: null }
                : createEmptyReflectionStreak(),
            telemetry: state.telemetry
                ? { ...structuredClone(state.telemetry), lastT1TickAt: null }
                : createEmptyTelemetryState()
        };
        await saveSessionState(nextState);

        return {
            showIntervention: true,
            enforcementMode: ENFORCEMENT_MODE.HARD_BLOCK,
            hardBlock: true,
            scheduleState: enforcement.scheduleState,
            commitment: enforcement.commitment,
            timezone: enforcement.timezone,
            shapingWeek: preProgression.week,
            progression: preProgression,
            reflectionDecision: null,
            isNewSession: false,
            resumed: false,
            sessionId: null,
            task: null
        };
    }

    const newSessionId = crypto.randomUUID();
    const newReflectionId = crypto.randomUUID();

    // Check session rules first without touching IndexedDB so a task is only
    // retrieved and consumed when a genuinely new session needs one.
    const preview = evaluateFeedEntry(state, {
        tabId,
        feedType: message.feedType,
        now,
        candidateTask: null,
        newSessionId,
        reflectionConfig: preProgression.reflection,
        newReflectionId,
        focused: message.focused,
        overlayOpen: message.overlayOpen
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
            newSessionId,
            focused: message.focused,
            overlayOpen: message.overlayOpen
        });
    } else if (
        preview.decision.resumed &&
        preview.decision.task?.task_id
    ) {
        // Verify resumed pending task has not been completed/dismissed on the dashboard
        // or pruned during account switch while the tab was away.
        try {
            await initTaskVault();
            const vaultRecord = await getTask(preview.decision.task.task_id);
            if (
                vaultRecord &&
                (vaultRecord.cache_status === TASK_CACHE_STATUS.COMPLETED ||
                    vaultRecord.cache_status === TASK_CACHE_STATUS.DISMISSED)
            ) {
                const resolved = resolveIntervention(result.state, {
                    sessionId: preview.decision.sessionId,
                    taskId: preview.decision.task.task_id,
                    outcome:
                        vaultRecord.cache_status === TASK_CACHE_STATUS.COMPLETED
                            ? INTERVENTION_STATUS.COMPLETED
                            : INTERVENTION_STATUS.DISMISSED,
                    now
                });
                if (resolved.accepted) {
                    result = {
                        state: resolved.state,
                        events: [],
                        decision: {
                            showIntervention: false,
                            isNewSession: false,
                            resumed: false,
                            sessionId: preview.decision.sessionId,
                            task: null
                        }
                    };
                }
            }
        } catch {
            // Safe fallback: continue with existing session decision
        }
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

    const activeProgression = getActiveProgression(
        syncConfig,
        result.decision.shapingWeek,
        result.decision.progression || null
    );

    const pendingReflection =
        !result.decision.showIntervention &&
        result.state?.reflectionStreak?.promptPending &&
        result.state?.reflectionStreak?.activePrompt &&
        activeProgression.reflection?.enabled
            ? {
                  showReflection: true,
                  resumed: true,
                  ...result.state.reflectionStreak.activePrompt,
                  shapingWeek: activeProgression.week
              }
            : null;

    return {
        ...result.decision,
        enforcementMode: ENFORCEMENT_MODE.MICRO_TASK,
        hardBlock: false,
        scheduleState: enforcement.scheduleState,
        commitment: null,
        timezone: enforcement.timezone,
        shapingWeek: activeProgression.week,
        progression: activeProgression,
        preferredWorkspaceUri: syncConfig?.preferredWorkspaceUri ?? null,
        continuousMs: result.state?.reflectionStreak?.continuousMs || 0,
        reflectionDecision: pendingReflection,
        task: sanitizeTaskForContentScript(result.decision.task)
    };
}

async function syncReflectionToBackendOrQueue(payload) {
    const syncConfig = await loadSyncConfig();
    if (!syncConfig || typeof fetch !== "function") {
        return { synced: false, configured: false };
    }

    const phase = payload.responseChoice ? "responded" : "triggered";

    try {
        const response = await fetchWithTimeout(`${syncConfig.backendUrl}/api/telemetry/reflections`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${syncConfig.authToken}`
            },
            body: JSON.stringify({
                reflectionId: payload.reflectionId,
                shapingWeek: payload.shapingWeek,
                targetFeed: payload.targetFeed || "TARGET_FEED",
                continuousDurationMs: payload.continuousDurationMs || 0,
                requireTaskPivot: Boolean(payload.requireTaskPivot),
                responseChoice: payload.responseChoice ?? null,
                triggeredAt: payload.triggeredAt,
                respondedAt: payload.respondedAt ?? null
            })
        });

        const cls = classifyHttpStatus(response.status);
        if (cls === "permanent_invalid") {
            await quarantineAction(
                {
                    actionId: `reflection:${syncConfig.userId}:${payload.reflectionId}:${phase}`,
                    type: "REFLECTION_EVENT",
                    userId: syncConfig.userId,
                    reflectionId: payload.reflectionId,
                    shapingWeek: payload.shapingWeek,
                    targetFeed: payload.targetFeed || "TARGET_FEED",
                    continuousDurationMs: payload.continuousDurationMs || 0,
                    requireTaskPivot: Boolean(payload.requireTaskPivot),
                    responseChoice: payload.responseChoice ?? null,
                    triggeredAt: payload.triggeredAt,
                    respondedAt: payload.respondedAt ?? null
                },
                "permanent_invalid",
                `HTTP ${response.status}`
            );
            return { synced: false, configured: true, quarantined: true };
        }
        if (cls !== "ok") {
            throw new Error(`HTTP ${response.status}`);
        }

        return { synced: true, configured: true };
    } catch (error) {
        console.warn("[Background][Reflection] Offline or unreachable; queueing reflection telemetry:", error);
        await enqueuePendingAction({
            actionId: `reflection:${syncConfig.userId}:${payload.reflectionId}:${phase}`,
            type: "REFLECTION_EVENT",
            userId: syncConfig.userId,
            reflectionId: payload.reflectionId,
            shapingWeek: payload.shapingWeek,
            targetFeed: payload.targetFeed || "TARGET_FEED",
            continuousDurationMs: payload.continuousDurationMs || 0,
            requireTaskPivot: Boolean(payload.requireTaskPivot),
            responseChoice: payload.responseChoice ?? null,
            triggeredAt: payload.triggeredAt,
            respondedAt: payload.respondedAt ?? null
        });
        return { synced: false, configured: true, queued: true };
    }
}

async function syncTelemetrySessionToBackendOrQueue(payload) {
    const syncConfig = await loadSyncConfig();
    if (!syncConfig || typeof fetch !== "function" || !payload) {
        return { synced: false, configured: false };
    }

    const kind =
        (Number(payload.t2EducationalMin) || 0) > 0
            ? "t2"
            : (Number(payload.t3WorkspaceMin) || 0) > 0
                ? "t3"
                : "t1";
    const clientSessionId =
        payload.clientSessionId ||
        `telemetry:${syncConfig.userId}:${kind}:${payload.startTimestamp}:${payload.endTimestamp || ""}`;

    try {
        const response = await fetchWithTimeout(`${syncConfig.backendUrl}/api/telemetry/sessions`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${syncConfig.authToken}`
            },
            body: JSON.stringify({
                clientSessionId,
                startTimestamp: payload.startTimestamp,
                endTimestamp: payload.endTimestamp || null,
                t1DistractionMin: Number(payload.t1DistractionMin) || 0,
                t2EducationalMin: Number(payload.t2EducationalMin) || 0,
                t3WorkspaceMin: Number(payload.t3WorkspaceMin) || 0,
                wlrFlag: Boolean(payload.wlrFlag)
            })
        });

        const cls = classifyHttpStatus(response.status);
        if (cls === "permanent_invalid") {
            await quarantineAction(
                {
                    actionId: clientSessionId,
                    clientSessionId,
                    type: "TELEMETRY_SESSION",
                    userId: syncConfig.userId,
                    startTimestamp: payload.startTimestamp,
                    endTimestamp: payload.endTimestamp || null,
                    t1DistractionMin: Number(payload.t1DistractionMin) || 0,
                    t2EducationalMin: Number(payload.t2EducationalMin) || 0,
                    t3WorkspaceMin: Number(payload.t3WorkspaceMin) || 0,
                    wlrFlag: Boolean(payload.wlrFlag)
                },
                "permanent_invalid",
                `HTTP ${response.status}`
            );
            return { synced: false, configured: true, quarantined: true };
        }
        if (cls !== "ok") {
            throw new Error(`HTTP ${response.status}`);
        }

        return { synced: true, configured: true };
    } catch (error) {
        console.warn("[Background][Telemetry] Offline or unreachable; queueing telemetry session:", error);
        await enqueuePendingAction({
            actionId: clientSessionId,
            clientSessionId,
            type: "TELEMETRY_SESSION",
            userId: syncConfig.userId,
            startTimestamp: payload.startTimestamp,
            endTimestamp: payload.endTimestamp || null,
            t1DistractionMin: Number(payload.t1DistractionMin) || 0,
            t2EducationalMin: Number(payload.t2EducationalMin) || 0,
            t3WorkspaceMin: Number(payload.t3WorkspaceMin) || 0,
            wlrFlag: Boolean(payload.wlrFlag)
        });
        return { synced: false, configured: true, queued: true };
    }
}

// While time is being counted, send T1 in chunks of a minute or more. As soon as counting pauses,
// send what was measured, so one record never stretches across a period that was not counted.
function drainMeasuredT1(state, now) {
    return drainPendingT1Telemetry(state, {
        minDurationMs: canMeasureFeedTime(state) ? 60_000 : 1000,
        now
    });
}

async function handleFeedAttention(message, tabId) {
    const now = Date.now();
    const result = recordFeedAttention(await loadSessionState(), {
        tabId,
        focused: message.focused,
        overlayOpen: message.overlayOpen,
        now
    });
    if (!result.registered) {
        return { registered: false };
    }

    const drainedT1 = drainMeasuredT1(result.state, now);
    await saveSessionState(drainedT1.state);
    if (drainedT1.sessionPayload) {
        await syncTelemetrySessionToBackendOrQueue(drainedT1.sessionPayload);
    }
    return { registered: true };
}

async function handleFeedHeartbeat(message, tabId) {
    const now = Date.now();
    const [state, enforcement, syncConfig] = await Promise.all([
        loadSessionState(),
        getCurrentScheduleEnforcement(now),
        loadSyncConfig()
    ]);

    const progression = getActiveProgression(syncConfig);

    // During an active Allocated hard-block, pause continuous streak and T1 tracking.
    if (enforcement.hardBlock) {
        if (state?.telemetry?.lastT1TickAt || state?.reflectionStreak?.lastTickAt) {
            const pausedState = {
                ...state,
                reflectionStreak: state.reflectionStreak
                    ? { ...state.reflectionStreak, lastTickAt: null }
                    : createEmptyReflectionStreak(),
                telemetry: state.telemetry
                    ? { ...state.telemetry, lastT1TickAt: null }
                    : createEmptyTelemetryState()
            };
            await saveSessionState(pausedState);
        }
        return {
            registered: Boolean(state.activeTabs?.[String(tabId)]),
            enforcementMode: enforcement.mode,
            hardBlock: true,
            scheduleState: enforcement.scheduleState,
            commitment: enforcement.commitment,
            timezone: enforcement.timezone,
            continuousMs: state.reflectionStreak?.continuousMs || 0,
            shapingWeek: progression.week,
            progression,
            reflectionDecision: null
        };
    }

    const result = recordFeedHeartbeat(state, {
        tabId,
        feedType: message.feedType,
        now,
        reflectionConfig: progression.reflection,
        newReflectionId: crypto.randomUUID(),
        focused: message.focused,
        overlayOpen: message.overlayOpen
    });

    const drainedT1 = drainMeasuredT1(result.state, now);
    await saveSessionState(drainedT1.state);

    if (drainedT1.sessionPayload) {
        await syncTelemetrySessionToBackendOrQueue(drainedT1.sessionPayload);
    }

    let reflectionDecision = null;
    if (result.reflectionDecision?.showReflection) {
        reflectionDecision = {
            ...result.reflectionDecision,
            shapingWeek: progression.week
        };

        if (!result.reflectionDecision.resumed) {
            await syncReflectionToBackendOrQueue({
                reflectionId: reflectionDecision.reflectionId,
                shapingWeek: progression.week,
                targetFeed: message.feedType || reflectionDecision.feedType || "TARGET_FEED",
                continuousDurationMs: reflectionDecision.continuousMs,
                requireTaskPivot: reflectionDecision.requireTaskPivot,
                responseChoice: null,
                triggeredAt: new Date(reflectionDecision.triggeredAt || now).toISOString(),
                respondedAt: null
            });
        }
    }

    return {
        registered: result.registered,
        enforcementMode: enforcement.mode,
        hardBlock: false,
        scheduleState: enforcement.scheduleState,
        commitment: enforcement.commitment,
        timezone: enforcement.timezone,
        continuousMs: result.continuousMs,
        shapingWeek: progression.week,
        progression,
        reflectionDecision
    };
}

async function syncWorkspaceLaunchToBackendOrQueue(payload) {
    const syncConfig = await loadSyncConfig();
    if (!syncConfig || typeof fetch !== "function") {
        return { synced: false, configured: false };
    }

    const isBackendUuid = typeof payload.taskId === "string" && UUID_PATTERN.test(payload.taskId);

    try {
        const response = await fetchWithTimeout(`${syncConfig.backendUrl}/api/telemetry/workspace-launches`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${syncConfig.authToken}`
            },
            body: JSON.stringify({
                launchId: payload.launchId,
                taskId: isBackendUuid ? payload.taskId : null,
                sessionId: payload.sessionId ?? null,
                shapingWeek: payload.shapingWeek || syncConfig.shapingWeek || 1,
                targetFeed: payload.targetFeed ?? null,
                workspaceUri: payload.workspaceUri || DEFAULT_WORKSPACE_URI,
                launchSource: payload.launchSource || "post_task_overlay",
                launchOutcome: payload.launchOutcome,
                failureReason: payload.failureReason ?? null,
                initiatedAt: payload.initiatedAt,
                resolvedAt: payload.resolvedAt ?? null,
                returnedAt: payload.returnedAt ?? null
            })
        });
        const cls = classifyHttpStatus(response.status);
        if (cls === "permanent_invalid") {
            await quarantineAction(
                {
                    actionId: `wslaunch:${syncConfig.userId}:${payload.launchId}:${payload.launchOutcome}`,
                    type: "WORKSPACE_LAUNCH_EVENT",
                    userId: syncConfig.userId,
                    launchId: payload.launchId,
                    taskId: isBackendUuid ? payload.taskId : null,
                    sessionId: payload.sessionId ?? null,
                    shapingWeek: payload.shapingWeek || syncConfig.shapingWeek || 1,
                    targetFeed: payload.targetFeed ?? null,
                    workspaceUri: payload.workspaceUri || DEFAULT_WORKSPACE_URI,
                    launchSource: payload.launchSource || "post_task_overlay",
                    launchOutcome: payload.launchOutcome,
                    failureReason: payload.failureReason ?? null,
                    initiatedAt: payload.initiatedAt,
                    resolvedAt: payload.resolvedAt ?? null,
                    returnedAt: payload.returnedAt ?? null
                },
                "permanent_invalid",
                `HTTP ${response.status}`
            );
            return { synced: false, configured: true, quarantined: true };
        }
        if (cls !== "ok") {
            throw new Error(`HTTP ${response.status}`);
        }
        return { synced: true, configured: true };
    } catch (error) {
        console.warn("[Background][Workspace] Offline or unreachable; queueing launch telemetry:", error);
        await enqueuePendingAction({
            actionId: `wslaunch:${syncConfig.userId}:${payload.launchId}:${payload.launchOutcome}`,
            type: "WORKSPACE_LAUNCH_EVENT",
            userId: syncConfig.userId,
            launchId: payload.launchId,
            taskId: isBackendUuid ? payload.taskId : null,
            sessionId: payload.sessionId ?? null,
            shapingWeek: payload.shapingWeek || syncConfig.shapingWeek || 1,
            targetFeed: payload.targetFeed ?? null,
            workspaceUri: payload.workspaceUri || DEFAULT_WORKSPACE_URI,
            launchSource: payload.launchSource || "post_task_overlay",
            launchOutcome: payload.launchOutcome,
            failureReason: payload.failureReason ?? null,
            initiatedAt: payload.initiatedAt,
            resolvedAt: payload.resolvedAt ?? null,
            returnedAt: payload.returnedAt ?? null
        });
        return { synced: false, configured: true, queued: true };
    }
}

async function handleWorkspaceLaunchEvent(message) {
    const syncConfig = await loadSyncConfig();
    const state = await loadSessionState();
    const progression = getActiveProgression(syncConfig);
    const now = Date.now();
    const nowIso = new Date(now).toISOString();

    const taskWorkspaceUri =
        state?.session?.intervention?.postTaskData?.targetWorkspaceUri ||
        state?.session?.intervention?.task?.target_workspace_uri ||
        null;

    const destination =
        typeof message.workspaceUri === "string" && message.workspaceUri.trim()
            ? buildWorkspaceUri(message.workspaceUri)
            : resolveConfiguredWorkspaceUri({
                  userWorkspaceUri: syncConfig?.preferredWorkspaceUri,
                  taskWorkspaceUri
              });

    const outcome = Object.values(WORKSPACE_LAUNCH_OUTCOME).includes(message.launchOutcome)
        ? message.launchOutcome
        : WORKSPACE_LAUNCH_OUTCOME.INITIATED;

    const launchId = String(message.launchId || crypto.randomUUID());
    const shapingWeek = Number(message.shapingWeek) || progression.week;
    const targetFeed = message.targetFeed || state?.session?.lastFeedType || "TARGET_FEED";

    const syncOutcome = await syncWorkspaceLaunchToBackendOrQueue({
        launchId,
        taskId: message.taskId || state?.session?.intervention?.taskId || null,
        sessionId: message.sessionId || state?.session?.sessionId || null,
        shapingWeek,
        targetFeed,
        workspaceUri: destination.valid ? destination.uri : String(message.workspaceUri || "invalid://"),
        launchSource: message.launchSource || "post_task_overlay",
        launchOutcome: destination.valid ? outcome : WORKSPACE_LAUNCH_OUTCOME.FAILED,
        failureReason: destination.valid ? message.failureReason || null : "invalid_workspace_uri",
        initiatedAt: message.initiatedAt || nowIso,
        resolvedAt:
            outcome === WORKSPACE_LAUNCH_OUTCOME.INITIATED
                ? null
                : message.resolvedAt || nowIso,
        returnedAt:
            outcome === WORKSPACE_LAUNCH_OUTCOME.RETURNED_TO_BROWSER
                ? message.returnedAt || nowIso
                : null
    });

    return {
        ok: true,
        launchId,
        validUri: destination.valid,
        workspaceUri: destination.uri,
        error: destination.error,
        launchOutcome: destination.valid ? outcome : WORKSPACE_LAUNCH_OUTCOME.FAILED,
        syncedToBackend: Boolean(syncOutcome?.synced),
        pendingSync: Boolean(syncOutcome?.queued)
    };
}

async function handleReflectionResponse(message, senderTabId) {
    const now = Date.now();
    const [state, syncConfig] = await Promise.all([
        loadSessionState(),
        loadSyncConfig()
    ]);
    const progression = getActiveProgression(syncConfig);

    const resolved = resolveReflectionPrompt(state, {
        reflectionId: message.reflectionId,
        choice: message.choice,
        now
    });

    if (!resolved.accepted) {
        return {
            ok: false,
            code: resolved.error || "REFLECTION_NOT_ACTIVE",
            error:
                resolved.error === "WEEK4_TASK_PIVOT_REQUIRED"
                    ? "Week 4 requires pivoting to a productive micro-task."
                    : "Reflection prompt is no longer active."
        };
    }

    let nextState = resolved.state;
    let pivotResponse = null;

    if (message.choice === REFLECTION_CHOICE.TASK_PIVOT) {
        const selected = await selectCandidateTaskForNewSession();
        const feedType = message.feedType || resolved.prompt.feedType || "YOUTUBE_SHORTS";
        const attached = attachPivotIntervention(nextState, {
            task: selected.task,
            feedType,
            now,
            newSessionId: crypto.randomUUID()
        });
        nextState = attached.state;

        if (selected.fromVault && attached.task?.task_id) {
            try {
                await markTaskStatus(attached.task.task_id, TASK_CACHE_STATUS.CONSUMED, now);
            } catch (error) {
                console.error("[Background][TaskVault] Failed to mark pivot task consumed:", error);
            }
        }

        pivotResponse = {
            showTaskOverlay: true,
            sessionId: attached.sessionId,
            task: sanitizeTaskForContentScript(attached.task)
        };
    }

    await saveSessionState(nextState);
    await appendEvents(resolved.events);

    const telOutcome = await syncReflectionToBackendOrQueue({
        reflectionId: resolved.prompt.reflectionId,
        shapingWeek: progression.week,
        targetFeed: message.feedType || resolved.prompt.feedType || "TARGET_FEED",
        continuousDurationMs: resolved.prompt.continuousMs,
        requireTaskPivot: resolved.prompt.requireTaskPivot,
        responseChoice: message.choice,
        triggeredAt: new Date(resolved.prompt.triggeredAt || now).toISOString(),
        respondedAt: new Date(now).toISOString()
    });

    for (const tabId of Object.keys(nextState.activeTabs || {})) {
        if (tabId === String(senderTabId)) {
            continue;
        }
        chrome.tabs.sendMessage(Number(tabId), {
            type: "REFLECTION_RESOLVED",
            reflectionId: resolved.prompt.reflectionId
        }).catch(() => {});
    }

    return {
        ok: true,
        choice: message.choice,
        shapingWeek: progression.week,
        progression,
        syncedToBackend: Boolean(telOutcome?.synced),
        pendingSync: Boolean(telOutcome?.queued),
        ...(pivotResponse || { showTaskOverlay: false })
    };
}

async function handleFeedExited(tabId) {
    const now = Date.now();
    const state = await loadSessionState();
    const result = recordFeedExit(state, { tabId, now });

    // Closing or leaving a tab that was never on a feed needs no storage write.
    if (result.wasRegistered) {
        const allTabsLeft = Object.keys(result.state.activeTabs || {}).length === 0;
        const drainedT1 = allTabsLeft
            ? drainPendingT1Telemetry(result.state, { minDurationMs: 1000, now })
            : { state: result.state, sessionPayload: null };

        await saveSessionState(drainedT1.state);
        if (drainedT1.sessionPayload) {
            await syncTelemetrySessionToBackendOrQueue(drainedT1.sessionPayload);
        }
    }

    return { ok: true };
}

async function finalizeCompletedTaskLocally({
    state,
    sessionId,
    taskId,
    senderTabId,
    now,
    requirePostTaskChoice = false,
    shapingWeek = 1,
    postTaskData = null
}) {
    const result = resolveIntervention(state, {
        sessionId,
        taskId,
        outcome: INTERVENTION_STATUS.COMPLETED,
        now,
        requirePostTaskChoice,
        shapingWeek,
        postTaskData
    });

    if (result.accepted) {
        await saveSessionState(result.state);
        await appendEvents(result.events);
        await syncResolvedTaskStatus(taskId, INTERVENTION_STATUS.COMPLETED, now);

        const completedEvent = result.events[0];
        const practiceMs = Number(completedEvent?.practiceDurationMs) || 0;
        if (practiceMs >= 1000 && Number.isFinite(completedEvent?.presentedAt)) {
            const t2EducationalMin = Number((practiceMs / 60_000).toFixed(2));
            if (t2EducationalMin > 0) {
                await syncTelemetrySessionToBackendOrQueue({
                    clientSessionId: `t2:${taskId}:${completedEvent.presentedAt}:${now}`,
                    startTimestamp: new Date(completedEvent.presentedAt).toISOString(),
                    endTimestamp: new Date(now).toISOString(),
                    t1DistractionMin: 0,
                    t2EducationalMin,
                    t3WorkspaceMin: 0,
                    wlrFlag: false
                });
            }
        }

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

// Submissions still waiting for the backend, so one answer is never sent twice at once.
const pendingSubmissions = new Map();

function submitTaskAnswer(message, senderTabId) {
    const taskId = String(message.taskId);
    const answer = String(message.submittedAnswer ?? "").trim();
    const running = pendingSubmissions.get(taskId);
    if (running) {
        return running.answer === answer
            ? running.promise
            : Promise.resolve({
                  ok: true,
                  outcome: "uncertain",
                  isCorrect: false,
                  feedback: "Still checking your previous answer. Please wait a moment."
              });
    }
    const promise = handleSubmitTaskAnswer(message, senderTabId).finally(() =>
        pendingSubmissions.delete(taskId)
    );
    pendingSubmissions.set(taskId, { answer, promise });
    return promise;
}

// Only local reads and writes hold the session lock; the backend request runs outside it.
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

    const prepared = await withSessionLock(async () => {
        // Never allow submitting a micro-task answer to bypass an active Allocated hard-block.
        const enforcement = await getCurrentScheduleEnforcement(now);
        if (enforcement.hardBlock) {
            return {
                reply: {
                    ok: false,
                    outcome: "hard_blocked",
                    isCorrect: false,
                    hardBlock: true,
                    commitment: enforcement.commitment,
                    feedback: "This period is reserved for your scheduled commitment."
                }
            };
        }

        const state = await loadSessionState();
        if (!(typeof taskId === "string" && UUID_PATTERN.test(taskId))) {
            return { reply: await evaluateLocalTaskAnswer({ state, sessionId, taskId, submittedAnswer, senderTabId, now }) };
        }

        const syncConfig = await loadSyncConfig();
        if (!syncConfig || typeof fetch !== "function") {
            return {
                reply: {
                    ok: true,
                    outcome: "uncertain",
                    isCorrect: false,
                    feedback:
                        "Connect ScrollShift in your dashboard to verify this exercise, or dismiss to continue."
                }
            };
        }

        // Kept until the backend answers, so a timeout (or a stopped worker) after the server has
        // already accepted the answer can still be recognised as this submission on retry.
        const stored = await chrome.storage.local.get(UNCONFIRMED_SUBMISSION_KEY);
        const saved = stored[UNCONFIRMED_SUBMISSION_KEY];
        const unconfirmed =
            saved?.userId === syncConfig.userId && saved.taskId === taskId && saved.sessionId === sessionId
                ? saved
                : null;
        if (!unconfirmed) {
            await chrome.storage.local.set({
                [UNCONFIRMED_SUBMISSION_KEY]: { userId: syncConfig.userId, taskId, sessionId, submittedAt: now }
            });
        }

        // Latency from when the intervention was presented in this session.
        const presentedAt = state?.session?.intervention?.presentedAt;
        return {
            syncConfig,
            unconfirmed,
            feedType: message.feedType || state?.session?.feedType || "TARGET_FEED",
            responseLatencyMs: Number.isFinite(presentedAt) ? Math.max(0, now - presentedAt) : null
        };
    });

    if (prepared.reply) {
        return prepared.reply;
    }

    let response;
    let data;
    try {
        ({ response, data } = await fetchJsonWithTimeout(
            `${prepared.syncConfig.backendUrl}/api/tasks/${encodeURIComponent(taskId)}/evaluate`,
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "Authorization": `Bearer ${prepared.syncConfig.authToken}`
                },
                body: JSON.stringify({
                    submittedAnswer,
                    source: "extension",
                    targetUrl: prepared.feedType,
                    responseLatencyMs: prepared.responseLatencyMs
                })
            },
            EVALUATE_FETCH_TIMEOUT_MS
        ));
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

    return withSessionLock(() =>
        applyEvaluation({ prepared, response, data: data || {}, taskId, sessionId, senderTabId, now })
    );
}

async function applyEvaluation({ prepared, response, data, taskId, sessionId, senderTabId, now }) {
    // Reload: the session and account may have changed while the request was in flight.
    const [syncConfig, state] = await Promise.all([loadSyncConfig(), loadSessionState()]);
    if (!syncConfig || syncConfig.userId !== prepared.syncConfig.userId) {
        return {
            ok: true,
            outcome: "uncertain",
            isCorrect: false,
            feedback: "Your ScrollShift account changed while this answer was being checked."
        };
    }

    if (response.ok || response.status === 409 || response.status === 404) {
        await chrome.storage.local.set({ [UNCONFIRMED_SUBMISSION_KEY]: null });
    }

    let completion = response.ok && data.isCorrect === true ? data : null;
    let completedAt = now;

    if (response.status === 409) {
        const code = data.error?.code;
        if (code === "TASK_ALREADY_COMPLETED" && prepared.unconfirmed) {
            // An earlier attempt reached the server but its reply never arrived: finish it now.
            completion = { feedback: "Your earlier answer was accepted. Micro-task completed." };
            completedAt = prepared.unconfirmed.submittedAt;
        } else {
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
                feedback: data.error?.message || "This exercise has already been resolved."
            };
        }
    }

    if (!response.ok && !completion) {
        return {
            ok: true,
            outcome: "uncertain",
            isCorrect: false,
            feedback: "We couldn't verify your answer right now. Please try again in a moment."
        };
    }

    if (completion) {
        const progression = resolveProgressionProfile({
            shapingWeek: completion.shapingWeek ?? syncConfig.shapingWeek,
            backendProfile: completion.shapingWeekProfile || syncConfig.shapingWeekProfile
        });
        const shapingWeek = progression.week;
        await saveSyncConfig({
            backendUrl: syncConfig.backendUrl,
            userId: syncConfig.userId,
            shapingWeek,
            shapingWeekProfile: progression
        });
        const targetWorkspaceUri = completion.targetWorkspaceUri || "vscode://";
        const requirePostTaskChoice = Boolean(
            progression.postTaskRouting?.persistChoiceAcrossReload
        );
        await finalizeCompletedTaskLocally({
            state,
            sessionId,
            taskId,
            senderTabId,
            now: completedAt,
            requirePostTaskChoice,
            shapingWeek,
            postTaskData: {
                feedback: completion.feedback || "Correct! Micro-task completed.",
                explanation: completion.explanation ?? null,
                reflectionPrompt: completion.reflectionPrompt ?? null,
                targetWorkspaceUri,
                progression
            }
        });
        notifyOpenDashboardTabs({
            type: "EXTENSION_TASK_RESOLVED_IN_BROWSER",
            taskId,
            status: "completed"
        });
        // Proactively pull replenished tasks from PostgreSQL in the background.
        prefetchTasksFromBackend().catch(() => {});
        return {
            ok: true,
            outcome: "correct",
            isCorrect: true,
            shapingWeek,
            progression,
            workspaceTransitionMode:
                completion.workspaceTransitionMode || progression.workspaceTransitionMode,
            targetWorkspaceUri,
            attemptCount: completion.attemptCount ?? null,
            feedback: completion.feedback || "Correct! Micro-task completed.",
            explanation: completion.explanation ?? null,
            reflectionPrompt: completion.reflectionPrompt ?? null
        };
    }

    return {
        ok: true,
        outcome: data.outcome || "incorrect",
        isCorrect: false,
        attemptCount: data.attemptCount ?? null,
        feedback: data.feedback || "Not quite — try again or dismiss to continue.",
        explanation: null,
        reflectionPrompt: null
    };
}

async function evaluateLocalTaskAnswer({ state, sessionId, taskId, submittedAnswer, senderTabId, now }) {
    // Offline bundled seed task (standalone unconfigured fallback only): deterministic exact option check.
    let localTask = null;
    try {
        await initTaskVault();
        localTask = await getTask(taskId);
    } catch {
        localTask = null;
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
    const outcome =
        message.type === "TASK_COMPLETED"
            ? INTERVENTION_STATUS.COMPLETED
            : message.type === "TASK_BYPASSED"
                ? INTERVENTION_STATUS.BYPASSED
                : INTERVENTION_STATUS.DISMISSED;
    const now = Date.now();

    // Prevent normal Week 1-3 dismissal/bypass/completion while an allocated commitment hard-block is active.
    const enforcement = await getCurrentScheduleEnforcement(now);
    if (enforcement.hardBlock) {
        return { accepted: false, hardBlocked: true };
    }

    const syncConfig = await loadSyncConfig();
    const state = await loadSessionState();
    const result = resolveIntervention(state, {
        sessionId: message.sessionId,
        taskId: message.taskId,
        outcome,
        now,
        shapingWeek: syncConfig?.shapingWeek || 1
    });

    if (result.accepted) {
        await saveSessionState(result.state);
        await appendEvents(result.events);
        await syncResolvedTaskStatus(message.taskId, outcome, now);

        const resolvedEvent = result.events[0] || {};
        const syncOutcome = await syncTaskOutcomeToBackend({
            taskId: message.taskId,
            outcome,
            feedType: resolvedEvent.feedType,
            responseLatencyMs: resolvedEvent.responseLatencyMs,
            shapingWeek: syncConfig?.shapingWeek || 1,
            timestamp: now
        });

        if (syncOutcome?.synced && outcome !== INTERVENTION_STATUS.BYPASSED) {
            notifyOpenDashboardTabs({
                type: "EXTENSION_TASK_RESOLVED_IN_BROWSER",
                taskId: message.taskId,
                status: outcome
            });
            // Proactively pull replenished tasks from PostgreSQL.
            prefetchTasksFromBackend().catch(() => {});
        }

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

        return {
            accepted: true,
            outcome,
            syncedToBackend: Boolean(syncOutcome?.synced),
            pendingSync: Boolean(syncOutcome?.queued)
        };
    }

    return { accepted: false };
}

async function handlePostTaskAction(message, senderTabId) {
    const action = message.action;
    const validAction =
        action === "open_vscode" ||
        action === "continue_browsing" ||
        action === "workspace_handoff";

    if (!validAction) {
        return { ok: false, error: "Invalid post-task action." };
    }

    const syncConfig = await loadSyncConfig();
    const state = await loadSessionState();
    const progression = resolveProgressionProfile({
        shapingWeek: state?.session?.intervention?.shapingWeek ?? syncConfig?.shapingWeek ?? 1,
        backendProfile:
            state?.session?.intervention?.postTaskData?.progression ||
            syncConfig?.shapingWeekProfile ||
            null
    });
    const currentWeek = progression.week;
    const justificationText =
        typeof message.justificationText === "string"
            ? message.justificationText.trim()
            : "";

    if (
        progression.postTaskRouting?.requireWrittenJustification &&
        action === "continue_browsing" &&
        justificationText.length === 0
    ) {
        return {
            ok: false,
            code: "JUSTIFICATION_REQUIRED",
            error: "Please enter a brief written justification before continuing to browse."
        };
    }

    const now = Date.now();
    const taskId = message.taskId || state?.session?.intervention?.taskId || null;
    const sessionId = message.sessionId || state?.session?.sessionId || null;

    const resolved = resolvePostTaskChoice(state, {
        sessionId,
        taskId,
        action,
        justificationText: justificationText || null,
        now
    });

    if (resolved.accepted) {
        await saveSessionState(resolved.state);
        await appendEvents(resolved.events);
    }

    const rawWorkspaceUri =
        syncConfig?.preferredWorkspaceUri ||
        state?.session?.intervention?.postTaskData?.targetWorkspaceUri ||
        state?.session?.intervention?.task?.target_workspace_uri ||
        DEFAULT_WORKSPACE_URI;
    const resolvedDestination = resolveConfiguredWorkspaceUri({
        userWorkspaceUri: syncConfig?.preferredWorkspaceUri,
        taskWorkspaceUri: rawWorkspaceUri
    });
    const workspaceUri = resolvedDestination.valid ? resolvedDestination.uri : rawWorkspaceUri;

    const isBackendUuid = typeof taskId === "string" && UUID_PATTERN.test(taskId);
    let syncedToBackend = false;
    let queued = false;

    if (syncConfig && isBackendUuid && typeof fetch === "function") {
        try {
            const response = await fetchWithTimeout(
                `${syncConfig.backendUrl}/api/tasks/${encodeURIComponent(taskId)}/post-task`,
                {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        "Authorization": `Bearer ${syncConfig.authToken}`
                    },
                    body: JSON.stringify({
                        action,
                        justificationText: justificationText || null
                    })
                }
            );
            const cls = classifyHttpStatus(response.status);
            if (cls === "permanent_invalid" || response.status === 404) {
                await quarantineAction(
                    {
                        actionId: `post-task:${syncConfig.userId}:${taskId}:${action}`,
                        type: "POST_TASK_ACTION",
                        userId: syncConfig.userId,
                        taskId,
                        action,
                        justificationText: justificationText || null,
                        timestamp: now
                    },
                    "permanent_invalid",
                    `Post-task HTTP ${response.status}`,
                    now
                );
                syncedToBackend = false;
            } else if (cls !== "ok") {
                throw new Error(`Post-task HTTP ${response.status}`);
            } else {
                syncedToBackend = true;
            }
        } catch (error) {
            console.warn("[Background][PostTask] Offline or unreachable; queueing action:", error);
            await enqueuePendingAction({
                actionId: `post-task:${syncConfig.userId}:${taskId}:${action}`,
                type: "POST_TASK_ACTION",
                userId: syncConfig.userId,
                taskId,
                action,
                justificationText: justificationText || null,
                timestamp: now
            });
            queued = true;
        }
    }

    for (const tabId of Object.keys(state.activeTabs || {})) {
        if (tabId === String(senderTabId)) {
            continue;
        }
        chrome.tabs.sendMessage(Number(tabId), {
            type: "INTERVENTION_RESOLVED",
            sessionId
        }).catch(() => {});
    }

    return {
        ok: true,
        action,
        shapingWeek: currentWeek,
        workspaceUri,
        syncedToBackend,
        pendingSync: queued
    };
}

// extension-config.js supplies the origins. Without it, trust nothing.
const EXT_CONFIG = (typeof globalThis !== "undefined" && globalThis.SCROLLSHIFT_EXT_CONFIG) || {
    ALLOWED_DASHBOARD_ORIGINS: [],
    DASHBOARD_TAB_PATTERNS: [],
    ALLOWED_API_ORIGINS: [],
    REQUIRE_HTTPS_API: true
};

const ALLOWED_DASHBOARD_ORIGINS = new Set(EXT_CONFIG.ALLOWED_DASHBOARD_ORIGINS || []);
const ALLOWED_API_ORIGINS = new Set(EXT_CONFIG.ALLOWED_API_ORIGINS || []);

function isTrustedDashboardSender(sender) {
    const rawUrl = sender?.url || sender?.tab?.url || "";
    try {
        return ALLOWED_DASHBOARD_ORIGINS.has(new URL(rawUrl).origin);
    } catch {
        return false;
    }
}

function isLocalMachineHost(hostname) {
    const host = String(hostname || "").toLowerCase().replace(/\.+$/, "");
    return (
        host === "localhost" ||
        host.endsWith(".localhost") ||
        host === "0.0.0.0" ||
        /^127(\.\d{1,3}){3}$/.test(host) ||
        host === "::1" ||
        host === "[::1]" ||
        host === "[::]" ||
        /^\[::ffff:(7f[0-9a-f]{2}:[0-9a-f]{1,4}|0:0)\]$/.test(host)
    );
}

function validateBackendSyncUrl(rawUrl) {
    const trimmed = String(rawUrl || "").trim();
    if (!trimmed) {
        return { ok: false, error: "Backend URL is required" };
    }
    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch {
        return { ok: false, error: "Backend URL must be a valid URL" };
    }
    if (EXT_CONFIG.REQUIRE_HTTPS_API && parsed.protocol !== "https:") {
        return { ok: false, error: "Backend URL must use HTTPS in production" };
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        return { ok: false, error: "Unsupported backend URL protocol" };
    }
    const lowerHost = String(parsed.hostname || "").toLowerCase();
    const isLoopback = lowerHost === "localhost" || lowerHost === "127.0.0.1" || lowerHost === "[::1]";
    if (EXT_CONFIG.REQUIRE_HTTPS_API && isLocalMachineHost(lowerHost)) {
        return { ok: false, error: "Backend URL cannot point to localhost in production" };
    }
    if (!EXT_CONFIG.REQUIRE_HTTPS_API && isLoopback) {
        return { ok: true, backendUrl: parsed.origin };
    }
    if (!ALLOWED_API_ORIGINS.has(parsed.origin)) {
        return { ok: false, error: `Untrusted backend API origin: ${parsed.origin}` };
    }
    return { ok: true, backendUrl: parsed.origin };
}

function handleDashboardBridgeMessage(message, sendResponse) {
    if (message.type === "CONFIGURE_SYNC") {
        (async () => {
            const previousConfig = await loadSyncConfig();
            const incomingUserId = String(message.userId || "").trim();
            const incomingAuthToken = String(message.authToken || "").trim();
            const urlCheck = validateBackendSyncUrl(message.backendUrl);
            if (!urlCheck.ok) {
                sendResponse({
                    ok: false,
                    error: urlCheck.error
                });
                return;
            }
            if (!incomingUserId || !incomingAuthToken) {
                sendResponse({
                    ok: false,
                    error: "Authenticated userId and authToken are required to connect."
                });
                return;
            }
            const accountChanged =
                Boolean(previousConfig?.userId) &&
                Boolean(incomingUserId) &&
                previousConfig.userId !== incomingUserId;

            if (accountChanged) {
                await clearUserScopedExtensionState({
                    clearConfig: false,
                    preservePendingForUserId: previousConfig.userId
                });
            }

            const config = await saveSyncConfig({
                backendUrl: urlCheck.backendUrl,
                userId: incomingUserId,
                authToken: incomingAuthToken
            });

            setReconnectNeeded(false);

            // Restore any pending telemetry previously generated by this exact account.
            await restorePendingActionsForUser(incomingUserId);

            const [syncResult, scheduleResult] = await Promise.all([
                prefetchTasksFromBackend(),
                syncScheduleFromBackend()
            ]);

            const latestConfig = (await loadSyncConfig()) || config;
            const progression = getActiveProgression(latestConfig);
            const allTasks = await getAllTasks();
            const availableCount = allTasks.filter(
                (t) =>
                    t.source === TASK_SOURCE.BACKEND &&
                    t.user_id === latestConfig.userId &&
                    t.cache_status === TASK_CACHE_STATUS.AVAILABLE
            ).length;

            sendResponse({
                ok: true,
                connected: true,
                accountChanged,
                config: sanitizeSyncConfigForDashboard(latestConfig),
                shapingWeek: progression.week,
                progression,
                syncResult,
                scheduleResult,
                availableCount
            });
        })().catch((error) => sendResponse({ ok: false, error: String(error) }));
        return true;
    }

    if (message.type === "DISCONNECT_SYNC") {
        (async () => {
            const existingConfig = await loadSyncConfig();
            if (existingConfig?.userId) {
                // Attempt best-effort flush before revoking token, then preserve any remaining items.
                await flushPendingActions({ force: true }).catch(() => {});
            }
            if (existingConfig?.backendUrl && existingConfig?.authToken) {
                await fetchWithTimeout(`${existingConfig.backendUrl}/api/auth/logout`, {
                    method: "POST",
                    headers: {
                        "Authorization": `Bearer ${existingConfig.authToken}`
                    }
                }, 4000).catch(() => {});
            }
            await clearUserScopedExtensionState({
                clearConfig: true,
                preservePendingForUserId: existingConfig?.userId || null
            });
            setReconnectNeeded(false);
            await reconcileActiveFeedTabsWithSchedule();
            sendResponse({ ok: true, connected: false });
        })().catch((error) => sendResponse({ ok: false, error: String(error) }));
        return true;
    }

    if (message.type === "ACCOUNT_DELETED") {
        forgetDeletedAccount(String(message.userId || ""))
            .then(() => sendResponse({ ok: true, connected: false }))
            .catch((error) => sendResponse({ ok: false, error: String(error) }));
        return true;
    }

    if (message.type === "SYNC_TASKS_NOW") {
        Promise.all([prefetchTasksFromBackend(), syncScheduleFromBackend()])
            .then(async ([syncResult, scheduleResult]) => {
                const syncConfig = await loadSyncConfig();
                const allTasks = await getAllTasks();
                const availableCount = allTasks.filter(
                    (t) =>
                        t.source === TASK_SOURCE.BACKEND &&
                        (!syncConfig?.userId || t.user_id === syncConfig.userId) &&
                        t.cache_status === TASK_CACHE_STATUS.AVAILABLE
                ).length;
                sendResponse({
                    ok: true,
                    connected: Boolean(syncConfig),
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
            loadScheduleCache(),
            loadPendingActions()
        ])
            .then(async ([syncConfig, allTasks, existingScheduleCache, pendingActions]) => {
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
                    (t) =>
                        t.source === TASK_SOURCE.BACKEND &&
                        (!syncConfig?.userId || t.user_id === syncConfig.userId) &&
                        t.cache_status === TASK_CACHE_STATUS.AVAILABLE
                ).length;
                const progression = syncConfig ? getActiveProgression(syncConfig) : null;
                sendResponse({
                    ok: true,
                    connected: Boolean(syncConfig),
                    syncConfig: sanitizeSyncConfigForDashboard(syncConfig),
                    shapingWeek: progression?.week ?? null,
                    progression,
                    availableCount,
                    totalCached: allTasks.length,
                    scheduleSynced: Boolean(scheduleCache),
                    cachedScheduleBlocks: scheduleCache?.blocks?.length || 0,
                    pendingActionsCount: pendingActions.length
                });
            })
            .catch((error) => sendResponse({ ok: false, error: String(error) }));
        return true;
    }

    return false;
}

function respondWith(promise, type, sendResponse) {
    promise
        .then((response) => sendResponse(response))
        .catch((error) => {
            console.error("[Background][Session] Failed to handle", type, error);
            sendResponse({ error: String(error) });
        });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || typeof message.type !== "string") {
        return false;
    }

    if (
        (message.type === "CONFIGURE_SYNC" ||
            message.type === "DISCONNECT_SYNC" ||
            message.type === "ACCOUNT_DELETED" ||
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

    // Takes the session lock itself, only around its local steps.
    if (message.type === "SUBMIT_TASK_ANSWER") {
        respondWith(submitTaskAnswer(message, tabId), message.type, sendResponse);
        return true;
    }

    let work;

    switch (message.type) {
        case "FEED_ENTERED":
            work = () => handleFeedEntered(message, tabId);
            break;
        case "FEED_HEARTBEAT":
            work = () => handleFeedHeartbeat(message, tabId);
            break;
        case "FEED_ATTENTION":
            work = () => handleFeedAttention(message, tabId);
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
        case "TASK_COMPLETED":
        case "TASK_DISMISSED":
        case "TASK_BYPASSED":
            work = () => handleTaskOutcome(message, tabId);
            break;
        case "POST_TASK_ACTION":
            work = () => handlePostTaskAction(message, tabId);
            break;
        case "REFLECTION_RESPONSE":
            work = () => handleReflectionResponse(message, tabId);
            break;
        case "WORKSPACE_LAUNCH_EVENT":
            work = () => handleWorkspaceLaunchEvent(message);
            break;
        default:
            return false;
    }

    // A dismissal pressed while its answer is being checked is applied after the result, as before.
    const submission = /^TASK_(COMPLETED|DISMISSED|BYPASSED)$/.test(message.type)
        ? pendingSubmissions.get(String(message.taskId))
        : null;
    respondWith(
        submission
            ? submission.promise.catch(() => {}).then(() => withSessionLock(work))
            : withSessionLock(work),
        message.type,
        sendResponse
    );

    // Keep the message channel open for the async response.
    return true;
});

// A closed tab may not deliver its own exit message, so treat closing as an exit.
chrome.tabs.onRemoved.addListener((tabId) => {
    withSessionLock(() => handleFeedExited(tabId)).catch((error) => {
        console.error("[Background][Session] Failed to handle tab removal", error);
    });
});

// Periodic asynchronous task, schedule & pending-action sync via chrome.alarms.
// Runs flushPendingActions sequentially inside prefetchTasksFromBackend to prevent parallel double-flushes.
if (chrome.alarms) {
    chrome.runtime.onInstalled.addListener(() => {
        chrome.alarms.create(TASK_PREFETCH_ALARM, { periodInMinutes: 15 });
        Promise.all([prefetchTasksFromBackend(), syncScheduleFromBackend()]).catch(() => {});
    });

    if (chrome.runtime.onStartup) {
        chrome.runtime.onStartup.addListener(() => {
            maintainSession().catch(() => {})
                .then(() => Promise.all([prefetchTasksFromBackend(), syncScheduleFromBackend()]))
                .catch(() => {});
        });
    }

    chrome.alarms.onAlarm.addListener((alarm) => {
        if (alarm?.name === REPLENISHMENT_RETRY_ALARM) {
            prefetchTasksFromBackend(null, { fromRetry: true }).catch(() => {});
            return;
        }
        if (alarm?.name === TASK_PREFETCH_ALARM) {
            maintainSession().catch(() => {})
                .then(() => Promise.all([prefetchTasksFromBackend(), syncScheduleFromBackend()]))
                .catch((error) => {
                    console.warn("[Background][TaskVault] Periodic sync error:", error);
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
        if (!isTrustedDashboardSender(sender)) {
            sendResponse({ ok: false, error: "Untrusted dashboard origin." });
            return false;
        }

        return handleDashboardBridgeMessage(message, sendResponse);
    });
}
