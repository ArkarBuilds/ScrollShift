import React, { useEffect, useMemo, useState } from "react";
import { detectBrowserTimeZone } from "../utils/timezone.js";
import { StatusMessage } from "./StatusMessage.jsx";
import { createGoogleChallenge } from "../utils/googleBinding.js";

function safeTimeZone(tz) {
    try {
        if (tz) {
            new Intl.DateTimeFormat("en-US", { timeZone: tz });
            return tz;
        }
    } catch {
        // Fallback below
    }
    return detectBrowserTimeZone();
}

function formatTime12h(iso, timeZone) {
    try {
        return new Intl.DateTimeFormat("en-US", {
            timeZone,
            hour: "numeric",
            minute: "2-digit",
            hour12: true
        }).format(new Date(iso));
    } catch {
        return iso;
    }
}

function formatDayKey(dateOrIso, timeZone) {
    try {
        const d = dateOrIso instanceof Date ? dateOrIso : new Date(dateOrIso);
        return new Intl.DateTimeFormat("en-CA", {
            timeZone,
            year: "numeric",
            month: "2-digit",
            day: "2-digit"
        }).format(d);
    } catch {
        return String(dateOrIso).slice(0, 10);
    }
}

function formatDayParts(dayKey) {
    const [year, month, day] = dayKey.split("-").map(Number);
    const date = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
    const weekday = new Intl.DateTimeFormat("en-US", {
        weekday: "long",
        timeZone: "UTC"
    }).format(date);
    const shortDate = new Intl.DateTimeFormat("en-US", {
        month: "short",
        day: "numeric",
        timeZone: "UTC"
    }).format(date);
    return { weekday, shortDate };
}

function formatOpportunityDayLabel(iso, timeZone, nowDate) {
    const targetKey = formatDayKey(iso, timeZone);
    const todayKey = formatDayKey(nowDate, timeZone);
    const tomorrowKey = formatDayKey(new Date(nowDate.getTime() + 24 * 60 * 60 * 1000), timeZone);
    const { weekday, shortDate } = formatDayParts(targetKey);

    if (targetKey === todayKey) return `Today · ${weekday}`;
    if (targetKey === tomorrowKey) return `Tomorrow · ${weekday}`;
    return `${weekday} · ${shortDate}`;
}

function getWindowActivitySummary(block, recentEvents) {
    if (!Array.isArray(recentEvents) || recentEvents.length === 0) {
        return null;
    }
    const startMs = Date.parse(block.start_time);
    const endMs = Date.parse(block.end_time);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
        return null;
    }

    let completedCount = 0;
    let startedCount = 0;

    for (const event of recentEvents) {
        const ts = Date.parse(event?.trigger_timestamp);
        if (!Number.isFinite(ts) || ts < startMs || ts > endMs) {
            continue;
        }
        if (event.interaction_status === "completed") {
            completedCount += 1;
        } else {
            startedCount += 1;
        }
    }

    if (completedCount > 0) {
        return {
            status: "completed",
            label: completedCount === 1 ? "1 micro-task completed" : `${completedCount} micro-tasks completed`
        };
    }
    if (startedCount > 0) {
        return {
            status: "started",
            label: "Practice started"
        };
    }
    return null;
}

function notifyExtensionScheduleUpdated() {
    if (typeof window !== "undefined") {
        window.postMessage(
            {
                source: "scrollshift-dashboard",
                type: "EXTENSION_SCHEDULE_UPDATED"
            },
            window.location.origin
        );
    }
}

export function CalendarSection({ api, user, onScheduleSynced }) {
    const [googleStatus, setGoogleStatus] = useState({
        connected: false,
        connectedAt: null,
        tokenExpiry: null,
        scope: null
    });
    const [calendars, setCalendars] = useState([]);
    const [selectedIds, setSelectedIds] = useState([]);
    const [hasCustomSelection, setHasCustomSelection] = useState(false);
    const [blocks, setBlocks] = useState([]);
    const [recentEvents, setRecentEvents] = useState([]);
    const [showPreferences, setShowPreferences] = useState(false);
    const [loading, setLoading] = useState(true);
    const [busyAction, setBusyAction] = useState("");
    const [statusMessage, setStatusMessage] = useState("");
    const [error, setError] = useState("");

    const timezone = safeTimeZone(user.timezone);

    const loadAllCalendarData = async () => {
        setLoading(true);
        setError("");
        try {
            const analyticsPromise =
                typeof api.getAnalytics === "function"
                    ? api.getAnalytics(user.userId).catch(() => null)
                    : Promise.resolve(null);

            const [statusRes, scheduleRes, analyticsRes] = await Promise.all([
                api.getGoogleStatus(user.userId),
                api.getSchedule(user.userId),
                analyticsPromise
            ]);
            setGoogleStatus(statusRes);
            setRecentEvents(
                Array.isArray(analyticsRes?.recentEvents) ? analyticsRes.recentEvents : []
            );

            if (statusRes.connected) {
                const loadedBlocks = scheduleRes.blocks || [];
                setBlocks(loadedBlocks);
                const calRes = await api.listCalendars(user.userId);
                const loadedCalendars = calRes.calendars || [];
                const hasCustom = Boolean(calRes.hasCustomSelection);
                setCalendars(loadedCalendars);
                setHasCustomSelection(hasCustom);
                const activeIds = loadedCalendars.filter((c) => c.selected).map((c) => c.id);
                setSelectedIds(
                    activeIds.length > 0 ? activeIds : calRes.selectedCalendarIds || ["primary"]
                );
                // Keep preferences open for first-time setup or when no blocks are synced yet;
                // otherwise keep collapsed so the weekly planner stays the centrepiece.
                setShowPreferences(!hasCustom || loadedBlocks.length === 0);
            } else {
                setBlocks([]);
                setCalendars([]);
                setSelectedIds([]);
                setHasCustomSelection(false);
                setShowPreferences(false);
            }
        } catch (err) {
            setError(err.message || "Could not load your schedule right now. Please try again.");
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        loadAllCalendarData();
    }, [user.userId]);

    useEffect(() => {
        if (!statusMessage) return undefined;
        const timer = setTimeout(() => setStatusMessage(""), 4000);
        return () => clearTimeout(timer);
    }, [statusMessage]);

    const handleConnectGoogle = async () => {
        setBusyAction("connect");
        setError("");
        try {
            const returnTo = typeof window !== "undefined" ? window.location.origin : undefined;
            const res = await api.getGoogleAuthUrl(user.userId, returnTo, await createGoogleChallenge());
            if (res.authorizationUrl && typeof window !== "undefined") {
                window.location.assign(res.authorizationUrl);
            }
        } catch (err) {
            setError(err.message || "Could not start Google Calendar connection.");
            setBusyAction("");
        }
    };

    const handleDisconnectGoogle = async () => {
        setBusyAction("disconnect");
        setError("");
        setStatusMessage("");
        try {
            await api.disconnectGoogle(user.userId);
            setGoogleStatus({ connected: false, connectedAt: null, tokenExpiry: null, scope: null });
            setCalendars([]);
            setSelectedIds([]);
            setHasCustomSelection(false);
            setBlocks([]);
            setShowPreferences(false);
            setStatusMessage("Google Calendar disconnected and synced schedule cleared.");
            notifyExtensionScheduleUpdated();
            if (onScheduleSynced) {
                onScheduleSynced(null);
            }
        } catch (err) {
            setError(err.message || "Could not disconnect Google Calendar.");
        } finally {
            setBusyAction("");
        }
    };

    const handleRefreshCalendars = async () => {
        setBusyAction("refresh-calendars");
        setError("");
        setStatusMessage("");
        try {
            const calRes = await api.listCalendars(user.userId);
            setCalendars(calRes.calendars || []);
            setHasCustomSelection(Boolean(calRes.hasCustomSelection));
            const activeIds = (calRes.calendars || []).filter((c) => c.selected).map((c) => c.id);
            setSelectedIds(activeIds.length > 0 ? activeIds : calRes.selectedCalendarIds || ["primary"]);
            setStatusMessage(`Refreshed ${calRes.count} accessible calendar(s).`);
        } catch (err) {
            setError(err.message || "Could not refresh your Google Calendars.");
        } finally {
            setBusyAction("");
        }
    };

    const toggleCalendarSelection = (calendarId) => {
        setSelectedIds((prev) =>
            prev.includes(calendarId)
                ? prev.filter((id) => id !== calendarId)
                : [...prev, calendarId]
        );
    };

    const hasUnsavedSelectionChanges = () => {
        if (calendars.length === 0 || selectedIds.length === 0) {
            return false;
        }
        const persistedIds = calendars.filter((c) => c.selected).map((c) => c.id);
        if (persistedIds.length !== selectedIds.length) {
            return true;
        }
        const persistedSet = new Set(persistedIds);
        return selectedIds.some((id) => !persistedSet.has(id));
    };

    const handleSavePreferences = async () => {
        if (selectedIds.length === 0) {
            setError("Select at least one calendar before saving your preferences.");
            return;
        }
        setBusyAction("save-calendars");
        setError("");
        setStatusMessage("");
        try {
            const saved = await api.saveCalendarSelection(user.userId, selectedIds);
            setHasCustomSelection(true);
            setSelectedIds(saved.selectedCalendarIds);
            setCalendars((prev) =>
                prev.map((cal) => ({
                    ...cal,
                    selected:
                        saved.selectedCalendarIds.includes(cal.id) ||
                        (cal.primary && saved.selectedCalendarIds.includes("primary"))
                }))
            );

            // Re-sync the 7-day planner immediately using the updated selection.
            const summary = await api.syncSchedule(user.userId, {
                timezone,
                wakeUpTime: user.wakeUpTime || "08:00"
            });
            const scheduleRes = await api.getSchedule(user.userId);
            setBlocks(scheduleRes.blocks || []);
            setStatusMessage(
                `Calendar preferences saved and schedule updated (${summary.allocatedCount} commitments, ${summary.unallocatedCount} learning windows).`
            );
            notifyExtensionScheduleUpdated();
            if (onScheduleSynced) {
                onScheduleSynced(summary);
            }
        } catch (err) {
            setError(err.message || "Could not save calendar preferences.");
        } finally {
            setBusyAction("");
        }
    };

    const handleSyncSchedule = async () => {
        setBusyAction("sync");
        setError("");
        setStatusMessage("");
        try {
            if (hasUnsavedSelectionChanges()) {
                const saved = await api.saveCalendarSelection(user.userId, selectedIds);
                setHasCustomSelection(true);
                setSelectedIds(saved.selectedCalendarIds);
                setCalendars((prev) =>
                    prev.map((cal) => ({
                        ...cal,
                        selected:
                            saved.selectedCalendarIds.includes(cal.id) ||
                            (cal.primary && saved.selectedCalendarIds.includes("primary"))
                    }))
                );
            }

            const summary = await api.syncSchedule(user.userId, {
                timezone,
                wakeUpTime: user.wakeUpTime || "08:00"
            });
            const scheduleRes = await api.getSchedule(user.userId);
            setBlocks(scheduleRes.blocks || []);
            setStatusMessage(
                `Schedule synced (${summary.allocatedCount} commitments, ${summary.unallocatedCount} learning windows).`
            );
            notifyExtensionScheduleUpdated();
            if (onScheduleSynced) {
                onScheduleSynced(summary);
            }
        } catch (err) {
            setError(err.message || "Could not sync your schedule. Please try again.");
        } finally {
            setBusyAction("");
        }
    };

    const groupedByDay = useMemo(() => {
        const groups = new Map();
        for (const block of blocks) {
            const key = formatDayKey(block.start_time, timezone);
            if (!groups.has(key)) {
                groups.set(key, []);
            }
            groups.get(key).push(block);
        }
        return Array.from(groups.entries())
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([dayKey, dayBlocks]) => [
                dayKey,
                [...dayBlocks].sort((a, b) => Date.parse(a.start_time) - Date.parse(b.start_time))
            ]);
    }, [blocks, timezone]);

    const allocatedCount = blocks.filter((b) => b.slot_type === "Allocated").length;
    const unallocatedCount = blocks.filter((b) => b.slot_type === "Unallocated").length;

    const nextOpportunity = useMemo(() => {
        const nowMs = Date.now();
        return (
            blocks
                .filter(
                    (block) =>
                        block.slot_type === "Unallocated" &&
                        Number.isFinite(Date.parse(block.start_time)) &&
                        Date.parse(block.end_time) > nowMs
                )
                .sort((a, b) => Date.parse(a.start_time) - Date.parse(b.start_time))[0] || null
        );
    }, [blocks]);

    const nowDate = new Date();
    const todayKey = formatDayKey(nowDate, timezone);
    const dateRangeLabel =
        groupedByDay.length > 0
            ? `${formatDayParts(groupedByDay[0][0]).shortDate} – ${
                  formatDayParts(groupedByDay[groupedByDay.length - 1][0]).shortDate
              }`
            : null;

    if (loading) {
        return (
            <div className="space-y-6">
                <div>
                    <h1 className="text-2xl sm:text-[28px] font-semibold tracking-tight text-slate-900">
                        Your schedule
                    </h1>
                    <p className="mt-1.5 text-sm leading-relaxed text-slate-600">
                        See when you&apos;re committed and discover opportunities to make progress on
                        your technical goals.
                    </p>
                </div>
                <StatusMessage variant="loading">Loading your schedule...</StatusMessage>
            </div>
        );
    }

    return (
        <div className="space-y-8">
            {/* A. Page Introduction */}
            <div>
                <h1 className="text-2xl sm:text-[28px] font-semibold tracking-tight text-slate-900">
                    Your schedule
                </h1>
                <p className="mt-1.5 text-sm leading-relaxed text-slate-600">
                    See when you&apos;re committed and discover opportunities to make progress on
                    your technical goals.
                </p>
                {statusMessage && (
                    <div className="mt-3">
                        <StatusMessage variant="success">{statusMessage}</StatusMessage>
                    </div>
                )}
            </div>

            {error && <StatusMessage variant="error">{error}</StatusMessage>}

            {/* B. Schedule Summary */}
            <section aria-label="Schedule summary" className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="rounded-xl border border-slate-200 bg-white p-6">
                    <p className="text-xs font-medium text-slate-500">Committed time</p>
                    <p className="mt-2 text-3xl font-semibold text-slate-900 tabular-nums">
                        {allocatedCount}
                    </p>
                    <p className="mt-1 text-sm text-slate-600">
                        {blocks.length > 0
                            ? "Scheduled commitments"
                            : "No commitments synced yet"}
                    </p>
                </div>

                <div className="relative overflow-hidden rounded-xl bg-forest-800 p-6 text-white">
                    <svg
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-0 h-full w-full opacity-40 mix-blend-overlay"
                    >
                        <filter id="scrollshift-learning-grain">
                            <feTurbulence
                                type="fractalNoise"
                                baseFrequency="0.85"
                                numOctaves="4"
                                stitchTiles="stitch"
                            />
                            <feColorMatrix type="saturate" values="0" />
                        </filter>
                        <rect
                            width="100%"
                            height="100%"
                            filter="url(#scrollshift-learning-grain)"
                        />
                    </svg>

                    <div className="relative z-10">
                        <p className="text-xs font-medium text-forest-100">
                            Learning opportunities
                        </p>

                        <p className="mt-2 text-3xl font-semibold text-white tabular-nums">
                            {unallocatedCount}
                        </p>

                        <p className="mt-1 text-sm text-forest-100/90">
                            {blocks.length > 0
                                ? "Available learning windows"
                                : "Connect your calendar to discover learning windows"}
                        </p>
                    </div>
                </div>
            </section>

            {/* E. Next Learning Opportunity */}
            <section
                aria-labelledby="schedule-next-opportunity"
                className="rounded-xl border border-slate-200 bg-white p-6"
            >
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                    <div>
                        <h2
                            id="schedule-next-opportunity"
                            className="text-lg font-semibold text-forest-700"
                        >
                            Your next learning opportunity
                        </h2>

                        {nextOpportunity ? (
                            <>
                                <p className="mt-2 text-sm font-medium text-slate-600">
                                    {formatOpportunityDayLabel(
                                        nextOpportunity.start_time,
                                        timezone,
                                        nowDate
                                    )}
                                </p>
                                <p className="mt-0.5 text-xl font-semibold text-slate-900 tabular-nums">
                                    {formatTime12h(nextOpportunity.start_time, timezone)} –{" "}
                                    {formatTime12h(nextOpportunity.end_time, timezone)}
                                </p>
                                <p className="mt-1.5 text-sm text-slate-500">
                                    An opportunity to make progress on your technical goals.
                                </p>
                            </>
                        ) : (
                            <p className="mt-2 text-sm text-slate-600">
                                {googleStatus.connected
                                    ? "No upcoming learning windows are scheduled yet. Sync your schedule to find available time."
                                    : "Connect Google Calendar below to highlight your next available learning window."}
                            </p>
                        )}
                    </div>

                    {googleStatus.connected && (
                        <button
                            type="button"
                            onClick={handleSyncSchedule}
                            disabled={Boolean(busyAction)}
                            className="rounded-lg bg-forest-800 px-4 py-2.5 text-sm font-medium text-white shrink-0 transition-colors duration-150 motion-reduce:transition-none hover:bg-forest-900 active:bg-forest-1000 disabled:opacity-80 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-forest-600"
                        >
                            {busyAction === "sync" ? "Syncing..." : "Sync 7-Day Schedule"}
                        </button>
                    )}
                </div>
            </section>

            {/* C (Disconnected). Simple Google Calendar Connection Prompt */}
            {!googleStatus.connected && (
                <section
                    aria-labelledby="connect-calendar-heading"
                    className="rounded-xl border border-slate-200 bg-white p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                >
                    <div className="max-w-xl">
                        <div className="flex items-center gap-2.5">
                            <h2
                                id="connect-calendar-heading"
                                className="text-base font-semibold text-slate-900"
                            >
                                Google Calendar
                            </h2>
                            <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-slate-100 text-slate-600">
                                Not Connected
                            </span>
                        </div>
                        <p className="mt-1.5 text-sm leading-relaxed text-slate-600">
                            Connecting Google Calendar allows ScrollShift to identify your
                            commitments and calculate available learning periods across the week.
                        </p>
                    </div>
                    <button
                        type="button"
                        onClick={handleConnectGoogle}
                        disabled={Boolean(busyAction)}
                        className="rounded-lg bg-forest-800 px-4 py-2.5 text-sm font-medium text-white shrink-0 transition-colors duration-150 motion-reduce:transition-none hover:bg-forest-900 active:bg-forest-1000 disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-forest-600"
                    >
                        {busyAction === "connect" ? "Redirecting..." : "Connect Google Calendar"}
                    </button>
                </section>
            )}

            {/* D. Weekly Planner — Visual Centrepiece */}
            <section aria-labelledby="weekly-planner-heading" className="space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
                    <div>
                        <h2
                            id="weekly-planner-heading"
                            className="text-lg font-semibold text-slate-900"
                        >
                            This week's availability
                        </h2>
                        <p className="mt-0.5 text-xs text-slate-500">
                            {dateRangeLabel
                                ? `Seven-day view · ${dateRangeLabel}`
                                : "Your seven-day commitments and available learning windows"}
                        </p>
                    </div>

                    <div className="flex items-center gap-4 text-xs text-slate-600">
                        <span className="inline-flex items-center gap-1.5">
                            <span className="h-2.5 w-2.5 rounded-sm bg-slate-200" /> Busy
                        </span>
                        <span className="inline-flex items-center gap-1.5">
                            <span className="h-2.5 w-2.5 rounded-sm bg-forest-800" /> Available to
                            learn
                        </span>
                    </div>
                </div>

                {groupedByDay.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-slate-300 bg-white/60 px-6 py-10 text-center">
                        <p className="text-sm text-slate-600">
                            No schedule blocks synchronized yet.
                        </p>
                        <p className="mt-1 text-xs text-slate-500">
                            {googleStatus.connected
                                ? "Click Sync 7-Day Schedule to populate your weekly planner."
                                : "Connect Google Calendar above to populate your weekly planner."}
                        </p>
                    </div>
                ) : (
                    <div className="rounded-xl border border-slate-200 bg-white divide-y divide-slate-200">
                        {groupedByDay.map(([dayKey, dayBlocks]) => {
                            const { weekday, shortDate } = formatDayParts(dayKey);
                            const isToday = dayKey === todayKey;
                            const dayLearningCount = dayBlocks.filter(
                                (b) => b.slot_type === "Unallocated"
                            ).length;
                            const dayBusyCount = dayBlocks.length - dayLearningCount;

                            return (
                                <div
                                    key={dayKey}
                                    className="p-5 sm:px-6 flex flex-col md:flex-row md:items-start gap-4 md:gap-6"
                                >
                                    <div className="md:w-44 shrink-0">
                                        <div className="flex items-center gap-2">
                                            <h3 className="text-sm font-semibold text-slate-900">
                                                {weekday}
                                            </h3>
                                            {isToday && (
                                                <span className="text-[11px] font-medium text-forest-700">
                                                    Today
                                                </span>
                                            )}
                                        </div>
                                        <p className="text-xs text-slate-500 mt-0.5">{shortDate}</p>
                                        <p className="text-xs text-slate-400 mt-1.5 tabular-nums">
                                            {dayLearningCount} learning · {dayBusyCount} busy
                                        </p>
                                    </div>

                                    <ul className="flex-1 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
                                        {dayBlocks.map((block) => {
                                            const isAllocated = block.slot_type === "Allocated";
                                            const activity = !isAllocated
                                                ? getWindowActivitySummary(block, recentEvents)
                                                : null;

                                            return (
                                                <li
                                                    key={block.event_id}
                                                    className={`rounded-lg px-3.5 py-2.5 transition-colors duration-150 motion-reduce:transition-none ${
                                                        isAllocated
                                                            ? "bg-slate-100/90 text-slate-700"
                                                            : "border border-forest-100 bg-forest-800 text-slate-200"
                                                    }`}
                                                >
                                                    <p className="text-xs font-medium tabular-nums">
                                                        {formatTime12h(block.start_time, timezone)} –{" "}
                                                        {formatTime12h(block.end_time, timezone)}
                                                    </p>
                                                    <div className="mt-1 flex items-center justify-between gap-2">
                                                        <span
                                                            className={`text-[11px] font-medium ${
                                                                isAllocated
                                                                    ? "text-slate-600"
                                                                    : "text-slate-200"
                                                            }`}
                                                        >
                                                            {isAllocated
                                                                ? "Busy"
                                                                : "Available to learn"}
                                                        </span>
                                                        {activity && (
                                                            <span className="text-[11px] font-medium text-forest-100">
                                                                {activity.label}
                                                            </span>
                                                        )}
                                                    </div>
                                                </li>
                                            );
                                        })}
                                    </ul>
                                </div>
                            );
                        })}
                    </div>
                )}
            </section>

            {/* C (Connected). Collapsible Calendar Connection & Preferences */}
            {googleStatus.connected && (
                <section
                    aria-labelledby="calendar-preferences-heading"
                    className="rounded-xl border border-slate-200 bg-white"
                >
                    <div className="p-5 sm:px-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                        <div>
                            <div className="flex items-center gap-2.5">
                                <h2
                                    id="calendar-preferences-heading"
                                    className="text-sm font-semibold text-slate-900"
                                >
                                    Google Calendar
                                </h2>
                                <span className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-green-300 text-forest-800 border border-forest-100">
                                    Connected
                                </span>
                            </div>
                            <p className="mt-1 text-xs text-slate-500">
                                {hasCustomSelection
                                    ? `Using ${selectedIds.length} selected calendar(s) to calculate commitments.`
                                    : "Defaulting to your Primary calendar until you save a custom selection."}
                            </p>
                        </div>

                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                            <button
                                type="button"
                                onClick={() => setShowPreferences((open) => !open)}
                                aria-expanded={showPreferences}
                                className="rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 transition-colors duration-150 motion-reduce:transition-none hover:bg-slate-50 hover:border-slate-400 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-forest-600"
                            >
                                {showPreferences ? "Hide calendars" : "Manage calendars"}
                            </button>
                            <button
                                type="button"
                                onClick={handleConnectGoogle}
                                disabled={Boolean(busyAction)}
                                className="rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 transition-colors duration-150 motion-reduce:transition-none hover:bg-slate-50 hover:border-slate-400 disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-forest-600"
                            >
                                Reconnect
                            </button>
                            <button
                                type="button"
                                onClick={handleDisconnectGoogle}
                                disabled={Boolean(busyAction)}
                                className="rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-medium text-red-600 transition-colors duration-150 motion-reduce:transition-none hover:border-red-300 hover:bg-red-50 disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-red-600"
                            >
                                Disconnect
                            </button>
                        </div>
                    </div>

                    {showPreferences && (
                        <div className="border-t border-slate-200 p-5 sm:px-6 space-y-4">
                            <div className="flex flex-wrap items-center justify-between gap-3">
                                <div>
                                    <h3 className="text-sm font-semibold text-slate-900">
                                        Choose calendars that count as busy ({calendars.length})
                                    </h3>
                                    <p className="text-xs text-slate-500 mt-0.5">
                                        Unselected calendars (such as holidays) will not block
                                        learning windows.
                                    </p>
                                </div>
                                <div className="flex items-center gap-2">
                                    <button
                                        type="button"
                                        onClick={handleRefreshCalendars}
                                        disabled={Boolean(busyAction)}
                                        className="rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 transition-colors duration-150 motion-reduce:transition-none hover:bg-slate-50 hover:border-slate-400 disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-forest-600"
                                    >
                                        {busyAction === "refresh-calendars"
                                            ? "Refreshing..."
                                            : "Refresh Calendars"}
                                    </button>
                                    <button
                                        type="button"
                                        onClick={handleSavePreferences}
                                        disabled={Boolean(busyAction) || selectedIds.length === 0}
                                        className="rounded-lg bg-slate-800 px-3.5 py-2 text-xs font-medium text-white transition-colors duration-150 motion-reduce:transition-none hover:bg-slate-900 disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-forest-600"
                                    >
                                        {busyAction === "save-calendars"
                                            ? "Saving..."
                                            : "Save Selection"}
                                    </button>
                                </div>
                            </div>

                            {calendars.length === 0 ? (
                                <p className="text-sm text-slate-500 py-2">
                                    No calendars returned by Google.
                                </p>
                            ) : (
                                <div className="divide-y divide-slate-200 border border-slate-200 rounded-lg overflow-hidden">
                                    {calendars.map((cal) => {
                                        const checked = selectedIds.includes(cal.id);
                                        return (
                                            <label
                                                key={cal.id}
                                                className={`flex items-center justify-between gap-4 px-4 py-3 min-h-[44px] cursor-pointer transition-colors duration-150 motion-reduce:transition-none focus-within:outline focus-within:outline-2 focus-within:outline-offset-[-2px] focus-within:outline-forest-600 ${
                                                    checked
                                                        ? "bg-forest-50/40 hover:bg-forest-50/70"
                                                        : "bg-white hover:bg-slate-50"
                                                }`}
                                            >
                                                <div className="flex items-center gap-3 min-w-0">
                                                    <input
                                                        type="checkbox"
                                                        checked={checked}
                                                        onChange={() =>
                                                            toggleCalendarSelection(cal.id)
                                                        }
                                                        className="h-4 w-4 rounded border-slate-300 accent-forest-600 focus:outline-none"
                                                    />
                                                    <div className="min-w-0 flex items-center gap-2">
                                                        <span className="text-sm font-medium text-slate-900 truncate">
                                                            {cal.summary}
                                                        </span>
                                                        {cal.primary && (
                                                            <span className="px-2 py-0.5 rounded-md text-[11px] font-medium bg-slate-100 text-slate-700 shrink-0">
                                                                Primary
                                                            </span>
                                                        )}
                                                    </div>
                                                </div>
                                                <span
                                                    className={`text-xs font-medium shrink-0 ${
                                                        checked
                                                            ? "text-forest-700"
                                                            : "text-slate-500"
                                                    }`}
                                                >
                                                    {checked ? "Counts as busy" : "Excluded"}
                                                </span>
                                            </label>
                                        );
                                    })}
                                </div>
                            )}
                        </div>
                    )}
                </section>
            )}
        </div>
    );
}
