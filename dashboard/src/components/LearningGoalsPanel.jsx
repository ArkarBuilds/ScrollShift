import React, { useState, useEffect } from "react";
import {
    PROGRAMMING_DOMAINS,
    SHAPING_WEEKS,
    SKILL_LEVELS,
    TASK_TYPE_OPTIONS
} from "../constants/options.js";

export function LearningGoalsPanel({ api, user, onUserUpdated }) {
    const [targetDomain, setTargetDomain] = useState(user.targetDomain || "JavaScript");
    const [skillLevel, setSkillLevel] = useState(user.skillLevel || "beginner");
    const [learningObjective, setLearningObjective] = useState(user.learningObjective || "");
    const [preferredTaskTypes, setPreferredTaskTypes] = useState(
        user.preferredTaskTypes?.length ? user.preferredTaskTypes : ["multiple_choice"]
    );
    const [preferredTaskDurationSec, setPreferredTaskDurationSec] = useState(
        user.preferredTaskDurationSec || 30
    );
    const [currentShapingWeek, setCurrentShapingWeek] = useState(user.currentShapingWeek || 1);
    const [wakeUpTime, setWakeUpTime] = useState(user.wakeUpTime || "08:00");
    const [timezone, setTimezone] = useState(user.timezone || "Asia/Kuala_Lumpur");
    const [saving, setSaving] = useState(false);
    const [message, setMessage] = useState("");
    const [error, setError] = useState("");

    useEffect(() => {
        setTargetDomain(user.targetDomain || "JavaScript");
        setSkillLevel(user.skillLevel || "beginner");
        setLearningObjective(user.learningObjective || "");
        setPreferredTaskTypes(
            user.preferredTaskTypes?.length ? user.preferredTaskTypes : ["multiple_choice"]
        );
        setPreferredTaskDurationSec(user.preferredTaskDurationSec || 30);
        setCurrentShapingWeek(user.currentShapingWeek || 1);
        setWakeUpTime(user.wakeUpTime || "08:00");
        setTimezone(user.timezone || "Asia/Kuala_Lumpur");
    }, [user]);

    const toggleTaskType = (value) => {
        setPreferredTaskTypes((prev) =>
            prev.includes(value)
                ? prev.length > 1
                    ? prev.filter((item) => item !== value)
                    : prev
                : [...prev, value]
        );
    };

    const handleSave = async (event) => {
        event.preventDefault();
        setSaving(true);
        setMessage("");
        setError("");

        try {
            const res = await api.updateMyProfile(user.userId, {
                targetDomain: targetDomain.trim(),
                skillLevel,
                learningObjective: learningObjective.trim(),
                preferredTaskTypes,
                preferredTaskDurationSec: Number(preferredTaskDurationSec),
                currentShapingWeek: Number(currentShapingWeek),
                wakeUpTime,
                timezone: timezone.trim()
            });
            onUserUpdated(res.user);
            setMessage("Learning goals saved to PostgreSQL.");
        } catch (err) {
            setError(err.message || "Failed to update learning goals.");
        } finally {
            setSaving(false);
        }
    };

    return (
        <section className="bg-white border border-slate-200 rounded-xl p-6">
            <h2 className="text-lg font-semibold text-slate-900">Technical Learning Goals</h2>
            <p className="text-sm text-slate-500 mt-1">
                Configure your target domain, skill level, and progression week used by Gemini micro-task generation.
            </p>

            {error && (
                <div role="alert" className="mt-4 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-700">
                    {error}
                </div>
            )}
            {message && (
                <div className="mt-4 rounded-lg border border-forest-100 bg-forest-50 px-3.5 py-2.5 text-sm text-forest-800">
                    {message}
                </div>
            )}

            <form onSubmit={handleSave} className="mt-5 space-y-4">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div>
                        <label htmlFor="goal-domain" className="block text-sm font-medium text-slate-700 mb-1">
                            Programming Domain
                        </label>
                        <input
                            id="goal-domain"
                            list="domain-suggestions"
                            value={targetDomain}
                            onChange={(e) => setTargetDomain(e.target.value)}
                            required
                            className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 transition-colors duration-150 motion-reduce:transition-none hover:border-slate-400 focus:border-forest-500 focus:bg-forest-50/40 focus:outline-none focus:ring-0"
                        />
                        <datalist id="domain-suggestions">
                            {PROGRAMMING_DOMAINS.map((d) => (
                                <option key={d} value={d} />
                            ))}
                        </datalist>
                    </div>
                    <div>
                        <label htmlFor="goal-skill" className="block text-sm font-medium text-slate-700 mb-1">
                            Skill Level
                        </label>
                        <select
                            id="goal-skill"
                            value={skillLevel}
                            onChange={(e) => setSkillLevel(e.target.value)}
                            className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm bg-white"
                        >
                            {SKILL_LEVELS.map((lvl) => (
                                <option key={lvl.value} value={lvl.value}>
                                    {lvl.label}
                                </option>
                            ))}
                        </select>
                    </div>
                </div>

                <div>
                    <label htmlFor="goal-objective" className="block text-sm font-medium text-slate-700 mb-1">
                        Learning Objective
                    </label>
                    <textarea
                        id="goal-objective"
                        rows={2}
                        required
                        value={learningObjective}
                        onChange={(e) => setLearningObjective(e.target.value)}
                        className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    />
                </div>

                <div>
                    <span className="block text-sm font-medium text-slate-700 mb-2">
                        Preferred Task Types
                    </span>
                    <div className="flex flex-wrap gap-2">
                        {TASK_TYPE_OPTIONS.map((opt) => {
                            const active = preferredTaskTypes.includes(opt.value);
                            return (
                                <button
                                    key={opt.value}
                                    type="button"
                                    onClick={() => toggleTaskType(opt.value)}
                                    className={`px-3 py-1 rounded-full text-xs font-medium border ${
                                        active
                                            ? "bg-forest-100 border-forest-500 text-forest-800"
                                            : "bg-white border-slate-300 text-slate-600"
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
                        <label htmlFor="goal-duration" className="block text-sm font-medium text-slate-700 mb-1">
                            Preferred Duration (sec)
                        </label>
                        <input
                            id="goal-duration"
                            type="number"
                            min={15}
                            max={60}
                            value={preferredTaskDurationSec}
                            onChange={(e) => setPreferredTaskDurationSec(e.target.value)}
                            className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 transition-colors duration-150 motion-reduce:transition-none hover:border-slate-400 focus:border-forest-500 focus:bg-forest-50/40 focus:outline-none focus:ring-0"
                        />
                    </div>
                    <div>
                        <label htmlFor="goal-week" className="block text-sm font-medium text-slate-700 mb-1">
                            Shaping Week
                        </label>
                        <select
                            id="goal-week"
                            value={currentShapingWeek}
                            onChange={(e) => setCurrentShapingWeek(Number(e.target.value))}
                            className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm bg-white"
                        >
                            {SHAPING_WEEKS.map((w) => (
                                <option key={w.week} value={w.week}>
                                    {w.title}
                                </option>
                            ))}
                        </select>
                    </div>
                    <div>
                        <label htmlFor="goal-wakeup" className="block text-sm font-medium text-slate-700 mb-1">
                            Wake-Up Time
                        </label>
                        <input
                            id="goal-wakeup"
                            type="time"
                            value={wakeUpTime}
                            onChange={(e) => setWakeUpTime(e.target.value)}
                            className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 transition-colors duration-150 motion-reduce:transition-none hover:border-slate-400 focus:border-forest-500 focus:bg-forest-50/40 focus:outline-none focus:ring-0"
                        />
                    </div>
                </div>

                <div className="flex items-center justify-between pt-2">
                    <span className="text-xs text-slate-500">Timezone: {timezone}</span>
                    <button
                        type="submit"
                        disabled={saving}
                        className="rounded-lg bg-forest-500 px-4 py-2 text-sm font-semibold text-white hover:bg-forest-600 disabled:opacity-50"
                    >
                        {saving ? "Saving..." : "Save Learning Goals"}
                    </button>
                </div>
            </form>
        </section>
    );
}
