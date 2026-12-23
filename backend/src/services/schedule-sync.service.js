import { generateScheduleMatrix } from "./schedule-buffer.service.js";
import { getUserProfileById } from "../queries/user.queries.js";
import {
    getCalendarBlocksForUser,
    getSelectedCalendarIds,
    replaceCalendarBlocksForRange,
    saveSelectedCalendarIds
} from "../queries/calendar.queries.js";

function normalizeCalendarIdList(calendarIds) {
    if (!Array.isArray(calendarIds)) {
        return [];
    }

    return Array.from(
        new Set(
            calendarIds
                .map((id) => String(id).trim())
                .filter(Boolean)
        )
    );
}

function isCalendarSelected(calendar, savedCalendarIds) {
    if (!savedCalendarIds) {
        return Boolean(calendar.primary);
    }

    if (savedCalendarIds.includes(calendar.id)) {
        return true;
    }

    return Boolean(calendar.primary) && savedCalendarIds.includes("primary");
}

/**
 * Orchestrates the end-to-end WP2 C -> D workflow:
 *   1. Discover accessible Google Calendars & manage user-controlled selection.
 *   2. Retrieve 7-day normalized busy intervals using precedence:
 *      explicit request calendarIds -> saved user preference -> ["primary"].
 *   3. Run the deterministic Schedule Buffer Engine (wake-up, meals, 15-min buffers).
 *   4. Atomically persist Allocated and Unallocated intervals in `calendar_blocks`.
 */
export function createScheduleSyncService({
    calendarService,
    defaultTimezone = "Asia/Kuala_Lumpur",
    onScheduleSynced = null
}) {
    async function listUserCalendars(db, { userId }) {
        const [calendars, savedCalendarIds] = await Promise.all([
            calendarService.fetchCalendarList(db, { userId }),
            getSelectedCalendarIds(db, userId)
        ]);

        const effectiveSelectedIds = savedCalendarIds || ["primary"];

        return {
            userId,
            hasCustomSelection: Boolean(savedCalendarIds),
            selectedCalendarIds: effectiveSelectedIds,
            count: calendars.length,
            calendars: calendars.map((cal) => ({
                id: cal.id,
                summary: cal.summary,
                description: cal.description,
                primary: cal.primary,
                selected: isCalendarSelected(cal, savedCalendarIds),
                googleSelected: cal.googleSelected,
                accessRole: cal.accessRole,
                timeZone: cal.timeZone,
                backgroundColor: cal.backgroundColor,
                hidden: cal.hidden
            }))
        };
    }

    async function updateUserCalendarSelection(db, { userId, calendarIds }) {
        const normalized = normalizeCalendarIdList(calendarIds);
        const updated = await saveSelectedCalendarIds(db, {
            userId,
            calendarIds: normalized
        });

        return {
            status: "saved",
            userId: updated.user_id,
            selectedCalendarIds: updated.selected_calendar_ids,
            updatedAt: new Date(updated.updated_at).toISOString()
        };
    }

    async function syncUserSchedule(
        db,
        {
            userId,
            timezone = defaultTimezone,
            calendarIds,
            referenceDate,
            scheduleConfig = {}
        }
    ) {
        const explicitIds = normalizeCalendarIdList(calendarIds);
        let effectiveCalendarIds;
        let calendarSelectionSource;

        if (explicitIds.length > 0) {
            effectiveCalendarIds = explicitIds;
            calendarSelectionSource = "request";
        } else {
            const savedIds = await getSelectedCalendarIds(db, userId);
            if (savedIds && savedIds.length > 0) {
                effectiveCalendarIds = savedIds;
                calendarSelectionSource = "saved_preferences";
            } else {
                effectiveCalendarIds = ["primary"];
                calendarSelectionSource = "default_primary";
            }
        }

        const freeBusy = await calendarService.fetchSevenDayFreeBusy(db, {
            userId,
            timezone,
            calendarIds: effectiveCalendarIds,
            referenceDate
        });

        const matrix = generateScheduleMatrix({
            userId,
            timezone: freeBusy.timezone,
            rangeStart: freeBusy.rangeStart,
            rangeEnd: freeBusy.rangeEnd,
            busyIntervals: freeBusy.busyIntervals,
            config: scheduleConfig
        });

        const persistedRows = await replaceCalendarBlocksForRange(db, {
            userId,
            rangeStart: matrix.rangeStart,
            rangeEnd: matrix.rangeEnd,
            blocks: matrix.blocks
        });

        // Trigger asynchronous background exercise preparation when new learning windows exist.
        if (typeof onScheduleSynced === "function" && matrix.unallocatedBlocks.length > 0) {
            Promise.resolve()
                .then(() => onScheduleSynced({ db, userId }))
                .catch(() => {});
        }

        return {
            status: "synced",
            userId,
            timezone: matrix.timezone,
            rangeStart: matrix.rangeStart,
            rangeEnd: matrix.rangeEnd,
            calendarIds: freeBusy.calendarIds,
            calendarSelectionSource,
            allocatedCount: matrix.allocatedBlocks.length,
            unallocatedCount: matrix.unallocatedBlocks.length,
            totalBlocksPersisted: persistedRows.length,
            warnings: [...freeBusy.warnings, ...matrix.warnings]
        };
    }

    async function getUserSchedule(db, { userId, from, to, slotType }) {
        const [blocks, userProfile] = await Promise.all([
            getCalendarBlocksForUser(db, { userId, from, to, slotType }),
            getUserProfileById(db, userId)
        ]);
        return {
            userId,
            timezone: userProfile?.timezone || defaultTimezone,
            count: blocks.length,
            blocks
        };
    }

    return {
        listUserCalendars,
        updateUserCalendarSelection,
        syncUserSchedule,
        getUserSchedule
    };
}
