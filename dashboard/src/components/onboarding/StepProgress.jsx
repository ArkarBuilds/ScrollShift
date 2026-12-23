import React from "react";

export function StepProgress({ step, totalSteps = 3 }) {
    return (
        <div
            role="progressbar"
            aria-valuenow={step}
            aria-valuemin={1}
            aria-valuemax={totalSteps}
            aria-label={`Onboarding progress: Step ${step} of ${totalSteps}`}
            className="space-y-2"
        >
            <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-slate-500">
                    Step {step} of {totalSteps}
                </span>
            </div>
            <div className="grid grid-cols-3 gap-1.5" aria-hidden="true">
                {Array.from({ length: totalSteps }, (_, index) => {
                    const isCompletedOrCurrent = index + 1 <= step;
                    return (
                        <span
                            key={index}
                            className={`h-1 rounded-full transition-colors duration-150 ${
                                isCompletedOrCurrent ? "bg-forest-500" : "bg-slate-200"
                            }`}
                        />
                    );
                })}
            </div>
        </div>
    );
}
