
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
const MAX_EVENT_LOG_ENTRIES = 500;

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

// WP2 placeholder: no backend endpoint is configured yet, so the extension runs
// completely offline with locally seeded tasks. Pass fetched tasks later to
// insert/update them through the task vault.
async function prefetchTasksFromBackend(fetchedTasks = null) {
    await initTaskVault();

    if (!Array.isArray(fetchedTasks) || fetchedTasks.length === 0) {
        // WP2 TODO: Fetch pre-generated micro-tasks from the Express backend
        // and pass them to upsertTasks(tasks, { source: TASK_SOURCE.BACKEND }).
        return { status: "not_configured", inserted: 0, updated: 0, skipped: 0 };
    }

    const summary = await upsertTasks(fetchedTasks, { source: TASK_SOURCE.BACKEND });
    console.log("[Background][TaskVault] Synced backend tasks:", summary);
    return { status: "synced", ...summary };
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

    return result.decision;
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

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    const tabId = sender.tab ? sender.tab.id : undefined;

    if (!message || typeof message.type !== "string" || tabId === undefined) {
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
