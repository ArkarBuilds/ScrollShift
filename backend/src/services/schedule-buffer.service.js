import { AppError } from "../utils/app-error.js";
import {
    addCalendarDays,
    assertValidTimeZone,
    getZonedDateParts,
    parseTimeOfDay,
    zonedWallTimeToUtcMs
} from "../utils/timezone.js";

export const DEFAULT_SCHEDULE_CONFIG = Object.freeze({
    wakeUpTime: "08:00",
    dayEndTime: "24:00",
    bufferMinutes: 15,
    minLearningDurationMinutes: 15,
    mealExclusions: Object.freeze([
        Object.freeze({ name: "lunch", start: "12:00", end: "13:00" }),
        Object.freeze({ name: "dinner", start: "18:30", end: "19:30" })
    ])
});

function mergeIntervals(intervals) {
    if (intervals.length === 0) {
        return [];
    }

    const sorted = [...intervals].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
    const merged = [{ startMs: sorted[0].startMs, endMs: sorted[0].endMs }];

    for (let i = 1; i < sorted.length; i += 1) {
        const current = sorted[i];
        const last = merged[merged.length - 1];

        if (current.startMs <= last.endMs) {
            last.endMs = Math.max(last.endMs, current.endMs);
        } else {
            merged.push({ startMs: current.startMs, endMs: current.endMs });
        }
    }

    return merged;
}

function validateAndMergeConfig(overrides = {}) {
    const merged = {
        ...DEFAULT_SCHEDULE_CONFIG,
        ...overrides,
        mealExclusions: overrides.mealExclusions ?? DEFAULT_SCHEDULE_CONFIG.mealExclusions
    };

    const wake = parseTimeOfDay(merged.wakeUpTime, "wakeUpTime");
    const dayEnd = parseTimeOfDay(merged.dayEndTime, "dayEndTime");

    if (dayEnd.hour * 60 + dayEnd.minute <= wake.hour * 60 + wake.minute) {
        throw new AppError("dayEndTime must be later than wakeUpTime", {
            statusCode: 400,
            code: "INVALID_SCHEDULE_CONFIG"
        });
    }

    if (typeof merged.bufferMinutes !== "number" || !Number.isFinite(merged.bufferMinutes) || merged.bufferMinutes < 0) {
        throw new AppError("bufferMinutes must be a non-negative number", {
            statusCode: 400,
            code: "INVALID_SCHEDULE_CONFIG"
        });
    }

    if (
        typeof merged.minLearningDurationMinutes !== "number" ||
        !Number.isFinite(merged.minLearningDurationMinutes) ||
        merged.minLearningDurationMinutes <= 0
    ) {
        throw new AppError("minLearningDurationMinutes must be a positive number", {
            statusCode: 400,
            code: "INVALID_SCHEDULE_CONFIG"
        });
    }

    const parsedMeals = (Array.isArray(merged.mealExclusions) ? merged.mealExclusions : []).map(
        (meal, index) => {
            const start = parseTimeOfDay(meal?.start, `mealExclusions[${index}].start`);
            const end = parseTimeOfDay(meal?.end, `mealExclusions[${index}].end`);

            if (end.hour * 60 + end.minute <= start.hour * 60 + start.minute) {
                throw new AppError(`Meal exclusion "${meal?.name || index}" end must be after start`, {
                    statusCode: 400,
                    code: "INVALID_SCHEDULE_CONFIG"
                });
            }

            return {
                name: meal?.name || `meal_${index}`,
                start,
                end
            };
        }
    );

    return {
        wake,
        dayEnd,
        bufferMinutes: merged.bufferMinutes,
        minLearningDurationMinutes: merged.minLearningDurationMinutes,
        meals: parsedMeals
    };
}

/**
 * Stage 1: Validate, clip to [rangeStartMs, rangeEndMs], sort, and merge busy intervals.
 */
export function normalizeBusyIntervals(busyIntervals, rangeStartMs, rangeEndMs) {
    const warnings = [];
    const valid = [];

    for (const item of Array.isArray(busyIntervals) ? busyIntervals : []) {
        const startMs = typeof item?.start === "number" ? item.start : Date.parse(item?.start);
        const endMs = typeof item?.end === "number" ? item.end : Date.parse(item?.end);

        if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
            warnings.push("Skipped invalid or malformed busy interval");
            continue;
        }

        const clippedStart = Math.max(startMs, rangeStartMs);
        const clippedEnd = Math.min(endMs, rangeEndMs);

        if (clippedEnd <= clippedStart) {
            continue;
        }

        valid.push({ startMs: clippedStart, endMs: clippedEnd });
    }

    return {
        allocatedIntervals: mergeIntervals(valid),
        warnings
    };
}

/**
 * Stage 2: Expand every allocated commitment by `bufferMinutes` before and after,
 * clipped to the overall scheduling range, and merge overlapping protected zones.
 */
export function applyTransitionBuffers(allocatedIntervals, { bufferMinutes, rangeStartMs, rangeEndMs }) {
    const bufferMs = bufferMinutes * 60 * 1000;

    const expanded = allocatedIntervals.map((interval) => ({
        startMs: Math.max(rangeStartMs, interval.startMs - bufferMs),
        endMs: Math.min(rangeEndMs, interval.endMs + bufferMs)
    }));

    return mergeIntervals(expanded);
}

/**
 * Subtracts a list of exclusion intervals from a single window `[startMs, endMs]`.
 * Returns non-empty remaining segments, tracking whether any edge was trimmed by an exclusion.
 */
function subtractExclusionsFromWindow(window, exclusions) {
    let segments = [{ startMs: window.startMs, endMs: window.endMs, trimmed: false }];

    for (const excl of exclusions) {
        const nextSegments = [];

        for (const seg of segments) {
            // No overlap
            if (excl.endMs <= seg.startMs || excl.startMs >= seg.endMs) {
                nextSegments.push(seg);
                continue;
            }

            // Left remainder before exclusion
            if (excl.startMs > seg.startMs) {
                nextSegments.push({
                    startMs: seg.startMs,
                    endMs: excl.startMs,
                    trimmed: true
                });
            }

            // Right remainder after exclusion
            if (excl.endMs < seg.endMs) {
                nextSegments.push({
                    startMs: excl.endMs,
                    endMs: seg.endMs,
                    trimmed: true
                });
            }
        }

        segments = nextSegments;
        if (segments.length === 0) {
            break;
        }
    }

    return segments;
}

/**
 * Stage 3 & 4: Build daily availability windows in `timezone` respecting wake-up boundaries,
 * day-end boundaries, and lunch/dinner exclusions across the entire date range.
 */
export function buildDailyEligibleWindows({ rangeStartMs, rangeEndMs, timezone, parsedConfig }) {
    const startParts = getZonedDateParts(rangeStartMs, timezone);
    let currentDay = { year: startParts.year, month: startParts.month, day: startParts.day };

    const eligibleWindows = [];
    const mealIntervals = [];

    // Guard against unexpected infinite loops while iterating calendar days.
    for (let safetyCounter = 0; safetyCounter < 400; safetyCounter += 1) {
        const dayMidnightMs = zonedWallTimeToUtcMs({ ...currentDay, hour: 0, minute: 0 }, timezone);
        if (dayMidnightMs >= rangeEndMs) {
            break;
        }

        const wakeMs = zonedWallTimeToUtcMs(
            { ...currentDay, hour: parsedConfig.wake.hour, minute: parsedConfig.wake.minute },
            timezone
        );
        const endMs = zonedWallTimeToUtcMs(
            { ...currentDay, hour: parsedConfig.dayEnd.hour, minute: parsedConfig.dayEnd.minute },
            timezone
        );

        const clippedStart = Math.max(wakeMs, rangeStartMs);
        const clippedEnd = Math.min(endMs, rangeEndMs);

        const dayMeals = parsedConfig.meals
            .map((meal) => ({
                startMs: zonedWallTimeToUtcMs(
                    { ...currentDay, hour: meal.start.hour, minute: meal.start.minute },
                    timezone
                ),
                endMs: zonedWallTimeToUtcMs(
                    { ...currentDay, hour: meal.end.hour, minute: meal.end.minute },
                    timezone
                )
            }))
            .filter((m) => m.endMs > m.startMs);

        for (const meal of dayMeals) {
            const mStart = Math.max(meal.startMs, rangeStartMs);
            const mEnd = Math.min(meal.endMs, rangeEndMs);
            if (mEnd > mStart) {
                mealIntervals.push({ startMs: mStart, endMs: mEnd });
            }
        }

        if (clippedEnd > clippedStart) {
            const afterMeals = subtractExclusionsFromWindow(
                { startMs: clippedStart, endMs: clippedEnd },
                dayMeals
            );
            for (const seg of afterMeals) {
                eligibleWindows.push({ startMs: seg.startMs, endMs: seg.endMs });
            }
        }

        currentDay = addCalendarDays(currentDay, 1);
    }

    return {
        eligibleWindows,
        mealIntervals: mergeIntervals(mealIntervals)
    };
}

/**
 * Stage 5: Subtract buffered commitment zones from daily eligible windows and
 * drop intervals shorter than `minLearningDurationMinutes`.
 */
export function calculateAvailableIntervals(
    eligibleWindows,
    bufferedIntervals,
    { minLearningDurationMinutes, bufferMinutes }
) {
    const minDurationMs = minLearningDurationMinutes * 60 * 1000;
    const available = [];

    for (const window of eligibleWindows) {
        const segments = subtractExclusionsFromWindow(window, bufferedIntervals);

        for (const seg of segments) {
            if (seg.endMs - seg.startMs >= minDurationMs) {
                available.push({
                    startMs: seg.startMs,
                    endMs: seg.endMs,
                    bufferApplied: bufferMinutes > 0 && seg.trimmed
                });
            }
        }
    }

    available.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
    return available;
}

function intervalsOverlap(a, b) {
    return a.startMs < b.endMs && b.startMs < a.endMs;
}

/**
 * Stage 6: Defensive validation guaranteeing schedule invariants before persistence.
 */
export function validateScheduleMatrix({
    allocatedIntervals,
    unallocatedIntervals,
    bufferedIntervals,
    mealIntervals
}) {
    const seen = new Set();

    for (const block of allocatedIntervals) {
        if (block.endMs <= block.startMs) {
            throw new AppError("Schedule validation failed: invalid allocated interval", {
                statusCode: 500,
                code: "SCHEDULE_VALIDATION_FAILED"
            });
        }
        const key = `Allocated:${block.startMs}:${block.endMs}`;
        if (seen.has(key)) {
            throw new AppError("Schedule validation failed: duplicate allocated interval", {
                statusCode: 500,
                code: "SCHEDULE_VALIDATION_FAILED"
            });
        }
        seen.add(key);
    }

    for (let i = 0; i < unallocatedIntervals.length; i += 1) {
        const block = unallocatedIntervals[i];

        if (block.endMs <= block.startMs) {
            throw new AppError("Schedule validation failed: invalid unallocated interval", {
                statusCode: 500,
                code: "SCHEDULE_VALIDATION_FAILED"
            });
        }

        if (i > 0 && block.startMs < unallocatedIntervals[i - 1].endMs) {
            throw new AppError("Schedule validation failed: overlapping unallocated intervals", {
                statusCode: 500,
                code: "SCHEDULE_VALIDATION_FAILED"
            });
        }

        for (const protectedZone of bufferedIntervals) {
            if (intervalsOverlap(block, protectedZone)) {
                throw new AppError(
                    "Schedule validation failed: learning window overlaps buffered commitment",
                    {
                        statusCode: 500,
                        code: "SCHEDULE_VALIDATION_FAILED"
                    }
                );
            }
        }

        for (const meal of mealIntervals) {
            if (intervalsOverlap(block, meal)) {
                throw new AppError(
                    "Schedule validation failed: learning window overlaps meal exclusion",
                    {
                        statusCode: 500,
                        code: "SCHEDULE_VALIDATION_FAILED"
                    }
                );
            }
        }
    }
}

/**
 * Pure deterministic schedule-processing pipeline.
 * Identical inputs and config always produce identical allocated and unallocated intervals.
 */
export function generateScheduleMatrix({
    userId,
    timezone = "Asia/Kuala_Lumpur",
    rangeStart,
    rangeEnd,
    busyIntervals = [],
    config = {}
}) {
    assertValidTimeZone(timezone);

    const rangeStartMs = typeof rangeStart === "number" ? rangeStart : Date.parse(rangeStart);
    const rangeEndMs = typeof rangeEnd === "number" ? rangeEnd : Date.parse(rangeEnd);

    if (!Number.isFinite(rangeStartMs) || !Number.isFinite(rangeEndMs) || rangeEndMs <= rangeStartMs) {
        throw new AppError("Schedule rangeEnd must be later than rangeStart", {
            statusCode: 400,
            code: "INVALID_DATE_RANGE"
        });
    }

    const parsedConfig = validateAndMergeConfig(config);

    // 1. Normalize & merge busy intervals -> Allocated blocks
    const { allocatedIntervals, warnings } = normalizeBusyIntervals(
        busyIntervals,
        rangeStartMs,
        rangeEndMs
    );

    // 2. Apply 15-minute transition buffers before and after commitments
    const bufferedIntervals = applyTransitionBuffers(allocatedIntervals, {
        bufferMinutes: parsedConfig.bufferMinutes,
        rangeStartMs,
        rangeEndMs
    });

    // 3 & 4. Apply wake-up boundaries and exclude lunch & dinner
    const { eligibleWindows, mealIntervals } = buildDailyEligibleWindows({
        rangeStartMs,
        rangeEndMs,
        timezone,
        parsedConfig
    });

    // 5. Compute available Unallocated learning windows
    const unallocatedIntervals = calculateAvailableIntervals(eligibleWindows, bufferedIntervals, {
        minLearningDurationMinutes: parsedConfig.minLearningDurationMinutes,
        bufferMinutes: parsedConfig.bufferMinutes
    });

    // 6. Validate invariants before persistence
    validateScheduleMatrix({
        allocatedIntervals,
        unallocatedIntervals,
        bufferedIntervals,
        mealIntervals
    });

    const allocatedBlocks = allocatedIntervals.map((interval) => ({
        userId,
        startTime: new Date(interval.startMs).toISOString(),
        endTime: new Date(interval.endMs).toISOString(),
        slotType: "Allocated",
        bufferApplied: parsedConfig.bufferMinutes > 0
    }));

    const unallocatedBlocks = unallocatedIntervals.map((interval) => ({
        userId,
        startTime: new Date(interval.startMs).toISOString(),
        endTime: new Date(interval.endMs).toISOString(),
        slotType: "Unallocated",
        bufferApplied: interval.bufferApplied
    }));

    const blocks = [...allocatedBlocks, ...unallocatedBlocks].sort(
        (a, b) => Date.parse(a.startTime) - Date.parse(b.startTime) || a.slotType.localeCompare(b.slotType)
    );

    return {
        userId,
        timezone,
        rangeStart: new Date(rangeStartMs).toISOString(),
        rangeEnd: new Date(rangeEndMs).toISOString(),
        allocatedBlocks,
        unallocatedBlocks,
        blocks,
        warnings
    };
}
