// [Schedule Enforcement] Pure schedule-aware hard-block rules for ScrollShift (WP3).
//
// Zero Chrome API dependencies so all interval, timezone, midnight-crossing,
// and stale/offline rules can be unit-tested directly in Node.
// Loaded by background.js via importScripts("schedule-enforcer.js").

const SCHEDULE_STATE = Object.freeze({
    ALLOCATED: "allocated",
    UNALLOCATED: "unallocated",
    OUTSIDE: "outside",
    UNAVAILABLE: "unavailable"
});

const ENFORCEMENT_MODE = Object.freeze({
    HARD_BLOCK: "hard_block",
    MICRO_TASK: "micro_task"
});

const SCHEDULE_ENFORCER_CONFIG = Object.freeze({
    // Cached schedules older than 7 days are treated as stale and never hard-block.
    MAX_CACHE_AGE_MS: 7 * 24 * 60 * 60 * 1000,
    // Reject caches stamped implausibly far in the future (clock skew guard).
    MAX_FUTURE_SKEW_MS: 5 * 60 * 1000,
    DEFAULT_TIMEZONE: "Asia/Kuala_Lumpur"
});

function resolveValidTimeZone(timeZone, fallback = SCHEDULE_ENFORCER_CONFIG.DEFAULT_TIMEZONE) {
    if (typeof timeZone === "string" && timeZone.trim().length > 0) {
        try {
            new Intl.DateTimeFormat("en-US", { timeZone: timeZone.trim() });
            return timeZone.trim();
        } catch {
            // Fall through to fallback
        }
    }
    return fallback;
}

/**
 * Normalizes a backend `calendar_blocks` row into the minimal fields needed
 * for local enforcement (no unnecessary Google Calendar event details).
 */
function normalizeScheduleBlock(raw) {
    if (!raw || typeof raw !== "object") {
        return null;
    }

    const slotType = raw.slot_type === "Allocated" || raw.slot_type === "Unallocated"
        ? raw.slot_type
        : null;
    if (!slotType) {
        return null;
    }

    const startIso = typeof raw.start_time === "string" ? raw.start_time : null;
    const endIso = typeof raw.end_time === "string" ? raw.end_time : null;
    const startMs = startIso ? Date.parse(startIso) : NaN;
    const endMs = endIso ? Date.parse(endIso) : NaN;

    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
        return null;
    }

    return {
        event_id: raw.event_id ? String(raw.event_id) : `${slotType}_${startMs}_${endMs}`,
        start_time: new Date(startMs).toISOString(),
        end_time: new Date(endMs).toISOString(),
        startMs,
        endMs,
        slot_type: slotType,
        buffer_applied: Boolean(raw.buffer_applied)
    };
}

/**
 * Builds a compact, validated schedule cache object for `chrome.storage.local`.
 */
function buildScheduleCache({ userId = null, timezone = null, blocks = [], syncedAt = Date.now() } = {}) {
    const normalizedBlocks = (Array.isArray(blocks) ? blocks : [])
        .map(normalizeScheduleBlock)
        .filter(Boolean)
        .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);

    return {
        userId: userId ? String(userId).trim() : null,
        timezone: resolveValidTimeZone(timezone),
        syncedAt: Number.isFinite(syncedAt) ? syncedAt : Date.now(),
        blocks: normalizedBlocks
    };
}

function formatLocalDayKey(ms, timeZone) {
    try {
        return new Intl.DateTimeFormat("en-CA", {
            timeZone,
            year: "numeric",
            month: "2-digit",
            day: "2-digit"
        }).format(new Date(ms));
    } catch {
        return new Date(ms).toISOString().slice(0, 10);
    }
}

function formatLocalTime12h(ms, timeZone) {
    try {
        return new Intl.DateTimeFormat("en-US", {
            timeZone,
            hour: "numeric",
            minute: "2-digit",
            hour12: true
        }).format(new Date(ms));
    } catch {
        return new Date(ms).toISOString().slice(11, 16);
    }
}

/**
 * Formats a commitment interval strictly in the user's configured timezone.
 * Handles midnight-crossing commitments clearly.
 */
function formatCommitmentTimeRange(startIso, endIso, timeZone) {
    const startMs = Date.parse(startIso);
    const endMs = Date.parse(endIso);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
        return null;
    }

    const tz = resolveValidTimeZone(timeZone);
    const startLabel = formatLocalTime12h(startMs, tz);
    const endLabel = formatLocalTime12h(endMs, tz);
    const startDay = formatLocalDayKey(startMs, tz);
    const endDay = formatLocalDayKey(endMs, tz);

    if (startDay !== endDay) {
        return `${startLabel} – ${endLabel} (next day)`;
    }

    return `${startLabel} – ${endLabel}`;
}

/**
 * Checks whether a cached schedule is structurally valid, fresh, and matches the active user.
 * If false, ScrollShift fails safe to normal micro-task intervention (never accidental hard-block).
 */
function isScheduleCacheUsable(
    cache,
    now,
    {
        expectedUserId = null,
        maxCacheAgeMs = SCHEDULE_ENFORCER_CONFIG.MAX_CACHE_AGE_MS,
        maxFutureSkewMs = SCHEDULE_ENFORCER_CONFIG.MAX_FUTURE_SKEW_MS
    } = {}
) {
    if (!cache || typeof cache !== "object" || !Array.isArray(cache.blocks)) {
        return false;
    }

    if (!Number.isFinite(now) || !Number.isFinite(cache.syncedAt)) {
        return false;
    }

    if (expectedUserId && cache.userId && cache.userId !== expectedUserId) {
        return false;
    }

    const ageMs = now - cache.syncedAt;
    if (ageMs > maxCacheAgeMs || ageMs < -maxFutureSkewMs) {
        return false;
    }

    return true;
}

/**
 * Centralised schedule enforcement decision:
 * - Active Allocated commitment (`startMs <= now < endMs`) -> HARD_BLOCK
 * - Active Unallocated learning window (`startMs <= now < endMs`) -> MICRO_TASK
 * - Outside configured blocks -> MICRO_TASK
 * - Missing, stale, invalid, or mismatched-user schedule -> MICRO_TASK (fail-safe)
 */
function evaluateScheduleEnforcement(
    cache,
    now,
    {
        expectedUserId = null,
        maxCacheAgeMs = SCHEDULE_ENFORCER_CONFIG.MAX_CACHE_AGE_MS
    } = {}
) {
    if (!isScheduleCacheUsable(cache, now, { expectedUserId, maxCacheAgeMs })) {
        return {
            mode: ENFORCEMENT_MODE.MICRO_TASK,
            scheduleState: SCHEDULE_STATE.UNAVAILABLE,
            hardBlock: false,
            commitment: null,
            timezone: cache?.timezone ? resolveValidTimeZone(cache.timezone) : null,
            stale: Boolean(cache)
        };
    }

    const timezone = resolveValidTimeZone(cache.timezone);

    // 1. Check Allocated commitments first (strict priority for hard-blocking).
    // Half-open interval [startMs, endMs): active at startMs, released at endMs.
    let activeAllocated = null;
    for (const rawBlock of cache.blocks) {
        const block = Number.isFinite(rawBlock?.startMs) && Number.isFinite(rawBlock?.endMs)
            ? rawBlock
            : normalizeScheduleBlock(rawBlock);
        if (!block || block.slot_type !== "Allocated") {
            continue;
        }
        if (block.startMs <= now && now < block.endMs) {
            if (!activeAllocated || block.endMs > activeAllocated.endMs) {
                activeAllocated = block;
            }
        }
    }

    if (activeAllocated) {
        return {
            mode: ENFORCEMENT_MODE.HARD_BLOCK,
            scheduleState: SCHEDULE_STATE.ALLOCATED,
            hardBlock: true,
            timezone,
            commitment: {
                eventId: activeAllocated.event_id,
                startTime: activeAllocated.start_time,
                endTime: activeAllocated.end_time,
                startMs: activeAllocated.startMs,
                endMs: activeAllocated.endMs,
                timeRangeLabel: formatCommitmentTimeRange(
                    activeAllocated.start_time,
                    activeAllocated.end_time,
                    timezone
                ),
                endTimeLabel: formatLocalTime12h(activeAllocated.endMs, timezone)
            },
            stale: false
        };
    }

    // 2. Check Unallocated learning windows.
    for (const rawBlock of cache.blocks) {
        const block = Number.isFinite(rawBlock?.startMs) && Number.isFinite(rawBlock?.endMs)
            ? rawBlock
            : normalizeScheduleBlock(rawBlock);
        if (!block || block.slot_type !== "Unallocated") {
            continue;
        }
        if (block.startMs <= now && now < block.endMs) {
            return {
                mode: ENFORCEMENT_MODE.MICRO_TASK,
                scheduleState: SCHEDULE_STATE.UNALLOCATED,
                hardBlock: false,
                commitment: null,
                timezone,
                stale: false
            };
        }
    }

    // 3. Outside any configured block -> normal micro-task intervention.
    return {
        mode: ENFORCEMENT_MODE.MICRO_TASK,
        scheduleState: SCHEDULE_STATE.OUTSIDE,
        hardBlock: false,
        commitment: null,
        timezone,
        stale: false
    };
}

if (typeof module !== "undefined" && module.exports) {
    module.exports = {
        SCHEDULE_STATE,
        ENFORCEMENT_MODE,
        SCHEDULE_ENFORCER_CONFIG,
        resolveValidTimeZone,
        normalizeScheduleBlock,
        buildScheduleCache,
        formatCommitmentTimeRange,
        isScheduleCacheUsable,
        evaluateScheduleEnforcement
    };
}
