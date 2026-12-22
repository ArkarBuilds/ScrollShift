import React, { useEffect, useState } from "react";

export function AnalyticsPanel({ api, user }) {
    const [analytics, setAnalytics] = useState(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");

    useEffect(() => {
        let active = true;
        setLoading(true);
        setError("");

        api.getAnalytics(user.userId)
            .then((data) => {
                if (active) setAnalytics(data);
            })
            .catch((err) => {
                if (active) setError(err.message || "Could not load behavioural analytics.");
            })
            .finally(() => {
                if (active) setLoading(false);
            });

        return () => {
            active = false;
        };
    }, [api, user.userId]);

    if (loading) {
        return (
            <section className="bg-white border border-slate-200 rounded-xl p-6">
                <p className="text-sm text-slate-500">Loading behavioural analytics...</p>
            </section>
        );
    }

    if (error) {
        return (
            <section className="bg-white border border-slate-200 rounded-xl p-6">
                <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-700">
                    {error}
                </div>
            </section>
        );
    }

    if (!analytics?.hasData) {
        return (
            <section className="bg-white border border-slate-200 rounded-xl p-8 text-center">
                <h2 className="text-lg font-semibold text-slate-900">Behavioural Analytics</h2>
                <p className="text-sm text-slate-500 mt-2 max-w-md mx-auto">
                    Not enough usage data yet. Once you link the Chrome extension and complete micro-tasks during targeted-feed interventions, your Focus Stamina Index (FSI), Task Completion Rate, and progress over time will appear here.
                </p>
            </section>
        );
    }

    return (
        <div className="space-y-6">
            <section className="bg-white border border-slate-200 rounded-xl p-6">
                <h2 className="text-lg font-semibold text-slate-900">Behavioural Analytics</h2>
                <p className="text-sm text-slate-500 mt-1">
                    Live metrics computed from your recorded interventions, completed micro-tasks, and focus sessions.
                </p>

                <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mt-5">
                    <div className="rounded-lg border border-slate-200 p-4">
                        <p className="text-xs text-slate-500">Focus Stamina Index (FSI)</p>
                        <p className="text-2xl font-semibold text-forest-600 mt-1">
                            {analytics.focusStaminaIndex !== null ? analytics.focusStaminaIndex : "—"}
                        </p>
                        <p className="text-[11px] text-slate-400">
                            {analytics.engagement.sessionCount} tracked session(s)
                        </p>
                    </div>
                    <div className="rounded-lg border border-slate-200 p-4">
                        <p className="text-xs text-slate-500">Task Completion Rate</p>
                        <p className="text-2xl font-semibold text-slate-900 mt-1">
                            {analytics.taskCompletionRate !== null
                                ? `${analytics.taskCompletionRate}%`
                                : "—"}
                        </p>
                        <p className="text-[11px] text-slate-400">
                            {analytics.tasks.completed} completed / {analytics.tasks.dismissed} dismissed
                        </p>
                    </div>
                    <div className="rounded-lg border border-slate-200 p-4">
                        <p className="text-xs text-slate-500">Total Interventions</p>
                        <p className="text-2xl font-semibold text-slate-900 mt-1">
                            {analytics.interventions.total}
                        </p>
                        <p className="text-[11px] text-slate-400">
                            {analytics.averageResponseLatencyMs !== null
                                ? `Avg latency: ${analytics.averageResponseLatencyMs} ms`
                                : "No latency logged yet"}
                        </p>
                    </div>
                    <div className="rounded-lg border border-slate-200 p-4">
                        <p className="text-xs text-slate-500">Workspace Launch Rate</p>
                        <p className="text-2xl font-semibold text-slate-900 mt-1">
                            {analytics.workspaceLaunchRate !== null
                                ? `${analytics.workspaceLaunchRate}%`
                                : "—"}
                        </p>
                        <p className="text-[11px] text-slate-400">
                            {analytics.engagement.workspaceLaunchSessions} IDE launch session(s)
                        </p>
                    </div>
                </div>

                {/* Engagement breakdown */}
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mt-5">
                    <div className="rounded-lg bg-slate-50 border border-slate-200 p-3.5">
                        <p className="text-xs text-slate-500">T1 — Distraction Time</p>
                        <p className="text-lg font-semibold text-slate-900">
                            {analytics.engagement.t1DistractionMin} min
                        </p>
                    </div>
                    <div className="rounded-lg bg-slate-50 border border-slate-200 p-3.5">
                        <p className="text-xs text-slate-500">T2 — Educational Time</p>
                        <p className="text-lg font-semibold text-slate-900">
                            {analytics.engagement.t2EducationalMin} min
                        </p>
                    </div>
                    <div className="rounded-lg bg-forest-50 border border-forest-100 p-3.5">
                        <p className="text-xs text-forest-800">T3 — Workspace Time</p>
                        <p className="text-lg font-semibold text-forest-800">
                            {analytics.engagement.t3WorkspaceMin} min
                        </p>
                    </div>
                </div>

                {/* Daily Progress */}
                {analytics.dailyProgress.length > 0 && (
                    <div className="mt-6">
                        <h3 className="text-sm font-semibold text-slate-800 mb-3">
                            Daily Intervention Progress
                        </h3>
                        <div className="space-y-2">
                            {analytics.dailyProgress.map((day) => {
                                const pct = day.total > 0 ? Math.round((day.completed / day.total) * 100) : 0;
                                return (
                                    <div key={day.day} className="flex items-center gap-3 text-xs">
                                        <span className="w-24 text-slate-600 shrink-0">{day.day}</span>
                                        <div className="flex-1 h-2.5 bg-slate-100 rounded-full overflow-hidden">
                                            <div
                                                className="h-full bg-forest-500 rounded-full"
                                                style={{ width: `${pct}%` }}
                                            />
                                        </div>
                                        <span className="w-32 text-right text-slate-600 shrink-0">
                                            {day.completed}/{day.total} completed
                                        </span>
                                    </div>
                                );
                            })}
                        </div>
                    </div>
                )}
            </section>
        </div>
    );
}
