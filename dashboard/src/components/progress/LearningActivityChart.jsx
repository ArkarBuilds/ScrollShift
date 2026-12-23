import React, { useMemo } from "react";
import { TimeRangeSelector } from "./TimeRangeSelector.jsx";
import { formatPracticeTime, getRangeLabel } from "./formatters.js";

function computeYAxisTicks(maxVal) {
    if (maxVal <= 4) return [0, 1, 2, 3, 4];
    const step = Math.ceil(maxVal / 4);
    return [0, step, step * 2, step * 3, step * 4];
}

function shouldShowXLabel(index, total) {
    if (total <= 10) return true;
    if (index === 0 || index === total - 1) return true;
    const stride = total <= 16 ? 2 : Math.ceil(total / 6);
    return index % stride === 0 && total - 1 - index >= Math.floor(stride / 2);
}

export function LearningActivityChart({
    range,
    onRangeChange,
    period,
    activitySeries,
    refreshing = false
}) {
    const series = Array.isArray(activitySeries) ? activitySeries : [];
    const granularity = period?.granularity === "week" ? "week" : "day";
    const totalCompleted = Number(period?.tasksCompleted) || 0;
    const periodPracticeMin = Number(period?.practiceTimeMin) || 0;
    const hasPracticeTime = Boolean(period?.hasPracticeTime) && periodPracticeMin > 0;

    const maxCompleted = useMemo(
        () => Math.max(0, ...series.map((item) => Number(item.tasksCompleted) || 0)),
        [series]
    );

    const maxPracticeMin = useMemo(
        () => Math.max(0, ...series.map((item) => Number(item.practiceTimeMin) || 0)),
        [series]
    );

    const yTicks = useMemo(() => computeYAxisTicks(maxCompleted), [maxCompleted]);
    const yMax = yTicks[yTicks.length - 1] || 4;

    // SVG layout coordinates
    const svgWidth = 640;
    const svgHeight = 200;
    const padLeft = 32;
    const padRight = 14;
    const padTop = 16;
    const padBottom = 30;
    const plotWidth = svgWidth - padLeft - padRight;
    const plotHeight = svgHeight - padTop - padBottom;
    const baselineY = padTop + plotHeight;

    const count = Math.max(1, series.length);
    const slotWidth = plotWidth / count;
    const barWidth = Math.max(6, Math.min(30, slotWidth * 0.56));

    const rangeLabel = getRangeLabel(range);
    const unitLabel = granularity === "week" ? "per week" : "per day";

    return (
        <section
            aria-labelledby="learning-activity-heading"
            className="rounded-xl border border-slate-200 bg-white p-6"
        >
            <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
                <div>
                    <h2
                        id="learning-activity-heading"
                        className="text-lg font-semibold text-slate-900"
                    >
                        Learning activity
                    </h2>
                    <p className="mt-1 text-xs text-slate-500">
                        Completed micro-tasks {unitLabel} · {rangeLabel}
                    </p>
                </div>

                <TimeRangeSelector
                    value={range}
                    onChange={onRangeChange}
                    disabled={refreshing}
                />
            </div>

            {/* Period Summary Strip */}
            <div className="mt-5 flex flex-wrap items-center gap-x-6 gap-y-2 border-y border-slate-100 py-3 text-xs">
                <div className="flex items-baseline gap-1.5">
                    <span className="font-semibold text-slate-900 tabular-nums text-sm">
                        {totalCompleted}
                    </span>
                    <span className="text-slate-500">
                        {totalCompleted === 1 ? "exercise completed" : "exercises completed"} in{" "}
                        {rangeLabel.toLowerCase()}
                    </span>
                </div>
                <div className="flex items-baseline gap-1.5">
                    <span className="font-semibold text-slate-900 tabular-nums text-sm">
                        {formatPracticeTime(periodPracticeMin)}
                    </span>
                    <span className="text-slate-500">recorded practice time</span>
                </div>
                {refreshing && (
                    <span className="text-slate-400" aria-live="polite">
                        Updating...
                    </span>
                )}
            </div>

            {/* Completed Micro-Tasks Bar Chart */}
            <div className="mt-5">
                <svg
                    viewBox={`0 0 ${svgWidth} ${svgHeight}`}
                    role="img"
                    aria-label={`Learning activity chart: ${totalCompleted} completed exercises across ${rangeLabel}`}
                    className="w-full h-52 overflow-visible"
                >
                    {/* Horizontal gridlines & Y-axis ticks */}
                    {yTicks.map((tick) => {
                        const y = baselineY - (tick / yMax) * plotHeight;
                        const isBaseline = tick === 0;
                        return (
                            <g key={tick}>
                                <line
                                    x1={padLeft}
                                    y1={y}
                                    x2={svgWidth - padRight}
                                    y2={y}
                                    stroke={isBaseline ? "#cbd5e1" : "#e2e8f0"}
                                    strokeWidth="1"
                                />
                                <text
                                    x={padLeft - 8}
                                    y={y + 3.5}
                                    textAnchor="end"
                                    className="fill-slate-400 text-[10px]"
                                    style={{ fontVariantNumeric: "tabular-nums" }}
                                >
                                    {tick}
                                </text>
                            </g>
                        );
                    })}

                    {/* Activity Bars */}
                    {series.map((item, idx) => {
                        const completed = Number(item.tasksCompleted) || 0;
                        const centerX = padLeft + idx * slotWidth + slotWidth / 2;
                        const x = centerX - barWidth / 2;
                        const barHeight =
                            completed > 0
                                ? Math.max(6, (completed / yMax) * plotHeight)
                                : 3;
                        const y = baselineY - barHeight;
                        const showLabel = shouldShowXLabel(idx, series.length);
                        const rangeTooltip =
                            item.startDate && item.endDate && item.startDate !== item.endDate
                                ? `${item.startDate} to ${item.endDate}`
                                : item.startDate || item.label;

                        return (
                            <g key={item.key || idx}>
                                <rect
                                    x={x}
                                    y={y}
                                    width={barWidth}
                                    height={barHeight}
                                    rx={completed > 0 ? 4 : 1.5}
                                    fill={completed > 0 ? "#1f6f44" : "#e2e8f0"}
                                >
                                    <title>
                                        {`${rangeTooltip}: ${completed} completed${
                                            item.practiceTimeMin > 0
                                                ? `, ${formatPracticeTime(item.practiceTimeMin)} practice`
                                                : ""
                                        }`}
                                    </title>
                                </rect>
                                {completed > 0 && series.length <= 14 && (
                                    <text
                                        x={centerX}
                                        y={y - 5}
                                        textAnchor="middle"
                                        className="fill-slate-600 text-[10px] font-medium"
                                        style={{ fontVariantNumeric: "tabular-nums" }}
                                    >
                                        {completed}
                                    </text>
                                )}
                                {showLabel && (
                                    <text
                                        x={centerX}
                                        y={baselineY + 18}
                                        textAnchor="middle"
                                        className="fill-slate-500 text-[10px]"
                                    >
                                        {item.label}
                                    </text>
                                )}
                            </g>
                        );
                    })}
                </svg>
            </div>

            {/* Recorded Practice Time Breakdown (only shown when actual session time exists in period) */}
            {hasPracticeTime && (
                <div className="mt-5 pt-5 border-t border-slate-100">
                    <div className="flex items-baseline justify-between gap-2 mb-3">
                        <h3 className="text-xs font-semibold text-slate-800">
                            Recorded practice time over this period
                        </h3>
                        <span className="text-xs text-slate-500 tabular-nums">
                            Total: {formatPracticeTime(periodPracticeMin)}
                        </span>
                    </div>
                    <div className="space-y-2">
                        {series
                            .filter((item) => Number(item.practiceTimeMin) > 0)
                            .slice(-7)
                            .map((item) => {
                                const pct =
                                    maxPracticeMin > 0
                                        ? Math.max(
                                              6,
                                              Math.round((item.practiceTimeMin / maxPracticeMin) * 100)
                                          )
                                        : 0;
                                return (
                                    <div
                                        key={`pt-${item.key}`}
                                        className="flex items-center gap-3 text-xs"
                                    >
                                        <span className="w-16 text-slate-500 shrink-0 tabular-nums">
                                            {item.label}
                                        </span>
                                        <div className="flex-1 h-2 bg-slate-100 rounded-full overflow-hidden">
                                            <div
                                                className="h-full bg-forest-500 rounded-full"
                                                style={{ width: `${pct}%` }}
                                            />
                                        </div>
                                        <span className="w-16 text-right text-slate-700 font-medium tabular-nums shrink-0">
                                            {formatPracticeTime(item.practiceTimeMin)}
                                        </span>
                                    </div>
                                );
                            })}
                    </div>
                </div>
            )}

            {/* Calm, encouraging empty message on zero activity */}
            {totalCompleted === 0 && (
                <p className="mt-4 pt-4 border-t border-slate-100 text-xs leading-relaxed text-slate-500">
                    Your progress will take shape as you practise.
                </p>
            )}
        </section>
    );
}
