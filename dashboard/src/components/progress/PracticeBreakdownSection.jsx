import React, { useMemo } from "react";
import { TASK_TYPE_OPTIONS } from "../../constants/options.js";

const DEFAULT_WEEKDAYS = [
    { weekdayIndex: 1, label: "Monday", shortLabel: "Mon", count: 0 },
    { weekdayIndex: 2, label: "Tuesday", shortLabel: "Tue", count: 0 },
    { weekdayIndex: 3, label: "Wednesday", shortLabel: "Wed", count: 0 },
    { weekdayIndex: 4, label: "Thursday", shortLabel: "Thu", count: 0 },
    { weekdayIndex: 5, label: "Friday", shortLabel: "Fri", count: 0 },
    { weekdayIndex: 6, label: "Saturday", shortLabel: "Sat", count: 0 },
    { weekdayIndex: 0, label: "Sunday", shortLabel: "Sun", count: 0 }
];

const TASK_TYPE_LABEL_MAP = new Map(
    TASK_TYPE_OPTIONS.map((option) => [option.value, option.label])
);

function buildPatternSummary(typeRows, weekdayRows, totalCompleted) {
    if (totalCompleted === 0) {
        return "Your practice patterns will emerge as you complete exercises. Your most practised exercise types and preferred learning days will appear here.";
    }

    const activeTypes = typeRows.filter((row) => row.count > 0);
    const maxTypeCount = Math.max(0, ...activeTypes.map((r) => r.count));
    const topTypes = activeTypes.filter((r) => r.count === maxTypeCount);

    const parts = [];
    if (topTypes.length === 1) {
        parts.push(
            `Most of your completed practice so far has been ${topTypes[0].label} (${topTypes[0].count} ${
                topTypes[0].count === 1 ? "exercise" : "exercises"
            }).`
        );
    } else if (topTypes.length > 1) {
        const names = topTypes.slice(0, 2).map((t) => t.label).join(" and ");
        parts.push(
            `Your practice is led evenly by ${names} (${maxTypeCount} each across ${activeTypes.length} formats).`
        );
    }

    if (totalCompleted >= 3) {
        const maxDayCount = Math.max(0, ...weekdayRows.map((d) => d.count));
        const topDays = weekdayRows.filter((d) => d.count === maxDayCount && d.count > 0);
        if (topDays.length === 1) {
            parts.push(`${topDays[0].label} has been your most active practice day.`);
        } else if (topDays.length === 2) {
            parts.push(`${topDays[0].label} and ${topDays[1].label} have been your most active days.`);
        }
    }

    return parts.join(" ");
}

export function PracticeBreakdownSection({ taskTypeBreakdown, weekdayBreakdown }) {
    const typeRows = useMemo(() => {
        const countsByType = new Map();
        for (const row of taskTypeBreakdown || []) {
            if (row?.taskType) {
                countsByType.set(row.taskType, Number(row.count) || 0);
            }
        }
        const total = TASK_TYPE_OPTIONS.reduce(
            (sum, option) => sum + (countsByType.get(option.value) || 0),
            0
        );
        return TASK_TYPE_OPTIONS.map((option) => {
            const count = countsByType.get(option.value) || 0;
            return {
                taskType: option.value,
                label: TASK_TYPE_LABEL_MAP.get(option.value) || option.label,
                count,
                sharePct: total > 0 ? Math.round((count / total) * 100) : 0
            };
        });
    }, [taskTypeBreakdown]);

    const weekdayRows = useMemo(() => {
        if (!Array.isArray(weekdayBreakdown) || weekdayBreakdown.length === 0) {
            return DEFAULT_WEEKDAYS;
        }
        return weekdayBreakdown.map((item) => ({
            ...item,
            count: Number(item.count) || 0
        }));
    }, [weekdayBreakdown]);

    const totalTypedCompleted = useMemo(
        () => typeRows.reduce((sum, row) => sum + row.count, 0),
        [typeRows]
    );
    const maxTypeCount = useMemo(
        () => Math.max(1, ...typeRows.map((row) => row.count)),
        [typeRows]
    );

    const totalWeekdayCompleted = useMemo(
        () => weekdayRows.reduce((sum, day) => sum + day.count, 0),
        [weekdayRows]
    );
    const maxWeekdayCount = useMemo(
        () => Math.max(1, ...weekdayRows.map((day) => day.count)),
        [weekdayRows]
    );

    const totalCompleted = Math.max(totalTypedCompleted, totalWeekdayCompleted);
    const isEmpty = totalCompleted === 0;

    const summaryText = useMemo(
        () => buildPatternSummary(typeRows, weekdayRows, totalCompleted),
        [typeRows, weekdayRows, totalCompleted]
    );

    return (
        <section
            aria-labelledby="practice-breakdown-heading"
            className="pt-8 border-t border-slate-200"
        >
            <div>
                <h2
                    id="practice-breakdown-heading"
                    className="text-lg font-semibold text-slate-900"
                >
                    Practice breakdown
                </h2>
                <p className="mt-1 text-sm leading-relaxed text-slate-600 max-w-2xl">
                    Completed exercises grouped by exercise format and day of the week.
                </p>
            </div>

            <div className="mt-5 grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
                {/* Completed exercises by task type */}
                <div className="lg:col-span-7 flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-6">
                    <div>
                        <div className="flex items-baseline justify-between gap-2">
                            <h3 className="text-sm font-semibold text-slate-900">
                                Completed exercises by type
                            </h3>
                            <span className="text-xs text-slate-500 tabular-nums">
                                {totalTypedCompleted} completed
                            </span>
                        </div>

                        <div className="mt-5 space-y-3.5">
                            {typeRows.map((row) => {
                                const hasCount = row.count > 0;
                                const widthPct = hasCount
                                    ? Math.max(6, Math.round((row.count / maxTypeCount) * 100))
                                    : 0;
                                return (
                                    <div key={row.taskType} className="space-y-1.5">
                                        <div className="flex items-center justify-between gap-2 text-xs">
                                            <span
                                                className={
                                                    hasCount
                                                        ? "font-medium text-slate-800"
                                                        : "font-medium text-slate-600"
                                                }
                                            >
                                                {row.label}
                                            </span>
                                            <span
                                                className={`tabular-nums ${
                                                    hasCount
                                                        ? "font-medium text-slate-700"
                                                        : "text-slate-400"
                                                }`}
                                            >
                                                {row.count}
                                                {totalTypedCompleted > 0 && hasCount
                                                    ? ` (${row.sharePct}%)`
                                                    : ""}
                                            </span>
                                        </div>
                                        {hasCount ? (
                                            <div className="h-2 w-full rounded-full bg-slate-100 overflow-hidden">
                                                <div
                                                    className="h-full rounded-full bg-forest-600 transition-all duration-150 motion-reduce:transition-none"
                                                    style={{ width: `${widthPct}%` }}
                                                />
                                            </div>
                                        ) : (
                                            <div
                                                aria-hidden="true"
                                                className="h-2 w-full rounded-full border border-dashed border-slate-200 bg-slate-50/50"
                                            />
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    </div>
                </div>

                {/* Activity by day of the week + Pattern summary */}
                <div className="lg:col-span-5 flex flex-col gap-5">
                    <div className="flex-1 flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-6">
                        <div className="flex items-baseline justify-between gap-2">
                            <h3 className="text-sm font-semibold text-slate-900">
                                Activity by day of the week
                            </h3>
                            <span className="text-xs text-slate-500 tabular-nums">
                                All time
                            </span>
                        </div>

                        <div
                            className="mt-5 grid grid-cols-7 gap-2 items-end h-32 pt-3"
                            role="img"
                            aria-label={`Practice activity by day of the week: ${totalWeekdayCompleted} completed exercises`}
                        >
                            {weekdayRows.map((day) => {
                                const heightPct =
                                    day.count > 0
                                        ? Math.max(
                                              14,
                                              Math.round((day.count / maxWeekdayCount) * 100)
                                          )
                                        : 5;
                                return (
                                    <div
                                        key={day.shortLabel}
                                        className="h-full flex flex-col items-center justify-end gap-2"
                                    >
                                        <span className="text-[11px] font-medium text-slate-500 tabular-nums">
                                            {day.count > 0 ? day.count : ""}
                                        </span>
                                        <div className="w-full flex-1 flex items-end justify-center">
                                            <div
                                                title={`${day.label}: ${day.count} completed`}
                                                style={{ height: `${heightPct}%` }}
                                                className={`w-full max-w-[24px] rounded-t-md transition-colors duration-150 motion-reduce:transition-none ${
                                                    day.count > 0
                                                        ? "bg-forest-600"
                                                        : "bg-slate-200"
                                                }`}
                                            />
                                        </div>
                                        <span className="text-xs text-slate-500">
                                            {day.shortLabel}
                                        </span>
                                    </div>
                                );
                            })}
                        </div>

                        {totalWeekdayCompleted === 0 && (
                            <p className="mt-4 pt-3 border-t border-slate-100 text-xs text-slate-500">
                                Weekday patterns will appear as you complete exercises.
                            </p>
                        )}
                    </div>

                    {/* Concise Practice Pattern Summary */}
                    <div
                        className={
                            isEmpty
                                ? "rounded-xl border border-dashed border-slate-300 bg-slate-50/70 p-5"
                                : "rounded-xl border border-slate-200 bg-white p-5"
                        }
                    >
                        <div className="flex items-baseline justify-between gap-2">
                            <h3 className="text-sm font-semibold text-slate-900">
                                Practice pattern
                            </h3>
                            {isEmpty && (
                                <span className="text-xs text-slate-400">
                                    Building profile
                                </span>
                            )}
                        </div>
                        <p className="mt-1.5 text-xs leading-relaxed text-slate-600">
                            {summaryText}
                        </p>
                    </div>
                </div>
            </div>
        </section>
    );
}
