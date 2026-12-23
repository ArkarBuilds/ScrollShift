
// [Session Mgmt] Load the pure session rules (SESSION_CONFIG, evaluateFeedEntry, ...).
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
const PENDING_ACTIONS_KEY = "pendingSyncActions";
const TASK_PREFETCH_ALARM = "scrollshift_task_prefetch";
const MAX_EVENT_LOG_ENTRIES = 500;
const BASE_RETRY_BACKOFF_MS = 5_000;
const MAX_RETRY_BACKOFF_MS = 5 * 60 * 1000;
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
// [Durable Sync Queue] Persistent idempotent pending actions across SW restarts
// ---------------------------------------------------------------------------

async function loadPendingActions() {
    const stored = await chrome.storage.local.get(PENDING_ACTIONS_KEY);
    return Array.isArray(stored[PENDING_ACTIONS_KEY]) ? stored[PENDING_ACTIONS_KEY] : [];
}

async function savePendingActions(actions) {
    await chrome.storage.local.set({ [PENDING_ACTIONS_KEY]: actions });
    return actions;
}

async function enqueuePendingAction(action) {
    const queue = await loadPendingActions();
    if (queue.some((item) => item.actionId === action.actionId)) {
        return queue;
    }
    queue.push({
        attempts: 0,
        nextRetryAt: 0,
        status: "pending_sync",
        ...action
    });
    return savePendingActions(queue);
}

async function flushPendingActions({ force = false } = {}) {
    const syncConfig = await loadSyncConfig();
    if (!syncConfig || typeof fetch !== "function") {
        return { flushed: 0, remaining: 0, status: "not_configured" };
    }

    const queue = await loadPendingActions();
    if (queue.length === 0) {
        return { flushed: 0, remaining: 0, status: "empty" };
    }

    const now = Date.now();
    const remaining = [];
    let flushed = 0;

    for (const item of queue) {
        // Drop actions belonging to a different account (strict user isolation).
        if (item.userId && item.userId !== syncConfig.userId) {
            continue;
        }

        if (!force && Number.isFinite(item.nextRetryAt) && now < item.nextRetryAt) {
            remaining.push(item);
            continue;
        }

        const headers = {
            "Content-Type": "application/json",
            "x-user-id": syncConfig.userId
        };

        try {
            if (item.type === "TASK_DISMISSED") {
                const isBackendUuid = typeof item.taskId === "string" && UUID_PATTERN.test(item.taskId);
                if (isBackendUuid) {
                    const statusRes = await fetch(
                        `${syncConfig.backendUrl}/api/tasks/${encodeURIComponent(item.taskId)}/status`,
                        {
                            method: "PATCH",
                            headers,
                            body: JSON.stringify({ status: "dismissed" })
                        }
                    );
                    if (!statusRes.ok && statusRes.status !== 404 && statusRes.status !== 409) {
                        throw new Error(`HTTP ${statusRes.status}`);
                    }
                }

                const telRes = await fetch(`${syncConfig.backendUrl}/api/telemetry/events`, {
                    method: "POST",
                    headers,
                    body: JSON.stringify({
                        taskId: isBackendUuid ? item.taskId : null,
                        targetUrl: item.feedType || "TARGET_FEED",
                        triggerTimestamp: new Date(item.timestamp || now).toISOString(),
                        interactionStatus: "dismissed",
                        responseLatencyMs: Number.isFinite(item.responseLatencyMs)
                            ? Math.max(0, Math.round(item.responseLatencyMs))
                            : null
                    })
                });
                if (!telRes.ok && telRes.status !== 400 && telRes.status !== 404) {
                    throw new Error(`Telemetry HTTP ${telRes.status}`);
                }

                flushed += 1;
            } else if (item.type === "TASK_BYPASSED") {
                const isBackendUuid = typeof item.taskId === "string" && UUID_PATTERN.test(item.taskId);
                const telRes = await fetch(`${syncConfig.backendUrl}/api/telemetry/events`, {
                    method: "POST",
                    headers,
                    body: JSON.stringify({
                        taskId: isBackendUuid ? item.taskId : null,
                        targetUrl: item.feedType || "TARGET_FEED",
                        triggerTimestamp: new Date(item.timestamp || now).toISOString(),
                        interactionStatus: "bypassed",
                        shapingWeek: item.shapingWeek || null,
                        responseLatencyMs: Number.isFinite(item.responseLatencyMs)
                            ? Math.max(0, Math.round(item.responseLatencyMs))
                            : null
                    })
                });
                if (!telRes.ok && telRes.status !== 400 && telRes.status !== 404) {
                    throw new Error(`Telemetry HTTP ${telRes.status}`);
                }
                flushed += 1;
            } else if (item.type === "POST_TASK_ACTION") {
                const isBackendUuid = typeof item.taskId === "string" && UUID_PATTERN.test(item.taskId);
                if (isBackendUuid) {
                    const postRes = await fetch(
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
                    if (!postRes.ok && postRes.status !== 400 && postRes.status !== 404) {
                        throw new Error(`Post-task HTTP ${postRes.status}`);
                    }
                }
                flushed += 1;
            } else if (item.type === "REFLECTION_EVENT") {
                const refRes = await fetch(`${syncConfig.backendUrl}/api/telemetry/reflections`, {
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
                if (!refRes.ok && refRes.status !== 400) {
                    throw new Error(`Reflection HTTP ${refRes.status}`);
                }
                flushed += 1;
            } else if (item.type === "WORKSPACE_LAUNCH_EVENT") {
                const isBackendUuid = typeof item.taskId === "string" && UUID_PATTERN.test(item.taskId);
                const wsRes = await fetch(`${syncConfig.backendUrl}/api/telemetry/workspace-launches`, {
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
                });
                if (!wsRes.ok && wsRes.status !== 400) {
                    throw new Error(`Workspace launch HTTP ${wsRes.status}`);
                }
                flushed += 1;
            } else if (item.type === "HARD_BLOCK_TELEMETRY") {
                const telRes = await fetch(`${syncConfig.backendUrl}/api/telemetry/events`, {
                    method: "POST",
                    headers,
                    body: JSON.stringify({
                        taskId: null,
                        targetUrl: item.feedType || "TARGET_FEED",
                        triggerTimestamp: new Date(item.timestamp || now).toISOString(),
                        interactionStatus: "hard_blocked",
                        responseLatencyMs: null
                    })
                });
                if (!telRes.ok && telRes.status !== 400) {
                    throw new Error(`Telemetry HTTP ${telRes.status}`);
                }
                flushed += 1;
            } else if (item.type === "TELEMETRY_SESSION") {
                const sesRes = await fetch(`${syncConfig.backendUrl}/api/telemetry/sessions`, {
                    method: "POST",
                    headers,
                    body: JSON.stringify({
                        startTimestamp: item.startTimestamp,
                        endTimestamp: item.endTimestamp || null,
                        t1DistractionMin: Number(item.t1DistractionMin) || 0,
                        t2EducationalMin: Number(item.t2EducationalMin) || 0,
                        t3WorkspaceMin: Number(item.t3WorkspaceMin) || 0,
                        wlrFlag: Boolean(item.wlrFlag)
                    })
                });
                if (!sesRes.ok && sesRes.status !== 400) {
                    throw new Error(`Telemetry session HTTP ${sesRes.status}`);
                }
                flushed += 1;
            }
        } catch (error) {
            const attempts = (Number(item.attempts) || 0) + 1;
            const backoffMs = Math.min(MAX_RETRY_BACKOFF_MS, BASE_RETRY_BACKOFF_MS * 3 ** (attempts - 1));
            remaining.push({
                ...item,
                attempts,
                nextRetryAt: now + backoffMs,
                lastError: String(error)
            });
        }
    }

    await savePendingActions(remaining);
    return { flushed, remaining: remaining.length, status: "processed" };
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
// [Sync Config & Schedule Cache] User identity, schedule sync & notifications
// ---------------------------------------------------------------------------

async function loadSyncConfig() {
    const stored = await chrome.storage.local.get(SYNC_CONFIG_KEY);
    const config = stored[SYNC_CONFIG_KEY];
    if (!config || !config.backendUrl || !config.userId) {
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

async function saveSyncConfig({
    backendUrl,
    userId,
    targetDomain,
    shapingWeek,
    shapingWeekProfile = null,
    preferredWorkspaceUri
}) {
    const existing = await loadSyncConfig();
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

async function clearUserScopedExtensionState({ clearConfig = false } = {}) {
    reportedHardBlockKeys.clear();
    const updates = {
        [SCHEDULE_CACHE_KEY]: null,
        [SESSION_STATE_KEY]: createEmptySessionState(),
        [PENDING_ACTIONS_KEY]: []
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
        chrome.tabs.query(
            { url: ["http://localhost:5173/*", "http://127.0.0.1:5173/*"] },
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
        const response = await fetch(`${syncConfig.backendUrl}/api/telemetry/events`, {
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
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }
        return { recorded: true, syncedToBackend: true, deduplicated: false };
    } catch (error) {
        console.warn("[Background][Schedule] Queuing hard_blocked telemetry for retry (offline safe):", error);
        await enqueuePendingAction({
            actionId: `hard_block:${syncConfig.userId}:${dedupeKey}`,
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
let replenishmentRetryTimer = null;
let replenishmentRetryCount = 0;
const MAX_REPLENISHMENT_SYNC_RETRIES = 2;
const REPLENISHMENT_SYNC_RETRY_MS = 3500;

function clearReplenishmentSyncRetry() {
    if (replenishmentRetryTimer !== null) {
        clearTimeout(replenishmentRetryTimer);
        replenishmentRetryTimer = null;
    }
    replenishmentRetryCount = 0;
}

function scheduleReplenishmentSyncRetry() {
    if (replenishmentRetryTimer !== null || replenishmentRetryCount >= MAX_REPLENISHMENT_SYNC_RETRIES) {
        return;
    }
    replenishmentRetryCount += 1;
    replenishmentRetryTimer = setTimeout(() => {
        replenishmentRetryTimer = null;
        prefetchTasksFromBackend(null, { fromRetry: true }).catch(() => {});
    }, REPLENISHMENT_SYNC_RETRY_MS);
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
        const response = await fetch(`${syncConfig.backendUrl}/api/tasks/sync`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "x-user-id": syncConfig.userId
            },
            body: JSON.stringify({ limit: 15 })
        });

        if (!response.ok) {
            console.warn("[Background][TaskVault] Backend sync failed with HTTP", response.status);
            return { status: "sync_failed", httpStatus: response.status, inserted: 0, updated: 0, skipped: 0 };
        }

        const data = await response.json();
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
            return {
                status: "synced",
                inserted: 0,
                updated: 0,
                skipped: 0,
                ...reconcileSummary
            };
        }

        if (data?.replenishmentInProgress) {
            scheduleReplenishmentSyncRetry();
        } else if (fromRetry || eligibleTasks.length > 0) {
            clearReplenishmentSyncRetry();
        }

        const summary = await upsertTasks(eligibleTasks, { source: TASK_SOURCE.BACKEND, now });
        console.log("[Background][TaskVault] Prefetched & reconciled tasks from backend:", {
            ...summary,
            ...reconcileSummary
        });
        return { status: "synced", ...summary, ...reconcileSummary };
    } catch (error) {
        console.warn("[Background][TaskVault] Offline or unreachable backend during prefetch:", error);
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
        "x-user-id": syncConfig.userId
    };

    const isBackendUuid = typeof taskId === "string" && UUID_PATTERN.test(taskId);
    const shouldUpdateMicroTaskRow =
        outcome === INTERVENTION_STATUS.COMPLETED || outcome === INTERVENTION_STATUS.DISMISSED;

    try {
        if (isBackendUuid && shouldUpdateMicroTaskRow) {
            const statusRes = await fetch(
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

        const telRes = await fetch(`${syncConfig.backendUrl}/api/telemetry/events`, {
            method: "POST",
            headers,
            body: JSON.stringify({
                taskId: isBackendUuid ? taskId : null,
                targetUrl: feedType || "TARGET_FEED",
                triggerTimestamp: new Date(timestamp).toISOString(),
                interactionStatus: outcome,
                shapingWeek: shapingWeek || syncConfig.shapingWeek || null,
                responseLatencyMs: Number.isFinite(responseLatencyMs) ? Math.max(0, Math.round(responseLatencyMs)) : null
            })
        });
        if (!telRes.ok && telRes.status !== 400 && telRes.status !== 404) {
            throw new Error(`Telemetry HTTP ${telRes.status}`);
        }

        return { synced: true, configured: true };
    } catch (error) {
        console.warn("[Background][TaskVault] Could not sync outcome to backend; queueing for retry:", error);
        const isQueueable =
            outcome === INTERVENTION_STATUS.DISMISSED || outcome === INTERVENTION_STATUS.BYPASSED;
        if (isQueueable) {
            const actionType =
                outcome === INTERVENTION_STATUS.BYPASSED ? "TASK_BYPASSED" : "TASK_DISMISSED";
            const actionPrefix =
                outcome === INTERVENTION_STATUS.BYPASSED ? "bypass" : "dismiss";
            await enqueuePendingAction({
                actionId: `${actionPrefix}:${syncConfig.userId}:${taskId || timestamp}`,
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
                [String(tabId)]: { feedType: message.feedType, lastSeenAt: now }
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
        newReflectionId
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
        const response = await fetch(`${syncConfig.backendUrl}/api/telemetry/reflections`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "x-user-id": syncConfig.userId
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

        if (!response.ok && response.status !== 400) {
            throw new Error(`HTTP ${response.status}`);
        }

        return { synced: response.ok, configured: true };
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

    try {
        const response = await fetch(`${syncConfig.backendUrl}/api/telemetry/sessions`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "x-user-id": syncConfig.userId
            },
            body: JSON.stringify({
                startTimestamp: payload.startTimestamp,
                endTimestamp: payload.endTimestamp || null,
                t1DistractionMin: Number(payload.t1DistractionMin) || 0,
                t2EducationalMin: Number(payload.t2EducationalMin) || 0,
                t3WorkspaceMin: Number(payload.t3WorkspaceMin) || 0,
                wlrFlag: Boolean(payload.wlrFlag)
            })
        });

        if (!response.ok && response.status !== 400) {
            throw new Error(`HTTP ${response.status}`);
        }

        return { synced: response.ok, configured: true };
    } catch (error) {
        console.warn("[Background][Telemetry] Offline or unreachable; queueing telemetry session:", error);
        const kind =
            (Number(payload.t2EducationalMin) || 0) > 0
                ? "t2"
                : (Number(payload.t3WorkspaceMin) || 0) > 0
                    ? "t3"
                    : "t1";
        await enqueuePendingAction({
            actionId: `telemetry:${syncConfig.userId}:${kind}:${payload.startTimestamp}:${payload.endTimestamp || ""}`,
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
        newReflectionId: crypto.randomUUID()
    });

    const drainedT1 = drainPendingT1Telemetry(result.state, { minDurationMs: 60_000, now });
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
        const response = await fetch(`${syncConfig.backendUrl}/api/telemetry/workspace-launches`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "x-user-id": syncConfig.userId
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
        if (!response.ok && response.status !== 400) {
            throw new Error(`HTTP ${response.status}`);
        }
        return { synced: response.ok, configured: true };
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

    // Never allow submitting a micro-task answer to bypass an active Allocated hard-block.
    const enforcement = await getCurrentScheduleEnforcement(now);
    if (enforcement.hardBlock) {
        return {
            ok: false,
            outcome: "hard_blocked",
            isCorrect: false,
            hardBlock: true,
            commitment: enforcement.commitment,
            feedback: "This period is reserved for your scheduled commitment."
        };
    }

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
                const progression = resolveProgressionProfile({
                    shapingWeek: data.shapingWeek ?? syncConfig.shapingWeek,
                    backendProfile: data.shapingWeekProfile || syncConfig.shapingWeekProfile
                });
                const shapingWeek = progression.week;
                await saveSyncConfig({
                    backendUrl: syncConfig.backendUrl,
                    userId: syncConfig.userId,
                    shapingWeek,
                    shapingWeekProfile: progression
                });
                const targetWorkspaceUri = data.targetWorkspaceUri || "vscode://";
                const requirePostTaskChoice = Boolean(
                    progression.postTaskRouting?.persistChoiceAcrossReload
                );
                await finalizeCompletedTaskLocally({
                    state,
                    sessionId,
                    taskId,
                    senderTabId,
                    now,
                    requirePostTaskChoice,
                    shapingWeek,
                    postTaskData: {
                        feedback: data.feedback || "Correct! Micro-task completed.",
                        explanation: data.explanation ?? null,
                        reflectionPrompt: data.reflectionPrompt ?? null,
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
                        data.workspaceTransitionMode || progression.workspaceTransitionMode,
                    targetWorkspaceUri,
                    attemptCount: data.attemptCount ?? null,
                    feedback: data.feedback || "Correct! Micro-task completed.",
                    explanation: data.explanation ?? null,
                    reflectionPrompt: data.reflectionPrompt ?? null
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
            const response = await fetch(
                `${syncConfig.backendUrl}/api/tasks/${encodeURIComponent(taskId)}/post-task`,
                {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        "x-user-id": syncConfig.userId
                    },
                    body: JSON.stringify({
                        action,
                        justificationText: justificationText || null
                    })
                }
            );
            if (!response.ok && response.status !== 400 && response.status !== 404) {
                throw new Error(`Post-task HTTP ${response.status}`);
            }
            syncedToBackend = response.ok;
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
        (async () => {
            const previousConfig = await loadSyncConfig();
            const incomingUserId = String(message.userId || "").trim();
            const accountChanged =
                Boolean(previousConfig?.userId) &&
                Boolean(incomingUserId) &&
                previousConfig.userId !== incomingUserId;

            if (accountChanged) {
                await clearUserScopedExtensionState({ clearConfig: false });
            }

            const config = await saveSyncConfig({
                backendUrl: message.backendUrl,
                userId: incomingUserId
            });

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
                config: latestConfig,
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
        clearUserScopedExtensionState({ clearConfig: true })
            .then(async () => {
                await reconcileActiveFeedTabsWithSchedule();
                sendResponse({ ok: true, connected: false });
            })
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
                    syncConfig,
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

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || typeof message.type !== "string") {
        return false;
    }

    if (
        (message.type === "CONFIGURE_SYNC" ||
            message.type === "DISCONNECT_SYNC" ||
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

// Periodic asynchronous task, schedule & pending-action sync via chrome.alarms.
if (chrome.alarms) {
    chrome.runtime.onInstalled.addListener(() => {
        chrome.alarms.create(TASK_PREFETCH_ALARM, { periodInMinutes: 15 });
        Promise.all([flushPendingActions({ force: true }), prefetchTasksFromBackend(), syncScheduleFromBackend()]).catch(() => {});
    });

    if (chrome.runtime.onStartup) {
        chrome.runtime.onStartup.addListener(() => {
            Promise.all([flushPendingActions({ force: true }), prefetchTasksFromBackend(), syncScheduleFromBackend()]).catch(() => {});
        });
    }

    chrome.alarms.onAlarm.addListener((alarm) => {
        if (alarm?.name === TASK_PREFETCH_ALARM) {
            Promise.all([
                flushPendingActions(),
                prefetchTasksFromBackend(),
                syncScheduleFromBackend()
            ]).catch((error) => {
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

        return handleDashboardBridgeMessage(message, sendResponse);
    });
}
