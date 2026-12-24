import React, { useState } from "react";
import {
    PROGRAMMING_DOMAINS,
    SKILL_LEVELS,
    TASK_TYPE_OPTIONS
} from "../constants/options.js";
import { detectBrowserTimeZone } from "../utils/timezone.js";
import { BrandPanel } from "./onboarding/BrandPanel.jsx";
import { StepProgress } from "./onboarding/StepProgress.jsx";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const INPUT_BASE_CLASS =
    "w-full rounded-lg border bg-white px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 transition-colors duration-150 motion-reduce:transition-none focus:outline-none focus:ring-0";
const INPUT_NORMAL_CLASS =
    "border-slate-300 hover:border-slate-400 focus:border-forest-500 focus:bg-forest-50/40";
const INPUT_ERROR_CLASS =
    "border-red-500 focus:border-red-600";

export function OnboardingView({ api, onAuthenticated }) {
    const [view, setView] = useState("signup"); // "signup" | "login"
    const [step, setStep] = useState(1); // 1 | 2 | 3

    // Step 1 — Account details
    const [email, setEmail] = useState("");
    const [displayName, setDisplayName] = useState("");

    // Step 2 — Technical learning goals
    const [targetDomain, setTargetDomain] = useState("JavaScript");
    const [customDomain, setCustomDomain] = useState("");
    const [skillLevel, setSkillLevel] = useState("beginner");
    const [learningObjective, setLearningObjective] = useState("");

    // Step 3 — Preferred micro-task types
    const [preferredTaskTypes, setPreferredTaskTypes] = useState([
        "concept_recall",
        "code_reading"
    ]);

    // Validation & submission state
    const [fieldErrors, setFieldErrors] = useState({});
    const [formError, setFormError] = useState("");
    const [submitting, setSubmitting] = useState(false);

    const clearFieldError = (field) => {
        setFieldErrors((prev) => {
            if (!prev[field]) return prev;
            const next = { ...prev };
            delete next[field];
            return next;
        });
    };

    const validateStep1 = () => {
        const errors = {};
        const trimmedEmail = email.trim();
        const trimmedName = displayName.trim();

        if (!trimmedEmail) {
            errors.email = "Enter your email address to continue.";
        } else if (!EMAIL_PATTERN.test(trimmedEmail)) {
            errors.email = "Enter a valid email address.";
        }

        if (trimmedName.length > 120) {
            errors.displayName = "Display name must be 120 characters or fewer.";
        }

        setFieldErrors(errors);
        return Object.keys(errors).length === 0;
    };

    const validateStep2 = () => {
        const errors = {};
        const resolvedDomain =
            targetDomain === "Other" ? customDomain.trim() : targetDomain.trim();
        const trimmedObjective = learningObjective.trim();

        if (targetDomain === "Other" && !resolvedDomain) {
            errors.customDomain = "Enter your target programming domain.";
        } else if (resolvedDomain.length > 100) {
            errors.customDomain = "Programming domain must be 100 characters or fewer.";
        }

        if (!SKILL_LEVELS.some((level) => level.value === skillLevel)) {
            errors.skillLevel = "Choose your current skill level.";
        }

        if (!trimmedObjective) {
            errors.learningObjective = "Describe your technical learning objective.";
        } else if (trimmedObjective.length < 3) {
            errors.learningObjective = "Enter at least 3 characters for your objective.";
        } else if (trimmedObjective.length > 500) {
            errors.learningObjective = "Learning objective must be 500 characters or fewer.";
        }

        setFieldErrors(errors);
        return Object.keys(errors).length === 0;
    };

    const validateStep3 = () => {
        const errors = {};
        if (preferredTaskTypes.length === 0) {
            errors.preferredTaskTypes = "Select at least one micro-task type to continue.";
        }
        setFieldErrors(errors);
        return Object.keys(errors).length === 0;
    };

    const handleStep1Continue = async (event) => {
        event.preventDefault();
        setFormError("");
        if (!validateStep1()) {
            return;
        }

        setSubmitting(true);
        try {
            await api.lookupUserByEmail(email.trim());
            setFieldErrors({
                email: "This email is already associated with an account. Please log in instead."
            });
        } catch (err) {
            if (err?.status === 404 || err?.code === "USER_NOT_FOUND") {
                setStep(2);
            } else {
                setFormError(err?.message || "Could not verify email availability. Please try again.");
            }
        } finally {
            setSubmitting(false);
        }
    };

    const handleStep2Continue = (event) => {
        event.preventDefault();
        setFormError("");
        if (!validateStep2()) {
            return;
        }
        setStep(3);
    };

    const handleBack = () => {
        setFieldErrors({});
        setFormError("");
        setStep((current) => Math.max(1, current - 1));
    };

    const toggleTaskType = (value) => {
        clearFieldError("preferredTaskTypes");
        setPreferredTaskTypes((prev) =>
            prev.includes(value)
                ? prev.filter((item) => item !== value)
                : [...prev, value]
        );
    };

    const handleCompleteSetup = async (event) => {
        event.preventDefault();
        setFormError("");
        if (!validateStep3()) {
            return;
        }

        setSubmitting(true);

        const resolvedDomain =
            targetDomain === "Other" ? customDomain.trim() : targetDomain.trim();
        const detectedTimeZone = detectBrowserTimeZone();

        try {
            const res = await api.onboardUser({
                email: email.trim(),
                displayName: displayName.trim() || undefined,
                targetDomain: resolvedDomain,
                skillLevel,
                learningObjective: learningObjective.trim(),
                preferredTaskTypes,
                currentShapingWeek: 1,
                timezone: detectedTimeZone
            });

            onAuthenticated(res.user, {
                welcomeMessage:
                    "Setup complete. Your learning profile is saved — connect Google Calendar below to calculate your learning windows."
            });
        } catch (err) {
            setFormError(err.message || "Could not complete onboarding. Please try again.");
        } finally {
            setSubmitting(false);
        }
    };

    const handleLoginSubmit = async (event) => {
        event.preventDefault();
        setFormError("");

        const trimmedEmail = email.trim();
        if (!trimmedEmail) {
            setFieldErrors({ email: "Enter the email address for your profile." });
            return;
        }
        if (!EMAIL_PATTERN.test(trimmedEmail)) {
            setFieldErrors({ email: "Enter a valid email address." });
            return;
        }

        setFieldErrors({});
        setSubmitting(true);

        try {
            const res = await api.lookupUserByEmail(trimmedEmail);
            onAuthenticated(res.user);
        } catch (err) {
            setFormError(err.message || "No profile was found for that email address.");
        } finally {
            setSubmitting(false);
        }
    };

    const switchToLogin = () => {
        setView("login");
        setFieldErrors({});
        setFormError("");
    };

    const switchToSignup = () => {
        setView("signup");
        setStep(1);
        setFieldErrors({});
        setFormError("");
    };

    // Returning-user profile lookup screen
    if (view === "login") {
        return (
            <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4 sm:p-8">
                <div className="w-full max-w-4xl rounded-2xl border border-slate-200 bg-white shadow-sm p-3 grid grid-cols-1 lg:grid-cols-2 gap-3">
                    <main className="flex flex-col justify-center px-6 py-8 sm:px-10 sm:py-12">
                        <div className="w-full max-w-sm mx-auto">
                        <p className="text-center text-2xl font-semibold tracking-tight text-forest-600">
                            ScrollShift
                        </p>

                        <h1 className="mt-6 text-xl sm:text-[20px] font-semibold tracking-tight text-slate-900">
                            Welcome back!
                        </h1>
                        <p className="mt-2 text-sm leading-relaxed text-slate-600">
                            Enter the email address associated with your ScrollShift profile
                        </p>

                        {formError && (
                            <div
                                role="alert"
                                className="mt-6 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-700"
                            >
                                {formError}
                            </div>
                        )}

                        <form onSubmit={handleLoginSubmit} noValidate className="mt-8 space-y-5">
                            <div>
                                <label
                                    htmlFor="login-email"
                                    className="block text-sm font-medium text-slate-800 mb-1.5"
                                >
                                    Email Address
                                </label>
                                <input
                                    id="login-email"
                                    type="email"
                                    autoComplete="email"
                                    value={email}
                                    onChange={(e) => {
                                        setEmail(e.target.value);
                                        clearFieldError("email");
                                    }}
                                    aria-invalid={Boolean(fieldErrors.email)}
                                    aria-describedby={
                                        fieldErrors.email ? "login-email-error" : undefined
                                    }
                                    placeholder="you@example.com"
                                    className={`${INPUT_BASE_CLASS} ${
                                        fieldErrors.email ? INPUT_ERROR_CLASS : INPUT_NORMAL_CLASS
                                    }`}
                                />
                                {fieldErrors.email && (
                                    <p
                                        id="login-email-error"
                                        role="alert"
                                        className="mt-1.5 text-xs text-red-600"
                                    >
                                        {fieldErrors.email}
                                    </p>
                                )}
                            </div>

                            <button
                                type="submit"
                                disabled={submitting}
                                className="w-full rounded-lg bg-forest-800 px-5 py-2.5 text-sm font-medium text-white transition-colors duration-150 hover:bg-forest-900 active:bg-forest-1000 disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                                {submitting ? "Loading profile..." : "Log in"}
                            </button>
                        </form>

                        <p className="mt-6 text-center text-sm text-slate-600">
                            New to ScrollShift?{" "}
                            <button
                                type="button"
                                onClick={switchToSignup}
                                className="font-medium text-forest-600 hover:text-forest-700 hover:underline underline-offset-4"
                            >
                                Create an account
                            </button>
                            .
                        </p>
                        </div>
                    </main>

                    <BrandPanel />
                </div>
            </div>
        );
    }

    // STEP 1 — Account creation (centered floating two-panel card)
    if (step === 1) {
        return (
            <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4 sm:p-8">
                <div className="w-full max-w-4xl rounded-2xl border border-slate-200 bg-white shadow-sm p-3 grid grid-cols-1 lg:grid-cols-2 gap-3">
                    <main className="flex flex-col justify-center px-6 py-8 sm:px-10 sm:py-12">
                        <div className="w-full max-w-sm mx-auto">
                        <p className="text-center text-2xl font-semibold tracking-tight text-forest-600">
                            ScrollShift
                        </p>

                        <div className="mt-6">
                            <StepProgress step={1} totalSteps={3} />
                        </div>

                        <h1 className="mt-6 text-xl sm:text-[20px] font-semibold tracking-tight text-slate-900">
                            Create your account
                        </h1>

                        {formError && (
                            <div
                                role="alert"
                                className="mt-5 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-700"
                            >
                                {formError}
                            </div>
                        )}

                        <form onSubmit={handleStep1Continue} noValidate className="mt-8 space-y-5">
                            <div>
                                <label
                                    htmlFor="signup-email"
                                    className="block text-sm font-medium text-slate-800 mb-1.5"
                                >
                                    Email Address
                                </label>
                                <input
                                    id="signup-email"
                                    type="email"
                                    autoComplete="email"
                                    value={email}
                                    onChange={(e) => {
                                        setEmail(e.target.value);
                                        clearFieldError("email");
                                    }}
                                    aria-invalid={Boolean(fieldErrors.email)}
                                    aria-describedby={
                                        fieldErrors.email ? "signup-email-error" : undefined
                                    }
                                    placeholder="you@gmail.com"
                                    className={`${INPUT_BASE_CLASS} ${
                                        fieldErrors.email ? INPUT_ERROR_CLASS : INPUT_NORMAL_CLASS
                                    }`}
                                />
                                {fieldErrors.email && (
                                    <p
                                        id="signup-email-error"
                                        role="alert"
                                        className="mt-1.5 text-xs text-red-600"
                                    >
                                        {fieldErrors.email}
                                    </p>
                                )}
                            </div>

                            <div>
                                <div className="flex items-center justify-between mb-1.5">
                                    <label
                                        htmlFor="signup-name"
                                        className="block text-sm font-medium text-slate-800"
                                    >
                                        Display Name
                                    </label>
                                    <span className="text-xs text-slate-400">Optional</span>
                                </div>
                                <input
                                    id="signup-name"
                                    type="text"
                                    autoComplete="name"
                                    value={displayName}
                                    onChange={(e) => {
                                        setDisplayName(e.target.value);
                                        clearFieldError("displayName");
                                    }}
                                    aria-invalid={Boolean(fieldErrors.displayName)}
                                    aria-describedby={
                                        fieldErrors.displayName ? "signup-name-error" : undefined
                                    }
                                    placeholder="e.g. Peter Parker"
                                    className={`${INPUT_BASE_CLASS} ${
                                        fieldErrors.displayName
                                            ? INPUT_ERROR_CLASS
                                            : INPUT_NORMAL_CLASS
                                    }`}
                                />
                                {fieldErrors.displayName && (
                                    <p
                                        id="signup-name-error"
                                        role="alert"
                                        className="mt-1.5 text-xs text-red-600"
                                    >
                                        {fieldErrors.displayName}
                                    </p>
                                )}
                            </div>

                            <button
                                type="submit"
                                disabled={submitting}
                                className="w-full rounded-lg bg-forest-800 px-5 py-2.5 text-sm font-medium text-white transition-colors duration-150 hover:bg-forest-900 active:bg-forest-1000 disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                                {submitting ? "Checking..." : "Continue"}
                            </button>
                        </form>

                        <p className="mt-6 text-center text-sm text-slate-600">
                            Already a user?{" "}
                            <button
                                type="button"
                                onClick={switchToLogin}
                                className="font-medium text-forest-600 hover:text-forest-700 hover:underline underline-offset-4"
                            >
                                Log in
                            </button>
                            .
                        </p>
                        </div>
                    </main>

                    <BrandPanel />
                </div>
            </div>
        );
    }

    // STEP 2 — Technical learning goals
    if (step === 2) {
        return (
            <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4 sm:p-8">
                <main className="w-full max-w-xl rounded-2xl border border-slate-200 bg-white shadow-sm px-6 py-8 sm:px-10 sm:py-10">
                    <StepProgress step={2} totalSteps={3} />

                    <h1 className="mt-6 text-2xl sm:text-[28px] font-semibold tracking-tight text-slate-900">
                        What are your technical goals?
                    </h1>

                    <form onSubmit={handleStep2Continue} noValidate className="mt-7 space-y-6">
                            <div>
                                <label
                                    htmlFor="goal-domain"
                                    className="block text-sm font-medium text-slate-800 mb-1.5"
                                >
                                    Target Programming Domain
                                </label>
                                <select
                                    id="goal-domain"
                                    value={targetDomain}
                                    onChange={(e) => {
                                        setTargetDomain(e.target.value);
                                        clearFieldError("customDomain");
                                    }}
                                    className={`${INPUT_BASE_CLASS} ${INPUT_NORMAL_CLASS}`}
                                >
                                    {PROGRAMMING_DOMAINS.map((domain) => (
                                        <option key={domain} value={domain}>
                                            {domain}
                                        </option>
                                    ))}
                                    <option value="Other">Other</option>
                                </select>

                                {targetDomain === "Other" && (
                                    <div className="mt-3">
                                        <label
                                            htmlFor="goal-custom-domain"
                                            className="sr-only"
                                        >
                                            Custom Programming Domain
                                        </label>
                                        <input
                                            id="goal-custom-domain"
                                            type="text"
                                            value={customDomain}
                                            onChange={(e) => {
                                                setCustomDomain(e.target.value);
                                                clearFieldError("customDomain");
                                            }}
                                            aria-invalid={Boolean(fieldErrors.customDomain)}
                                            aria-describedby={
                                                fieldErrors.customDomain
                                                    ? "goal-custom-domain-error"
                                                    : undefined
                                            }
                                            placeholder="Enter your programming domain"
                                            className={`${INPUT_BASE_CLASS} ${
                                                fieldErrors.customDomain
                                                    ? INPUT_ERROR_CLASS
                                                    : INPUT_NORMAL_CLASS
                                            }`}
                                        />
                                        {fieldErrors.customDomain && (
                                            <p
                                                id="goal-custom-domain-error"
                                                role="alert"
                                                className="mt-1.5 text-xs text-red-600"
                                            >
                                                {fieldErrors.customDomain}
                                            </p>
                                        )}
                                    </div>
                                )}
                            </div>

                            <fieldset>
                                <legend className="block text-sm font-medium text-slate-800 mb-2">
                                    Current Skill Level
                                </legend>
                                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                                    {SKILL_LEVELS.map((level) => {
                                        const isSelected = skillLevel === level.value;
                                        return (
                                            <label
                                                key={level.value}
                                                className={`flex items-center gap-2.5 rounded-lg border px-3.5 py-2.5 text-sm font-medium cursor-pointer transition-colors duration-150 focus-within:ring-2 focus-within:ring-forest-500/25 ${
                                                    isSelected
                                                        ? "border-forest-500 bg-forest-50/70 text-slate-900"
                                                        : "border-slate-200 bg-white text-slate-700 hover:border-slate-300 hover:bg-slate-50/70"
                                                }`}
                                            >
                                                <input
                                                    type="radio"
                                                    name="skillLevel"
                                                    value={level.value}
                                                    checked={isSelected}
                                                    onChange={() => {
                                                        setSkillLevel(level.value);
                                                        clearFieldError("skillLevel");
                                                    }}
                                                    className="sr-only"
                                                />
                                                <span
                                                    aria-hidden="true"
                                                    className={`h-4 w-4 rounded-full border flex items-center justify-center shrink-0 ${
                                                        isSelected
                                                            ? "border-forest-500 bg-forest-500"
                                                            : "border-slate-300 bg-white"
                                                    }`}
                                                >
                                                    {isSelected && (
                                                        <span className="h-1.5 w-1.5 rounded-full bg-white" />
                                                    )}
                                                </span>
                                                <span>{level.label}</span>
                                            </label>
                                        );
                                    })}
                                </div>
                                {fieldErrors.skillLevel && (
                                    <p role="alert" className="mt-1.5 text-xs text-red-600">
                                        {fieldErrors.skillLevel}
                                    </p>
                                )}
                            </fieldset>

                            <div>
                                <label
                                    htmlFor="goal-objective"
                                    className="block text-sm font-medium text-slate-800 mb-1.5"
                                >
                                    Technical Learning Objective
                                </label>
                                <textarea
                                    id="goal-objective"
                                    rows={3}
                                    value={learningObjective}
                                    onChange={(e) => {
                                        setLearningObjective(e.target.value);
                                        clearFieldError("learningObjective");
                                    }}
                                    aria-invalid={Boolean(fieldErrors.learningObjective)}
                                    aria-describedby={
                                        fieldErrors.learningObjective
                                            ? "goal-objective-error"
                                            : "goal-objective-help"
                                    }
                                    placeholder="e.g. Master async/await, closures, and array methods in JavaScript"
                                    className={`${INPUT_BASE_CLASS} resize-y ${
                                        fieldErrors.learningObjective
                                            ? INPUT_ERROR_CLASS
                                            : INPUT_NORMAL_CLASS
                                    }`}
                                />
                                {fieldErrors.learningObjective ? (
                                    <p
                                        id="goal-objective-error"
                                        role="alert"
                                        className="mt-1.5 text-xs text-red-600"
                                    >
                                        {fieldErrors.learningObjective}
                                    </p>
                                ) : (
                                    <p
                                        id="goal-objective-help"
                                        className="mt-1.5 text-xs text-slate-500"
                                    >
                                        Describe what you want to achieve so micro-tasks match your
                                        goals.
                                    </p>
                                )}
                            </div>

                            <div className="pt-4 border-t border-slate-100 flex items-center justify-between gap-4">
                                <button
                                    type="button"
                                    onClick={handleBack}
                                    className="rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 transition-colors duration-150 hover:bg-slate-50"
                                >
                                    Back
                                </button>
                                <button
                                    type="submit"
                                    className="rounded-lg bg-forest-500 px-5 py-2.5 text-sm font-medium text-white transition-colors duration-150 hover:bg-forest-600 active:bg-forest-700"
                                >
                                    Continue
                                </button>
                            </div>
                        </form>
                </main>
            </div>
        );
    }

    // STEP 3 — Preferred micro-task types
    return (
        <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4 sm:p-8">
            <main className="w-full max-w-xl rounded-2xl border border-slate-200 bg-white shadow-sm px-6 py-8 sm:px-10 sm:py-10">
                <StepProgress step={3} totalSteps={3} />

                <h1 className="mt-6 text-2xl sm:text-[28px] font-semibold tracking-tight text-slate-900 leading-snug">
                    What type of micro-tasks would you like us to show for your technical goals?
                </h1>
                <p className="mt-2 text-sm text-slate-600">
                    Choose the types of exercises you&apos;d like to practise.
                </p>

                    {formError && (
                        <div
                            role="alert"
                            className="mt-5 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-700"
                        >
                            {formError}
                        </div>
                    )}

                    <form onSubmit={handleCompleteSetup} noValidate className="mt-7">
                        <fieldset>
                            <legend className="sr-only">Preferred micro-task types</legend>
                            <div className="space-y-2.5">
                                {TASK_TYPE_OPTIONS.map((option) => {
                                    const isSelected = preferredTaskTypes.includes(option.value);
                                    return (
                                        <label
                                            key={option.value}
                                            className={`flex items-start gap-3 rounded-lg border px-4 py-3 cursor-pointer transition-colors duration-150 focus-within:ring-2 focus-within:ring-forest-500/25 ${
                                                isSelected
                                                    ? "border-forest-500 bg-forest-50/70"
                                                    : "border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50/70"
                                            }`}
                                        >
                                            <input
                                                type="checkbox"
                                                checked={isSelected}
                                                onChange={() => toggleTaskType(option.value)}
                                                className="sr-only"
                                            />
                                            <span
                                                aria-hidden="true"
                                                className={`mt-0.5 h-4 w-4 rounded border flex items-center justify-center shrink-0 transition-colors duration-150 ${
                                                    isSelected
                                                        ? "border-forest-500 bg-forest-500 text-white"
                                                        : "border-slate-300 bg-white"
                                                }`}
                                            >
                                                {isSelected && (
                                                    <svg
                                                        viewBox="0 0 12 12"
                                                        className="h-3 w-3"
                                                        fill="none"
                                                        stroke="currentColor"
                                                        strokeWidth="2"
                                                        strokeLinecap="round"
                                                        strokeLinejoin="round"
                                                    >
                                                        <path d="M2.5 6.2 4.8 8.5 9.5 3.5" />
                                                    </svg>
                                                )}
                                            </span>
                                            <div className="min-w-0">
                                                <span className="block text-sm font-medium text-slate-900">
                                                    {option.label}
                                                </span>
                                                {option.description && (
                                                    <span className="block text-xs text-slate-500 mt-0.5">
                                                        {option.description}
                                                    </span>
                                                )}
                                            </div>
                                        </label>
                                    );
                                })}
                            </div>
                        </fieldset>

                        {fieldErrors.preferredTaskTypes && (
                            <p role="alert" className="mt-3 text-xs text-red-600">
                                {fieldErrors.preferredTaskTypes}
                            </p>
                        )}

                        <div className="mt-8 pt-4 border-t border-slate-100 flex items-center justify-between gap-4">
                            <button
                                type="button"
                                onClick={handleBack}
                                disabled={submitting}
                                className="rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 transition-colors duration-150 hover:bg-slate-50 disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                                Back
                            </button>
                            <button
                                type="submit"
                                disabled={submitting}
                                className="rounded-lg bg-forest-500 px-5 py-2.5 text-sm font-medium text-white transition-colors duration-150 hover:bg-forest-600 active:bg-forest-700 disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                                {submitting ? "Completing setup..." : "Complete Setup"}
                            </button>
                        </div>
                    </form>
            </main>
        </div>
    );
}
