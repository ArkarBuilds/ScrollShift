import { getTaskCountsForUser } from "../queries/task.queries.js";
import { getUserProfileById } from "../queries/user.queries.js";
import {
    getInterceptionEventsForAnalytics,
    getResolvedMicroTasksForAnalytics,
    getScrollReflectionEventsForUser,
    getTelemetrySessionsForAnalytics,
    getWorkspaceLaunchEventsForUser,
    insertInterceptionEvent,
    insertInterceptionEventIdempotent,
    insertTelemetrySession,
    insertTelemetrySessionIdempotent,
    upsertScrollReflectionEvent,
    upsertWorkspaceLaunchEvent
} from "../queries/telemetry.queries.js";
import {
    addCalendarDays,
    assertValidTimeZone,
    getZonedDateParts
} from "../utils/timezone.js";
import { AppError } from "../utils/app-error.js";

const VALID_RANGES = new Set(["7d", "30d", "all"]);

// Periodic telemetry flushes (e.g. 60s VS Code T3 drains and adjacent Chrome T1/T2 drains)
// within 10 minutes belong to the same continuous focus session.
export const FOCUS_SESSION_GAP_MS = 10 * 60 * 1000;

export function coalesceFocusSessions(sessions = [], timeZone = "Asia/Kuala_Lumpur") {
    const segments = sessions
        .map((session) => {
            const t1 = Number(session.t1_distraction_min) || 0;
            const t2 = Number(session.t2_educational_min) || 0;
            const t3 = Number(session.t3_workspace_min) || 0;
            const wlr = Boolean(session.wlr_flag);
            const startMs = Date.parse(session.start_timestamp);
            const rawEndMs = session.end_timestamp ? Date.parse(session.end_timestamp) : NaN;
            const durationMs = Math.max(0, (t1 + t2 + t3) * 60 * 1000);
            const endMs =
                Number.isFinite(rawEndMs) && rawEndMs >= startMs
                    ? rawEndMs
                    : Number.isFinite(startMs)
                      ? startMs + durationMs
                      : NaN;
            const dayKey = getLocalDayKey(session.start_timestamp, timeZone);

            return {
                ...session,
                t1,
                t2,
                t3,
                wlr,
                startMs,
                endMs,
                dayKey
            };
        })
        .sort((a, b) => {
            const aTime = Number.isFinite(a.startMs) ? a.startMs : 0;
            const bTime = Number.isFinite(b.startMs) ? b.startMs : 0;
            return aTime - bTime;
        });

    const distinct = [];

    for (const seg of segments) {
        const prev = distinct[distinct.length - 1];
        const canMerge =
            prev &&
            Number.isFinite(prev.endMs) &&
            Number.isFinite(seg.startMs) &&
            seg.startMs - prev.endMs <= FOCUS_SESSION_GAP_MS;

        if (canMerge) {
            prev.endMs = Math.max(prev.endMs, seg.endMs);
            prev.t1 += seg.t1;
            prev.t2 += seg.t2;
            prev.t3 += seg.t3;
            prev.wlr = prev.wlr || seg.wlr;
            prev.segmentCount += 1;
        } else {
            distinct.push({
                start_timestamp: seg.start_timestamp,
                end_timestamp: seg.end_timestamp,
                startMs: seg.startMs,
                endMs: seg.endMs,
                dayKey: seg.dayKey,
                t1: seg.t1,
                t2: seg.t2,
                t3: seg.t3,
                wlr: seg.wlr,
                segmentCount: 1
            });
        }
    }

    return distinct;
}

export const CANONICAL_TASK_TYPES = [
    "concept_recall",
    "multiple_choice",
    "code_reading",
    "output_prediction",
    "fill_in_blank",
    "bug_fix",
    "logic_exercise"
];

const WEEKDAYS_MON_TO_SUN = [
    { weekdayIndex: 1, label: "Monday", shortLabel: "Mon" },
    { weekdayIndex: 2, label: "Tuesday", shortLabel: "Tue" },
    { weekdayIndex: 3, label: "Wednesday", shortLabel: "Wed" },
    { weekdayIndex: 4, label: "Thursday", shortLabel: "Thu" },
    { weekdayIndex: 5, label: "Friday", shortLabel: "Fri" },
    { weekdayIndex: 6, label: "Saturday", shortLabel: "Sat" },
    { weekdayIndex: 0, label: "Sunday", shortLabel: "Sun" }
];

const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function pad2(n) {
    return String(n).padStart(2, "0");
}

function toDayKey({ year, month, day }) {
    return `${year}-${pad2(month)}-${pad2(day)}`;
}

function parseDayKey(dayKey) {
    const [year, month, day] = dayKey.split("-").map(Number);
    return { year, month, day };
}

function dayKeyToUtcMs(dayKey) {
    const { year, month, day } = parseDayKey(dayKey);
    return Date.UTC(year, month - 1, day, 12, 0, 0);
}

function diffDays(startKey, endKey) {
    return Math.round((dayKeyToUtcMs(endKey) - dayKeyToUtcMs(startKey)) / (24 * 60 * 60 * 1000));
}

function getWeekdayFromDayKey(dayKey) {
    return new Date(dayKeyToUtcMs(dayKey)).getUTCDay(); // 0 = Sun, 1 = Mon, ...
}

function getWeekStartDayKey(dayKey) {
    const dow = getWeekdayFromDayKey(dayKey);
    const daysSinceMonday = (dow + 6) % 7;
    return toDayKey(addCalendarDays(parseDayKey(dayKey), -daysSinceMonday));
}

function formatDayShortLabel(dayKey, includeWeekday = false) {
    const { month, day } = parseDayKey(dayKey);
    if (includeWeekday) {
        return WEEKDAY_SHORT[getWeekdayFromDayKey(dayKey)];
    }
    return `${MONTH_SHORT[month - 1]} ${day}`;
}

function getLocalDayKey(timestamp, timeZone) {
    const ms = timestamp instanceof Date ? timestamp.getTime() : Date.parse(timestamp);
    if (!Number.isFinite(ms)) {
        return null;
    }
    const parts = getZonedDateParts(ms, timeZone);
    return toDayKey(parts);
}

function computeFsi(t1, t2, t3) {
    const weightedFocus = t2 + 2.5 * t3;
    const denominator = t1 + weightedFocus;
    if (denominator <= 0) return null;
    const raw = (weightedFocus / denominator) * 100;
    const clamped = Math.min(100, Math.max(0, raw));
    return Number(clamped.toFixed(1));
}

function computeRate(numerator, denominator) {
    if (!denominator || denominator <= 0) return null;
    return Number(((numerator / denominator) * 100).toFixed(1));
}

function isDashboardPracticeEvent(event) {
    return String(event?.target_url || "").trim().toUpperCase() === "DASHBOARD_PRACTICE";
}

function buildBuckets({ range, todayKey, earliestActivityKey }) {
    if (range === "7d") {
        const startParts = addCalendarDays(parseDayKey(todayKey), -6);
        const buckets = [];
        for (let i = 0; i < 7; i += 1) {
            const key = toDayKey(addCalendarDays(startParts, i));
            buckets.push({
                key,
                label: formatDayShortLabel(key, true),
                startDate: key,
                endDate: key
            });
        }
        return { granularity: "day", startDate: buckets[0].startDate, endDate: todayKey, buckets };
    }

    if (range === "30d") {
        const startParts = addCalendarDays(parseDayKey(todayKey), -29);
        const buckets = [];
        for (let i = 0; i < 30; i += 1) {
            const key = toDayKey(addCalendarDays(startParts, i));
            buckets.push({
                key,
                label: formatDayShortLabel(key, false),
                startDate: key,
                endDate: key
            });
        }
        return { granularity: "day", startDate: buckets[0].startDate, endDate: todayKey, buckets };
    }

    // range === "all"
    const defaultStartKey = toDayKey(addCalendarDays(parseDayKey(todayKey), -6));
    const effectiveStartKey =
        earliestActivityKey && earliestActivityKey < defaultStartKey
            ? earliestActivityKey
            : defaultStartKey;
    const spanDays = Math.max(0, diffDays(effectiveStartKey, todayKey));

    if (spanDays <= 30) {
        const startParts = parseDayKey(effectiveStartKey);
        const buckets = [];
        for (let i = 0; i <= spanDays; i += 1) {
            const key = toDayKey(addCalendarDays(startParts, i));
            buckets.push({
                key,
                label: formatDayShortLabel(key, spanDays <= 6),
                startDate: key,
                endDate: key
            });
        }
        return { granularity: "day", startDate: buckets[0].startDate, endDate: todayKey, buckets };
    }

    // Weekly aggregation for spans > 31 days
    const firstWeekStart = getWeekStartDayKey(effectiveStartKey);
    const lastWeekStart = getWeekStartDayKey(todayKey);
    const buckets = [];
    let cursor = firstWeekStart;
    while (cursor <= lastWeekStart) {
        const weekEnd = toDayKey(addCalendarDays(parseDayKey(cursor), 6));
        const clampedEnd = weekEnd > todayKey ? todayKey : weekEnd;
        buckets.push({
            key: cursor,
            label: formatDayShortLabel(cursor, false),
            startDate: cursor,
            endDate: clampedEnd
        });
        cursor = toDayKey(addCalendarDays(parseDayKey(cursor), 7));
    }

    return { granularity: "week", startDate: effectiveStartKey, endDate: todayKey, buckets };
}

/**
 * Computes real behavioural analytics from PostgreSQL telemetry & task data.
 * Never invents metrics: returns `hasData: false` and `null` ratios when insufficient data exists.
 *
 * Focus Stamina Index:
 *   FSI = ((T2 + 2.5 * T3) / (T1 + T2 + 2.5 * T3)) * 100
 */
export function createAnalyticsService({
    nowFn = () => new Date(),
    defaultTimezone = "Asia/Kuala_Lumpur"
} = {}) {
    async function recordInterceptionEvent(db, payload) {
        return insertInterceptionEvent(db, payload);
    }

    async function recordInterceptionEventWithStatus(db, payload) {
        return insertInterceptionEventIdempotent(db, payload);
    }

    async function recordTelemetrySession(db, payload) {
        return insertTelemetrySession(db, payload);
    }

    async function recordTelemetrySessionWithStatus(db, payload) {
        return insertTelemetrySessionIdempotent(db, payload);
    }

    async function recordReflectionEvent(db, payload) {
        if (payload?.requireTaskPivot && payload?.responseChoice === "intentional_browsing") {
            throw new AppError(
                "Task pivot is required for Week 4 reflection prompts.",
                {
                    statusCode: 400,
                    code: "TASK_PIVOT_REQUIRED"
                }
            );
        }
        return upsertScrollReflectionEvent(db, payload);
    }

    async function getReflectionEvents(db, { userId, limit = 50 }) {
        return getScrollReflectionEventsForUser(db, userId, limit);
    }

    async function recordWorkspaceLaunchEvent(db, payload) {
        return upsertWorkspaceLaunchEvent(db, payload);
    }

    async function getWorkspaceLaunchEvents(db, { userId, limit = 50 }) {
        return getWorkspaceLaunchEventsForUser(db, userId, limit);
    }

    async function getBehaviouralAnalytics(db, { userId, range = "7d", timezone = null }) {
        const normalizedRange = range || "7d";
        if (!VALID_RANGES.has(normalizedRange)) {
            throw new AppError(`Invalid analytics range "${normalizedRange}". Expected 7d, 30d, or all.`, {
                statusCode: 400,
                code: "INVALID_RANGE"
            });
        }

        const [userProfile, events, sessions, taskCounts, resolvedTasks, workspaceLaunchEvents] =
            await Promise.all([
                getUserProfileById(db, userId),
                getInterceptionEventsForAnalytics(db, userId),
                getTelemetrySessionsForAnalytics(db, userId),
                getTaskCountsForUser(db, userId),
                getResolvedMicroTasksForAnalytics(db, userId),
                getWorkspaceLaunchEventsForUser(db, userId, 200)
            ]);

        const resolvedTimezone = timezone || userProfile?.timezone || defaultTimezone;
        assertValidTimeZone(resolvedTimezone);

        const nowDate = nowFn();
        const nowMs = nowDate instanceof Date ? nowDate.getTime() : Number(nowDate);
        const todayKey = getLocalDayKey(new Date(nowMs), resolvedTimezone);

        // Exclude non-extension dashboard practice events (including any legacy rows)
        // so Interventions and Completed-after-intervention reflect only Chrome extension feed prompts.
        const extensionEvents = events.filter((event) => !isDashboardPracticeEvent(event));

        // 1. Raw interception status counts & latency
        const statusCounts = {
            pending: 0,
            completed: 0,
            dismissed: 0,
            skipped: 0,
            bypassed: 0,
            hard_blocked: 0
        };
        let latencySum = 0;
        let latencyCount = 0;

        // Deduplicated task outcome tracking across both extension interception_events and micro_tasks.
        // Keyed by `task:<task_id>` when a task_id exists, or `event:<event_id>` otherwise.
        // Precedence: "completed" supersedes any non-completed attempt for the same task_id.
        const outcomeMap = new Map();
        const completedInterventionKeys = new Map(); // key -> earliest localDayKey
        const allActivityDayKeys = [];

        for (const event of extensionEvents) {
            const status = event.interaction_status;
            if (status in statusCounts) {
                statusCounts[status] += 1;
            }
            if (event.response_latency_ms !== null && event.response_latency_ms !== undefined) {
                latencySum += Number(event.response_latency_ms);
                latencyCount += 1;
            }

            const dayKey = getLocalDayKey(event.trigger_timestamp, resolvedTimezone);
            if (dayKey) {
                allActivityDayKeys.push(dayKey);
            }

            if (status === "completed" || status === "dismissed" || status === "skipped" || status === "bypassed") {
                const outcomeKey = event.task_id ? `task:${event.task_id}` : `event:${event.event_id}`;
                const existing = outcomeMap.get(outcomeKey);

                if (status === "completed") {
                    if (!existing || existing.status !== "completed") {
                        outcomeMap.set(outcomeKey, {
                            status: "completed",
                            dayKey,
                            timestamp: event.trigger_timestamp,
                            fromIntervention: true
                        });
                    }
                    if (!completedInterventionKeys.has(outcomeKey)) {
                        completedInterventionKeys.set(outcomeKey, dayKey);
                    }
                } else if (!existing) {
                    outcomeMap.set(outcomeKey, {
                        status,
                        dayKey,
                        timestamp: event.trigger_timestamp,
                        fromIntervention: true
                    });
                }
            }
        }

        // Merge resolved micro_tasks so direct dashboard completions/dismissals without
        // interception_events are still reflected accurately and never double-counted.
        const completedTasksByType = new Map(CANONICAL_TASK_TYPES.map((t) => [t, 0]));
        const resolvedTasksById = new Map();

        for (const task of resolvedTasks) {
            resolvedTasksById.set(task.task_id, task);
            const taskDayKey = getLocalDayKey(task.updated_at || task.created_at, resolvedTimezone);
            const outcomeKey = `task:${task.task_id}`;
            const existing = outcomeMap.get(outcomeKey);

            if (task.status === "completed") {
                if (task.task_type && completedTasksByType.has(task.task_type)) {
                    completedTasksByType.set(
                        task.task_type,
                        completedTasksByType.get(task.task_type) + 1
                    );
                }
                if (!existing || existing.status !== "completed") {
                    outcomeMap.set(outcomeKey, {
                        status: "completed",
                        dayKey: taskDayKey,
                        timestamp: task.updated_at || task.created_at,
                        fromIntervention: false
                    });
                }
                if (taskDayKey) {
                    allActivityDayKeys.push(taskDayKey);
                }
            } else if (task.status === "dismissed") {
                if (!existing) {
                    outcomeMap.set(outcomeKey, {
                        status: "dismissed",
                        dayKey: taskDayKey,
                        timestamp: task.updated_at || task.created_at,
                        fromIntervention: false
                    });
                }
                if (taskDayKey) {
                    allActivityDayKeys.push(taskDayKey);
                }
            }
        }

        // 2. Lifetime telemetry_sessions aggregation (coalesced into distinct focus sessions)
        const distinctSessions = coalesceFocusSessions(sessions, resolvedTimezone);

        let t1Total = 0;
        let t2Total = 0;
        let t3Total = 0;
        let workspaceLaunchSessions = 0;

        for (const session of distinctSessions) {
            if (session.dayKey) {
                allActivityDayKeys.push(session.dayKey);
            }
            t1Total += session.t1;
            t2Total += session.t2;
            t3Total += session.t3;
            if (session.wlr) workspaceLaunchSessions += 1;
        }

        const totalInterceptions = extensionEvents.length;
        const sessionCount = distinctSessions.length;

        let deduplicatedCompleted = 0;
        let deduplicatedAttempted = 0;
        let dashboardPracticeCompleted = 0;
        for (const [outcomeKey, outcome] of outcomeMap.entries()) {
            deduplicatedAttempted += 1;
            if (outcome.status === "completed") {
                deduplicatedCompleted += 1;
                if (!completedInterventionKeys.has(outcomeKey)) {
                    dashboardPracticeCompleted += 1;
                }
            }
        }

        const focusStaminaIndex = computeFsi(t1Total, t2Total, t3Total);
        const taskCompletionRate = computeRate(deduplicatedCompleted, deduplicatedAttempted);
        const workspaceLaunchRate = computeRate(workspaceLaunchSessions, sessionCount);
        const practiceTimeMin = Number((t2Total + t3Total).toFixed(2));
        const interventionsCompleted = completedInterventionKeys.size;

        const workspaceHandoffs = {
            totalAttempts: workspaceLaunchEvents.length,
            apparentlyOpened: 0,
            returnedToBrowser: 0,
            outcomeUnknown: 0,
            failed: 0,
            initiatedOnly: 0
        };
        for (const wsEvent of workspaceLaunchEvents) {
            if (wsEvent.launch_outcome === "apparently_opened") {
                workspaceHandoffs.apparentlyOpened += 1;
            } else if (wsEvent.launch_outcome === "returned_to_browser") {
                workspaceHandoffs.apparentlyOpened += 1;
                workspaceHandoffs.returnedToBrowser += 1;
            } else if (wsEvent.launch_outcome === "outcome_unknown") {
                workspaceHandoffs.outcomeUnknown += 1;
            } else if (wsEvent.launch_outcome === "failed") {
                workspaceHandoffs.failed += 1;
            } else if (wsEvent.launch_outcome === "initiated") {
                workspaceHandoffs.initiatedOnly += 1;
            }
        }

        const hasData =
            totalInterceptions > 0 ||
            sessionCount > 0 ||
            taskCounts.completed > 0 ||
            taskCounts.dismissed > 0 ||
            workspaceHandoffs.totalAttempts > 0;

        // 3. Timezone-aware dailyProgress (last 14 active days, backward-compatible with OverviewView)
        const dailyMap = new Map();
        const ensureDaily = (dayKey) => {
            if (!dailyMap.has(dayKey)) {
                dailyMap.set(dayKey, { day: dayKey, total: 0, completed: 0, dismissed: 0 });
            }
            return dailyMap.get(dayKey);
        };

        for (const event of extensionEvents) {
            const dayKey = getLocalDayKey(event.trigger_timestamp, resolvedTimezone);
            if (!dayKey) continue;
            const entry = ensureDaily(dayKey);
            entry.total += 1;
            if (event.interaction_status === "dismissed") {
                entry.dismissed += 1;
            }
        }
        // Populate deduplicated completed counts per local day
        for (const outcome of outcomeMap.values()) {
            if (outcome.status === "completed" && outcome.dayKey) {
                const entry = ensureDaily(outcome.dayKey);
                entry.completed += 1;
                if (entry.total < entry.completed) {
                    entry.total = entry.completed;
                }
            }
        }

        const dailyProgress = Array.from(dailyMap.values())
            .sort((a, b) => a.day.localeCompare(b.day))
            .slice(-14);

        const recentEvents = extensionEvents.slice(-20).reverse();

        // 4. Period-scoped series for Learning Activity & Behavioural Improvement
        const earliestActivityKey =
            allActivityDayKeys.length > 0
                ? allActivityDayKeys.reduce((min, key) => (key < min ? key : min), allActivityDayKeys[0])
                : null;

        const { granularity, startDate, endDate, buckets } = buildBuckets({
            range: normalizedRange,
            todayKey,
            earliestActivityKey
        });

        const bucketMap = new Map();
        for (const bucket of buckets) {
            bucketMap.set(bucket.key, {
                ...bucket,
                tasksCompleted: 0,
                practiceTimeMin: 0,
                interventions: 0,
                interventionsCompleted: 0,
                dashboardPracticeCompleted: 0,
                sessionCount: 0,
                workspaceLaunches: 0,
                t1DistractionMin: 0,
                t2EducationalMin: 0,
                t3WorkspaceMin: 0
            });
        }

        const findBucket = (dayKey) => {
            if (!dayKey || dayKey < startDate || dayKey > endDate) {
                return null;
            }
            const lookupKey = granularity === "week" ? getWeekStartDayKey(dayKey) : dayKey;
            return bucketMap.get(lookupKey) || null;
        };

        for (const [outcomeKey, outcome] of outcomeMap.entries()) {
            if (outcome.status !== "completed" || !outcome.dayKey) continue;
            const bucket = findBucket(outcome.dayKey);
            if (bucket) {
                bucket.tasksCompleted += 1;
                if (!completedInterventionKeys.has(outcomeKey)) {
                    bucket.dashboardPracticeCompleted += 1;
                }
            }
        }

        for (const event of extensionEvents) {
            const dayKey = getLocalDayKey(event.trigger_timestamp, resolvedTimezone);
            const bucket = findBucket(dayKey);
            if (bucket) {
                bucket.interventions += 1;
            }
        }

        for (const dayKey of completedInterventionKeys.values()) {
            const bucket = findBucket(dayKey);
            if (bucket) {
                bucket.interventionsCompleted += 1;
            }
        }

        for (const session of distinctSessions) {
            const bucket = findBucket(session.dayKey);
            if (!bucket) continue;
            bucket.sessionCount += 1;
            bucket.t1DistractionMin += session.t1;
            bucket.t2EducationalMin += session.t2;
            bucket.t3WorkspaceMin += session.t3;
            bucket.practiceTimeMin += session.t2 + session.t3;
            if (session.wlr) {
                bucket.workspaceLaunches += 1;
            }
        }

        const activitySeries = [];
        const behaviouralTrend = [];

        let periodTasksCompleted = 0;
        let periodInterventions = 0;
        let periodInterventionsCompleted = 0;
        let periodDashboardPracticeCompleted = 0;
        let periodSessionCount = 0;
        let periodWorkspaceLaunches = 0;
        let periodT1 = 0;
        let periodT2 = 0;
        let periodT3 = 0;

        for (const bucket of bucketMap.values()) {
            const roundedPracticeMin = Number(bucket.practiceTimeMin.toFixed(2));
            periodTasksCompleted += bucket.tasksCompleted;
            periodInterventions += bucket.interventions;
            periodInterventionsCompleted += bucket.interventionsCompleted;
            periodDashboardPracticeCompleted += bucket.dashboardPracticeCompleted;
            periodSessionCount += bucket.sessionCount;
            periodWorkspaceLaunches += bucket.workspaceLaunches;
            periodT1 += bucket.t1DistractionMin;
            periodT2 += bucket.t2EducationalMin;
            periodT3 += bucket.t3WorkspaceMin;

            activitySeries.push({
                key: bucket.key,
                label: bucket.label,
                startDate: bucket.startDate,
                endDate: bucket.endDate,
                tasksCompleted: bucket.tasksCompleted,
                practiceTimeMin: roundedPracticeMin,
                interventions: bucket.interventions,
                interventionsCompleted: bucket.interventionsCompleted,
                dashboardPracticeCompleted: bucket.dashboardPracticeCompleted
            });

            if (bucket.sessionCount > 0) {
                behaviouralTrend.push({
                    key: bucket.key,
                    label: bucket.label,
                    startDate: bucket.startDate,
                    endDate: bucket.endDate,
                    sessionCount: bucket.sessionCount,
                    focusStaminaIndex: computeFsi(
                        bucket.t1DistractionMin,
                        bucket.t2EducationalMin,
                        bucket.t3WorkspaceMin
                    ),
                    workspaceLaunchRate: computeRate(bucket.workspaceLaunches, bucket.sessionCount),
                    workspaceLaunches: bucket.workspaceLaunches,
                    t1DistractionMin: Number(bucket.t1DistractionMin.toFixed(2)),
                    t2EducationalMin: Number(bucket.t2EducationalMin.toFixed(2)),
                    t3WorkspaceMin: Number(bucket.t3WorkspaceMin.toFixed(2))
                });
            }
        }

        // 5. Practice Breakdown: Task Type & Day of Week (completed exercises only)
        const totalTypedCompleted = Array.from(completedTasksByType.values()).reduce(
            (sum, count) => sum + count,
            0
        );
        const taskTypeBreakdown = CANONICAL_TASK_TYPES.map((taskType) => {
            const count = completedTasksByType.get(taskType) || 0;
            return {
                taskType,
                count,
                sharePct: totalTypedCompleted > 0 ? Math.round((count / totalTypedCompleted) * 100) : 0
            };
        });

        const weekdayCounts = new Map(WEEKDAYS_MON_TO_SUN.map((d) => [d.weekdayIndex, 0]));
        for (const outcome of outcomeMap.values()) {
            if (outcome.status !== "completed" || !outcome.dayKey) continue;
            const dow = getWeekdayFromDayKey(outcome.dayKey);
            weekdayCounts.set(dow, (weekdayCounts.get(dow) || 0) + 1);
        }

        const weekdayBreakdown = WEEKDAYS_MON_TO_SUN.map((day) => ({
            ...day,
            count: weekdayCounts.get(day.weekdayIndex) || 0
        }));

        return {
            userId,
            hasData,
            range: normalizedRange,
            timezone: resolvedTimezone,
            focusStaminaIndex,
            taskCompletionRate,
            workspaceLaunchRate,
            averageResponseLatencyMs: latencyCount > 0 ? Math.round(latencySum / latencyCount) : null,
            interventions: {
                total: totalInterceptions,
                ...statusCounts,
                completedExercises: interventionsCompleted
            },
            tasks: taskCounts,
            workspaceHandoffs,
            engagement: {
                sessionCount,
                t1DistractionMin: Number(t1Total.toFixed(2)),
                t2EducationalMin: Number(t2Total.toFixed(2)),
                t3WorkspaceMin: Number(t3Total.toFixed(2)),
                workspaceLaunchSessions
            },
            dailyProgress,
            recentEvents,
            overall: {
                tasksCompleted: deduplicatedCompleted,
                attemptedTasks: deduplicatedAttempted,
                taskCompletionRate,
                practiceTimeMin,
                workspaceLaunches: workspaceLaunchSessions,
                focusStaminaIndex,
                interventions: totalInterceptions,
                interventionsCompleted,
                dashboardPracticeCompleted,
                workspaceLaunchRate,
                sessionCount
            },
            period: {
                range: normalizedRange,
                granularity,
                startDate,
                endDate,
                tasksCompleted: periodTasksCompleted,
                practiceTimeMin: Number((periodT2 + periodT3).toFixed(2)),
                interventions: periodInterventions,
                interventionsCompleted: periodInterventionsCompleted,
                dashboardPracticeCompleted: periodDashboardPracticeCompleted,
                sessionCount: periodSessionCount,
                workspaceLaunches: periodWorkspaceLaunches,
                focusStaminaIndex: computeFsi(periodT1, periodT2, periodT3),
                workspaceLaunchRate: computeRate(periodWorkspaceLaunches, periodSessionCount),
                hasPracticeTime: periodSessionCount > 0
            },
            activitySeries,
            behaviouralTrend,
            taskTypeBreakdown,
            weekdayBreakdown
        };
    }

    return {
        recordInterceptionEvent,
        recordInterceptionEventWithStatus,
        recordTelemetrySession,
        recordTelemetrySessionWithStatus,
        recordReflectionEvent,
        getReflectionEvents,
        recordWorkspaceLaunchEvent,
        getWorkspaceLaunchEvents,
        getBehaviouralAnalytics
    };
}
