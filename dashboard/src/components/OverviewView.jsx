import React, { useEffect, useMemo, useState } from "react";
import { StatusMessage } from "./StatusMessage.jsx";

const TASK_TYPE_ACTIVITY_PHRASES = {
    concept_recall: "a concept-recall exercise",
    multiple_choice: "a programming quiz",
    code_reading: "a code-reading exercise",
    output_prediction: "an output-prediction exercise",
    fill_in_blank: "a fill-in-the-blank exercise",
    bug_fix: "a bug-fixing exercise",
    logic_exercise: "a logic exercise"
};

function safeTimeZone(tz) {
    try {
        if (tz) {
            new Intl.DateTimeFormat("en-US", { timeZone: tz });
            return tz;
        }
    } catch {
        // Fallback to browser default
    }
    return undefined;
}

function formatDayKey(date, timeZone) {
    try {
        return new Intl.DateTimeFormat("en-CA", {
            timeZone,
            year: "numeric",
            month: "2-digit",
            day: "2-digit"
        }).format(date);
    } catch {
        return date.toISOString().slice(0, 10);
    }
}

function formatWeekdayShort(dayKey) {
    const [year, month, day] = dayKey.split("-").map(Number);
    const date = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
    return new Intl.DateTimeFormat("en-US", {
        weekday: "short",
        timeZone: "UTC"
    }).format(date);
}

function formatOpportunityDay(iso, timeZone, nowDate) {
    const target = new Date(iso);
    const targetKey = formatDayKey(target, timeZone);
    const todayKey = formatDayKey(nowDate, timeZone);
    const tomorrow = new Date(nowDate.getTime() + 24 * 60 * 60 * 1000);
    const tomorrowKey = formatDayKey(tomorrow, timeZone);

    const weekday = new Intl.DateTimeFormat("en-US", {
        weekday: "long",
        timeZone
    }).format(target);

    if (targetKey === todayKey) return `Today · ${weekday}`;
    if (targetKey === tomorrowKey) return `Tomorrow · ${weekday}`;

    const monthDay = new Intl.DateTimeFormat("en-US", {
        month: "short",
        day: "numeric",
        timeZone
    }).format(target);
    return `${weekday}, ${monthDay}`;
}

function formatTimeRange12h(startIso, endIso, timeZone) {
    try {
        const fmt = new Intl.DateTimeFormat("en-US", {
            timeZone,
            hour: "numeric",
            minute: "2-digit",
            hour12: true
        });
        return `${fmt.format(new Date(startIso))} – ${fmt.format(new Date(endIso))}`;
    } catch {
        return `${startIso} – ${endIso}`;
    }
}

function formatActivityTimestamp(iso, timeZone) {
    try {
        return new Intl.DateTimeFormat("en-US", {
            timeZone,
            month: "short",
            day: "numeric",
            hour: "numeric",
            minute: "2-digit",
            hour12: true
        }).format(new Date(iso));
    } catch {
        return iso;
    }
}

function formatPracticeTime(totalMin) {
    const rounded = Math.round((Number(totalMin) || 0) * 10) / 10;
    if (rounded <= 0) return "0 min";
    if (rounded >= 60) {
        const hours = Math.floor(rounded / 60);
        const mins = Math.round(rounded % 60);
        return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
    }
    return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)} min`;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function parseDayKeyToUtcNoon(dayKey) {
    const [year, month, day] = dayKey.split("-").map(Number);
    return Date.UTC(year, month - 1, day, 12, 0, 0);
}

function buildWeeklyBars(dailyProgress, timeZone, googleStatus) {
    const byDay = new Map();
    for (const entry of dailyProgress || []) {
        if (entry?.day) {
            byDay.set(entry.day, Number(entry.completed) || 0);
        }
    }

    const todayKey = formatDayKey(new Date(), timeZone);
    const todayNoon = parseDayKeyToUtcNoon(todayKey);

    let startNoon;
    const connectedMs =
        googleStatus?.connected && googleStatus?.connectedAt
            ? Date.parse(googleStatus.connectedAt)
            : NaN;

    if (Number.isFinite(connectedMs)) {
        // Anchor the current 7-day week to the day the user connected Google Calendar (e.g. Wed -> Tue)
        const connectedKey = formatDayKey(new Date(connectedMs), timeZone);
        const connectedNoon = parseDayKeyToUtcNoon(connectedKey);
        const diffDays = Math.floor((todayNoon - connectedNoon) / MS_PER_DAY);
        const weeksElapsed = diffDays >= 0 ? Math.floor(diffDays / 7) : 0;
        startNoon = connectedNoon + weeksElapsed * 7 * MS_PER_DAY;
    } else {
        // Default before connecting Google Calendar: Monday through Sunday of the current week
        const todayDow = new Date(todayNoon).getUTCDay(); // 0 = Sun, 1 = Mon, ...
        const daysSinceMonday = (todayDow + 6) % 7;
        startNoon = todayNoon - daysSinceMonday * MS_PER_DAY;
    }

    const days = [];
    for (let offset = 0; offset < 7; offset += 1) {
        const d = new Date(startNoon + offset * MS_PER_DAY);
        const key = d.toISOString().slice(0, 10);
        days.push({
            dayKey: key,
            label: formatWeekdayShort(key),
            completed: byDay.get(key) || 0
        });
    }

    return days;
}

function describeActivityEvent(event, tasksById) {
    const matchedTask = event.task_id ? tasksById.get(event.task_id) : null;
    const taskPhrase =
        (matchedTask?.task_type && TASK_TYPE_ACTIVITY_PHRASES[matchedTask.task_type]) ||
        "a programming exercise";

    switch (event.interaction_status) {
        case "completed":
            return matchedTask?.target_domain
                ? `Completed ${taskPhrase} in ${matchedTask.target_domain}`
                : `Completed ${taskPhrase}`;
        case "dismissed":
            return "Dismissed an exercise";
        case "skipped":
            return "Skipped an exercise";
        case "bypassed":
        case "hard_blocked":
        case "pending":
        default:
            return "Received a feed intervention";
    }
}

export function OverviewView({ api, user, onNavigate }) {
    const [analytics, setAnalytics] = useState(null);
    const [googleStatus, setGoogleStatus] = useState(null);
    const [scheduleBlocks, setScheduleBlocks] = useState([]);
    const [taskHistory, setTaskHistory] = useState([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");

    const timeZone = safeTimeZone(user?.timezone);

    useEffect(() => {
        let active = true;
        setLoading(true);
        setError("");

        const nowIso = new Date().toISOString();

        const historyPromise =
            typeof api.getTaskHistory === "function"
                ? api.getTaskHistory(user.userId, { limit: 15 }).catch(() => ({ tasks: [] }))
                : Promise.resolve({ tasks: [] });

        Promise.all([
            api.getAnalytics(user.userId),
            api.getGoogleStatus(user.userId).catch(() => ({ connected: false })),
            api
                .getSchedule(user.userId, { from: nowIso, slotType: "Unallocated" })
                .catch(() => ({ blocks: [] })),
            historyPromise
        ])
            .then(([analyticsRes, googleRes, scheduleRes, historyRes]) => {
                if (!active) return;
                setAnalytics(analyticsRes);
                setGoogleStatus(googleRes);
                setScheduleBlocks(Array.isArray(scheduleRes?.blocks) ? scheduleRes.blocks : []);
                setTaskHistory(Array.isArray(historyRes?.tasks) ? historyRes.tasks : []);
            })
            .catch((err) => {
                if (!active) return;
                setError(err.message || "Could not load your learning overview.");
            })
            .finally(() => {
                if (active) setLoading(false);
            });

        return () => {
            active = false;
        };
    }, [api, user.userId]);

    const weeklyBars = useMemo(
        () => buildWeeklyBars(analytics?.dailyProgress, timeZone, googleStatus),
        [analytics?.dailyProgress, timeZone, googleStatus]
    );

    const maxWeeklyCompleted = useMemo(
        () => Math.max(1, ...weeklyBars.map((d) => d.completed)),
        [weeklyBars]
    );

    const totalWeeklyCompleted = useMemo(
        () => weeklyBars.reduce((sum, d) => sum + d.completed, 0),
        [weeklyBars]
    );

    const upcomingOpportunities = useMemo(() => {
        const nowMs = Date.now();
        return scheduleBlocks
            .filter(
                (block) =>
                    block.slot_type === "Unallocated" &&
                    Number.isFinite(Date.parse(block.start_time)) &&
                    Date.parse(block.end_time) > nowMs
            )
            .sort((a, b) => Date.parse(a.start_time) - Date.parse(b.start_time))
            .slice(0, 3);
    }, [scheduleBlocks]);

    const tasksById = useMemo(() => {
        const map = new Map();
        for (const task of taskHistory) {
            if (task?.task_id) {
                map.set(task.task_id, task);
            }
        }
        return map;
    }, [taskHistory]);

    const recentEvents = useMemo(
        () => (Array.isArray(analytics?.recentEvents) ? analytics.recentEvents.slice(0, 8) : []),
        [analytics?.recentEvents]
    );

    if (loading) {
        return (
            <div className="space-y-8">
                <div>
                    <h1 className="text-2xl sm:text-[28px] font-semibold tracking-tight text-slate-900">
                        Your learning, at a glance.
                    </h1>
                    <p className="mt-1.5 text-sm text-slate-600">
                        A snapshot of your technical practice, upcoming learning windows, and recent activity.
                    </p>
                </div>
                <StatusMessage variant="loading">Loading your overview...</StatusMessage>
            </div>
        );
    }

    if (error) {
        return (
            <div className="space-y-6">
                <div>
                    <h1 className="text-2xl sm:text-[28px] font-semibold tracking-tight text-slate-900">
                        Your learning, at a glance.
                    </h1>
                    <p className="mt-1.5 text-sm text-slate-600">
                        A snapshot of your technical practice, upcoming learning windows, and recent activity.
                    </p>
                </div>
                <StatusMessage variant="error">{error}</StatusMessage>
            </div>
        );
    }

    const tasksCompleted = Number(analytics?.tasks?.completed) || 0;
    const practiceMinutes =
        (Number(analytics?.engagement?.t2EducationalMin) || 0) +
        (Number(analytics?.engagement?.t3WorkspaceMin) || 0);
    const workspaceLaunches = Number(analytics?.engagement?.workspaceLaunchSessions) || 0;
    const handoffAttempts = Number(analytics?.workspaceHandoffs?.totalAttempts) || 0;
    const handoffsOpened = Number(analytics?.workspaceHandoffs?.apparentlyOpened) || 0;
    const displayedWorkspaceLaunches =
        workspaceLaunches > 0
            ? workspaceLaunches
            : handoffsOpened > 0
              ? handoffsOpened
              : handoffAttempts;
    const workspaceLaunchesLabel =
        workspaceLaunches > 0
            ? "Coding sessions started"
            : handoffsOpened > 0
              ? "VS Code handoffs triggered"
              : handoffAttempts > 0
                ? "VS Code launch attempts"
                : "Coding sessions started";
    const focusStaminaIndex =
        analytics?.focusStaminaIndex !== null && analytics?.focusStaminaIndex !== undefined
            ? analytics.focusStaminaIndex
            : "—";

    const nowDate = new Date();
    const nextOpportunity = upcomingOpportunities[0] || null;
    const followingOpportunities = upcomingOpportunities.slice(1);

    return (
        <div className="space-y-10">
            {/* A. Page Introduction */}
            <div>
                <h1 className="text-2xl sm:text-[28px] font-semibold tracking-tight text-slate-900">
                    Your learning, at a glance.
                </h1>
                <p className="mt-1.5 text-sm leading-relaxed text-slate-600">
                    A snapshot of your technical practice, upcoming learning windows, and recent activity.
                </p>
            </div>

            {/* B. Key Progress Metrics */}
            <section aria-label="Key progress metrics">
                <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                    <div className="rounded-xl border border-slate-200 bg-white p-5">
                        <p className="text-xs font-medium text-slate-500">Tasks completed</p>
                        <p className="mt-2 text-2xl font-semibold text-slate-900 tabular-nums">
                            {tasksCompleted}
                        </p>
                        <p className="mt-1 text-xs text-slate-500">
                            {tasksCompleted === 1 ? "Exercise finished" : "Exercises finished"}
                        </p>
                    </div>

                    <div className="rounded-xl border border-slate-200 bg-white p-5">
                        <p className="text-xs font-medium text-slate-500">Practice time</p>
                        <p className="mt-2 text-2xl font-semibold text-slate-900 tabular-nums">
                            {formatPracticeTime(practiceMinutes)}
                        </p>
                        <p className="mt-1 text-xs text-slate-500">Recorded focus time</p>
                    </div>

                    <div className="rounded-xl border border-slate-200 bg-white p-5">
                        <p className="text-xs font-medium text-slate-500">Workspace launches</p>
                        <p className="mt-2 text-2xl font-semibold text-slate-900 tabular-nums">
                            {displayedWorkspaceLaunches}
                        </p>
                        <p className="mt-1 text-xs text-slate-500">{workspaceLaunchesLabel}</p>
                    </div>

                    <div className="rounded-xl border border-slate-200 bg-white p-5">
                        <p className="text-xs font-medium text-slate-500">Focus Stamina Index</p>
                        <p
                            className={`mt-2 text-2xl font-semibold tabular-nums ${
                                focusStaminaIndex === "—" ? "text-slate-400" : "text-forest-700"
                            }`}
                        >
                            {focusStaminaIndex}
                        </p>
                        <p className="mt-1 text-xs text-slate-500">
                            {focusStaminaIndex === "—"
                                ? "Needs session data"
                                : "Focus consistency score"}
                        </p>
                    </div>
                </div>
            </section>

            {/* C. Weekly Activity & D. Upcoming Learning Opportunities */}
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-stretch">
                {/* C. Weekly Activity */}
                <section
                    aria-labelledby="weekly-activity-heading"
                    className="lg:col-span-7 rounded-xl border border-slate-200 bg-white p-6 flex flex-col"
                >
                    <div className="flex items-baseline justify-between gap-4">
                        <div>
                            <h2
                                id="weekly-activity-heading"
                                className="text-base font-semibold text-slate-900"
                            >
                                Weekly activity
                            </h2>
                            <p className="mt-0.5 text-xs text-slate-500">
                                Completed exercises this week
                            </p>
                        </div>
                        <span className="text-xs font-medium text-slate-600 tabular-nums">
                            {totalWeeklyCompleted} completed
                        </span>
                    </div>

                    <div
                        className="mt-6 flex-1 min-h-[144px] grid grid-cols-7 gap-2 sm:gap-3 items-end pt-4"
                        role="img"
                        aria-label={`Weekly activity bar chart: ${totalWeeklyCompleted} completed exercises over 7 days`}
                    >
                        {weeklyBars.map((bar) => {
                            const heightPct =
                                bar.completed > 0
                                    ? Math.max(14, Math.round((bar.completed / maxWeeklyCompleted) * 100))
                                    : 4;
                            return (
                                <div
                                    key={bar.dayKey}
                                    className="h-full flex flex-col items-center justify-end gap-2"
                                >
                                    <span className="text-[11px] font-medium text-slate-500 tabular-nums">
                                        {bar.completed > 0 ? bar.completed : ""}
                                    </span>
                                    <div className="w-full flex-1 flex items-end justify-center">
                                        <div
                                            title={`${bar.label}: ${bar.completed} completed`}
                                            style={{ height: `${heightPct}%` }}
                                            className={`w-full max-w-[28px] rounded-t-md transition-colors duration-150 motion-reduce:transition-none ${
                                                bar.completed > 0
                                                    ? "bg-forest-600"
                                                    : "bg-slate-200"
                                            }`}
                                        />
                                    </div>
                                    <span className="text-xs text-slate-500">{bar.label}</span>
                                </div>
                            );
                        })}
                    </div>

                    {totalWeeklyCompleted === 0 && (
                        <p className="mt-4 pt-4 border-t border-slate-100 text-xs text-slate-500">
                            No completed exercises recorded this week yet. Your daily practice will
                            build here as you complete micro-tasks.
                        </p>
                    )}
                </section>

                {/* D. Upcoming Learning Opportunities */}
                <section
                    aria-labelledby="next-opportunity-heading"
                    className="lg:col-span-5 rounded-xl border border-slate-200 bg-white p-6 flex flex-col"
                >
                    <h2
                        id="next-opportunity-heading"
                        className="text-base font-semibold text-slate-900"
                    >
                        Your next learning opportunity
                    </h2>

                    {nextOpportunity ? (
                         <div className="mt-5 space-y-4">
                            <div className="relative overflow-hidden rounded-xl bg-forest-800 p-4 text-white">
                                <svg
                                    aria-hidden="true"
                                    className="pointer-events-none absolute inset-0 h-full w-full opacity-40 mix-blend-overlay"
                                >
                                    <filter id="scrollshift-opportunity-grain">
                                        <feTurbulence
                                            type="fractalNoise"
                                            baseFrequency="0.85"
                                            numOctaves="4"
                                            stitchTiles="stitch"
                                        />
                                        <feColorMatrix type="saturate" values="0" />
                                    </filter>
                                    <rect
                                        width="100%"
                                        height="100%"
                                        filter="url(#scrollshift-opportunity-grain)"
                                    />
                                </svg>

                                <div className="relative z-10">
                                    <p className="text-xs font-medium text-forest-100">
                                        {formatOpportunityDay(
                                            nextOpportunity.start_time,
                                            timeZone,
                                            nowDate
                                        )}
                                    </p>
                                    <p className="mt-1 text-lg font-semibold text-white tabular-nums">
                                        {formatTimeRange12h(
                                            nextOpportunity.start_time,
                                            nextOpportunity.end_time,
                                            timeZone
                                        )}
                                    </p>
                                </div>
                            </div>



                            {followingOpportunities.length > 0 && (
                                <div className="space-y-2 pt-1">
                                    <p className="text-xs font-medium text-slate-500">
                                        Also coming up
                                    </p>
                                    <ul className="divide-y divide-slate-100">
                                        {followingOpportunities.map((block) => (
                                            <li
                                                key={block.event_id}
                                                className="py-2 flex items-center justify-between gap-3 text-xs"
                                            >
                                                <span className="text-slate-600">
                                                    {formatOpportunityDay(
                                                        block.start_time,
                                                        timeZone,
                                                        nowDate
                                                    )}
                                                </span>
                                                <span className="font-medium text-slate-900 tabular-nums shrink-0">
                                                    {formatTimeRange12h(
                                                        block.start_time,
                                                        block.end_time,
                                                        timeZone
                                                    )}
                                                </span>
                                            </li>
                                        ))}
                                    </ul>
                                </div>
                            )}

                            <div className="pt-2">
                                <button
                                    type="button"
                                    onClick={() => onNavigate("schedule")}
                                    className="text-xs font-medium text-forest-600 hover:text-forest-700 hover:underline underline-offset-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-forest-600 rounded"
                                >
                                    View full schedule
                                </button>
                            </div>
                        </div>
                    ) : (
                        <div className="mt-5 space-y-4">
                            <p className="text-sm leading-relaxed text-slate-600">
                                {googleStatus?.connected
                                    ? "No upcoming learning windows are scheduled yet. Visit your Schedule to refresh your available time."
                                    : "Connect your calendar on the Schedule page so ScrollShift can highlight your next free windows for practice."}
                            </p>
                            <button
                                type="button"
                                onClick={() => onNavigate("schedule")}
                                className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 transition-colors duration-150 motion-reduce:transition-none hover:bg-slate-50 hover:border-slate-400 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-forest-600"
                            >
                                Go to Schedule
                            </button>
                        </div>
                    )}
                </section>
            </div>

            {/* E. Recent Practice Activity */}
            <section
                aria-labelledby="recent-activity-heading"
                className="pt-2 border-t border-slate-200"
            >
                <div className="pt-6">
                    <h2
                        id="recent-activity-heading"
                        className="text-base font-semibold text-slate-900"
                    >
                        Recent practice activity
                    </h2>
                    <p className="mt-0.5 text-xs text-slate-500">
                        Chronological log of your completed exercises and interventions
                    </p>

                    {recentEvents.length === 0 ? (
                        <div className="mt-5 rounded-xl border border-dashed border-slate-300 bg-white/60 px-6 py-8 text-center">
                            <p className="text-sm text-slate-600">
                                Your practice activity will appear here as you use ScrollShift.
                            </p>
                        </div>
                    ) : (
                        <ul className="mt-5 divide-y divide-slate-200 border-t border-b border-slate-200 bg-white rounded-xl overflow-hidden border-x">
                            {recentEvents.map((event) => {
                                const isCompleted = event.interaction_status === "completed";
                                return (
                                    <li
                                        key={event.event_id}
                                        className="px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-1.5"
                                    >
                                        <div className="flex items-center gap-3 min-w-0">
                                            <span
                                                aria-hidden="true"
                                                className={`h-2 w-2 rounded-full shrink-0 ${
                                                    isCompleted
                                                        ? "bg-forest-600"
                                                        : "bg-slate-300"
                                                }`}
                                            />
                                            <span className="text-sm text-slate-900 truncate">
                                                {describeActivityEvent(event, tasksById)}
                                            </span>
                                        </div>
                                        <span className="text-xs text-slate-500 tabular-nums shrink-0 pl-5 sm:pl-0">
                                            {formatActivityTimestamp(
                                                event.trigger_timestamp,
                                                timeZone
                                            )}
                                        </span>
                                    </li>
                                );
                            })}
                        </ul>
                    )}
                </div>
            </section>
        </div>
    );
}
