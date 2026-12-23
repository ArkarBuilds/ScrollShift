import React, { useState } from "react";

const TASK_TYPE_LABELS = {
    concept_recall: "Concept & Syntax Recall",
    multiple_choice: "Multiple-Choice Quiz",
    code_reading: "Code Reading",
    output_prediction: "Output Prediction",
    fill_in_blank: "Fill-in-the-Blank",
    bug_fix: "Bug Fixing",
    logic_exercise: "Logic Exercises"
};

const SNIPPET_HEADINGS = {
    code_reading: "Code to read",
    output_prediction: "Predict the output",
    fill_in_blank: "Complete the blank",
    bug_fix: "Spot and fix the bug",
    logic_exercise: "Code context",
    concept_recall: "Example",
    multiple_choice: "Reference snippet"
};

const STATUS_BADGE_MAP = {
    available: { label: "Ready", className: "bg-forest-800 text-slate-200 border-forest-100" },
    consumed: { label: "In progress", className: "bg-slate-100 text-slate-700 border-slate-200" },
    completed: { label: "Completed", className: "bg-forest-50 text-forest-800 border-forest-100" },
    dismissed: { label: "Dismissed", className: "bg-slate-100 text-slate-500 border-slate-200" }
};

function normalizeAnswer(value) {
    return String(value || "")
        .trim()
        .replace(/\s+/g, " ")
        .toLowerCase();
}

export function ExerciseCard({ task, onComplete }) {
    const [practising, setPractising] = useState(false);
    const [selectedOption, setSelectedOption] = useState("");
    const [typedAnswer, setTypedAnswer] = useState("");
    const [feedback, setFeedback] = useState(null); // { type: "correct" | "incorrect", text: string }
    const [submitting, setSubmitting] = useState(false);

    const isCompleted = task.status === "completed";
    const isDismissed = task.status === "dismissed";
    const canPractise = !isCompleted && !isDismissed && Boolean(task.expected_answer);
    const hasOptions =
        task.task_type === "multiple_choice" &&
        Array.isArray(task.options) &&
        task.options.length > 0;

    const typeLabel = TASK_TYPE_LABELS[task.task_type] || "Coding Exercise";
    const snippetHeading = SNIPPET_HEADINGS[task.task_type] || "Code snippet";
    const badge = STATUS_BADGE_MAP[task.status] || STATUS_BADGE_MAP.available;

    const handleSubmitAnswer = async (event) => {
        event.preventDefault();
        const candidate = hasOptions ? selectedOption : typedAnswer;
        if (!candidate.trim()) {
            setFeedback({
                type: "incorrect",
                text: hasOptions
                    ? "Choose an answer option before submitting."
                    : "Enter your answer before submitting."
            });
            return;
        }

        const isCorrect = normalizeAnswer(candidate) === normalizeAnswer(task.expected_answer);
        if (!isCorrect) {
            setFeedback({
                type: "incorrect",
                text: "Not quite right yet — take another look and try again."
            });
            return;
        }

        setFeedback({
            type: "correct",
            text: task.explanation || "Correct! Well done."
        });

        if (typeof onComplete === "function") {
            setSubmitting(true);
            try {
                await onComplete(task);
                setPractising(false);
            } finally {
                setSubmitting(false);
            }
        }
    };

    return (
        <article className="rounded-xl border border-slate-200 bg-white p-5 sm:p-6 space-y-4">
            {/* Metadata row */}
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
                    <span className="font-semibold text-slate-900">{task.target_domain}</span>
                    <span aria-hidden="true">·</span>
                    <span>{typeLabel}</span>
                    {task.estimated_duration_sec && (
                        <>
                            <span aria-hidden="true">·</span>
                            <span className="tabular-nums">~{task.estimated_duration_sec}s</span>
                        </>
                    )}
                </div>

                <span
                    className={`px-2.5 py-0.5 rounded-full text-[11px] font-medium border ${badge.className}`}
                >
                    {badge.label}
                </span>
            </div>

            {/* Prompt */}
            <p className="text-sm sm:text-[15px] font-medium text-slate-900 leading-relaxed">
                {task.prompt}
            </p>

            {/* Code snippet where applicable */}
            {task.code_snippet && (
                <div className="rounded-lg border border-slate-200 overflow-hidden">
                    <div className="bg-slate-50 border-b border-slate-200 px-3.5 py-1.5 text-[11px] font-medium text-slate-500">
                        {snippetHeading}
                    </div>
                    <pre className="bg-slate-900 text-slate-100 text-xs leading-relaxed p-3.5 overflow-x-auto">
                        <code>{task.code_snippet}</code>
                    </pre>
                </div>
            )}

            {/* Idle action for available exercises */}
            {canPractise && !practising && (
                <div className="pt-1">
                    <button
                        type="button"
                        onClick={() => {
                            setPractising(true);
                            setFeedback(null);
                        }}
                        className="text-xs font-medium text-forest-600 hover:text-forest-700 hover:underline underline-offset-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-forest-600 rounded"
                    >
                        Practise now
                    </button>
                </div>
            )}

            {/* PRACTISE NOW MODE — Interactive attempt & central status submission */}
            {practising && canPractise && (
                <form onSubmit={handleSubmitAnswer} className="space-y-3">
                    {hasOptions ? (
                        <fieldset>
                            <legend className="sr-only">Answer choices</legend>
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                {task.options.map((option, idx) => {
                                    const isSelected = selectedOption === option;
                                    return (
                                        <label
                                            key={`${task.task_id}-opt-${idx}`}
                                            className={`flex items-center gap-2.5 rounded-lg border px-3.5 py-2.5 min-h-[44px] text-sm cursor-pointer transition-colors duration-150 motion-reduce:transition-none focus-within:outline focus-within:outline-2 focus-within:outline-offset-1 focus-within:outline-forest-600 ${
                                                isSelected
                                                    ? "border-forest-500 bg-forest-50/70 text-slate-900"
                                                    : "border-slate-200 bg-white text-slate-700 hover:border-slate-300 hover:bg-slate-50"
                                            }`}
                                        >
                                            <input
                                                type="radio"
                                                name={`exercise-${task.task_id}`}
                                                value={option}
                                                checked={isSelected}
                                                onChange={() => {
                                                    setSelectedOption(option);
                                                    setFeedback(null);
                                                }}
                                                disabled={submitting}
                                                className="sr-only"
                                            />
                                            <span
                                                aria-hidden="true"
                                                className={`h-4 w-4 rounded-full border flex items-center justify-center shrink-0 ${
                                                    isSelected
                                                        ? "border-forest-600 bg-forest-600"
                                                        : "border-slate-300 bg-white"
                                                }`}
                                            >
                                                {isSelected && (
                                                    <span className="h-1.5 w-1.5 rounded-full bg-white" />
                                                )}
                                            </span>
                                            <span className="min-w-0 break-words">{option}</span>
                                        </label>
                                    );
                                })}
                            </div>
                        </fieldset>
                    ) : (
                        <div>
                            <label
                                htmlFor={`answer-${task.task_id}`}
                                className="block text-xs font-medium text-slate-700 mb-1.5"
                            >
                                Your answer
                            </label>
                            <input
                                id={`answer-${task.task_id}`}
                                type="text"
                                value={typedAnswer}
                                onChange={(e) => {
                                    setTypedAnswer(e.target.value);
                                    setFeedback(null);
                                }}
                                placeholder="Type your answer..."
                                className="w-full rounded-lg border bg-white px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 transition-colors duration-150 focus:outline-none focus:ring-2 border-slate-300 focus:border-forest-500 focus:ring-forest-500/10"
                            />
                        </div>
                    )}

                    <div className="flex items-center justify-between gap-3 pt-1">
                        <button
                            type="button"
                            onClick={() => {
                                setPractising(false);
                                setFeedback(null);
                            }}
                            disabled={submitting}
                            className="text-xs font-medium text-slate-500 hover:text-slate-800 disabled:opacity-50"
                        >
                            Cancel
                        </button>
                        <button
                            type="submit"
                            disabled={submitting || (hasOptions && !selectedOption)}
                            className="rounded-lg bg-forest-800 px-4 py-2 text-xs font-medium text-white transition-colors duration-150 motion-reduce:transition-none hover:bg-forest-900 disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-forest-600"
                        >
                            {submitting ? "Submitting..." : "Submit answer"}
                        </button>
                    </div>
                </form>
            )}

            {/* Inline feedback after attempt */}
            {feedback && (
                <div
                    role={feedback.type === "incorrect" ? "alert" : "status"}
                    className={`rounded-lg border px-3.5 py-2.5 text-xs leading-relaxed ${
                        feedback.type === "correct"
                            ? "border-forest-100 bg-forest-50 text-forest-800"
                            : "border-red-200 bg-red-50 text-red-700"
                    }`}
                >
                    <p>{feedback.text}</p>
                    {feedback.type === "correct" && task.reflection_prompt && (
                        <p className="mt-1.5 text-forest-900/90">
                            <span className="font-medium">Reflection:</span>{" "}
                            {task.reflection_prompt}
                        </p>
                    )}
                </div>
            )}

            {/* Completed exercise takeaway & reflection */}
            {isCompleted && (task.explanation || task.reflection_prompt) && (
                <div className="rounded-lg border border-slate-200 bg-slate-50/70 px-3.5 py-3 text-xs leading-relaxed text-slate-700 space-y-1.5">
                    {task.explanation && (
                        <p>
                            <span className="font-medium text-slate-900">Key takeaway:</span>{" "}
                            {task.explanation}
                        </p>
                    )}
                    {task.reflection_prompt && (
                        <p>
                            <span className="font-medium text-slate-900">Reflection:</span>{" "}
                            {task.reflection_prompt}
                        </p>
                    )}
                </div>
            )}
        </article>
    );
}
