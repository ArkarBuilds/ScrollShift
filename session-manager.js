// [Session Mgmt] Pure session-management rules for targeted feed interventions.
//
// This file has no Chrome API dependencies so the timing rules can be unit
// tested with Node. background.js loads it with importScripts() and is the
// only place that persists the resulting state (chrome.storage.local).
//
// State shape:
// {
//   session: null | {
//     sessionId, startedAt, lastActiveAt, lastFeedType,
//     intervention: null | { taskId, task, feedType, presentedAt, status, resolvedAt }
//   },
//   activeTabs: { [tabId]: { feedType, lastSeenAt } }   // visible tabs on a targeted feed
// }

const SESSION_CONFIG = Object.freeze({
    // A new session starts if the user has been away from ALL targeted feeds longer than this.
    INACTIVITY_LIMIT_MS: 10 * 60 * 1000,
    // A new session starts on the next feed entry once the session is this old (measured from startedAt).
    MAX_SESSION_DURATION_MS: 60 * 60 * 1000,
    // How often a visible feed tab reports that it is still active.
    HEARTBEAT_INTERVAL_MS: 30 * 1000,
    // A registered tab that has not reported for this long is treated as gone (crash, sleep, lost exit event).
    ACTIVE_TAB_STALE_MS: 90 * 1000
});

const INTERVENTION_STATUS = Object.freeze({
    PENDING: "pending",
    COMPLETED: "completed",
    DISMISSED: "dismissed"
});

function createEmptySessionState() {
    return { session: null, activeTabs: {} };
}

function cloneState(state) {
    const base = state && typeof state === "object" ? state : createEmptySessionState();

    return {
        session: base.session ? structuredClone(base.session) : null,
        activeTabs: base.activeTabs ? structuredClone(base.activeTabs) : {}
    };
}

function isValidTask(task) {
    return Boolean(
        task &&
        typeof task === "object" &&
        typeof task.prompt === "string" &&
        task.prompt.trim().length > 0
    );
}

// Remove tabs that stopped reporting (e.g. crashed, computer asleep, exit message lost).
function pruneStaleTabs(state, now, config = SESSION_CONFIG) {
    for (const [tabId, tabInfo] of Object.entries(state.activeTabs)) {
        if (now - tabInfo.lastSeenAt > config.ACTIVE_TAB_STALE_MS) {
            delete state.activeTabs[tabId];
        }
    }
}

function hasOtherActiveTabs(state, tabId) {
    return Object.keys(state.activeTabs).some((id) => id !== String(tabId));
}

/**
 * Decide what happens when a tab ENTERS a targeted feed
 * (page load/reload, SPA navigation into a feed, or a feed tab becoming visible).
 */
function evaluateFeedEntry(prevState, { tabId, feedType, now, candidateTask, newSessionId }, config = SESSION_CONFIG) {
    const state = cloneState(prevState);
    const events = [];

    pruneStaleTabs(state, now, config);

    const session = state.session;
    const otherTabActive = hasOtherActiveTabs(state, tabId);

    // If another visible tab is still on a targeted feed, the user has not been away at all.
    const gap = session ? (otherTabActive ? 0 : now - session.lastActiveAt) : Infinity;
    const sessionAge = session ? now - session.startedAt : Infinity;

    const shouldStartNewSession =
        !session ||
        gap > config.INACTIVITY_LIMIT_MS ||
        sessionAge >= config.MAX_SESSION_DURATION_MS;

    state.activeTabs[String(tabId)] = { feedType, lastSeenAt: now };

    let decision;

    if (shouldStartNewSession) {
        const task = isValidTask(candidateTask) ? candidateTask : null;

        state.session = {
            sessionId: newSessionId,
            startedAt: now,
            lastActiveAt: now,
            lastFeedType: feedType,
            intervention: {
                taskId: task ? task.task_id || null : null,
                task,
                feedType,
                presentedAt: now,
                status: INTERVENTION_STATUS.PENDING,
                resolvedAt: null
            }
        };

        const expiryReason = !session
            ? "no_session"
            : gap > config.INACTIVITY_LIMIT_MS
                ? "inactivity"
                : "max_duration";

        events.push(
            { type: "SESSION_STARTED", sessionId: newSessionId, feedType, timestamp: now, reason: expiryReason },
            { type: "INTERVENTION_PRESENTED", sessionId: newSessionId, taskId: state.session.intervention.taskId, feedType, timestamp: now }
        );

        decision = {
            showIntervention: true,
            isNewSession: true,
            resumed: false,
            sessionId: newSessionId,
            task
        };
    } else {
        session.lastActiveAt = now;
        session.lastFeedType = feedType;

        const intervention = session.intervention;

        if (intervention && intervention.status === INTERVENTION_STATUS.PENDING) {
            // Same pending task again (reload / return before answering). Not a new presentation.
            events.push({
                type: "INTERVENTION_RESUMED",
                sessionId: session.sessionId,
                taskId: intervention.taskId,
                feedType,
                timestamp: now
            });

            decision = {
                showIntervention: true,
                isNewSession: false,
                resumed: true,
                sessionId: session.sessionId,
                task: intervention.task
            };
        } else {
            decision = {
                showIntervention: false,
                isNewSession: false,
                resumed: false,
                sessionId: session.sessionId,
                task: null
            };
        }
    }

    return { state, decision, events };
}

/**
 * A visible feed tab reports it is still active. Never makes an intervention decision.
 * Returns registered=false if the tab is unknown (e.g. it was pruned as stale),
 * so the content script can re-announce itself with a proper feed entry.
 */
function recordFeedHeartbeat(prevState, { tabId, feedType, now }, config = SESSION_CONFIG) {
    const state = cloneState(prevState);

    pruneStaleTabs(state, now, config);

    const key = String(tabId);

    if (!state.activeTabs[key]) {
        return { state, registered: false };
    }

    state.activeTabs[key] = { feedType, lastSeenAt: now };

    if (state.session) {
        state.session.lastActiveAt = now;
        state.session.lastFeedType = feedType;
    }

    return { state, registered: true };
}

/**
 * A tab left a targeted feed (navigated away, became hidden, closed).
 * Only this tab is removed; other visible feed tabs keep the user active.
 */
function recordFeedExit(prevState, { tabId, now }, config = SESSION_CONFIG) {
    const state = cloneState(prevState);
    const key = String(tabId);
    const wasRegistered = Boolean(state.activeTabs[key]);

    delete state.activeTabs[key];
    pruneStaleTabs(state, now, config);

    if (wasRegistered && state.session) {
        state.session.lastActiveAt = now;
    }

    return { state, wasRegistered };
}

/**
 * Record the outcome of the current pending intervention. Completion and dismissal
 * are separate events; a dismissal is never recorded as a completion.
 */
function resolveIntervention(prevState, { sessionId, taskId, outcome, now }) {
    const state = cloneState(prevState);
    const session = state.session;
    const intervention = session ? session.intervention : null;

    const validOutcome =
        outcome === INTERVENTION_STATUS.COMPLETED || outcome === INTERVENTION_STATUS.DISMISSED;

    if (
        !validOutcome ||
        !session ||
        session.sessionId !== sessionId ||
        !intervention ||
        intervention.status !== INTERVENTION_STATUS.PENDING ||
        (intervention.taskId || null) !== (taskId || null)
    ) {
        return { state, accepted: false, events: [] };
    }

    intervention.status = outcome;
    intervention.resolvedAt = now;

    const events = [{
        type: outcome === INTERVENTION_STATUS.COMPLETED ? "TASK_COMPLETED" : "TASK_DISMISSED",
        sessionId,
        taskId: intervention.taskId,
        feedType: intervention.feedType,
        timestamp: now,
        responseLatencyMs: now - intervention.presentedAt
    }];

    return { state, accepted: true, events };
}

// Allow Node-based unit tests to import the same rules the service worker uses.
if (typeof module !== "undefined" && module.exports) {
    module.exports = {
        SESSION_CONFIG,
        INTERVENTION_STATUS,
        createEmptySessionState,
        evaluateFeedEntry,
        recordFeedHeartbeat,
        recordFeedExit,
        resolveIntervention
    };
}
