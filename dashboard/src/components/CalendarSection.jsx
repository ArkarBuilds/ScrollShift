import React, { useEffect, useMemo, useState } from "react";

function formatLocalTime(iso, timeZone) {
    try {
        return new Intl.DateTimeFormat("en-US", {
            timeZone,
            hour: "2-digit",
            minute: "2-digit",
            hourCycle: "h23"
        }).format(new Date(iso));
    } catch {
        return iso;
    }
}

function formatDayKey(iso, timeZone) {
    try {
        return new Intl.DateTimeFormat("en-CA", {
            timeZone,
            year: "numeric",
            month: "2-digit",
            day: "2-digit"
        }).format(new Date(iso));
    } catch {
        return String(iso).slice(0, 10);
    }
}

function formatDayLabel(dayKey) {
    const [year, month, day] = dayKey.split("-").map(Number);
    const date = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
    return new Intl.DateTimeFormat("en-US", {
        weekday: "short",
        month: "short",
        day: "numeric",
        timeZone: "UTC"
    }).format(date);
}

export function CalendarSection({ api, user, onScheduleSynced }) {
    const [googleStatus, setGoogleStatus] = useState({ connected: false, tokenExpiry: null, scope: null });
    const [calendars, setCalendars] = useState([]);
    const [selectedIds, setSelectedIds] = useState([]);
    const [hasCustomSelection, setHasCustomSelection] = useState(false);
    const [blocks, setBlocks] = useState([]);
    const [lastSync, setLastSync] = useState(null);
    const [loading, setLoading] = useState(true);
    const [busyAction, setBusyAction] = useState("");
    const [statusMessage, setStatusMessage] = useState("");
    const [error, setError] = useState("");

    const timezone = user.timezone || "Asia/Kuala_Lumpur";

    const loadAllCalendarData = async () => {
        setLoading(true);
        setError("");
        try {
            const [statusRes, scheduleRes] = await Promise.all([
                api.getGoogleStatus(user.userId),
                api.getSchedule(user.userId)
            ]);
            setGoogleStatus(statusRes);
            setBlocks(scheduleRes.blocks || []);

            if (statusRes.connected) {
                const calRes = await api.listCalendars(user.userId);
                setCalendars(calRes.calendars || []);
                setHasCustomSelection(Boolean(calRes.hasCustomSelection));
                const activeIds = (calRes.calendars || [])
                    .filter((c) => c.selected)
                    .map((c) => c.id);
                setSelectedIds(activeIds.length > 0 ? activeIds : calRes.selectedCalendarIds || ["primary"]);
            } else {
                setCalendars([]);
                setSelectedIds([]);
                setHasCustomSelection(false);
            }
        } catch (err) {
            setError(err.message || "Failed to load calendar status.");
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        loadAllCalendarData();
    }, [user.userId]);

    const handleConnectGoogle = async () => {
        setBusyAction("connect");
        setError("");
        try {
            const returnTo = typeof window !== "undefined" ? window.location.origin : undefined;
            const res = await api.getGoogleAuthUrl(user.userId, returnTo);
            if (res.authorizationUrl && typeof window !== "undefined") {
                window.location.assign(res.authorizationUrl);
            }
        } catch (err) {
            setError(err.message || "Could not start Google OAuth flow.");
            setBusyAction("");
        }
    };

    const handleDisconnectGoogle = async () => {
        setBusyAction("disconnect");
        setError("");
        setStatusMessage("");
        try {
            await api.disconnectGoogle(user.userId);
            setGoogleStatus({ connected: false, tokenExpiry: null, scope: null });
            setCalendars([]);
            setSelectedIds([]);
            setStatusMessage("Google Calendar disconnected.");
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
            setStatusMessage(`Loaded ${calRes.count} accessible calendars.`);
        } catch (err) {
            setError(err.message || "Could not refresh Google Calendars.");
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

    const handleSavePreferences = async () => {
        if (selectedIds.length === 0) {
            setError("Select at least one calendar before saving preferences.");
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
            setStatusMessage(`Saved ${saved.selectedCalendarIds.length} selected calendar(s).`);
        } catch (err) {
            setError(err.message || "Failed to save calendar preferences.");
        } finally {
            setBusyAction("");
        }
    };

    const handleSyncSchedule = async () => {
        setBusyAction("sync");
        setError("");
        setStatusMessage("");
        try {
            const summary = await api.syncSchedule(user.userId, {
                timezone,
                wakeUpTime: user.wakeUpTime || "08:00"
            });
            setLastSync(summary);
            const scheduleRes = await api.getSchedule(user.userId);
            setBlocks(scheduleRes.blocks || []);
            setStatusMessage(
                `Synced ${summary.allocatedCount} allocated block(s) and ${summary.unallocatedCount} learning window(s).`
            );
            if (onScheduleSynced) {
                onScheduleSynced(summary);
            }
        } catch (err) {
            setError(err.message || "Schedule synchronization failed.");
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
        return Array.from(groups.entries()).sort(([a], [b]) => a.localeCompare(b));
    }, [blocks, timezone]);

    const allocatedCount = blocks.filter((b) => b.slot_type === "Allocated").length;
    const unallocatedCount = blocks.filter((b) => b.slot_type === "Unallocated").length;

    return (
        <div className="space-y-6">
            {/* Connection & Calendar Preferences */}
            <section className="bg-white border border-slate-200 rounded-xl p-6">
                <div className="flex flex-wrap items-center justify-between gap-4">
                    <div>
                        <div className="flex items-center gap-2.5">
                            <h2 className="text-lg font-semibold text-slate-900">Google Calendar</h2>
                            <span
                                className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${
                                    googleStatus.connected
                                        ? "bg-forest-100 text-forest-800"
                                        : "bg-slate-100 text-slate-600"
                                }`}
                            >
                                {googleStatus.connected ? "Connected" : "Not Connected"}
                            </span>
                        </div>
                        <p className="text-sm text-slate-500 mt-1">
                            Choose which calendars represent real commitments. Unselected calendars (such as holidays or birthdays) will not block learning windows.
                        </p>
                    </div>

                    <div className="flex flex-wrap gap-2">
                        {googleStatus.connected ? (
                            <>
                                <button
                                    type="button"
                                    onClick={handleSyncSchedule}
                                    disabled={Boolean(busyAction)}
                                    className="rounded-lg bg-forest-500 px-3.5 py-2 text-sm font-semibold text-white hover:bg-forest-600 disabled:opacity-50"
                                >
                                    {busyAction === "sync" ? "Syncing..." : "Sync 7-Day Schedule"}
                                </button>
                                <button
                                    type="button"
                                    onClick={handleConnectGoogle}
                                    disabled={Boolean(busyAction)}
                                    className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
                                >
                                    Reconnect
                                </button>
                                <button
                                    type="button"
                                    onClick={handleDisconnectGoogle}
                                    disabled={Boolean(busyAction)}
                                    className="rounded-lg border border-red-200 bg-white px-3 py-2 text-sm font-medium text-red-600 hover:bg-red-50"
                                >
                                    Disconnect
                                </button>
                            </>
                        ) : (
                            <button
                                type="button"
                                onClick={handleConnectGoogle}
                                disabled={Boolean(busyAction)}
                                className="rounded-lg bg-forest-500 px-4 py-2 text-sm font-semibold text-white hover:bg-forest-600 disabled:opacity-50"
                            >
                                {busyAction === "connect" ? "Redirecting..." : "Connect Google Calendar"}
                            </button>
                        )}
                    </div>
                </div>

                {error && (
                    <div role="alert" className="mt-4 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-700">
                        {error}
                    </div>
                )}
                {statusMessage && (
                    <div className="mt-4 rounded-lg border border-forest-100 bg-forest-50 px-3.5 py-2.5 text-sm text-forest-800">
                        {statusMessage}
                    </div>
                )}

                {loading ? (
                    <p className="mt-5 text-sm text-slate-500">Loading calendar settings...</p>
                ) : googleStatus.connected ? (
                    <div className="mt-6">
                        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                            <div>
                                <h3 className="text-sm font-semibold text-slate-800">
                                    Accessible Calendars ({calendars.length})
                                </h3>
                                <p className="text-xs text-slate-500">
                                    {hasCustomSelection
                                        ? "Using your saved calendar preferences."
                                        : "Defaulting to your Primary calendar until you save a custom selection."}
                                </p>
                            </div>
                            <div className="flex gap-2">
                                <button
                                    type="button"
                                    onClick={handleRefreshCalendars}
                                    disabled={Boolean(busyAction)}
                                    className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                                >
                                    {busyAction === "refresh-calendars" ? "Refreshing..." : "Refresh Calendars"}
                                </button>
                                <button
                                    type="button"
                                    onClick={handleSavePreferences}
                                    disabled={Boolean(busyAction) || selectedIds.length === 0}
                                    className="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
                                >
                                    {busyAction === "save-calendars" ? "Saving..." : "Save Selection"}
                                </button>
                            </div>
                        </div>

                        {calendars.length === 0 ? (
                            <p className="text-sm text-slate-500 py-4">No calendars returned by Google.</p>
                        ) : (
                            <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg">
                                {calendars.map((cal) => {
                                    const checked = selectedIds.includes(cal.id);
                                    return (
                                        <label
                                            key={cal.id}
                                            className="flex items-center justify-between gap-4 px-4 py-3 hover:bg-slate-50 cursor-pointer"
                                        >
                                            <div className="flex items-center gap-3 min-w-0">
                                                <input
                                                    type="checkbox"
                                                    checked={checked}
                                                    onChange={() => toggleCalendarSelection(cal.id)}
                                                    className="h-4 w-4 rounded border-slate-300 text-forest-500 focus:ring-forest-500"
                                                />
                                                <div className="min-w-0">
                                                    <div className="flex items-center gap-2">
                                                        <span className="text-sm font-medium text-slate-900 truncate">
                                                            {cal.summary}
                                                        </span>
                                                        {cal.primary && (
                                                            <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-forest-100 text-forest-800">
                                                                Primary
                                                            </span>
                                                        )}
                                                    </div>
                                                    <p className="text-xs text-slate-500">
                                                        Role: {cal.accessRole || "reader"}
                                                        {cal.timeZone ? ` • ${cal.timeZone}` : ""}
                                                    </p>
                                                </div>
                                            </div>
                                            <span className="text-xs text-slate-500 shrink-0">
                                                {checked ? "Counts as busy" : "Excluded"}
                                            </span>
                                        </label>
                                    );
                                })}
                            </div>
                        )}
                    </div>
                ) : (
                    <div className="mt-5 rounded-lg border border-dashed border-slate-300 p-6 text-center">
                        <p className="text-sm text-slate-600">
                            Connect your Google Calendar to discover your calendars and calculate 7-day learning windows.
                        </p>
                    </div>
                )}
            </section>

            {/* Weekly Schedule Matrix */}
            <section className="bg-white border border-slate-200 rounded-xl p-6">
                <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
                    <div>
                        <h3 className="text-base font-semibold text-slate-900">
                            Calculated 7-Day Availability Matrix
                        </h3>
                        <p className="text-xs text-slate-500 mt-0.5">
                            Timezone: {timezone} • {allocatedCount} allocated commitment(s) • {unallocatedCount} learning window(s)
                            {lastSync?.rangeStart &&
                                ` • Range: ${formatDayKey(lastSync.rangeStart, timezone)} to ${formatDayKey(lastSync.rangeEnd, timezone)}`}
                        </p>
                    </div>
                    <div className="flex items-center gap-3 text-xs">
                        <span className="inline-flex items-center gap-1.5 text-slate-600">
                            <span className="w-2.5 h-2.5 rounded-sm bg-slate-700" /> Allocated (Busy)
                        </span>
                        <span className="inline-flex items-center gap-1.5 text-slate-600">
                            <span className="w-2.5 h-2.5 rounded-sm bg-forest-500" /> Unallocated (Learning)
                        </span>
                    </div>
                </div>

                {groupedByDay.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-slate-300 p-6 text-center text-sm text-slate-500">
                        No schedule blocks synchronized yet. Click &ldquo;Sync 7-Day Schedule&rdquo; after connecting Google Calendar.
                    </div>
                ) : (
                    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                        {groupedByDay.map(([dayKey, dayBlocks]) => (
                            <div key={dayKey} className="border border-slate-200 rounded-lg p-3.5 bg-slate-50/50">
                                <h4 className="text-xs font-semibold uppercase tracking-wide text-slate-700 mb-2.5">
                                    {formatDayLabel(dayKey)} ({dayKey})
                                </h4>
                                <ul className="space-y-1.5">
                                    {dayBlocks.map((block) => {
                                        const isAllocated = block.slot_type === "Allocated";
                                        return (
                                            <li
                                                key={block.event_id}
                                                className={`flex items-center justify-between text-xs px-2.5 py-1.5 rounded-md border ${
                                                    isAllocated
                                                        ? "bg-slate-100 border-slate-300 text-slate-800"
                                                        : "bg-forest-50 border-forest-100 text-forest-800"
                                                }`}
                                            >
                                                <span className="font-medium">
                                                    {formatLocalTime(block.start_time, timezone)} –{" "}
                                                    {formatLocalTime(block.end_time, timezone)}
                                                </span>
                                                <span className="text-[11px]">
                                                    {isAllocated ? "Busy" : "Learning"}
                                                </span>
                                            </li>
                                        );
                                    })}
                                </ul>
                            </div>
                        ))}
                    </div>
                )}
            </section>
        </div>
    );
}
