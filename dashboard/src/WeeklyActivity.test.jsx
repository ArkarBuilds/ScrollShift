import { describe, expect, it } from "vitest";
import { buildWeeklyBars } from "./components/OverviewView.jsx";

const TZ = "Asia/Kuala_Lumpur";
// 21–27 Dec 2026 in Kuala Lumpur is Monday to Sunday.
const kl = (iso) => new Date(`${iso}+08:00`);

describe("Overview weekly activity chart", () => {
    const progress = [
        { day: "2026-12-17", total: 4, completed: 4, dismissed: 0 }, // previous week, must not appear
        { day: "2026-12-24", total: 2, completed: 2, dismissed: 0 }, // Thu
        { day: "2026-12-25", total: 7, completed: 7, dismissed: 0 } // Fri
    ];

    it("keeps Thursday and Friday visible when the dashboard is opened on Saturday", () => {
        const bars = buildWeeklyBars(progress, TZ, kl("2026-12-26T10:00:00"));
        const byKey = Object.fromEntries(bars.map((b) => [b.dayKey, b.completed]));
        expect(byKey["2026-12-24"]).toBe(2);
        expect(byKey["2026-12-25"]).toBe(7);
    });

    it("always lists Monday through Sunday in that order", () => {
        for (const iso of ["2026-12-21T09:00:00", "2026-12-24T09:00:00", "2026-12-27T23:00:00"]) {
            const bars = buildWeeklyBars([], TZ, kl(iso));
            expect(bars.map((b) => b.label)).toEqual(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]);
            expect(bars.map((b) => b.dayKey)).toEqual([
                "2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24", "2026-12-25", "2026-12-26", "2026-12-27"
            ]);
        }
    });

    it("shows zero for days without completed exercises and excludes other weeks", () => {
        const bars = buildWeeklyBars(progress, TZ, kl("2026-12-26T10:00:00"));
        expect(bars.map((b) => b.completed)).toEqual([0, 0, 0, 2, 7, 0, 0]);
        expect(bars.reduce((sum, b) => sum + b.completed, 0)).toBe(9);
    });

    it("rolls over to a new Monday-to-Sunday week at local midnight on Monday", () => {
        const sundayNight = buildWeeklyBars(progress, TZ, kl("2026-12-27T23:30:00"));
        expect(sundayNight[0].dayKey).toBe("2026-12-21");
        expect(sundayNight.reduce((sum, b) => sum + b.completed, 0)).toBe(9);

        const mondayMorning = buildWeeklyBars(progress, TZ, kl("2026-12-28T00:30:00"));
        expect(mondayMorning[0].dayKey).toBe("2026-12-28");
        expect(mondayMorning.reduce((sum, b) => sum + b.completed, 0)).toBe(0);
    });

    it("uses the user's timezone for the day boundary, as the backend does", () => {
        // 23:30 UTC on Sunday 27 Dec is already Monday 28 Dec in Kuala Lumpur.
        const bars = buildWeeklyBars([], TZ, new Date("2026-12-27T23:30:00Z"));
        expect(bars[0].dayKey).toBe("2026-12-28");
    });

    it("assigns weekday labels that match the Progress page's weekday mapping", () => {
        // Progress uses getUTCDay() with 1 = Monday ... 0 = Sunday for each completed day.
        const progressWeekdayIndex = [1, 2, 3, 4, 5, 6, 0];
        const bars = buildWeeklyBars([], TZ, kl("2026-12-24T12:00:00"));
        bars.forEach((bar, i) => {
            const [y, m, d] = bar.dayKey.split("-").map(Number);
            expect(new Date(Date.UTC(y, m - 1, d, 12)).getUTCDay()).toBe(progressWeekdayIndex[i]);
        });
    });
});
