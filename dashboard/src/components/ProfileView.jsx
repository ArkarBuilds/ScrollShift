import React, { useEffect, useState } from "react";
import {
    PROGRAMMING_DOMAINS,
    SHAPING_WEEKS,
    SKILL_LEVELS,
    TASK_TYPE_OPTIONS
} from "../constants/options.js";
import { getUserInitials } from "./TopNav.jsx";
import { StatusMessage } from "./StatusMessage.jsx";
import { AccountDataSection } from "./AccountDataSection.jsx";
import { DownloadLinks } from "./DownloadLinks.jsx";

const PRESET_DURATIONS = [15, 30, 45, 60];

const PROGRESSION_STAGES = [
    {
        week: 1,
        stage: "Foundation",
        summary: "Short, low-friction recall exercises to build initial momentum."
    },
    {
        week: 2,
        stage: "Engagement",
        summary: "Code reading and output prediction to deepen active focus."
    },
    {
        week: 3,
        stage: "Intentionality",
        summary: "Code completion and brief reflection prompts for deliberate practice."
    },
    {
        week: 4,
        stage: "Workspace Transition",
        summary: "Debugging and logic synthesis that bridge directly into coding sessions."
    }
];

const INPUT_CLASS =
    "w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 transition-colors duration-150 motion-reduce:transition-none hover:border-slate-400 focus:border-forest-500 focus:bg-forest-50/40 focus:outline-none focus:ring-0";

const SELECT_CLASS =
    "w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 text-sm text-slate-900 transition-colors duration-150 motion-reduce:transition-none hover:border-slate-400 focus:border-forest-500 focus:bg-white focus:outline-none focus:ring-0";

const INPUT_ERROR_CLASS =
    "w-full rounded-lg border border-red-500 bg-white px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 transition-colors duration-150 motion-reduce:transition-none focus:border-red-600 focus:outline-none focus:ring-0";

function resolveDomainFields(domain) {
    const trimmed = (domain || "").trim();
    if (!trimmed) {
        return { selected: "JavaScript", custom: "" };
    }
    if (PROGRAMMING_DOMAINS.includes(trimmed)) {
        return { selected: trimmed, custom: "" };
    }
    return { selected: "Other", custom: trimmed };
}

export function ProfileView({ api, user, onUserUpdated, onAccountDeleted }) {
    const initialDomain = resolveDomainFields(user.targetDomain);

    const [displayName, setDisplayName] = useState(user.displayName || "");
    const [targetDomain, setTargetDomain] = useState(initialDomain.selected);
    const [customDomain, setCustomDomain] = useState(initialDomain.custom);
    const [skillLevel, setSkillLevel] = useState(user.skillLevel || "beginner");
    const [learningObjective, setLearningObjective] = useState(user.learningObjective || "");
    const [preferredTaskTypes, setPreferredTaskTypes] = useState(
        user.preferredTaskTypes?.length ? user.preferredTaskTypes : ["concept_recall"]
    );
    const [preferredDuration, setPreferredDuration] = useState(
        user.preferredTaskDurationSec ? String(user.preferredTaskDurationSec) : "auto"
    );
    const [preferredWorkspaceUri, setPreferredWorkspaceUri] = useState(
        user.preferredWorkspaceUri || ""
    );

    const [fieldErrors, setFieldErrors] = useState({});
    const [saving, setSaving] = useState(false);
    const [successMessage, setSuccessMessage] = useState("");
    const [errorMessage, setErrorMessage] = useState("");
    const [pairingCode, setPairingCode] = useState(null);
    const [pairingLoading, setPairingLoading] = useState(false);
    const [pairingError, setPairingError] = useState("");

    useEffect(() => {
        const domainFields = resolveDomainFields(user.targetDomain);
        setDisplayName(user.displayName || "");
        setTargetDomain(domainFields.selected);
        setCustomDomain(domainFields.custom);
        setSkillLevel(user.skillLevel || "beginner");
        setLearningObjective(user.learningObjective || "");
        setPreferredTaskTypes(
            user.preferredTaskTypes?.length ? user.preferredTaskTypes : ["concept_recall"]
        );
        setPreferredDuration(
            user.preferredTaskDurationSec ? String(user.preferredTaskDurationSec) : "auto"
        );
        setPreferredWorkspaceUri(user.preferredWorkspaceUri || "");
    }, [user]);

    useEffect(() => {
        if (!successMessage) return undefined;
        const timer = setTimeout(() => setSuccessMessage(""), 4000);
        return () => clearTimeout(timer);
    }, [successMessage]);

    const currentWeek = Math.min(4, Math.max(1, Number(user.currentShapingWeek) || 1));
    const currentStage = PROGRESSION_STAGES[currentWeek - 1] || PROGRESSION_STAGES[0];
    const currentWeekMeta = SHAPING_WEEKS[currentWeek - 1] || SHAPING_WEEKS[0];
    const initials = getUserInitials({ displayName: displayName || user.displayName, email: user.email });

    const durationChoices =
        preferredDuration !== "auto" && !PRESET_DURATIONS.includes(Number(preferredDuration))
            ? [...PRESET_DURATIONS, Number(preferredDuration)].sort((a, b) => a - b)
            : PRESET_DURATIONS;

    const clearFieldError = (field) => {
        setFieldErrors((prev) => {
            if (!prev[field]) return prev;
            const next = { ...prev };
            delete next[field];
            return next;
        });
    };

    const toggleTaskType = (value) => {
        setSuccessMessage("");
        clearFieldError("preferredTaskTypes");
        setPreferredTaskTypes((prev) =>
            prev.includes(value)
                ? prev.filter((item) => item !== value)
                : [...prev, value]
        );
    };

    const validate = () => {
        const errors = {};
        const resolvedDomain =
            targetDomain === "Other" ? customDomain.trim() : targetDomain.trim();
        const trimmedObjective = learningObjective.trim();

        if (displayName.trim().length > 120) {
            errors.displayName = "Display name must be 120 characters or fewer.";
        }
        if (targetDomain === "Other" && !resolvedDomain) {
            errors.customDomain = "Enter your target programming domain.";
        }
        if (trimmedObjective.length < 3) {
            errors.learningObjective = "Enter at least 3 characters for your learning objective.";
        } else if (trimmedObjective.length > 500) {
            errors.learningObjective = "Learning objective must be 500 characters or fewer.";
        }
        if (preferredTaskTypes.length === 0) {
            errors.preferredTaskTypes = "Select at least one micro-task type.";
        }
        const trimmedWs = preferredWorkspaceUri.trim();
        if (
            trimmedWs &&
            !/^(vscode(-insiders)?:\/\/|[a-zA-Z]:[\\/]|\/)/i.test(trimmedWs)
        ) {
            errors.preferredWorkspaceUri =
                "Enter a vscode:// URI or an absolute project folder path, or leave blank to open VS Code.";
        }

        setFieldErrors(errors);
        return Object.keys(errors).length === 0;
    };

    const handleSubmit = async (event) => {
        event.preventDefault();
        setSuccessMessage("");
        setErrorMessage("");

        if (!validate()) {
            return;
        }

        setSaving(true);
        const resolvedDomain =
            targetDomain === "Other" ? customDomain.trim() : targetDomain.trim();

        const payload = {
            displayName: displayName.trim() || undefined,
            targetDomain: resolvedDomain,
            skillLevel,
            learningObjective: learningObjective.trim(),
            preferredTaskTypes,
            preferredWorkspaceUri: preferredWorkspaceUri.trim() || null
        };

        if (preferredDuration === "auto") {
            payload.preferredTaskDurationSec = "auto";
        } else {
            const parsedDuration = Number(preferredDuration);
            if (Number.isInteger(parsedDuration) && parsedDuration >= 15 && parsedDuration <= 60) {
                payload.preferredTaskDurationSec = parsedDuration;
            }
        }

        try {
            const res = await api.updateMyProfile(user.userId, payload);
            onUserUpdated(res.user);
            setSuccessMessage("Profile and learning preferences saved.");
            if (typeof window !== "undefined") {
                window.postMessage(
                    {
                        source: "scrollshift-dashboard",
                        type: "EXTENSION_SYNC_NOW"
                    },
                    window.location.origin
                );
            }
        } catch (err) {
            setErrorMessage(err.message || "Could not save profile changes. Please try again.");
        } finally {
            setSaving(false);
        }
    };

    return (
        <div className="space-y-10 max-w-3xl">
            {/* Page Header */}
            <div>
                <h1 className="text-2xl sm:text-[28px] font-semibold tracking-tight text-slate-900">
                    Profile
                </h1>
                <p className="mt-1.5 text-sm leading-relaxed text-slate-600">
                    Manage your personal details, technical learning preferences, and four-week habit progression.
                </p>
            </div>

            {errorMessage && <StatusMessage variant="error">{errorMessage}</StatusMessage>}

            <form onSubmit={handleSubmit} noValidate className="divide-y divide-slate-200">
                {/* 1. Personal Information */}
                <section className="pb-9">
                    <h2 className="text-lg font-semibold text-slate-900">Personal information</h2>
                    <p className="mt-1 text-sm text-slate-600">
                        Your identity across your ScrollShift learning workspace.
                    </p>

                    <div className="mt-6 flex items-center gap-4">
                        <div
                            aria-hidden="true"
                            className="h-14 w-14 rounded-full bg-forest-800 text-white flex items-center justify-center text-base font-semibold tracking-wide shrink-0"
                        >
                            {initials}
                        </div>
                        <div className="min-w-0">
                            <p className="text-sm font-medium text-slate-900 truncate">
                                {displayName.trim() || user.email}
                            </p>
                            <p className="text-xs text-slate-500 truncate mt-0.5">{user.email}</p>
                        </div>
                    </div>

                    <div className="mt-6 grid grid-cols-1 sm:grid-cols-2 gap-5">
                        <div>
                            <label
                                htmlFor="profile-display-name"
                                className="block text-sm font-medium text-slate-800 mb-1.5"
                            >
                                Display name
                            </label>
                            <input
                                id="profile-display-name"
                                type="text"
                                value={displayName}
                                onChange={(e) => {
                                    setDisplayName(e.target.value);
                                    setSuccessMessage("");
                                    clearFieldError("displayName");
                                }}
                                aria-invalid={Boolean(fieldErrors.displayName)}
                                aria-describedby={
                                    fieldErrors.displayName ? "profile-display-name-error" : undefined
                                }
                                placeholder="Your name"
                                className={fieldErrors.displayName ? INPUT_ERROR_CLASS : INPUT_CLASS}
                            />
                            {fieldErrors.displayName && (
                                <p
                                    id="profile-display-name-error"
                                    role="alert"
                                    className="mt-1.5 text-xs text-red-600"
                                >
                                    {fieldErrors.displayName}
                                </p>
                            )}
                        </div>

                        <div>
                            <label
                                htmlFor="profile-email"
                                className="block text-sm font-medium text-slate-800 mb-1.5"
                            >
                                Email address
                            </label>
                            <input
                                id="profile-email"
                                type="email"
                                value={user.email}
                                readOnly
                                disabled
                                className="w-full rounded-lg border border-slate-200 bg-slate-100/80 px-3.5 py-2.5 text-sm text-slate-500 cursor-not-allowed"
                            />
                        </div>
                    </div>
                </section>

                {/* 2. Technical Learning Profile */}
                <section className="py-9">
                    <h2 className="text-lg font-semibold text-slate-900">
                        Technical learning profile
                    </h2>
                    <p className="mt-1 text-sm text-slate-600">
                        ScrollShift tailors your micro-exercises to these learning goals.
                    </p>

                    <div className="mt-6 space-y-6">
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
                            <div>
                                <label
                                    htmlFor="profile-domain"
                                    className="block text-sm font-medium text-slate-800 mb-1.5"
                                >
                                    Target programming domain
                                </label>
                                <select
                                    id="profile-domain"
                                    value={targetDomain}
                                    onChange={(e) => {
                                        setTargetDomain(e.target.value);
                                        setSuccessMessage("");
                                        clearFieldError("customDomain");
                                    }}
                                    className={SELECT_CLASS}
                                >
                                    {PROGRAMMING_DOMAINS.map((domain) => (
                                        <option key={domain} value={domain}>
                                            {domain}
                                        </option>
                                    ))}
                                    <option value="Other">Other</option>
                                </select>

                                {targetDomain === "Other" && (
                                    <div className="mt-2.5">
                                        <label htmlFor="profile-custom-domain" className="sr-only">
                                            Custom programming domain
                                        </label>
                                        <input
                                            id="profile-custom-domain"
                                            type="text"
                                            value={customDomain}
                                            onChange={(e) => {
                                                setCustomDomain(e.target.value);
                                                setSuccessMessage("");
                                                clearFieldError("customDomain");
                                            }}
                                            aria-invalid={Boolean(fieldErrors.customDomain)}
                                            placeholder="Enter your programming domain"
                                            className={
                                                fieldErrors.customDomain
                                                    ? INPUT_ERROR_CLASS
                                                    : INPUT_CLASS
                                            }
                                        />
                                        {fieldErrors.customDomain && (
                                            <p role="alert" className="mt-1.5 text-xs text-red-600">
                                                {fieldErrors.customDomain}
                                            </p>
                                        )}
                                    </div>
                                )}
                            </div>

                            <div>
                                <label
                                    htmlFor="profile-duration"
                                    className="block text-sm font-medium text-slate-800 mb-1.5"
                                >
                                    Preferred task duration
                                </label>
                                <select
                                    id="profile-duration"
                                    value={preferredDuration}
                                    onChange={(e) => {
                                        setPreferredDuration(e.target.value);
                                        setSuccessMessage("");
                                    }}
                                    className={SELECT_CLASS}
                                >
                                    <option value="auto">Automatic (recommended)</option>
                                    {durationChoices.map((sec) => (
                                        <option key={sec} value={String(sec)}>
                                            {sec} seconds
                                        </option>
                                    ))}
                                </select>
                            </div>
                        </div>

                        <fieldset>
                            <legend className="block text-sm font-medium text-slate-800 mb-2">
                                Current skill level
                            </legend>
                            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                                {SKILL_LEVELS.map((level) => {
                                    const isSelected = skillLevel === level.value;
                                    return (
                                        <label
                                            key={level.value}
                                            className={`flex items-center gap-2.5 rounded-lg border px-3.5 py-2.5 min-h-[44px] text-sm font-medium cursor-pointer transition-colors duration-150 motion-reduce:transition-none focus-within:outline focus-within:outline-2 focus-within:outline-offset-1 focus-within:outline-forest-600 ${
                                                isSelected
                                                    ? "border-forest-500 bg-forest-50/70 text-slate-900"
                                                    : "border-slate-200 bg-white text-slate-700 hover:border-slate-300 hover:bg-slate-50"
                                            }`}
                                        >
                                            <input
                                                type="radio"
                                                name="profileSkillLevel"
                                                value={level.value}
                                                checked={isSelected}
                                                onChange={() => {
                                                    setSkillLevel(level.value);
                                                    setSuccessMessage("");
                                                }}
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
                                            <span>{level.label}</span>
                                        </label>
                                    );
                                })}
                            </div>
                        </fieldset>

                        <div>
                            <label
                                htmlFor="profile-objective"
                                className="block text-sm font-medium text-slate-800 mb-1.5"
                            >
                                Technical learning objective
                            </label>
                            <textarea
                                id="profile-objective"
                                rows={3}
                                value={learningObjective}
                                onChange={(e) => {
                                    setLearningObjective(e.target.value);
                                    setSuccessMessage("");
                                    clearFieldError("learningObjective");
                                }}
                                aria-invalid={Boolean(fieldErrors.learningObjective)}
                                aria-describedby={
                                    fieldErrors.learningObjective
                                        ? "profile-objective-error"
                                        : undefined
                                }
                                placeholder="Describe what you want to practise and strengthen"
                                className={`${
                                    fieldErrors.learningObjective ? INPUT_ERROR_CLASS : INPUT_CLASS
                                } resize-y`}
                            />
                            {fieldErrors.learningObjective && (
                                <p
                                    id="profile-objective-error"
                                    role="alert"
                                    className="mt-1.5 text-xs text-red-600"
                                >
                                    {fieldErrors.learningObjective}
                                </p>
                            )}
                        </div>

                        <div>
                            <label
                                htmlFor="profile-workspace-uri"
                                className="block text-sm font-medium text-slate-800 mb-1.5"
                            >
                                VS Code workspace destination (optional)
                            </label>
                            <input
                                id="profile-workspace-uri"
                                type="text"
                                value={preferredWorkspaceUri}
                                onChange={(e) => {
                                    setPreferredWorkspaceUri(e.target.value);
                                    setSuccessMessage("");
                                    clearFieldError("preferredWorkspaceUri");
                                }}
                                aria-invalid={Boolean(fieldErrors.preferredWorkspaceUri)}
                                placeholder="Leave blank to launch VS Code, or enter a folder path or vscode:// URI"
                                className={
                                    fieldErrors.preferredWorkspaceUri ? INPUT_ERROR_CLASS : INPUT_CLASS
                                }
                            />
                            {fieldErrors.preferredWorkspaceUri ? (
                                <p role="alert" className="mt-1.5 text-xs text-red-600">
                                    {fieldErrors.preferredWorkspaceUri}
                                </p>
                            ) : (
                                <p className="mt-1.5 text-xs text-slate-500">
                                    When set, ScrollShift opens this project folder or URI in VS Code after micro-tasks.
                                </p>
                            )}

                            {typeof api?.createCompanionPairingCode === "function" && (
                                <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50/70 p-4 space-y-2.5">
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                        <div>
                                            <p className="text-xs font-semibold text-slate-800">
                                                VS Code companion pairing
                                            </p>
                                            <p className="text-xs text-slate-500 mt-0.5">
                                                Generate a 5-minute single-use code to link the VS Code T3 tracker securely (works for Google and email accounts).
                                            </p>
                                        </div>
                                        <button
                                            type="button"
                                            disabled={pairingLoading}
                                            onClick={async () => {
                                                setPairingLoading(true);
                                                setPairingError("");
                                                try {
                                                    const issued = await api.createCompanionPairingCode(user.userId);
                                                    setPairingCode(issued);
                                                } catch (err) {
                                                    setPairingError(
                                                        err?.message || "Could not generate pairing code."
                                                    );
                                                } finally {
                                                    setPairingLoading(false);
                                                }
                                            }}
                                            className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 hover:border-slate-400 disabled:opacity-50"
                                        >
                                            {pairingLoading ? "Generating..." : "Generate pairing code"}
                                        </button>
                                    </div>
                                    {pairingError && (
                                        <p role="alert" className="text-xs text-red-600">
                                            {pairingError}
                                        </p>
                                    )}
                                    {pairingCode?.code && (
                                        <div className="flex flex-wrap items-center gap-3 pt-1">
                                            <code className="rounded-md border border-forest-200 bg-forest-50 px-3 py-1.5 text-sm font-semibold tracking-wider text-forest-800">
                                                {pairingCode.code}
                                            </code>
                                            {pairingCode.vscodeUri && (
                                                <a
                                                    href={pairingCode.vscodeUri}
                                                    className="text-xs font-medium text-forest-700 hover:underline underline-offset-4"
                                                >
                                                    Open in VS Code
                                                </a>
                                            )}
                                        </div>
                                    )}
                                </div>
                            )}
                        </div>

                        <fieldset>
                            <legend className="block text-sm font-medium text-slate-800 mb-2">
                                Preferred micro-task types
                            </legend>
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                                {TASK_TYPE_OPTIONS.map((option) => {
                                    const isSelected = preferredTaskTypes.includes(option.value);
                                    return (
                                        <label
                                            key={option.value}
                                            className={`flex items-start gap-3 rounded-lg border px-3.5 py-2.5 min-h-[44px] cursor-pointer transition-colors duration-150 motion-reduce:transition-none focus-within:outline focus-within:outline-2 focus-within:outline-offset-1 focus-within:outline-forest-600 ${
                                                isSelected
                                                    ? "border-forest-500 bg-forest-50/70"
                                                    : "border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50"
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
                                                className={`mt-0.5 h-4 w-4 rounded border flex items-center justify-center shrink-0 ${
                                                    isSelected
                                                        ? "border-forest-600 bg-forest-600 text-white"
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
                                            <span className="text-sm font-medium text-slate-900">
                                                {option.label}
                                            </span>
                                        </label>
                                    );
                                })}
                            </div>
                            {fieldErrors.preferredTaskTypes && (
                                <p role="alert" className="mt-2 text-xs text-red-600">
                                    {fieldErrors.preferredTaskTypes}
                                </p>
                            )}
                        </fieldset>

                        <div className="pt-2 flex flex-wrap items-center justify-end gap-4">
                            {successMessage && (
                                <StatusMessage variant="success">{successMessage}</StatusMessage>
                            )}
                            <button
                                type="submit"
                                disabled={saving}
                                className="rounded-lg bg-forest-600 px-5 py-2.5 text-sm font-medium text-white transition-colors duration-150 motion-reduce:transition-none hover:bg-forest-700 active:bg-forest-800 disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-forest-600"
                            >
                                {saving ? "Saving changes..." : "Save changes"}
                            </button>
                        </div>
                    </div>
                </section>

                {/* 3. Behavioural Progression (Read-only, system-managed) */}
                <section className="pt-9" aria-labelledby="progression-heading">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <div>
                            <h2
                                id="progression-heading"
                                className="text-lg font-semibold text-slate-900"
                            >
                                Behavioural progression
                            </h2>
                            <p className="mt-1 text-sm text-slate-600">
                                Managed automatically as you build consistent learning habits across four weeks.
                            </p>
                        </div>
                    </div>

                    {/* 4-step visual progress bar */}
                    <div
                        role="progressbar"
                        aria-valuenow={currentWeek}
                        aria-valuemin={1}
                        aria-valuemax={4}
                        aria-label={`Behavioural progression: Week ${currentWeek} of 4, ${currentStage.stage}`}
                        className="mt-6 grid grid-cols-1 sm:grid-cols-4 gap-3"
                    >
                        {PROGRESSION_STAGES.map((item) => {
                            const isCompleted = item.week < currentWeek;
                            const isCurrent = item.week === currentWeek;
                            return (
                                <div
                                    key={item.week}
                                    className={`rounded-lg border p-3.5 ${
                                        isCurrent
                                            ? "border-forest-500 bg-forest-50/70"
                                            : isCompleted
                                                ? "border-slate-200 bg-white"
                                                : "border-slate-200 bg-slate-50/60"
                                    }`}
                                >
                                    <div
                                        aria-hidden="true"
                                        className={`h-1 w-full rounded-full mb-3 ${
                                            isCurrent || isCompleted
                                                ? "bg-forest-600"
                                                : "bg-slate-200"
                                        }`}
                                    />
                                    <p className="text-xs font-medium text-slate-500 tabular-nums">
                                        Week {item.week}
                                        {isCurrent ? " · Current" : isCompleted ? " · Done" : ""}
                                    </p>
                                    <p
                                        className={`mt-0.5 text-sm font-semibold ${
                                            isCurrent
                                                ? "text-forest-800"
                                                : isCompleted
                                                    ? "text-slate-900"
                                                    : "text-slate-600"
                                        }`}
                                    >
                                        {item.stage}
                                    </p>
                                </div>
                            );
                        })}
                    </div>

                    <p className="mt-4 text-xs leading-relaxed text-slate-500">
                        <span className="font-medium text-slate-700">{currentWeekMeta.title}:</span>{" "}
                        {currentStage.summary}
                    </p>
                </section>
            </form>

            <DownloadLinks />
            <AccountDataSection api={api} user={user} onAccountDeleted={onAccountDeleted} />
        </div>
    );
}
