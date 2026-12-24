// Pure idle-aware T3 workspace activity tracker (zero vscode dependency for unit testing).

const DEFAULT_IDLE_THRESHOLD_MS = 2 * 60 * 1000; // 2 minutes without editor activity = idle
const DEFAULT_MIN_FLUSH_MS = 6 * 1000; // 0.1 min minimum before posting a session

function createT3ActivityTracker({
    idleThresholdMs = DEFAULT_IDLE_THRESHOLD_MS,
    minFlushMs = DEFAULT_MIN_FLUSH_MS,
    initialFocused = true
} = {}) {
    let isFocused = Boolean(initialFocused);
    let sessionStartedAt = null;
    let lastActivityAt = null;
    let lastTickAt = null;
    let accumulatedMs = 0;

    function accumulateUpTo(now) {
        if (!isFocused || lastActivityAt === null || lastTickAt === null || now <= lastTickAt) {
            return;
        }
        const idleDeadline = lastActivityAt + idleThresholdMs;
        const effectiveEnd = Math.min(now, idleDeadline);
        if (effectiveEnd > lastTickAt) {
            accumulatedMs += effectiveEnd - lastTickAt;
        }
        lastTickAt = now <= idleDeadline ? now : null;
    }

    function onActivity(now = Date.now()) {
        if (!isFocused) {
            return getState();
        }
        if (lastActivityAt !== null && lastTickAt !== null) {
            accumulateUpTo(now);
        }
        if (sessionStartedAt === null) {
            sessionStartedAt = now;
        } 
        lastActivityAt = now;
        lastTickAt = now;
        return getState();
    }

    function onFocusChange(focused, now = Date.now()) {
        const nextFocused = Boolean(focused);
        if (nextFocused === isFocused) {
            return getState();
        }
        if (!nextFocused) {
            // Leaving VS Code pauses T3 accumulation immediately.
            accumulateUpTo(now);
            lastTickAt = null;
        } else if (lastActivityAt !== null && now - lastActivityAt <= idleThresholdMs) {
            lastTickAt = now;
        }
        isFocused = nextFocused;
        return getState();
    }

    function tick(now = Date.now()) {
        accumulateUpTo(now);
        return getState();
    }

    function drainSession(now = Date.now(), { force = false } = {}) {
        accumulateUpTo(now);

        if (accumulatedMs < (force ? 1000 : minFlushMs) || sessionStartedAt === null) {
            return null;
        }

        const t3WorkspaceMin = Number((accumulatedMs / 60_000).toFixed(2));
        if (t3WorkspaceMin <= 0) {
            return null;
        }

        const payload = {
            startTimestamp: new Date(sessionStartedAt).toISOString(),
            endTimestamp: new Date(Math.max(sessionStartedAt, now)).toISOString(),
            t1DistractionMin: 0,
            t2EducationalMin: 0,
            t3WorkspaceMin,
            wlrFlag: true
        };

        accumulatedMs = 0;
        sessionStartedAt = isFocused && lastTickAt !== null ? now : null;
        if (sessionStartedAt !== null) {
            lastTickAt = now;
        }

        return payload;
    }

    function getState() {
        const active =
            isFocused && lastTickAt !== null && lastActivityAt !== null;
        return {
            isFocused,
            isActive: active,
            accumulatedMs,
            sessionStartedAt,
            lastActivityAt
        };
    }

    return {
        onActivity,
        onFocusChange,
        tick,
        drainSession,
        getState
    };
}

module.exports = {
    DEFAULT_IDLE_THRESHOLD_MS,
    DEFAULT_MIN_FLUSH_MS,
    createT3ActivityTracker
};
