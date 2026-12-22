import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateScheduleMatrix } from "../src/services/schedule-buffer.service.js";
import {
    getCalendarBlocksForUser,
    replaceCalendarBlocksForRange
} from "../src/queries/calendar.queries.js";
import { createTestDatabase } from "./helpers/test-db.js";

const TZ_KL = "Asia/Kuala_Lumpur"; // UTC+08:00 (no DST)
const DAY_START = "2026-12-22T00:00:00+08:00";
const DAY_END = "2026-12-23T00:00:00+08:00";

function toIso(dateStr) {
    return new Date(dateStr).toISOString();
}

describe("Schedule Buffer Engine — deterministic rules and edge cases", () => {
    const userId = "11111111-1111-4111-8111-111111111111";

    it("1. handles a day with no calendar commitments (wake-up + lunch + dinner only)", () => {
        const matrix = generateScheduleMatrix({
            userId,
            timezone: TZ_KL,
            rangeStart: DAY_START,
            rangeEnd: DAY_END,
            busyIntervals: []
        });

        expect(matrix.allocatedBlocks).toHaveLength(0);
        expect(matrix.unallocatedBlocks).toEqual([
            {
                userId,
                startTime: toIso("2026-12-22T08:00:00+08:00"),
                endTime: toIso("2026-12-22T12:00:00+08:00"),
                slotType: "Unallocated",
                bufferApplied: false
            },
            {
                userId,
                startTime: toIso("2026-12-22T13:00:00+08:00"),
                endTime: toIso("2026-12-22T18:30:00+08:00"),
                slotType: "Unallocated",
                bufferApplied: false
            },
            {
                userId,
                startTime: toIso("2026-12-22T19:30:00+08:00"),
                endTime: toIso("2026-12-23T00:00:00+08:00"),
                slotType: "Unallocated",
                bufferApplied: false
            }
        ]);
    });

    it("2 & 8. handles one commitment with 15-minute buffers before and after (10:00-11:00 -> protected 09:45-11:15)", () => {
        const matrix = generateScheduleMatrix({
            userId,
            timezone: TZ_KL,
            rangeStart: DAY_START,
            rangeEnd: DAY_END,
            busyIntervals: [
                { start: "2026-12-22T10:00:00+08:00", end: "2026-12-22T11:00:00+08:00" }
            ]
        });

        expect(matrix.allocatedBlocks).toEqual([
            {
                userId,
                startTime: toIso("2026-12-22T10:00:00+08:00"),
                endTime: toIso("2026-12-22T11:00:00+08:00"),
                slotType: "Allocated",
                bufferApplied: true
            }
        ]);

        expect(matrix.unallocatedBlocks).toEqual([
            {
                userId,
                startTime: toIso("2026-12-22T08:00:00+08:00"),
                endTime: toIso("2026-12-22T09:45:00+08:00"),
                slotType: "Unallocated",
                bufferApplied: true
            },
            {
                userId,
                startTime: toIso("2026-12-22T11:15:00+08:00"),
                endTime: toIso("2026-12-22T12:00:00+08:00"),
                slotType: "Unallocated",
                bufferApplied: true
            },
            {
                userId,
                startTime: toIso("2026-12-22T13:00:00+08:00"),
                endTime: toIso("2026-12-22T18:30:00+08:00"),
                slotType: "Unallocated",
                bufferApplied: false
            },
            {
                userId,
                startTime: toIso("2026-12-22T19:30:00+08:00"),
                endTime: toIso("2026-12-23T00:00:00+08:00"),
                slotType: "Unallocated",
                bufferApplied: false
            }
        ]);
    });

    it("3, 4 & 5. handles multiple, overlapping, and adjacent commitments cleanly", () => {
        const matrix = generateScheduleMatrix({
            userId,
            timezone: TZ_KL,
            rangeStart: DAY_START,
            rangeEnd: DAY_END,
            busyIntervals: [
                // Overlapping: 09:00-10:30 + 10:00-11:00 -> merged 09:00-11:00
                { start: "2026-12-22T09:00:00+08:00", end: "2026-12-22T10:30:00+08:00" },
                { start: "2026-12-22T10:00:00+08:00", end: "2026-12-22T11:00:00+08:00" },
                // Adjacent: 14:00-15:00 + 15:00-16:00 -> merged 14:00-16:00
                { start: "2026-12-22T14:00:00+08:00", end: "2026-12-22T15:00:00+08:00" },
                { start: "2026-12-22T15:00:00+08:00", end: "2026-12-22T16:00:00+08:00" }
            ]
        });

        expect(matrix.allocatedBlocks).toHaveLength(2);
        expect(matrix.allocatedBlocks[0].startTime).toBe(toIso("2026-12-22T09:00:00+08:00"));
        expect(matrix.allocatedBlocks[0].endTime).toBe(toIso("2026-12-22T11:00:00+08:00"));
        expect(matrix.allocatedBlocks[1].startTime).toBe(toIso("2026-12-22T14:00:00+08:00"));
        expect(matrix.allocatedBlocks[1].endTime).toBe(toIso("2026-12-22T16:00:00+08:00"));

        // Morning: 08:00-08:45, 11:15-12:00; Afternoon: 13:00-13:45, 16:15-18:30; Evening: 19:30-24:00
        expect(matrix.unallocatedBlocks.map((b) => [b.startTime, b.endTime])).toEqual([
            [toIso("2026-12-22T08:00:00+08:00"), toIso("2026-12-22T08:45:00+08:00")],
            [toIso("2026-12-22T11:15:00+08:00"), toIso("2026-12-22T12:00:00+08:00")],
            [toIso("2026-12-22T13:00:00+08:00"), toIso("2026-12-22T13:45:00+08:00")],
            [toIso("2026-12-22T16:15:00+08:00"), toIso("2026-12-22T18:30:00+08:00")],
            [toIso("2026-12-22T19:30:00+08:00"), toIso("2026-12-23T00:00:00+08:00")]
        ]);
    });

    it("6 & 7. enforces configurable wake-up boundary and meal exclusions across all 7 days", () => {
        const matrix = generateScheduleMatrix({
            userId,
            timezone: TZ_KL,
            rangeStart: "2026-12-22T00:00:00+08:00",
            rangeEnd: "2026-12-29T00:00:00+08:00",
            busyIntervals: [],
            config: {
                wakeUpTime: "09:30",
                dayEndTime: "22:00"
            }
        });

        // 7 days * 3 windows/day (09:30-12:00, 13:00-18:30, 19:30-22:00) = 21 windows
        expect(matrix.unallocatedBlocks).toHaveLength(21);
        expect(matrix.unallocatedBlocks[0].startTime).toBe(toIso("2026-12-22T09:30:00+08:00"));
        expect(matrix.unallocatedBlocks[0].endTime).toBe(toIso("2026-12-22T12:00:00+08:00"));
        expect(matrix.unallocatedBlocks[2].endTime).toBe(toIso("2026-12-22T22:00:00+08:00"));
    });

    it("9 & 10. handles commitments near start/end of day and events crossing midnight", () => {
        const matrix = generateScheduleMatrix({
            userId,
            timezone: TZ_KL,
            rangeStart: "2026-12-22T00:00:00+08:00",
            rangeEnd: "2026-12-24T00:00:00+08:00",
            busyIntervals: [
                // Near start of Day 1 (07:30-08:30 -> buffer ends 08:45)
                { start: "2026-12-22T07:30:00+08:00", end: "2026-12-22T08:30:00+08:00" },
                // Crosses midnight Day 1 -> Day 2 (23:30 -> 08:15 -> buffer 23:15 -> 08:30)
                { start: "2026-12-22T23:30:00+08:00", end: "2026-12-23T08:15:00+08:00" }
            ]
        });

        // Day 1 morning starts at 08:45; Day 1 evening stops at 23:15; Day 2 morning starts at 08:30
        expect(matrix.unallocatedBlocks[0].startTime).toBe(toIso("2026-12-22T08:45:00+08:00"));
        expect(matrix.unallocatedBlocks[2].startTime).toBe(toIso("2026-12-22T19:30:00+08:00"));
        expect(matrix.unallocatedBlocks[2].endTime).toBe(toIso("2026-12-22T23:15:00+08:00"));
        expect(matrix.unallocatedBlocks[3].startTime).toBe(toIso("2026-12-23T08:30:00+08:00"));
    });

    it("11 & 12. drops intervals shorter than minimum duration and handles days with zero learning windows", () => {
        // Commitment 08:25-11:35 -> protected 08:10-11:50 -> leaves two 10-min gaps (08:00-08:10 and 11:50-12:00), both < 15 min
        const shortGaps = generateScheduleMatrix({
            userId,
            timezone: TZ_KL,
            rangeStart: DAY_START,
            rangeEnd: DAY_END,
            busyIntervals: [
                { start: "2026-12-22T08:25:00+08:00", end: "2026-12-22T11:35:00+08:00" }
            ],
            config: { minLearningDurationMinutes: 15 }
        });

        // No morning windows survive; afternoon & evening remain
        expect(shortGaps.unallocatedBlocks).toHaveLength(2);
        expect(shortGaps.unallocatedBlocks[0].startTime).toBe(toIso("2026-12-22T13:00:00+08:00"));

        // Full-day commitment -> 0 unallocated learning windows
        const fullDay = generateScheduleMatrix({
            userId,
            timezone: TZ_KL,
            rangeStart: DAY_START,
            rangeEnd: DAY_END,
            busyIntervals: [
                { start: "2026-12-22T07:00:00+08:00", end: "2026-12-23T00:00:00+08:00" }
            ]
        });
        expect(fullDay.allocatedBlocks).toHaveLength(1);
        expect(fullDay.unallocatedBlocks).toHaveLength(0);
    });

    it("13. handles DST spring-forward and fall-back transitions accurately (America/New_York)", () => {
        // Spring forward: 2026-03-08 (EST -05:00 -> EDT -04:00 at 02:00)
        const springForward = generateScheduleMatrix({
            userId,
            timezone: "America/New_York",
            rangeStart: "2026-03-08T05:00:00Z", // 00:00 EST
            rangeEnd: "2026-03-09T04:00:00Z",   // 00:00 EDT (23-hour day)
            busyIntervals: []
        });

        // 08:00 EDT = 12:00Z, 12:00 EDT = 16:00Z, 13:00 EDT = 17:00Z, 18:30 EDT = 22:30Z, 19:30 EDT = 23:30Z
        expect(springForward.unallocatedBlocks.map((b) => [b.startTime, b.endTime])).toEqual([
            ["2026-03-08T12:00:00.000Z", "2026-03-08T16:00:00.000Z"],
            ["2026-03-08T17:00:00.000Z", "2026-03-08T22:30:00.000Z"],
            ["2026-03-08T23:30:00.000Z", "2026-03-09T04:00:00.000Z"]
        ]);

        // Fall back: 2026-11-01 (EDT -04:00 -> EST -05:00 at 02:00)
        const fallBack = generateScheduleMatrix({
            userId,
            timezone: "America/New_York",
            rangeStart: "2026-11-01T04:00:00Z", // 00:00 EDT
            rangeEnd: "2026-11-02T05:00:00Z",   // 00:00 EST (25-hour day)
            busyIntervals: []
        });

        // 08:00 EST = 13:00Z, 12:00 EST = 17:00Z, 13:00 EST = 18:00Z, 18:30 EST = 23:30Z, 19:30 EST = 00:30Z+1d
        expect(fallBack.unallocatedBlocks.map((b) => [b.startTime, b.endTime])).toEqual([
            ["2026-11-01T13:00:00.000Z", "2026-11-01T17:00:00.000Z"],
            ["2026-11-01T18:00:00.000Z", "2026-11-01T23:30:00.000Z"],
            ["2026-11-02T00:30:00.000Z", "2026-11-02T05:00:00.000Z"]
        ]);
    });

    it("14 & 15. skips malformed intervals, guarantees non-overlapping output, and is strictly deterministic", () => {
        const input = {
            userId,
            timezone: TZ_KL,
            rangeStart: DAY_START,
            rangeEnd: DAY_END,
            busyIntervals: [
                { start: "not-a-date", end: "2026-12-22T10:00:00+08:00" },
                { start: "2026-12-22T11:00:00+08:00", end: "2026-12-22T10:00:00+08:00" }, // reversed
                { start: "2026-12-22T10:00:00+08:00", end: "2026-12-22T10:00:00+08:00" }, // zero-length
                { start: "2026-12-22T15:00:00+08:00", end: "2026-12-22T16:00:00+08:00" }  // valid
            ]
        };

        const run1 = generateScheduleMatrix(input);
        const run2 = generateScheduleMatrix(input);

        expect(run1).toEqual(run2);
        expect(run1.warnings).toHaveLength(3);
        expect(run1.allocatedBlocks).toHaveLength(1);

        // Verify zero overlaps among unallocated blocks
        for (let i = 1; i < run1.unallocatedBlocks.length; i += 1) {
            expect(Date.parse(run1.unallocatedBlocks[i].startTime)).toBeGreaterThanOrEqual(
                Date.parse(run1.unallocatedBlocks[i - 1].endTime)
            );
        }
    });
});

describe("Schedule persistence — deduplication and transactional rollback", () => {
    let db;
    let userId;

    beforeAll(async () => {
        db = await createTestDatabase();
        await db.migrate();

        const res = await db.query(
            `INSERT INTO users (email) VALUES ($1) RETURNING user_id`,
            ["schedule-db@sunway.edu.my"]
        );
        userId = res.rows[0].user_id;
    });

    afterAll(async () => {
        await db.close();
    });

    it("16. replaces blocks for the refreshed range without duplicates while preserving older historical blocks", async () => {
        // Insert an older historical block from Dec 20 (strictly before Dec 22)
        await db.query(
            `INSERT INTO calendar_blocks (user_id, start_time, end_time, slot_type, buffer_applied)
             VALUES ($1, $2, $3, 'Allocated', true)`,
            [userId, "2026-12-20T09:00:00+08:00", "2026-12-20T10:00:00+08:00"]
        );

        const matrix = generateScheduleMatrix({
            userId,
            timezone: TZ_KL,
            rangeStart: DAY_START,
            rangeEnd: DAY_END,
            busyIntervals: [
                { start: "2026-12-22T10:00:00+08:00", end: "2026-12-22T11:00:00+08:00" }
            ]
        });

        // First sync + repeated sync with identical data
        await replaceCalendarBlocksForRange(db, matrix);
        await replaceCalendarBlocksForRange(db, matrix);

        const dec22Blocks = await getCalendarBlocksForUser(db, {
            userId,
            from: DAY_START,
            to: DAY_END
        });
        expect(dec22Blocks).toHaveLength(matrix.blocks.length); // No duplicates!

        // Historical Dec 20 block still exists untouched
        const allBlocks = await getCalendarBlocksForUser(db, { userId });
        expect(allBlocks).toHaveLength(matrix.blocks.length + 1);
    });

    it("17. rolls back the entire replacement transaction if any block insert fails", async () => {
        const before = await getCalendarBlocksForUser(db, {
            userId,
            from: DAY_START,
            to: DAY_END
        });
        expect(before.length).toBeGreaterThan(0);

        // Attempt to replace with a list containing an invalid interval (end <= start) -> CHECK violation
        await expect(
            replaceCalendarBlocksForRange(db, {
                userId,
                rangeStart: DAY_START,
                rangeEnd: DAY_END,
                blocks: [
                    {
                        userId,
                        startTime: toIso("2026-12-22T09:00:00+08:00"),
                        endTime: toIso("2026-12-22T10:00:00+08:00"),
                        slotType: "Allocated",
                        bufferApplied: true
                    },
                    {
                        userId,
                        startTime: toIso("2026-12-22T12:00:00+08:00"),
                        endTime: toIso("2026-12-22T11:00:00+08:00"), // violates end_time > start_time
                        slotType: "Unallocated",
                        bufferApplied: false
                    }
                ]
            })
        ).rejects.toThrow(/chk_calendar_blocks_valid_interval|check/i);

        // Previous schedule must remain completely intact (DELETE was rolled back)
        const after = await getCalendarBlocksForUser(db, {
            userId,
            from: DAY_START,
            to: DAY_END
        });
        expect(after.map((r) => r.event_id)).toEqual(before.map((r) => r.event_id));
    });
});
