import React from "react";

export function SummaryMetricCard({ label, value, description, accent = "default" }) {
    const valueColorClass =
        accent === "forest"
            ? "text-forest-700"
            : accent === "muted"
                ? "text-slate-400"
                : "text-slate-900";

    return (
        <div className="rounded-xl border border-slate-200 bg-white p-5">
            <p className="text-xs font-medium text-slate-500">{label}</p>
            <p className={`mt-2 text-2xl font-semibold leading-tight tabular-nums ${valueColorClass}`}>
                {value}
            </p>
            {description && (
                <p className="mt-1.5 text-xs leading-4 text-slate-500">{description}</p>
            )}
        </div>
    );
}
