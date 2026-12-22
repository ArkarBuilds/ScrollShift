import { generateScheduleMatrix } from "./schedule-buffer.service.js";
import {
    getCalendarBlocksForUser,
    replaceCalendarBlocksForRange
} from "../queries/calendar.queries.js";

/**
 * Orchestrates the end-to-end WP2 C -> D workflow:
 *   1. Retrieve 7-day normalized busy intervals from Google Calendar FreeBusy.
 *   2. Run the deterministic Schedule Buffer Engine (wake-up, meals, 15-min buffers).
 *   3. Atomically persist Allocated and Unallocated intervals in `calendar_blocks`.
 */
export function createScheduleSyncService({
    calendarService,
    defaultTimezone = "Asia/Kuala_Lumpur"
}) {
    async function syncUserSchedule(
        db,
        {
            userId,
            timezone = defaultTimezone,
            calendarIds = ["primary"],
            referenceDate,
            scheduleConfig = {}
        }
    ) {
        const freeBusy = await calendarService.fetchSevenDayFreeBusy(db, {
            userId,
            timezone,
            calendarIds,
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

        return {
            status: "synced",
            userId,
            timezone: matrix.timezone,
            rangeStart: matrix.rangeStart,
            rangeEnd: matrix.rangeEnd,
            allocatedCount: matrix.allocatedBlocks.length,
            unallocatedCount: matrix.unallocatedBlocks.length,
            totalBlocksPersisted: persistedRows.length,
            warnings: [...freeBusy.warnings, ...matrix.warnings]
        };
    }

    async function getUserSchedule(db, { userId, from, to, slotType }) {
        const blocks = await getCalendarBlocksForUser(db, { userId, from, to, slotType });
        return {
            userId,
            count: blocks.length,
            blocks
        };
    }

    return {
        syncUserSchedule,
        getUserSchedule
    };
}
