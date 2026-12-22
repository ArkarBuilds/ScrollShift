import React, { useEffect, useState } from "react";
import { getApiBaseUrl } from "../api/client.js";

const EXTENSION_ID_STORAGE_KEY = "scrollshift_extension_id";

export function TaskStatusPanel({ api, user, refreshSignal }) {
    const [status, setStatus] = useState(null);
    const [loading, setLoading] = useState(true);
    const [generating, setGenerating] = useState(false);
    const [message, setMessage] = useState("");
    const [error, setError] = useState("");
    const [extensionId, setExtensionId] = useState(
        () => (typeof localStorage !== "undefined" ? localStorage.getItem(EXTENSION_ID_STORAGE_KEY) || "" : "")
    );
    const [extMessage, setExtMessage] = useState("");

    const loadStatus = async () => {
        setLoading(true);
        setError("");
        try {
            const res = await api.getTaskStatus(user.userId);
            setStatus(res);
        } catch (err) {
            setError(err.message || "Could not load task generation status.");
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        loadStatus();
    }, [user.userId, refreshSignal]);

    const handleGenerate = async () => {
        setGenerating(true);
        setError("");
        setMessage("");
        try {
            const res = await api.generateTasks(user.userId, { count: 2, force: true });
            setMessage(
                res.generatedCount > 0
                    ? `Generated ${res.generatedCount} new micro-task(s) (${res.availableCount} available in queue).`
                    : `Task inventory already sufficient (${res.availableCount}/${res.maxAvailableBuffer} available).`
            );
            await loadStatus();
        } catch (err) {
            setError(err.message || "Micro-task generation failed.");
            await loadStatus();
        } finally {
            setGenerating(false);
        }
    };

    const handleSyncExtension = () => {
        const trimmedId = extensionId.trim();
        if (!trimmedId) {
            setExtMessage("Enter your Chrome Extension ID from chrome://extensions first.");
            return;
        }
        if (typeof localStorage !== "undefined") {
            localStorage.setItem(EXTENSION_ID_STORAGE_KEY, trimmedId);
        }

        if (typeof window === "undefined" || !window.chrome?.runtime?.sendMessage) {
            setExtMessage(
                "Chrome extension bridge is only available when opening this dashboard inside Chrome with the ScrollShift extension loaded."
            );
            return;
        }

        setExtMessage("Connecting to ScrollShift extension...");
        window.chrome.runtime.sendMessage(
            trimmedId,
            {
                type: "CONFIGURE_SYNC",
                backendUrl: getApiBaseUrl(),
                userId: user.userId
            },
            (response) => {
                if (window.chrome.runtime.lastError) {
                    setExtMessage(`Could not reach extension: ${window.chrome.runtime.lastError.message}`);
                    return;
                }
                if (response?.ok) {
                    const inserted = response.syncResult?.inserted ?? 0;
                    const updated = response.syncResult?.updated ?? 0;
                    setExtMessage(
                        `Extension linked & synced (${inserted} new, ${updated} updated in IndexedDB).`
                    );
                } else {
                    setExtMessage(response?.error || "Extension sync failed.");
                }
            }
        );
    };

    return (
        <div className="space-y-6">
            <section className="bg-white border border-slate-200 rounded-xl p-6">
                <div className="flex flex-wrap items-center justify-between gap-4">
                    <div>
                        <div className="flex items-center gap-2.5">
                            <h2 className="text-lg font-semibold text-slate-900">
                                Gemini Micro-Task Generation
                            </h2>
                            {status && (
                                <span
                                    className={`px-2.5 py-0.5 rounded-full text-xs font-medium ${
                                        status.generationActive
                                            ? "bg-forest-100 text-forest-800"
                                            : "bg-amber-100 text-amber-800"
                                    }`}
                                >
                                    {status.generationActive ? "Active" : "Needs Setup"}
                                </span>
                            )}
                        </div>
                        <p className="text-sm text-slate-500 mt-1">
                            Tasks are generated asynchronously ahead of time and cached in the Chrome extension&apos;s IndexedDB vault.
                        </p>
                    </div>

                    <button
                        type="button"
                        onClick={handleGenerate}
                        disabled={generating || loading}
                        className="rounded-lg bg-forest-500 px-4 py-2 text-sm font-semibold text-white hover:bg-forest-600 disabled:opacity-50"
                    >
                        {generating ? "Generating..." : "Generate Micro-Tasks"}
                    </button>
                </div>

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

                {loading ? (
                    <p className="mt-5 text-sm text-slate-500">Loading task generation status...</p>
                ) : status ? (
                    <>
                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 mt-5">
                            <div className="rounded-lg border border-slate-200 p-4">
                                <p className="text-xs text-slate-500">Available Tasks</p>
                                <p className="text-2xl font-semibold text-slate-900 mt-1">
                                    {status.counts.available}
                                </p>
                                <p className="text-[11px] text-slate-400">
                                    Cap: {status.maxAvailableBuffer}
                                </p>
                            </div>
                            <div className="rounded-lg border border-slate-200 p-4">
                                <p className="text-xs text-slate-500">Completed Tasks</p>
                                <p className="text-2xl font-semibold text-forest-600 mt-1">
                                    {status.counts.completed}
                                </p>
                            </div>
                            <div className="rounded-lg border border-slate-200 p-4">
                                <p className="text-xs text-slate-500">Upcoming Windows</p>
                                <p className="text-2xl font-semibold text-slate-900 mt-1">
                                    {status.upcomingLearningWindows}
                                </p>
                            </div>
                            <div className="rounded-lg border border-slate-200 p-4">
                                <p className="text-xs text-slate-500">Shaping Week</p>
                                <p className="text-2xl font-semibold text-slate-900 mt-1">
                                    Week {status.shapingWeek}
                                </p>
                                <p className="text-[11px] text-slate-400 truncate">
                                    {status.shapingWeekLabel}
                                </p>
                            </div>
                        </div>

                        <div className="mt-4 flex flex-wrap gap-4 text-xs text-slate-500">
                            <span>Model: {status.geminiModel}</span>
                            <span>
                                Last generated:{" "}
                                {status.lastGenerationAt
                                    ? new Date(status.lastGenerationAt).toLocaleString()
                                    : "Never"}
                            </span>
                            {status.lastGenerationError && (
                                <span className="text-red-600">
                                    Last error: {status.lastGenerationError}
                                </span>
                            )}
                        </div>

                        <div className="mt-6">
                            <h3 className="text-sm font-semibold text-slate-800 mb-3">
                                Recently Generated Tasks
                            </h3>
                            {status.recentTasks.length === 0 ? (
                                <div className="rounded-lg border border-dashed border-slate-300 p-5 text-center text-sm text-slate-500">
                                    No tasks generated yet. Configure your learning goals and click &ldquo;Generate Micro-Tasks&rdquo;.
                                </div>
                            ) : (
                                <div className="space-y-3">
                                    {status.recentTasks.map((task) => (
                                        <div
                                            key={task.task_id}
                                            className="rounded-lg border border-slate-200 p-4 bg-slate-50/40"
                                        >
                                            <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                                                <span className="text-xs font-semibold text-forest-600">
                                                    {task.target_domain} • {task.task_type} • {task.estimated_duration_sec}s
                                                </span>
                                                <span className="text-[11px] uppercase tracking-wide px-2 py-0.5 rounded bg-slate-200 text-slate-700 font-medium">
                                                    {task.status}
                                                </span>
                                            </div>
                                            <p className="text-sm font-medium text-slate-900">{task.prompt}</p>
                                            {task.code_snippet && (
                                                <pre className="mt-2 rounded bg-slate-900 text-slate-100 text-xs p-2.5 overflow-x-auto">
                                                    <code>{task.code_snippet}</code>
                                                </pre>
                                            )}
                                        </div>
                                    ))}
                                </div>
                            )}
                        </div>
                    </>
                ) : null}
            </section>

            {/* Chrome Extension Sync Bridge */}
            <section className="bg-white border border-slate-200 rounded-xl p-6">
                <h3 className="text-base font-semibold text-slate-900">
                    Connect Chrome Extension Task Vault
                </h3>
                <p className="text-sm text-slate-500 mt-1">
                    Paste your ScrollShift Extension ID from <code className="text-xs bg-slate-100 px-1.5 py-0.5 rounded">chrome://extensions</code> to push your account ID and sync cached tasks into IndexedDB.
                </p>
                <div className="mt-4 flex flex-col sm:flex-row gap-3">
                    <input
                        type="text"
                        value={extensionId}
                        onChange={(e) => setExtensionId(e.target.value)}
                        placeholder="e.g. abcdefghijklmnopqrstuvwxyzabcdef"
                        className="flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    />
                    <button
                        type="button"
                        onClick={handleSyncExtension}
                        className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800"
                    >
                        Link & Sync Extension
                    </button>
                </div>
                {extMessage && (
                    <p className="mt-3 text-xs text-slate-600">{extMessage}</p>
                )}
            </section>
        </div>
    );
}
