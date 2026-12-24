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
    let lastActiveEndAt = null;
    let accumulatedMs = 0;

    function accumulateUpTo(now) {
        if (!isFocused || lastActivityAt === null || lastTickAt === null) {
            return;
        }
        // Guard against backward NTP/system clock jumps without double-counting already-accumulated time.
        if (now <= lastTickAt) {
            return;
        }
        const idleDeadline = lastActivityAt + idleThresholdMs;
        const effectiveEnd = Math.min(now, idleDeadline);
        if (effectiveEnd > lastTickAt) {
            accumulatedMs += effectiveEnd - lastTickAt;
            lastActiveEndAt = effectiveEnd;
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
            lastActiveEndAt = now;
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

    function drainSession(now = Date.now(), { force = false, clientSessionId = null } = {}) {
        accumulateUpTo(now);

        if (accumulatedMs < (force ? 1000 : minFlushMs) || sessionStartedAt === null) {
            return null;
        }

        const t3WorkspaceMin = Number((accumulatedMs / 60_000).toFixed(2));
        if (t3WorkspaceMin <= 0) {
            return null;
        }

        // Use the last active tick timestamp so OS sleep / long idle never inflates endTimestamp.
        const endMs = Math.max(
            sessionStartedAt,
            Number.isFinite(lastActiveEndAt) ? lastActiveEndAt : sessionStartedAt
        );
        const startTimestamp = new Date(sessionStartedAt).toISOString();
        const endTimestamp = new Date(endMs).toISOString();
        const resolvedClientSessionId =
            typeof clientSessionId === "string" && clientSessionId.trim()
                ? clientSessionId.trim()
                : `t3:${sessionStartedAt}:${endMs}:${t3WorkspaceMin}`;

        const payload = {
            clientSessionId: resolvedClientSessionId,
            startTimestamp,
            endTimestamp,
            t1DistractionMin: 0,
            t2EducationalMin: 0,
            t3WorkspaceMin,
            wlrFlag: true
        };

        accumulatedMs = 0;
        sessionStartedAt = isFocused && lastTickAt !== null ? now : null;
        lastActiveEndAt = sessionStartedAt;
        if (sessionStartedAt !== null) {
            lastTickAt = now;
        }

        return payload;
    }

    function reset({ focused = isFocused } = {}) {
        isFocused = Boolean(focused);
        sessionStartedAt = null;
        lastActivityAt = null;
        lastTickAt = null;
        lastActiveEndAt = null;
        accumulatedMs = 0;
    }

    function getState() {
        const active = isFocused && lastTickAt !== null && lastActivityAt !== null;
        return {
            isFocused,
            isActive: active,
            accumulatedMs,
            sessionStartedAt,
            lastActivityAt,
            lastActiveEndAt
        };
    }

    return {
        onActivity,
        onFocusChange,
        tick,
        drainSession,
        reset,
        getState
    };
}

module.exports = {
    DEFAULT_IDLE_THRESHOLD_MS,
    DEFAULT_MIN_FLUSH_MS,
    createT3ActivityTracker
};
