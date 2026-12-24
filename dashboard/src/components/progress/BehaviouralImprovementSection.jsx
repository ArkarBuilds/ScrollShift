import React from "react";
import {
    formatPercent,
    formatPracticeTime,
    formatScore,
    getRangeLabel
} from "./formatters.js";

function MiniTrendLine({ points, valueAccessor, ariaLabel, minY = 0, maxY = null, unit = "" }) {
    if (!Array.isArray(points) || points.length < 2) {
        return null;
    }

    const values = points.map(valueAccessor);
    const computedMax =
        maxY !== null ? maxY : Math.max(10, ...values) * 1.15;
    const span = Math.max(1, computedMax - minY);

    const width = 240;
    const height = 64;
    const padX = 8;
    const padY = 8;
    const plotW = width - padX * 2;
    const plotH = height - padY * 2;

    const coords = points.map((pt, index) => {
        const x =
            points.length > 1
                ? padX + (index / (points.length - 1)) * plotW
                : padX + plotW / 2;
        const val = valueAccessor(pt);
        const y = padY + plotH - ((val - minY) / span) * plotH;
        return { x, y, val, label: pt.label };
    });

    const polylinePoints = coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(" ");
    const first = coords[0];
    const last = coords[coords.length - 1];

    return (
        <div className="mt-4 pt-3 border-t border-slate-100">
            <svg
                viewBox={`0 0 ${width} ${height}`}
                role="img"
                aria-label={ariaLabel}
                className="w-full h-16 overflow-visible"
            >
                <line
                    x1={padX}
                    y1={height - padY}
                    x2={width - padX}
                    y2={height - padY}
                    stroke="#e2e8f0"
                    strokeWidth="1"
                />
                <polyline
                    fill="none"
                    stroke="#1f6f44"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    points={polylinePoints}
                />
                {coords.map((c, idx) => (
                    <circle key={idx} cx={c.x} cy={c.y} r="3" fill="#1f6f44">
                        <title>{`${c.label}: ${formatScore(c.val)}${unit}`}</title>
                    </circle>
                ))}
            </svg>
            <div className="mt-1 flex items-center justify-between text-[11px] text-slate-500 tabular-nums">
                <span>
                    {first.label}: {formatScore(first.val)}
                    {unit}
                </span>
                <span>
                    {last.label}: {formatScore(last.val)}
                    {unit}
                </span>
            </div>
        </div>
    );
}

export function BehaviouralImprovementSection({
    range,
    overall,
    engagement,
    interventions,
    workspaceHandoffs,
    behaviouralTrend
}) {
    const trendList = Array.isArray(behaviouralTrend) ? behaviouralTrend : [];
    const fsiPoints = trendList.filter(
        (point) => point.focusStaminaIndex !== null && point.focusStaminaIndex !== undefined
    );
    const wlrPoints = trendList.filter(
        (point) => point.workspaceLaunchRate !== null && point.workspaceLaunchRate !== undefined
    );

    const sessionCount = Number(overall?.sessionCount ?? engagement?.sessionCount) || 0;
    const fsi = overall?.focusStaminaIndex ?? null;
    const wlr = overall?.workspaceLaunchRate ?? null;
    const workspaceLaunches = Number(overall?.workspaceLaunches) || 0;
    const launchEligible = Number(overall?.workspaceLaunchEligible) || 0;

    const totalInterventions = Number(overall?.interventions ?? interventions?.total) || 0;
    const interventionsCompleted =
        Number(overall?.interventionsCompleted ?? interventions?.completedExercises ?? interventions?.completed) || 0;
    const interventionCompletionPct =
        totalInterventions > 0
            ? Math.min(100, Math.round((interventionsCompleted / totalInterventions) * 100))
            : 0;

    const t1Min = Number(engagement?.t1DistractionMin) || 0;
    const t2Min = Number(engagement?.t2EducationalMin) || 0;
    const t3Min = Number(engagement?.t3WorkspaceMin) || 0;
    const hasTrackedMinutes = t1Min + t2Min + t3Min > 0;

    const rangeLabel = getRangeLabel(range);

    let fsiDeltaText = null;
    if (fsiPoints.length >= 2) {
        const delta = Number(
            (
                fsiPoints[fsiPoints.length - 1].focusStaminaIndex -
                fsiPoints[0].focusStaminaIndex
            ).toFixed(1)
        );
        if (delta > 0) {
            fsiDeltaText = `+${delta} across ${fsiPoints.length} recorded periods (${rangeLabel.toLowerCase()})`;
        } else if (delta < 0) {
            fsiDeltaText = `${delta} across ${fsiPoints.length} recorded periods (${rangeLabel.toLowerCase()})`;
        } else {
            fsiDeltaText = `Steady across ${fsiPoints.length} recorded periods (${rangeLabel.toLowerCase()})`;
        }
    }

    return (
        <section
            aria-labelledby="behavioural-improvement-heading"
            className="pt-8 border-t border-slate-200"
        >
            <div>
                <h2
                    id="behavioural-improvement-heading"
                    className="text-lg font-semibold text-slate-900"
                >
                    Behavioural improvement
                </h2>
                <p className="mt-1 text-sm leading-relaxed text-slate-600 max-w-2xl">
                    Honest indicators of how your attention shifts from distracting feeds toward
                    focused learning and coding sessions.
                </p>
            </div>

            <div className="mt-5 grid grid-cols-1 lg:grid-cols-3 gap-5">
                {/* 1. Focus Stamina Index */}
                <div className="rounded-xl border border-slate-200 bg-white p-6 flex flex-col justify-between">
                    <div>
                        <p className="text-xs font-medium text-slate-500">
                            Focus Stamina Index (FSI)
                        </p>
                        <p
                            className={`mt-2 text-2xl font-semibold tabular-nums ${
                                fsi !== null ? "text-forest-700" : "text-slate-400"
                            }`}
                        >
                            {formatScore(fsi)}
                        </p>
                        <p className="mt-2 text-xs leading-relaxed text-slate-600">
                            Reflects the balance between distracting browsing, educational practice,
                            and deep workspace focus.
                        </p>
                    </div>

                    <div>
                        {fsiPoints.length >= 2 ? (
                            <>
                                <MiniTrendLine
                                    points={fsiPoints}
                                    valueAccessor={(p) => p.focusStaminaIndex}
                                    ariaLabel={`Focus Stamina Index trend across ${fsiPoints.length} recorded periods`}
                                />
                                {fsiDeltaText && (
                                    <p className="mt-2 text-xs text-slate-500">{fsiDeltaText}</p>
                                )}
                            </>
                        ) : (
                            <p className="mt-4 pt-3 border-t border-slate-100 text-xs leading-relaxed text-slate-500">
                                {sessionCount > 0
                                    ? `${sessionCount} focus ${
                                          sessionCount === 1 ? "session" : "sessions"
                                      } recorded so far. Historical trend will appear once sessions span multiple days.`
                                    : "Unavailable until focus session time is recorded."}
                            </p>
                        )}

                        {hasTrackedMinutes && (
                            <div className="mt-3 pt-3 border-t border-slate-100 grid grid-cols-3 gap-2 text-[11px] tabular-nums">
                                <div>
                                    <span className="block text-slate-400">Distraction</span>
                                    <span className="font-medium text-slate-700">
                                        {formatPracticeTime(t1Min)}
                                    </span>
                                </div>
                                <div>
                                    <span className="block text-slate-400">Learning</span>
                                    <span className="font-medium text-slate-700">
                                        {formatPracticeTime(t2Min)}
                                    </span>
                                </div>
                                <div>
                                    <span className="block text-slate-400">Workspace</span>
                                    <span className="font-medium text-forest-700">
                                        {formatPracticeTime(t3Min)}
                                    </span>
                                </div>
                            </div>
                        )}
                    </div>
                </div>

                {/* 2. Workspace Launch Rate */}
                <div className="rounded-xl border border-slate-200 bg-white p-6 flex flex-col justify-between">
                    <div>
                        <p className="text-xs font-medium text-slate-500">
                            Workspace Launch Rate
                        </p>
                        <p
                            className={`mt-2 text-2xl font-semibold tabular-nums ${
                                wlr !== null ? "text-slate-900" : "text-slate-400"
                            }`}
                        >
                            {formatPercent(wlr)}
                        </p>
                        <p className="mt-2 text-xs leading-relaxed text-slate-600">
                            {launchEligible > 0
                                ? `VS Code was opened from the post-task screen after ${workspaceLaunches} of ${launchEligible} completed ${
                                      launchEligible === 1 ? "intervention" : "interventions"
                                  }.`
                                : workspaceHandoffs?.totalAttempts > 0
                                  ? `${workspaceHandoffs.apparentlyOpened} of ${
                                        workspaceHandoffs.totalAttempts
                                    } VS Code handoff ${
                                        workspaceHandoffs.totalAttempts === 1
                                            ? "attempt"
                                            : "attempts"
                                    } opened externally (focus session time not yet recorded).`
                                  : "Percentage of completed interventions followed by opening VS Code from the post-task screen."}
                        </p>
                    </div>

                    <div>
                        {wlrPoints.length >= 2 ? (
                            <MiniTrendLine
                                points={wlrPoints}
                                valueAccessor={(p) => p.workspaceLaunchRate}
                                ariaLabel={`Workspace Launch Rate trend across ${wlrPoints.length} recorded periods`}
                                minY={0}
                                maxY={100}
                                unit="%"
                            />
                        ) : (
                            <p className="mt-4 pt-3 border-t border-slate-100 text-xs leading-relaxed text-slate-500">
                                {launchEligible > 0
                                    ? "Trend will appear once completed interventions span multiple periods."
                                    : "Unavailable until an intervention has been completed."}
                            </p>
                        )}
                    </div>
                </div>

                {/* 3. Intervention Activity */}
                <div className="rounded-xl border border-slate-200 bg-white p-6 flex flex-col justify-between">
                    <div>
                        <p className="text-xs font-medium text-slate-500">
                            Intervention activity
                        </p>
                        <p className="mt-2 text-2xl font-semibold text-slate-900 tabular-nums">
                            {totalInterventions}
                        </p>
                        <p className="mt-2 text-xs leading-relaxed text-slate-600">
                            {totalInterventions > 0
                                ? `ScrollShift stepped in ${totalInterventions} ${
                                      totalInterventions === 1 ? "time" : "times"
                                  } on distracting feeds, and ${interventionsCompleted} resulted in a completed exercise.`
                                : "Tracks how often ScrollShift detects targeted feeds and how many prompts lead to completed practice."}
                        </p>
                    </div>

                    <div className="mt-4 pt-3 border-t border-slate-100">
                        <div className="flex items-center justify-between text-xs mb-2">
                            <span className="text-slate-500">Completed after intervention</span>
                            <span className="font-medium text-slate-900 tabular-nums">
                                {interventionsCompleted} / {totalInterventions}
                            </span>
                        </div>
                        <div className="h-2 w-full rounded-full bg-slate-100 overflow-hidden">
                            <div
                                className="h-full rounded-full bg-forest-600 transition-all duration-150 motion-reduce:transition-none"
                                style={{ width: `${interventionCompletionPct}%` }}
                            />
                        </div>
                        {totalInterventions === 0 && (
                            <p className="mt-2.5 text-xs text-slate-500">
                                No interventions recorded yet.
                            </p>
                        )}
                    </div>
                </div>
            </div>
        </section>
    );
}
