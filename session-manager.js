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
    ACTIVE_TAB_STALE_MS: 90 * 1000,
    // Brief gap allowed across immediate page reloads / tab switches without resetting continuous streak.
    STREAK_RESET_GAP_MS: 60 * 1000,
    // Maximum single micro-task attempt duration credited as T2 to prevent abandoned-tab inflation.
    MAX_TASK_PRACTICE_MS: 10 * 60 * 1000
});

const INTERVENTION_STATUS = Object.freeze({
    PENDING: "pending",
    COMPLETED: "completed",
    DISMISSED: "dismissed",
    BYPASSED: "bypassed"
});

const REFLECTION_CHOICE = Object.freeze({
    INTENTIONAL: "intentional_browsing",
    TASK_PIVOT: "task_pivot"
});

function createEmptyReflectionStreak() {
    return {
        continuousMs: 0,
        lastTickAt: null,
        lastExitedAt: null,
        triggeredForStreak: false,
        promptPending: false,
        activePrompt: null
    };
}

function createEmptyTelemetryState() {
    return {
        t1PendingMs: 0,
        t1SegmentStartAt: null,
        lastT1TickAt: null
    };
}

function createEmptySessionState() {
    return {
        session: null,
        activeTabs: {},
        reflectionStreak: createEmptyReflectionStreak(),
        telemetry: createEmptyTelemetryState()
    };
}

function cloneState(state) {
    const base = state && typeof state === "object" ? state : createEmptySessionState();

    return {
        session: base.session ? structuredClone(base.session) : null,
        activeTabs: base.activeTabs ? structuredClone(base.activeTabs) : {},
        reflectionStreak: base.reflectionStreak
            ? structuredClone(base.reflectionStreak)
            : createEmptyReflectionStreak(),
        telemetry: base.telemetry
            ? structuredClone(base.telemetry)
            : createEmptyTelemetryState()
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
    if (Object.keys(state.activeTabs).length === 0) {
        if (state.reflectionStreak) {
            state.reflectionStreak.lastTickAt = null;
        }
        if (state.telemetry) {
            state.telemetry.lastT1TickAt = null;
        }
    }
}

function hasOtherActiveTabs(state, tabId) {
    return Object.keys(state.activeTabs).some((id) => id !== String(tabId));
}

// Active feed time only counts while a feed tab has the user's attention (window focused and no
// ScrollShift overlay over it) and no task, justification or reflection is waiting on the user.
function canMeasureFeedTime(state) {
    const attentive = Object.values(state.activeTabs || {}).some((tab) => tab.measuring !== false);
    const intervention = state.session?.intervention;
    const interventionPending = intervention?.status === INTERVENTION_STATUS.PENDING;
    const postTaskPending =
        intervention?.status === INTERVENTION_STATUS.COMPLETED && intervention.postTaskPending === true;
    return attentive && !interventionPending && !postTaskPending && !state.reflectionStreak?.promptPending;
}

// Start or stop both clocks after anything that changes canMeasureFeedTime().
function syncMeasurementClocks(state, now) {
    const telemetry = state.telemetry || createEmptyTelemetryState();
    const streak = state.reflectionStreak || createEmptyReflectionStreak();
    state.telemetry = telemetry;
    state.reflectionStreak = streak;

    if (!canMeasureFeedTime(state)) {
        telemetry.lastT1TickAt = null;
        streak.lastTickAt = null;
        return;
    }
    if (!Number.isFinite(telemetry.lastT1TickAt)) {
        telemetry.lastT1TickAt = now;
        if (!Number.isFinite(telemetry.t1SegmentStartAt)) {
            telemetry.t1SegmentStartAt = now;
        }
    }
    if (!Number.isFinite(streak.lastTickAt)) {
        streak.lastTickAt = now;
    }
}

// Content scripts report window focus and overlay visibility. Returns undefined when not reported.
function measuringFlag({ focused, overlayOpen }) {
    if (focused === undefined && overlayOpen === undefined) return undefined;
    return focused !== false && overlayOpen !== true;
}

function advanceDistractionTime(state, now, config = SESSION_CONFIG) {
    const telemetry = state.telemetry || createEmptyTelemetryState();
    state.telemetry = telemetry;

    if (!canMeasureFeedTime(state)) {
        telemetry.lastT1TickAt = null;
        return;
    }

    if (!Number.isFinite(telemetry.lastT1TickAt) || now <= telemetry.lastT1TickAt) {
        telemetry.lastT1TickAt = now;
        if (!Number.isFinite(telemetry.t1SegmentStartAt)) {
            telemetry.t1SegmentStartAt = now;
        }
        return;
    }

    const rawDelta = Math.max(0, now - telemetry.lastT1TickAt);
    const boundedDelta = Math.min(rawDelta, config.ACTIVE_TAB_STALE_MS);
    if (!Number.isFinite(telemetry.t1SegmentStartAt)) {
        telemetry.t1SegmentStartAt = telemetry.lastT1TickAt;
    }
    telemetry.t1PendingMs += boundedDelta;
    telemetry.lastT1TickAt = now;
}

function drainPendingT1Telemetry(
    prevState,
    { minDurationMs = 1000, now = Date.now(), clientSessionId = null } = {}
) {
    const state = cloneState(prevState);
    const telemetry = state.telemetry;
    if (!telemetry || !Number.isFinite(telemetry.t1PendingMs) || telemetry.t1PendingMs < minDurationMs) {
        return { state, sessionPayload: null };
    }

    const durationMs = telemetry.t1PendingMs;
    const startMs = Number.isFinite(telemetry.t1SegmentStartAt)
        ? telemetry.t1SegmentStartAt
        : Math.max(0, now - durationMs);
    // Prefer the last recorded tick timestamp so stale tabs / OS sleep never inflate endTimestamp.
    const rawEndMs = Number.isFinite(telemetry.lastT1TickAt)
        ? telemetry.lastT1TickAt
        : Math.min(now, startMs + durationMs);
    const endMs = Math.max(startMs, rawEndMs);
    const t1DistractionMin = Number((durationMs / 60_000).toFixed(2));

    telemetry.t1PendingMs = 0;
    telemetry.t1SegmentStartAt = Number.isFinite(telemetry.lastT1TickAt) ? now : null;

    if (t1DistractionMin <= 0) {
        return { state, sessionPayload: null };
    }

    const startTimestamp = new Date(startMs).toISOString();
    const endTimestamp = new Date(endMs).toISOString();
    const resolvedClientSessionId =
        typeof clientSessionId === "string" && clientSessionId.trim()
            ? clientSessionId.trim()
            : `t1:${startMs}:${endMs}:${t1DistractionMin}`;

    return {
        state,
        sessionPayload: {
            clientSessionId: resolvedClientSessionId,
            startTimestamp,
            endTimestamp,
            t1DistractionMin,
            t2EducationalMin: 0,
            t3WorkspaceMin: 0,
            wlrFlag: false
        }
    };
}

function advanceContinuousStreak(state, now, config = SESSION_CONFIG) {
    const streak = state.reflectionStreak || createEmptyReflectionStreak();
    state.reflectionStreak = streak;

    if (!canMeasureFeedTime(state)) {
        streak.lastTickAt = null;
        return;
    }
    if (!Number.isFinite(streak.lastTickAt) || now <= streak.lastTickAt) {
        streak.lastTickAt = Number.isFinite(streak.lastTickAt) ? streak.lastTickAt : now;
        return;
    }

    const rawDelta = Math.max(0, now - streak.lastTickAt);
    const boundedDelta = Math.min(rawDelta, config.ACTIVE_TAB_STALE_MS);
    streak.continuousMs += boundedDelta;
    streak.lastTickAt = now;
}

function evaluateReflectionForState(
    state,
    { feedType, now, reflectionConfig = null, newReflectionId = null }
) {
    const streak = state.reflectionStreak;
    if (!reflectionConfig || !reflectionConfig.enabled || !Number.isFinite(reflectionConfig.thresholdMs)) {
        return null;
    }

    if (streak.promptPending && streak.activePrompt) {
        return {
            showReflection: true,
            resumed: true,
            ...streak.activePrompt
        };
    }

    // Do not show reflection while a micro-task intervention is still pending answer.
    const hasPendingIntervention =
        state.session?.intervention?.status === INTERVENTION_STATUS.PENDING;
    if (hasPendingIntervention || streak.triggeredForStreak) {
        return null;
    }

    if (streak.continuousMs >= reflectionConfig.thresholdMs) {
        const prompt = {
            reflectionId: newReflectionId || `ref-${now}`,
            triggeredAt: now,
            continuousMs: streak.continuousMs,
            thresholdMs: reflectionConfig.thresholdMs,
            requireTaskPivot: Boolean(reflectionConfig.requireTaskPivot),
            feedType
        };
        streak.triggeredForStreak = true;
        streak.promptPending = true;
        streak.activePrompt = prompt;
        return {
            showReflection: true,
            resumed: false,
            ...prompt
        };
    }

    return null;
}

/**
 * Decide what happens when a tab ENTERS a targeted feed
 * (page load/reload, SPA navigation into a feed, or a feed tab becoming visible).
 */
function evaluateFeedEntry(
    prevState,
    {
        tabId, feedType, now, candidateTask, newSessionId, reflectionConfig = null, newReflectionId = null,
        focused, overlayOpen
    },
    config = SESSION_CONFIG
) {
    const state = cloneState(prevState);
    const events = [];

    pruneStaleTabs(state, now, config);

    const wasAnyTabActive = Object.keys(state.activeTabs).length > 0;
    if (wasAnyTabActive) {
        advanceContinuousStreak(state, now, config);
        advanceDistractionTime(state, now, config);
    } else {
        const streak = state.reflectionStreak;
        const resetGap = config.STREAK_RESET_GAP_MS ?? 60 * 1000;
        const awayMs = Number.isFinite(streak.lastExitedAt) ? now - streak.lastExitedAt : Infinity;
        if (awayMs > resetGap) {
            state.reflectionStreak = createEmptyReflectionStreak();
        }
        state.reflectionStreak.lastTickAt = now;
        state.reflectionStreak.lastExitedAt = null;
    }

    const session = state.session;
    const otherTabActive = hasOtherActiveTabs(state, tabId);

    // If another visible tab is still on a targeted feed, the user has not been away at all.
    const gap = session ? (otherTabActive ? 0 : now - session.lastActiveAt) : Infinity;
    const sessionAge = session ? now - session.startedAt : Infinity;

    const shouldStartNewSession =
        !session ||
        gap > config.INACTIVITY_LIMIT_MS ||
        sessionAge >= config.MAX_SESSION_DURATION_MS;

    const measuring = measuringFlag({ focused, overlayOpen });
    state.activeTabs[String(tabId)] = {
        feedType,
        lastSeenAt: now,
        ...(measuring === undefined ? {} : { measuring })
    };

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
                postTaskPending: false,
                shapingWeek: intervention.shapingWeek || null,
                postTaskData: null,
                sessionId: session.sessionId,
                task: intervention.task
            };
        } else if (
            intervention &&
            intervention.status === INTERVENTION_STATUS.COMPLETED &&
            intervention.postTaskPending === true &&
            (intervention.persistPostTaskChoice ?? Number(intervention.shapingWeek) === 3)
        ) {
            // Post-task decision (e.g. Week 3 Open VS Code or written justification)
            // cannot be bypassed by closing/reopening or reloading the overlay.
            decision = {
                showIntervention: true,
                isNewSession: false,
                resumed: true,
                postTaskPending: true,
                shapingWeek: intervention.shapingWeek || 3,
                progression: intervention.postTaskData?.progression || null,
                postTaskData: intervention.postTaskData || null,
                sessionId: session.sessionId,
                task: intervention.task
            };
        } else {
            decision = {
                showIntervention: false,
                isNewSession: false,
                resumed: false,
                postTaskPending: false,
                shapingWeek: null,
                postTaskData: null,
                sessionId: session.sessionId,
                task: null
            };
        }
    }

    syncMeasurementClocks(state, now);

    return { state, decision, events };
}

/**
 * A visible feed tab reports it is still active. Advances continuous target-feed
 * streak using wall-clock elapsed time and evaluates centralised reflection threshold.
 * Returns registered=false if the tab is unknown (e.g. it was pruned as stale),
 * so the content script can re-announce itself with a proper feed entry.
 */
function recordFeedHeartbeat(
    prevState,
    { tabId, feedType, now, reflectionConfig = null, newReflectionId = null, focused, overlayOpen },
    config = SESSION_CONFIG
) {
    const state = cloneState(prevState);

    pruneStaleTabs(state, now, config);

    const key = String(tabId);

    if (!state.activeTabs[key]) {
        return {
            state,
            registered: false,
            continuousMs: state.reflectionStreak.continuousMs,
            reflectionDecision: null
        };
    }

    advanceContinuousStreak(state, now, config);
    advanceDistractionTime(state, now, config);

    const measuring = measuringFlag({ focused, overlayOpen }) ?? state.activeTabs[key].measuring;
    state.activeTabs[key] = {
        feedType,
        lastSeenAt: now,
        ...(measuring === undefined ? {} : { measuring })
    };

    if (state.session) {
        state.session.lastActiveAt = now;
        state.session.lastFeedType = feedType;
    }

    const reflectionDecision = evaluateReflectionForState(state, {
        feedType,
        now,
        reflectionConfig,
        newReflectionId
    });

    // A new prompt, or a change of focus, takes effect from now.
    syncMeasurementClocks(state, now);

    return {
        state,
        registered: true,
        continuousMs: state.reflectionStreak.continuousMs,
        reflectionDecision
    };
}

/**
 * A visible feed tab gained or lost window focus, or showed or removed an overlay.
 * Credits the time up to now under the old state; the session and streak are otherwise untouched.
 */
function recordFeedAttention(prevState, { tabId, focused, overlayOpen, now }, config = SESSION_CONFIG) {
    const state = cloneState(prevState);

    pruneStaleTabs(state, now, config);

    const tab = state.activeTabs[String(tabId)];
    if (!tab) {
        return { state, registered: false };
    }

    advanceContinuousStreak(state, now, config);
    advanceDistractionTime(state, now, config);

    tab.measuring = measuringFlag({ focused, overlayOpen }) ?? true;
    syncMeasurementClocks(state, now);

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

    if (wasRegistered) {
        advanceContinuousStreak(state, now, config);
        advanceDistractionTime(state, now, config);
    }

    delete state.activeTabs[key];
    pruneStaleTabs(state, now, config);

    if (wasRegistered && state.session) {
        state.session.lastActiveAt = now;
    }

    if (Object.keys(state.activeTabs).length === 0) {
        state.reflectionStreak.lastTickAt = null;
        state.reflectionStreak.lastExitedAt = now;
        state.telemetry.lastT1TickAt = null;
    } else {
        syncMeasurementClocks(state, now);
    }

    return { state, wasRegistered, continuousMs: state.reflectionStreak.continuousMs };
}

function resolveReflectionPrompt(prevState, { reflectionId, choice, now }) {
    const state = cloneState(prevState);
    const streak = state.reflectionStreak;
    const validChoice =
        choice === REFLECTION_CHOICE.INTENTIONAL || choice === REFLECTION_CHOICE.TASK_PIVOT;

    if (!validChoice || !streak.promptPending || !streak.activePrompt) {
        return { state, accepted: false, events: [] };
    }

    if (reflectionId && streak.activePrompt.reflectionId !== reflectionId) {
        return { state, accepted: false, events: [] };
    }

    if (streak.activePrompt.requireTaskPivot && choice !== REFLECTION_CHOICE.TASK_PIVOT) {
        return {
            state,
            accepted: false,
            error: "WEEK4_TASK_PIVOT_REQUIRED",
            events: []
        };
    }

    const promptSnapshot = { ...streak.activePrompt };
    streak.promptPending = false;
    streak.activePrompt = null;
    syncMeasurementClocks(state, now);

    return {
        state,
        accepted: true,
        prompt: promptSnapshot,
        events: [{
            type: "REFLECTION_RESPONDED",
            reflectionId: promptSnapshot.reflectionId,
            feedType: promptSnapshot.feedType,
            continuousMs: promptSnapshot.continuousMs,
            choice,
            requireTaskPivot: promptSnapshot.requireTaskPivot,
            timestamp: now
        }]
    };
}

function attachPivotIntervention(prevState, { task, feedType, now, newSessionId }) {
    const state = cloneState(prevState);
    const validTask = isValidTask(task) ? task : null;
    const sessionId = state.session?.sessionId || newSessionId;

    state.session = {
        sessionId,
        startedAt: state.session?.startedAt || now,
        lastActiveAt: now,
        lastFeedType: feedType,
        intervention: {
            taskId: validTask ? validTask.task_id || null : null,
            task: validTask,
            feedType,
            presentedAt: now,
            status: INTERVENTION_STATUS.PENDING,
            resolvedAt: null
        }
    };
    syncMeasurementClocks(state, now);

    return {
        state,
        sessionId,
        task: validTask
    };
}

/**
 * Record the outcome of the current pending intervention. Completion, dismissal,
 * and bypass are separate events; a dismissal or bypass is never recorded as a completion.
 */
function resolveIntervention(
    prevState,
    {
        sessionId,
        taskId,
        outcome,
        now,
        requirePostTaskChoice = false,
        shapingWeek = 1,
        postTaskData = null
    }
) {
    const state = cloneState(prevState);
    const session = state.session;
    const intervention = session ? session.intervention : null;

    const validOutcome =
        outcome === INTERVENTION_STATUS.COMPLETED ||
        outcome === INTERVENTION_STATUS.DISMISSED ||
        outcome === INTERVENTION_STATUS.BYPASSED;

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
    intervention.shapingWeek = Number(shapingWeek) || 1;
    intervention.persistPostTaskChoice = Boolean(
        outcome === INTERVENTION_STATUS.COMPLETED && requirePostTaskChoice
    );
    intervention.postTaskPending = intervention.persistPostTaskChoice;
    intervention.postTaskData = intervention.postTaskPending ? postTaskData : null;

    const eventType =
        outcome === INTERVENTION_STATUS.COMPLETED
            ? "TASK_COMPLETED"
            : outcome === INTERVENTION_STATUS.BYPASSED
                ? "TASK_BYPASSED"
                : "TASK_DISMISSED";

    const maxPracticeMs = SESSION_CONFIG.MAX_TASK_PRACTICE_MS || 10 * 60 * 1000;
    const rawAttemptMs = Number.isFinite(intervention.presentedAt)
        ? Math.max(0, now - intervention.presentedAt)
        : 0;
    const practiceDurationMs =
        outcome === INTERVENTION_STATUS.COMPLETED ? Math.min(rawAttemptMs, maxPracticeMs) : 0;

    syncMeasurementClocks(state, now);

    const events = [{
        type: eventType,
        sessionId,
        taskId: intervention.taskId,
        feedType: intervention.feedType,
        timestamp: now,
        presentedAt: intervention.presentedAt,
        practiceDurationMs,
        responseLatencyMs: now - intervention.presentedAt
    }];

    return { state, accepted: true, events };
}

function resolvePostTaskChoice(prevState, { sessionId, taskId, action, justificationText = null, now }) {
    const state = cloneState(prevState);
    const session = state.session;
    const intervention = session ? session.intervention : null;

    if (
        !session ||
        session.sessionId !== sessionId ||
        !intervention ||
        intervention.status !== INTERVENTION_STATUS.COMPLETED ||
        (intervention.taskId || null) !== (taskId || null)
    ) {
        return { state, accepted: false, events: [] };
    }

    intervention.postTaskPending = false;
    intervention.postTaskAction = action;
    intervention.justificationText = justificationText || null;
    syncMeasurementClocks(state, now);

    return {
        state,
        accepted: true,
        events: [{
            type: "POST_TASK_ACTION",
            sessionId,
            taskId: intervention.taskId,
            feedType: intervention.feedType,
            action,
            justificationText: justificationText || null,
            timestamp: now
        }]
    };
}

// Allow Node-based unit tests to import the same rules the service worker uses.
if (typeof module !== "undefined" && module.exports) {
    module.exports = {
        SESSION_CONFIG,
        INTERVENTION_STATUS,
        REFLECTION_CHOICE,
        createEmptySessionState,
        createEmptyReflectionStreak,
        createEmptyTelemetryState,
        canMeasureFeedTime,
        recordFeedAttention,
        drainPendingT1Telemetry,
        evaluateFeedEntry,
        recordFeedHeartbeat,
        recordFeedExit,
        resolveIntervention,
        resolvePostTaskChoice,
        resolveReflectionPrompt,
        attachPivotIntervention
    };
}
