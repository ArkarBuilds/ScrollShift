import React from "react";

function CheckCircleIcon({ className = "h-4 w-4" }) {
    return (
        <svg
            aria-hidden="true"
            viewBox="0 0 20 20"
            fill="none"
            className={className}
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
        >
            <circle cx="10" cy="10" r="7.5" />
            <path d="m7 10.2 2 2 4-4.2" />
        </svg>
    );
}

function SpinnerIcon({ className = "h-3.5 w-3.5" }) {
    return (
        <svg
            aria-hidden="true"
            viewBox="0 0 20 20"
            fill="none"
            className={`${className} animate-spin motion-reduce:animate-none`}
        >
            <circle
                cx="10"
                cy="10"
                r="7.5"
                stroke="currentColor"
                strokeWidth="2"
                className="opacity-25"
            />
            <path
                d="M17.5 10a7.5 7.5 0 0 0-7.5-7.5"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
            />
        </svg>
    );
}

function AlertCircleIcon({ className = "h-4 w-4" }) {
    return (
        <svg
            aria-hidden="true"
            viewBox="0 0 20 20"
            fill="none"
            className={className}
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
        >
            <circle cx="10" cy="10" r="7.5" />
            <path d="M10 6.75v3.75" />
            <circle cx="10" cy="13.5" r="0.5" fill="currentColor" />
        </svg>
    );
}

/**
 * Unified minimalistic status feedback component across the ScrollShift dashboard.
 *
 * - `success`: Compact inline confirmation with a muted forest-green check-circle icon
 *   and understated secondary text (no full-width coloured banner).
 * - `loading`: Compact inline spinner with muted text.
 * - `warning` / `error`: Compact, clearly distinguishable alert container.
 */
export function StatusMessage({
    variant = "success",
    children,
    action = null,
    className = ""
}) {
    if (!children) {
        return null;
    }

    if (variant === "success") {
        return (
            <div
                role="status"
                aria-live="polite"
                className={`inline-flex flex-wrap items-center gap-2 text-[13px] leading-5 text-slate-600 ${className}`.trim()}
            >
                <CheckCircleIcon className="h-4 w-4 shrink-0 text-forest-600/80" />
                <span>{children}</span>
                {action && <span className="ml-1">{action}</span>}
            </div>
        );
    }

    if (variant === "loading") {
        return (
            <div
                role="status"
                aria-live="polite"
                className={`inline-flex items-center gap-2 text-[13px] leading-5 text-slate-500 ${className}`.trim()}
            >
                <SpinnerIcon className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                <span>{children}</span>
            </div>
        );
    }

    if (variant === "warning") {
        return (
            <div
                role="alert"
                className={`rounded-lg border border-amber-200/90 bg-amber-50/80 px-3.5 py-2.5 text-[13px] leading-5 text-amber-900 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 ${className}`.trim()}
            >
                <div className="flex items-start gap-2">
                    <AlertCircleIcon className="h-4 w-4 shrink-0 text-amber-600 mt-0.5" />
                    <span>{children}</span>
                </div>
                {action && <div className="shrink-0">{action}</div>}
            </div>
        );
    }

    return (
        <div
            role="alert"
            className={`rounded-lg border border-red-200/90 bg-red-50/80 px-3.5 py-2.5 text-[13px] leading-5 text-red-700 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 ${className}`.trim()}
        >
            <div className="flex items-start gap-2">
                <AlertCircleIcon className="h-4 w-4 shrink-0 text-red-600 mt-0.5" />
                <span>{children}</span>
            </div>
            {action && <div className="shrink-0">{action}</div>}
        </div>
    );
}
