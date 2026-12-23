import React from "react";
import { RANGE_OPTIONS } from "./formatters.js";

export function TimeRangeSelector({ value, onChange, disabled = false }) {
    return (
        <div
            role="group"
            aria-label="Time range"
            className="inline-flex items-center rounded-lg border border-slate-200 bg-slate-100/80 p-1"
        >
            {RANGE_OPTIONS.map((option) => {
                const selected = option.value === value;
                return (
                    <button
                        key={option.value}
                        type="button"
                        aria-pressed={selected}
                        disabled={disabled}
                        onClick={() => onChange(option.value)}
                        className={`min-h-[38px] sm:min-h-[36px] px-3 py-1.5 rounded-md text-xs font-medium transition-colors duration-150 motion-reduce:transition-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-forest-600 disabled:opacity-60 disabled:cursor-not-allowed ${
                            selected
                                ? "bg-white text-forest-700 border border-slate-200"
                                : "text-slate-600 border border-transparent hover:text-slate-900"
                        }`}
                    >
                        {option.label}
                    </button>
                );
            })}
        </div>
    );
}
