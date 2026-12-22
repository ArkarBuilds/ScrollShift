import React, { useState } from "react";
import {
    PROGRAMMING_DOMAINS,
    SHAPING_WEEKS,
    SKILL_LEVELS,
    TASK_TYPE_OPTIONS
} from "../constants/options.js";

export function OnboardingView({ api, onAuthenticated }) {
    const [mode, setMode] = useState("onboard"); // "onboard" | "returning"
    const [email, setEmail] = useState("");
    const [displayName, setDisplayName] = useState("");
    const [targetDomain, setTargetDomain] = useState("JavaScript");
    const [customDomain, setCustomDomain] = useState("");
    const [skillLevel, setSkillLevel] = useState("beginner");
    const [learningObjective, setLearningObjective] = useState("");
    const [preferredTaskTypes, setPreferredTaskTypes] = useState(["multiple_choice", "code_reading"]);
    const [preferredTaskDurationSec, setPreferredTaskDurationSec] = useState(30);
    const [currentShapingWeek, setCurrentShapingWeek] = useState(1);
    const [wakeUpTime, setWakeUpTime] = useState("08:00");
    const [timezone, setTimezone] = useState("Asia/Kuala_Lumpur");
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState("");

    const toggleTaskType = (value) => {
        setPreferredTaskTypes((prev) =>
            prev.includes(value)
                ? prev.length > 1
                    ? prev.filter((item) => item !== value)
                    : prev
                : [...prev, value]
        );
    };

    const handleOnboardSubmit = async (event) => {
        event.preventDefault();
        setError("");
        setSubmitting(true);

        const resolvedDomain = targetDomain === "Other" ? customDomain.trim() : targetDomain;

        try {
            const res = await api.onboardUser({
                email: email.trim(),
                displayName: displayName.trim() || undefined,
                targetDomain: resolvedDomain,
                skillLevel,
                learningObjective: learningObjective.trim(),
                preferredTaskTypes,
                preferredTaskDurationSec: Number(preferredTaskDurationSec),
                currentShapingWeek: Number(currentShapingWeek),
                wakeUpTime,
                timezone: timezone.trim() || "Asia/Kuala_Lumpur"
            });

            onAuthenticated(res.user);
        } catch (err) {
            setError(err.message || "Failed to save onboarding profile.");
        } finally {
            setSubmitting(false);
        }
    };

    const handleReturningLookup = async (event) => {
        event.preventDefault();
        setError("");
        setSubmitting(true);

        try {
            const res = await api.lookupUserByEmail(email.trim());
            onAuthenticated(res.user);
        } catch (err) {
            setError(err.message || "Could not find an account for that email.");
        } finally {
            setSubmitting(false);
        }
    };

    return (
        <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
            <div className="w-full max-w-2xl bg-white border border-slate-200 rounded-2xl shadow-sm p-8">
                <div className="flex items-center justify-between gap-4 mb-6">
                    <div>
                        <p className="text-xs font-semibold uppercase tracking-wider text-forest-500">
                            ScrollShift
                        </p>
                        <h1 className="text-2xl font-semibold text-slate-900 mt-1">
                            {mode === "onboard"
                                ? "Set up your technical learning profile"
                                : "Sign back in to ScrollShift"}
                        </h1>
                    </div>
                    <div className="flex rounded-lg border border-slate-200 p-1 bg-slate-50 text-xs font-medium">
                        <button
                            type="button"
                            onClick={() => {
                                setMode("onboard");
                                setError("");
                            }}
                            className={`px-3 py-1.5 rounded-md ${
                                mode === "onboard"
                                    ? "bg-white text-slate-900 shadow-sm"
                                    : "text-slate-600"
                            }`}
                        >
                            New User
                        </button>
                        <button
                            type="button"
                            onClick={() => {
                                setMode("returning");
                                setError("");
                            }}
                            className={`px-3 py-1.5 rounded-md ${
                                mode === "returning"
                                    ? "bg-white text-slate-900 shadow-sm"
                                    : "text-slate-600"
                            }`}
                        >
                            Returning User
                        </button>
                    </div>
                </div>

                {error && (
                    <div
                        role="alert"
                        className="mb-5 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
                    >
                        {error}
                    </div>
                )}

                {mode === "returning" ? (
                    <form onSubmit={handleReturningLookup} className="space-y-4">
                        <div>
                            <label htmlFor="returning-email" className="block text-sm font-medium text-slate-700 mb-1">
                                Email Address
                            </label>
                            <input
                                id="returning-email"
                                type="email"
                                required
                                value={email}
                                onChange={(e) => setEmail(e.target.value)}
                                placeholder="you@sunway.edu.my"
                                className="w-full rounded-lg border border-slate-300 px-3.5 py-2 text-sm focus:border-forest-500 focus:outline-none"
                            />
                        </div>
                        <button
                            type="submit"
                            disabled={submitting}
                            className="w-full rounded-lg bg-forest-500 px-4 py-2.5 text-sm font-semibold text-white hover:bg-forest-600 disabled:opacity-50"
                        >
                            {submitting ? "Loading profile..." : "Continue to Dashboard"}
                        </button>
                    </form>
                ) : (
                    <form onSubmit={handleOnboardSubmit} className="space-y-5">
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                            <div>
                                <label htmlFor="onboard-email" className="block text-sm font-medium text-slate-700 mb-1">
                                    Email Address
                                </label>
                                <input
                                    id="onboard-email"
                                    type="email"
                                    required
                                    value={email}
                                    onChange={(e) => setEmail(e.target.value)}
                                    placeholder="student@sunway.edu.my"
                                    className="w-full rounded-lg border border-slate-300 px-3.5 py-2 text-sm focus:border-forest-500 focus:outline-none"
                                />
                            </div>
                            <div>
                                <label htmlFor="onboard-name" className="block text-sm font-medium text-slate-700 mb-1">
                                    Display Name
                                </label>
                                <input
                                    id="onboard-name"
                                    type="text"
                                    value={displayName}
                                    onChange={(e) => setDisplayName(e.target.value)}
                                    placeholder="e.g. Arkar"
                                    className="w-full rounded-lg border border-slate-300 px-3.5 py-2 text-sm focus:border-forest-500 focus:outline-none"
                                />
                            </div>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                            <div>
                                <label htmlFor="onboard-domain" className="block text-sm font-medium text-slate-700 mb-1">
                                    Target Programming Domain
                                </label>
                                <select
                                    id="onboard-domain"
                                    value={targetDomain}
                                    onChange={(e) => setTargetDomain(e.target.value)}
                                    className="w-full rounded-lg border border-slate-300 px-3.5 py-2 text-sm bg-white focus:border-forest-500 focus:outline-none"
                                >
                                    {PROGRAMMING_DOMAINS.map((domain) => (
                                        <option key={domain} value={domain}>
                                            {domain}
                                        </option>
                                    ))}
                                    <option value="Other">Other</option>
                                </select>
                                {targetDomain === "Other" && (
                                    <input
                                        type="text"
                                        required
                                        value={customDomain}
                                        onChange={(e) => setCustomDomain(e.target.value)}
                                        placeholder="Enter custom domain"
                                        className="mt-2 w-full rounded-lg border border-slate-300 px-3.5 py-2 text-sm"
                                    />
                                )}
                            </div>
                            <div>
                                <label htmlFor="onboard-skill" className="block text-sm font-medium text-slate-700 mb-1">
                                    Current Skill Level
                                </label>
                                <select
                                    id="onboard-skill"
                                    value={skillLevel}
                                    onChange={(e) => setSkillLevel(e.target.value)}
                                    className="w-full rounded-lg border border-slate-300 px-3.5 py-2 text-sm bg-white focus:border-forest-500 focus:outline-none"
                                >
                                    {SKILL_LEVELS.map((level) => (
                                        <option key={level.value} value={level.value}>
                                            {level.label}
                                        </option>
                                    ))}
                                </select>
                            </div>
                        </div>

                        <div>
                            <label htmlFor="onboard-objective" className="block text-sm font-medium text-slate-700 mb-1">
                                Technical Learning Objective
                            </label>
                            <textarea
                                id="onboard-objective"
                                rows={2}
                                required
                                value={learningObjective}
                                onChange={(e) => setLearningObjective(e.target.value)}
                                placeholder="e.g. Master async/await, closures, and array methods in JavaScript"
                                className="w-full rounded-lg border border-slate-300 px-3.5 py-2 text-sm focus:border-forest-500 focus:outline-none"
                            />
                        </div>

                        <div>
                            <span className="block text-sm font-medium text-slate-700 mb-2">
                                Preferred Micro-Task Types
                            </span>
                            <div className="flex flex-wrap gap-2">
                                {TASK_TYPE_OPTIONS.map((opt) => {
                                    const active = preferredTaskTypes.includes(opt.value);
                                    return (
                                        <button
                                            key={opt.value}
                                            type="button"
                                            onClick={() => toggleTaskType(opt.value)}
                                            className={`px-3 py-1.5 rounded-full text-xs font-medium border transition ${
                                                active
                                                    ? "bg-forest-100 border-forest-500 text-forest-800"
                                                    : "bg-white border-slate-300 text-slate-600 hover:border-slate-400"
                                            }`}
                                        >
                                            {opt.label}
                                        </button>
                                    );
                                })}
                            </div>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                            <div>
                                <label htmlFor="onboard-duration" className="block text-sm font-medium text-slate-700 mb-1">
                                    Task Duration (15–60s)
                                </label>
                                <input
                                    id="onboard-duration"
                                    type="number"
                                    min={15}
                                    max={60}
                                    value={preferredTaskDurationSec}
                                    onChange={(e) => setPreferredTaskDurationSec(e.target.value)}
                                    className="w-full rounded-lg border border-slate-300 px-3.5 py-2 text-sm"
                                />
                            </div>
                            <div>
                                <label htmlFor="onboard-week" className="block text-sm font-medium text-slate-700 mb-1">
                                    Behavioural Week
                                </label>
                                <select
                                    id="onboard-week"
                                    value={currentShapingWeek}
                                    onChange={(e) => setCurrentShapingWeek(Number(e.target.value))}
                                    className="w-full rounded-lg border border-slate-300 px-3.5 py-2 text-sm bg-white"
                                >
                                    {SHAPING_WEEKS.map((item) => (
                                        <option key={item.week} value={item.week}>
                                            Week {item.week}
                                        </option>
                                    ))}
                                </select>
                            </div>
                            <div>
                                <label htmlFor="onboard-wakeup" className="block text-sm font-medium text-slate-700 mb-1">
                                    Wake-Up Boundary
                                </label>
                                <input
                                    id="onboard-wakeup"
                                    type="time"
                                    value={wakeUpTime}
                                    onChange={(e) => setWakeUpTime(e.target.value)}
                                    className="w-full rounded-lg border border-slate-300 px-3.5 py-2 text-sm"
                                />
                            </div>
                        </div>

                        <div>
                            <label htmlFor="onboard-tz" className="block text-sm font-medium text-slate-700 mb-1">
                                Timezone (IANA)
                            </label>
                            <input
                                id="onboard-tz"
                                type="text"
                                value={timezone}
                                onChange={(e) => setTimezone(e.target.value)}
                                className="w-full rounded-lg border border-slate-300 px-3.5 py-2 text-sm"
                            />
                        </div>

                        <button
                            type="submit"
                            disabled={submitting}
                            className="w-full rounded-lg bg-forest-500 px-4 py-2.5 text-sm font-semibold text-white hover:bg-forest-600 disabled:opacity-50"
                        >
                            {submitting ? "Saving profile..." : "Complete Onboarding"}
                        </button>
                    </form>
                )}
            </div>
        </div>
    );
}
