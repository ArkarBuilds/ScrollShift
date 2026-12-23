import React, { useEffect, useMemo, useState } from "react";
import { SummaryMetricCard } from "./progress/SummaryMetricCard.jsx";
import { LearningActivityChart } from "./progress/LearningActivityChart.jsx";
import { BehaviouralImprovementSection } from "./progress/BehaviouralImprovementSection.jsx";
import { PracticeBreakdownSection } from "./progress/PracticeBreakdownSection.jsx";
import { StatusMessage } from "./StatusMessage.jsx";
import {
    formatPercent,
    formatPracticeTime,
    formatScore
} from "./progress/formatters.js";

function buildFallbackSevenDaySeries(dailyProgress = []) {
    const byDay = new Map();
    for (const item of dailyProgress || []) {
        if (item?.day) {
            byDay.set(item.day, Number(item.completed) || 0);
        }
    }

    const weekdayFmt = new Intl.DateTimeFormat("en-US", {
        weekday: "short",
        timeZone: "UTC"
    });
    const today = new Date();
    const todayUtc = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate(), 12);
    const msPerDay = 24 * 60 * 60 * 1000;

    const series = [];
    for (let offset = -6; offset <= 0; offset += 1) {
        const d = new Date(todayUtc + offset * msPerDay);
        const key = d.toISOString().slice(0, 10);
        series.push({
            key,
            label: weekdayFmt.format(d),
            startDate: key,
            endDate: key,
            tasksCompleted: byDay.get(key) || 0,
            practiceTimeMin: 0,
            interventions: 0,
            interventionsCompleted: 0
        });
    }
    return series;
}

function normalizeAnalyticsPayload(data, range) {
    const engagement = data?.engagement || {};
    const tasks = data?.tasks || {};
    const interventions = data?.interventions || {};

    const tasksCompleted = Number(data?.overall?.tasksCompleted ?? tasks.completed) || 0;
    const attemptedTasks =
        Number(
            data?.overall?.attemptedTasks ??
                (Number(tasks.completed) || 0) + (Number(tasks.dismissed) || 0)
        ) || 0;
    const practiceTimeMin =
        data?.overall?.practiceTimeMin !== undefined
            ? Number(data.overall.practiceTimeMin) || 0
            : (Number(engagement.t2EducationalMin) || 0) +
              (Number(engagement.t3WorkspaceMin) || 0);
    const workspaceLaunches =
        Number(data?.overall?.workspaceLaunches ?? engagement.workspaceLaunchSessions) || 0;
    const sessionCount = Number(data?.overall?.sessionCount ?? engagement.sessionCount) || 0;
    const focusStaminaIndex =
        data?.overall?.focusStaminaIndex !== undefined
            ? data.overall.focusStaminaIndex
            : data?.focusStaminaIndex ?? null;
    const workspaceLaunchRate =
        data?.overall?.workspaceLaunchRate !== undefined
            ? data.overall.workspaceLaunchRate
            : data?.workspaceLaunchRate ?? null;
    const taskCompletionRate =
        data?.overall?.taskCompletionRate !== undefined
            ? data.overall.taskCompletionRate
            : data?.taskCompletionRate ?? null;
    const totalInterventions = Number(data?.overall?.interventions ?? interventions.total) || 0;
    const interventionsCompleted =
        Number(
            data?.overall?.interventionsCompleted ??
                interventions.completedExercises ??
                interventions.completed
        ) || 0;
    const dashboardPracticeCompleted =
        data?.overall?.dashboardPracticeCompleted !== undefined
            ? Number(data.overall.dashboardPracticeCompleted) || 0
            : Math.max(0, tasksCompleted - interventionsCompleted);

    const activitySeries =
        Array.isArray(data?.activitySeries) && data.activitySeries.length > 0
            ? data.activitySeries
            : buildFallbackSevenDaySeries(data?.dailyProgress);

    const period = data?.period || {
        range,
        granularity: "day",
        tasksCompleted: activitySeries.reduce(
            (sum, item) => sum + (Number(item.tasksCompleted) || 0),
            0
        ),
        practiceTimeMin: activitySeries.reduce(
            (sum, item) => sum + (Number(item.practiceTimeMin) || 0),
            0
        ),
        hasPracticeTime: sessionCount > 0
    };

    return {
        overall: {
            tasksCompleted,
            attemptedTasks,
            taskCompletionRate,
            practiceTimeMin,
            workspaceLaunches,
            focusStaminaIndex,
            interventions: totalInterventions,
            interventionsCompleted,
            dashboardPracticeCompleted,
            workspaceLaunchRate,
            sessionCount
        },
        period,
        engagement,
        interventions,
        workspaceHandoffs: data?.workspaceHandoffs || {
            totalAttempts: 0,
            apparentlyOpened: 0,
            returnedToBrowser: 0,
            outcomeUnknown: 0,
            failed: 0,
            initiatedOnly: 0
        },
        activitySeries,
        behaviouralTrend: Array.isArray(data?.behaviouralTrend) ? data.behaviouralTrend : [],
        taskTypeBreakdown: Array.isArray(data?.taskTypeBreakdown) ? data.taskTypeBreakdown : [],
        weekdayBreakdown: Array.isArray(data?.weekdayBreakdown) ? data.weekdayBreakdown : []
    };
}

export function AnalyticsPanel({ api, user }) {
    const [range, setRange] = useState("7d");
    const [analytics, setAnalytics] = useState(null);
    const [loading, setLoading] = useState(true);
    const [refreshing, setRefreshing] = useState(false);
    const [error, setError] = useState("");

    useEffect(() => {
        let active = true;
        const isInitial = analytics === null;
        if (isInitial) {
            setLoading(true);
        } else {
            setRefreshing(true);
        }
        setError("");

        const options = { range };
        if (user?.timezone) {
            options.timezone = user.timezone;
        }

        api.getAnalytics(user.userId, options)
            .then((data) => {
                if (active) setAnalytics(data);
            })
            .catch((err) => {
                if (active) setError(err.message || "Could not load your progress analytics.");
            })
            .finally(() => {
                if (active) {
                    setLoading(false);
                    setRefreshing(false);
                }
            });

        return () => {
            active = false;
        };
    }, [api, user.userId, user?.timezone, range]);

    const normalized = useMemo(
        () => (analytics ? normalizeAnalyticsPayload(analytics, range) : null),
        [analytics, range]
    );

    if (loading) {
        return (
            <div className="space-y-8">
                <div>
                    <h1 className="text-2xl sm:text-[28px] font-semibold tracking-tight text-slate-900">
                        Your progress
                    </h1>
                    <p className="mt-1.5 text-sm leading-relaxed text-slate-600">
                        Track your learning consistency, focus habits, and exercise patterns over time.
                    </p>
                </div>
                <StatusMessage variant="loading">Loading your progress...</StatusMessage>
            </div>
        );
    }

    if (error && !normalized) {
        return (
            <div className="space-y-6">
                <div>
                    <h1 className="text-2xl sm:text-[28px] font-semibold tracking-tight text-slate-900">
                        Your progress
                    </h1>
                    <p className="mt-1.5 text-sm leading-relaxed text-slate-600">
                        Track your learning consistency, focus habits, and exercise patterns over time.
                    </p>
                </div>
                <StatusMessage variant="error">{error}</StatusMessage>
            </div>
        );
    }

    const {
        overall,
        period,
        engagement,
        interventions,
        workspaceHandoffs,
        activitySeries,
        behaviouralTrend,
        taskTypeBreakdown,
        weekdayBreakdown
    } = normalized;

    const completionRateDisplay = formatPercent(overall.taskCompletionRate, {
        zeroFallback: true
    });
    const completionRateDesc =
        overall.attemptedTasks > 0
            ? `${overall.tasksCompleted} of ${overall.attemptedTasks} attempted ${
                  overall.attemptedTasks === 1 ? "exercise" : "exercises"
              }`
            : "Of attempted exercises";

    const fsiDisplay = formatScore(overall.focusStaminaIndex);
    const fsiDesc =
        overall.focusStaminaIndex !== null
            ? `Across ${overall.sessionCount} focus ${
                  overall.sessionCount === 1 ? "session" : "sessions"
              }`
            : "Needs focus session data";

    return (
        <div className="space-y-10">
            {/* Page Header */}
            <div>
                <h1 className="text-2xl sm:text-[28px] font-semibold tracking-tight text-slate-900">
                    Your progress
                </h1>
                <p className="mt-1.5 text-sm leading-relaxed text-slate-600 max-w-2xl">
                    Track your learning consistency, focus habits, and exercise patterns over time.
                </p>
            </div>

            {error && <StatusMessage variant="error">{error}</StatusMessage>}

            {/* A. Overall Progress */}
            <section aria-labelledby="overall-progress-heading">
                <div className="mb-4">
                    <h2
                        id="overall-progress-heading"
                        className="text-lg font-semibold text-slate-900"
                    >
                        Overall progress
                    </h2>
                    <p className="mt-0.5 text-xs text-slate-500">
                        Cumulative summary across all recorded activity
                    </p>
                </div>

                <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
                    <SummaryMetricCard
                        label="Tasks completed"
                        value={overall.tasksCompleted}
                        description={
                            overall.tasksCompleted > 0
                                ? `${overall.dashboardPracticeCompleted} practice · ${overall.interventionsCompleted} intervention`
                                : "Exercises finished"
                        }
                    />
                    <SummaryMetricCard
                        label="Task completion rate"
                        value={completionRateDisplay}
                        description={completionRateDesc}
                    />
                    <SummaryMetricCard
                        label="Practice time"
                        value={formatPracticeTime(overall.practiceTimeMin)}
                        description={
                            overall.sessionCount > 0
                                ? "Recorded focus time"
                                : "Recorded session time"
                        }
                    />
                    <SummaryMetricCard
                        label="Workspace launches"
                        value={
                            overall.workspaceLaunches > 0
                                ? overall.workspaceLaunches
                                : workspaceHandoffs.apparentlyOpened > 0
                                  ? workspaceHandoffs.apparentlyOpened
                                  : workspaceHandoffs.totalAttempts
                        }
                        description={
                            overall.workspaceLaunches > 0
                                ? "Coding workspace sessions"
                                : workspaceHandoffs.apparentlyOpened > 0
                                  ? "VS Code handoffs triggered"
                                  : workspaceHandoffs.totalAttempts > 0
                                    ? "VS Code launch attempts"
                                    : "Coding workspace sessions"
                        }
                    />
                    <SummaryMetricCard
                        label="Focus Stamina Index (FSI)"
                        value={fsiDisplay}
                        description={fsiDesc}
                        accent={overall.focusStaminaIndex !== null ? "forest" : "muted"}
                    />
                    <SummaryMetricCard
                        label="Interventions"
                        value={overall.interventions}
                        description="Feed prompts presented"
                    />
                </div>
            </section>

            {/* B. Learning Activity */}
            <LearningActivityChart
                range={range}
                onRangeChange={setRange}
                period={period}
                activitySeries={activitySeries}
                refreshing={refreshing}
            />

            {/* C. Behavioural Improvement */}
            <BehaviouralImprovementSection
                range={range}
                overall={overall}
                engagement={engagement}
                interventions={interventions}
                workspaceHandoffs={workspaceHandoffs}
                behaviouralTrend={behaviouralTrend}
            />

            {/* D. Practice Breakdown */}
            <PracticeBreakdownSection
                taskTypeBreakdown={taskTypeBreakdown}
                weekdayBreakdown={weekdayBreakdown}
            />
        </div>
    );
}
