import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ExerciseCard } from "./practice/ExerciseCard.jsx";
import { BrowserExtensionSection } from "./practice/BrowserExtensionSection.jsx";
import { StatusMessage } from "./StatusMessage.jsx";

const TARGET_EXERCISE_BUFFER = 6;

const SHAPING_WEEK_LABELS = {
    1: "Low-Friction Introduction",
    2: "Increased Engagement",
    3: "Stronger Intentionality",
    4: "Productive Workspace Transition"
};

function resolveProgressionStage(status, user) {
    const rawWeek = Number(status?.shapingWeek ?? user?.currentShapingWeek);
    const week = Number.isFinite(rawWeek) ? Math.min(4, Math.max(1, Math.trunc(rawWeek))) : 1;
    const label =
        status?.shapingWeekLabel ||
        status?.shapingWeekProfile?.label ||
        (Number(user?.shapingWeekProfile?.week) === week ? user?.shapingWeekProfile?.label : null) ||
        SHAPING_WEEK_LABELS[week] ||
        SHAPING_WEEK_LABELS[1];

    return { week, label };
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

export function TaskStatusPanel({ api, user, refreshSignal, onUserProgressionSynced }) {
    const [status, setStatus] = useState(null);
    const [tasks, setTasks] = useState([]);
    const [analytics, setAnalytics] = useState(null);
    const [activeFilter, setActiveFilter] = useState("available"); // "available" | "completed" | "all"
    const [loading, setLoading] = useState(true);
    const [preparing, setPreparing] = useState(false);
    const [prepNotice, setPrepNotice] = useState("");
    const [prepError, setPrepError] = useState("");
    const [loadError, setLoadError] = useState("");
    const autoPreparedForUserRef = useRef("");

    const fetchPracticeData = useCallback(async () => {
        const historyPromise =
            typeof api.getTaskHistory === "function"
                ? api.getTaskHistory(user.userId, { limit: 50 }).catch(() => null)
                : Promise.resolve(null);
        const analyticsPromise =
            typeof api.getAnalytics === "function"
                ? api.getAnalytics(user.userId).catch(() => null)
                : Promise.resolve(null);

        const [statusRes, historyRes, analyticsRes] = await Promise.all([
            api.getTaskStatus(user.userId),
            historyPromise,
            analyticsPromise
        ]);

        const collection = Array.isArray(historyRes?.tasks)
            ? historyRes.tasks
            : Array.isArray(statusRes?.recentTasks)
                ? statusRes.recentTasks
                : [];

        return {
            statusRes,
            collection,
            analyticsRes
        };
    }, [api, user.userId]);

    const runAutomaticPreparation = useCallback(
        async ({ isRetry = false } = {}) => {
            setPreparing(true);
            setPrepError("");
            setPrepNotice("Preparing a few more exercises for your upcoming learning windows.");
            try {
                const res = await api.generateTasks(user.userId, isRetry ? { count: 2 } : {});
                let refreshed = await fetchPracticeData();

                // If profile-update replenishment is still in flight, poll briefly with bounded retries.
                if (
                    res?.status === "already_in_progress" ||
                    refreshed.statusRes?.replenishmentInProgress
                ) {
                    const maxPolls = 4;
                    for (let attempt = 0; attempt < maxPolls; attempt += 1) {
                        await new Promise((resolve) => setTimeout(resolve, 1500));
                        refreshed = await fetchPracticeData();
                        if (
                            !refreshed.statusRes?.replenishmentInProgress ||
                            (Number(refreshed.statusRes?.counts?.available) || 0) > 0
                        ) {
                            break;
                        }
                    }
                }

                setStatus(refreshed.statusRes);
                setTasks(refreshed.collection);
                setAnalytics(refreshed.analyticsRes);
                if (typeof onUserProgressionSynced === "function" && refreshed.statusRes?.shapingWeek) {
                    onUserProgressionSynced(refreshed.statusRes);
                }

                const availableAfter = Number(refreshed.statusRes?.counts?.available) || 0;
                if (res?.generatedCount > 0 || (res?.status === "already_in_progress" && availableAfter > 0)) {
                    setPrepNotice("Your next exercises are ready.");
                } else if (refreshed.statusRes?.replenishmentInProgress || refreshed.statusRes?.lastGenerationError) {
                    setPrepNotice("");
                    setPrepError(
                        "We couldn't prepare new exercises just now. Your saved exercises are still ready to use."
                    );
                } else {
                    setPrepNotice("Your practice collection is up to date.");
                }
            } catch {
                setPrepNotice("");
                setPrepError(
                    "We couldn't prepare new exercises just now. Your saved exercises are still ready to use."
                );
            } finally {
                setPreparing(false);
            }
        },
        [api, fetchPracticeData, user.userId]
    );

    useEffect(() => {
        let active = true;
        setLoading(true);
        setLoadError("");

        fetchPracticeData()
            .then(async ({ statusRes, collection, analyticsRes }) => {
                if (!active) return;
                setStatus(statusRes);
                setTasks(collection);
                setAnalytics(analyticsRes);
                if (typeof onUserProgressionSynced === "function" && statusRes?.shapingWeek) {
                    onUserProgressionSynced(statusRes);
                }
                setLoading(false);

                const availableCount = Number(statusRes?.counts?.available) || 0;
                const upcomingCount = Number(statusRes?.upcomingLearningWindows) || 0;
                const targetCount = Math.min(Math.max(1, upcomingCount), TARGET_EXERCISE_BUFFER);
                const prepKey = `${user.userId}:${refreshSignal}`;

                const inCooldown = Boolean(
                    statusRes?.replenishmentCooldownUntil &&
                        Date.parse(statusRes.replenishmentCooldownUntil) > Date.now()
                );

                if (statusRes?.lastGenerationError && inCooldown) {
                    setPrepError(
                        "We couldn't prepare new exercises just now. Your saved exercises are still ready to use."
                    );
                    return;
                }

                // Automatically top up the exercise collection when inventory is below target
                // (or wait for an in-flight profile-update replenishment to finish).
                if (
                    statusRes?.generationActive &&
                    (availableCount < targetCount || statusRes?.replenishmentInProgress) &&
                    autoPreparedForUserRef.current !== prepKey
                ) {
                    autoPreparedForUserRef.current = prepKey;
                    await runAutomaticPreparation();
                } else if (statusRes?.lastGenerationError) {
                    setPrepError(
                        "We couldn't prepare new exercises just now. Your saved exercises are still ready to use."
                    );
                } else if (availableCount >= targetCount && availableCount > 0) {
                    setPrepNotice("Your practice collection is up to date.");
                }
            })
            .catch(() => {
                if (!active) return;
                setLoadError("Could not load your practice collection right now. Please try again.");
                setLoading(false);
            });

        return () => {
            active = false;
        };
    }, [fetchPracticeData, refreshSignal, runAutomaticPreparation, user.userId]);

    useEffect(() => {
        if (!prepNotice || preparing) return undefined;
        const timer = setTimeout(() => setPrepNotice(""), 4000);
        return () => clearTimeout(timer);
    }, [prepNotice, preparing]);

    // Live refresh when a task is completed or dismissed inside the browser extension overlay.
    useEffect(() => {
        if (typeof window === "undefined") return undefined;
        const handleExtensionResolution = (event) => {
            if (event.source !== window || event.origin !== window.location.origin) {
                return;
            }
            if (
                event.data?.source === "scrollshift-extension" &&
                event.data?.type === "EXTENSION_TASK_RESOLVED_IN_BROWSER"
            ) {
                fetchPracticeData()
                    .then(({ statusRes, collection, analyticsRes }) => {
                        setStatus(statusRes);
                        setTasks(collection);
                        setAnalytics(analyticsRes);
                    })
                    .catch(() => {});
            }
        };
        window.addEventListener("message", handleExtensionResolution);
        return () => window.removeEventListener("message", handleExtensionResolution);
    }, [fetchPracticeData]);

    const handleSubmitExerciseAnswer = async (task, submittedAnswer) => {
        const result = await api.evaluateTaskAnswer(user.userId, task.task_id, {
            submittedAnswer,
            source: "dashboard",
            targetUrl: "DASHBOARD_PRACTICE"
        });

        if (result?.isCorrect) {
            // Immediately notify the Chrome extension so the completed task is marked in
            // IndexedDB right away and will never be presented again during feed interventions.
            if (typeof window !== "undefined") {
                window.postMessage(
                    {
                        source: "scrollshift-dashboard",
                        type: "EXTENSION_TASK_STATUS_UPDATED",
                        taskId: task.task_id,
                        status: "completed"
                    },
                    window.location.origin
                );
            }
            const refreshed = await fetchPracticeData();
            setStatus(refreshed.statusRes);
            setTasks(refreshed.collection);
            setAnalytics(refreshed.analyticsRes);
        }

        return result;
    };

    const availableTasks = useMemo(
        () => tasks.filter((t) => t.status === "available" || t.status === "consumed"),
        [tasks]
    );
    const completedTasks = useMemo(
        () => tasks.filter((t) => t.status === "completed"),
        [tasks]
    );

    const visibleTasks =
        activeFilter === "available"
            ? availableTasks
            : activeFilter === "completed"
                ? completedTasks
                : tasks;

    const availableCount = Number(status?.counts?.available) || 0;
    const completedCount = Number(status?.counts?.completed) || 0;
    const practiceMinutes =
        (Number(analytics?.engagement?.t2EducationalMin) || 0) +
        (Number(analytics?.engagement?.t3WorkspaceMin) || 0);
    const { week: currentWeek, label: currentWeekLabel } = resolveProgressionStage(status, user);

    if (loading) {
        return (
            <div className="space-y-6">
                <div>
                    <h1 className="text-2xl sm:text-[28px] font-semibold tracking-tight text-slate-900">
                        Your practice
                    </h1>
                    <p className="mt-1.5 text-sm leading-relaxed text-slate-600">
                        Small coding exercises, prepared around your learning goals and available
                        time.
                    </p>
                </div>
                <StatusMessage variant="loading">Loading your exercises...</StatusMessage>
            </div>
        );
    }

    return (
        <div className="space-y-8">
            {/* A. Page Introduction */}
            <div>
                <h1 className="text-2xl sm:text-[28px] font-semibold tracking-tight text-slate-900">
                    Your practice
                </h1>
                <p className="mt-1.5 text-sm leading-relaxed text-slate-600">
                    Small coding exercises, prepared around your learning goals and available time.
                </p>
                {prepNotice && (
                    <div className="mt-3">
                        <StatusMessage variant={preparing ? "loading" : "success"}>
                            {prepNotice}
                        </StatusMessage>
                    </div>
                )}
            </div>

            {loadError && <StatusMessage variant="error">{loadError}</StatusMessage>}

            {prepError && (
                <StatusMessage
                    variant="warning"
                    action={
                        <button
                            type="button"
                            onClick={() => runAutomaticPreparation({ isRetry: true })}
                            disabled={preparing}
                            className="rounded-lg border border-amber-300 bg-white px-3.5 py-1.5 text-xs font-medium text-amber-900 shrink-0 hover:bg-amber-50 disabled:opacity-50"
                        >
                            {preparing ? "Preparing..." : "Try again"}
                        </button>
                    }
                >
                    {prepError}
                </StatusMessage>
            )}

            {/* B. Your Practice Progress */}
            <section aria-label="Practice progress" className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                <div className="rounded-xl border border-slate-200 bg-white p-5">
                    <p className="text-xs font-medium text-slate-500">Available exercises</p>
                    <p className="mt-2 text-2xl font-semibold text-slate-900 tabular-nums">
                        {availableCount}
                    </p>
                    <p className="mt-1 text-xs text-slate-500">Ready to practise</p>
                </div>

                <div className="rounded-xl border border-slate-200 bg-white p-5">
                    <p className="text-xs font-medium text-slate-500">Exercises completed</p>
                    <p className="mt-2 text-2xl font-semibold text-forest-700 tabular-nums">
                        {completedCount}
                    </p>
                    <p className="mt-1 text-xs text-slate-500">Finished so far</p>
                </div>

                <div className="rounded-xl border border-slate-200 bg-white p-5">
                    <p className="text-xs font-medium text-slate-500">Practice time</p>
                    <p className="mt-2 text-2xl font-semibold text-slate-900 tabular-nums">
                        {formatPracticeTime(practiceMinutes)}
                    </p>
                    <p className="mt-1 text-xs text-slate-500">Recorded focus time</p>
                </div>

                <div className="rounded-xl border border-slate-200 bg-white p-5">
                    <p className="text-xs font-medium text-slate-500">Progression stage</p>
                    <p className="mt-2 text-2xl font-semibold text-slate-900 tabular-nums">
                        Week {currentWeek}
                    </p>
                    <p
                        className="mt-1 text-xs text-slate-500 truncate"
                        title={currentWeekLabel}
                    >
                        {currentWeekLabel}
                    </p>
                </div>
            </section>

            {/* Your Exercise Collection — Main Section */}
            <section aria-labelledby="exercise-collection-heading" className="space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div>
                        <h2
                            id="exercise-collection-heading"
                            className="text-lg font-semibold text-slate-900"
                        >
                            Your exercise collection
                        </h2>
                        <p className="mt-0.5 text-xs text-slate-500">
                            Delivered in your browser when distractions appear, or preview and try
                            them here.
                        </p>
                    </div>

                    <div
                        className="inline-flex rounded-lg border border-slate-200 bg-white p-1 text-xs font-medium self-start"
                        role="tablist"
                        aria-label="Filter exercises"
                    >
                        {[
                            { id: "available", label: `Available (${availableTasks.length})` },
                            { id: "completed", label: `Completed (${completedTasks.length})` },
                            { id: "all", label: `All (${tasks.length})` }
                        ].map((tab) => {
                            const selected = activeFilter === tab.id;
                            return (
                                <button
                                    key={tab.id}
                                    type="button"
                                    role="tab"
                                    aria-selected={selected}
                                    onClick={() => setActiveFilter(tab.id)}
                                    className={`px-3 py-1.5 rounded-md transition-colors duration-150 motion-reduce:transition-none ${
                                        selected
                                            ? "bg-forest-800 text-slate-200"
                                            : "text-slate-600 hover:text-slate-900"
                                    }`}
                                >
                                    {tab.label}
                                </button>
                            );
                        })}
                    </div>
                </div>

                {visibleTasks.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-slate-300 bg-white/60 px-6 py-10 text-center space-y-2">
                        <p className="text-sm text-slate-600">
                            {activeFilter === "completed"
                                ? "No completed exercises yet."
                                : preparing
                                    ? "Preparing exercises tailored to your learning goals..."
                                    : "No exercises ready yet."}
                        </p>
                        <p className="text-xs text-slate-500">
                            {activeFilter === "completed"
                                ? "Exercises you complete in your browser or here will appear in your history."
                                : "ScrollShift prepares new exercises automatically ahead of your learning windows."}
                        </p>
                    </div>
                ) : (
                    <div className="space-y-4">
                        {visibleTasks.map((task) => (
                            <ExerciseCard
                                key={task.task_id}
                                task={task}
                                onSubmitAnswer={handleSubmitExerciseAnswer}
                            />
                        ))}
                    </div>
                )}
            </section>

            {/* Browser Extension Setup & Status */}
            <BrowserExtensionSection api={api} user={user} />
        </div>
    );
}
