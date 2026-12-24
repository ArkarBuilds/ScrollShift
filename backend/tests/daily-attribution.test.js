// HIGH-10: minutes are attributed to the local days they were spent on.
import crypto from "node:crypto";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { splitByLocalDay } from "../src/services/analytics.service.js";
import { createTestDatabase } from "./helpers/test-db.js";

const HOUR = 60 * 60 * 1000;
const split = (from, to, zone) =>
    splitByLocalDay(Date.parse(from), Date.parse(to), zone).map((p) => [p.dayKey, Math.round(p.share * 1000) / 1000]);

describe("Splitting a span into local days", () => {
    it("handles one day, midnight, several days and an exact midnight end", () => {
        const zone = "Asia/Kuala_Lumpur"; // midnight is 16:00Z
        expect(split("2026-03-10T01:00:00Z", "2026-03-10T02:00:00Z", zone)).toEqual([["2026-03-10", 1]]);
        expect(split("2026-03-10T15:00:00Z", "2026-03-10T16:00:00Z", zone)).toEqual([["2026-03-10", 1]]);
        expect(split("2026-03-10T15:30:00Z", "2026-03-10T17:00:00Z", zone)).toEqual([
            ["2026-03-10", 0.333], ["2026-03-11", 0.667]
        ]);
        expect(split("2026-03-10T04:00:00Z", "2026-03-12T04:00:00Z", zone)).toEqual([
            ["2026-03-10", 0.25], ["2026-03-11", 0.5], ["2026-03-12", 0.25]
        ]);
    });

    it("uses the length of the day as clocks change", () => {
        const hours = (from, to, zone) =>
            splitByLocalDay(Date.parse(from), Date.parse(to), zone)
                .map((p) => Math.round((p.share * (Date.parse(to) - Date.parse(from))) / HOUR));
        // New York: 8 March 2026 has 23 hours, 1 November has 25.
        expect(hours("2026-03-08T04:00:00Z", "2026-03-09T05:00:00Z", "America/New_York")).toEqual([1, 23, 1]);
        expect(hours("2026-11-01T03:00:00Z", "2026-11-02T06:00:00Z", "America/New_York")).toEqual([1, 25, 1]);
        // Havana skips midnight itself: 8 March starts at 01:00.
        expect(hours("2026-03-08T04:00:00Z", "2026-03-08T06:00:00Z", "America/Havana")).toEqual([1, 1]);
    });
});

describe("Analytics daily attribution", () => {
    let db;
    let app;
    let auth;

    beforeEach(async () => {
        db = await createTestDatabase();
        await db.migrate();
        app = createApp({
            db,
            env: {
                NODE_ENV: "test",
                CORS_ORIGINS: ["http://localhost:5173"],
                TOKEN_ENCRYPTION_KEY: crypto.randomBytes(32).toString("hex")
            },
            nowFn: () => Date.parse("2026-03-12T10:00:00.000Z")
        });
        const res = await request(app)
            .post("/api/users/register")
            .send({ email: "days@example.com", password: "password-123" });
        auth = { Authorization: `Bearer ${res.body.authToken}` };
    });

    afterEach(async () => {
        await db.close();
    });

    const record = (id, startTimestamp, endTimestamp, minutes) =>
        request(app).post("/api/telemetry/sessions").set(auth)
            .send({ clientSessionId: id, startTimestamp, endTimestamp, ...minutes });
    const analytics = async (timezone, range = "7d") =>
        (await request(app).get("/api/telemetry/analytics").query({ range, ...(timezone ? { timezone } : {}) }).set(auth)).body;
    const days = (body) =>
        Object.fromEntries(body.behaviouralTrend.map((d) => [
            d.startDate,
            [d.t1DistractionMin, d.t2EducationalMin, d.t3WorkspaceMin, d.sessionCount]
        ]));

    it("splits T1, T2 and T3 across midnight, keeping totals, the session count and FSI", async () => {
        // 23:30 to 00:30 local.
        await record("a", "2026-03-10T15:30:00Z", "2026-03-10T16:30:00Z",
            { t1DistractionMin: 30, t2EducationalMin: 10, t3WorkspaceMin: 20 });
        const body = await analytics("Asia/Kuala_Lumpur");
        expect(days(body)).toEqual({ "2026-03-10": [15, 5, 10, 1], "2026-03-11": [15, 5, 10, 0] });
        expect(body.overall.sessionCount).toBe(1);
        expect(body.period.sessionCount).toBe(1);
        expect(body.engagement).toMatchObject({ t1DistractionMin: 30, t2EducationalMin: 10, t3WorkspaceMin: 20 });
        expect(body.overall.practiceTimeMin).toBe(30);
        expect(body.period.practiceTimeMin).toBe(30);
        expect(body.behaviouralTrend[1].focusStaminaIndex).toBe(body.overall.focusStaminaIndex);
        expect(body.behaviouralTrend[1].workspaceLaunchRate).toBeNull();
        expect(body.activitySeries.find((d) => d.key === "2026-03-11").practiceTimeMin).toBe(15);
    });

    it("follows the requested timezone without changing what is stored", async () => {
        await record("a", "2026-03-10T15:30:00Z", "2026-03-10T16:30:00Z", { t1DistractionMin: 60 });
        expect(days(await analytics("UTC"))).toEqual({ "2026-03-10": [60, 0, 0, 1] });
        expect(days(await analytics("Asia/Kuala_Lumpur"))).toEqual({
            "2026-03-10": [30, 0, 0, 1], "2026-03-11": [30, 0, 0, 0]
        });
        const rows = await db.query(`SELECT t1_distraction_min FROM telemetry_sessions`);
        expect(rows.rows).toHaveLength(1);
        expect(Number(rows.rows[0].t1_distraction_min)).toBe(60);
    });

    it("counts a retried upload once", async () => {
        for (let attempt = 0; attempt < 3; attempt += 1) {
            await record("same", "2026-03-10T15:30:00Z", "2026-03-10T16:30:00Z", { t1DistractionMin: 40 });
        }
        const body = await analytics("Asia/Kuala_Lumpur");
        expect(body.engagement.t1DistractionMin).toBe(40);
        expect(body.overall.sessionCount).toBe(1);
        expect(days(body)).toEqual({ "2026-03-10": [20, 0, 0, 1], "2026-03-11": [20, 0, 0, 0] });
    });

    it("counts only the part of an earlier session that falls inside the range", async () => {
        // Seven days end on 12 March, so the range starts on 6 March: half of this is before it.
        await record("edge", "2026-03-05T15:00:00Z", "2026-03-05T17:00:00Z", { t2EducationalMin: 10 });
        const body = await analytics("Asia/Kuala_Lumpur");
        expect(body.period.practiceTimeMin).toBe(5);
        expect(body.period.sessionCount).toBe(0);
        expect(body.period.hasPracticeTime).toBe(true);
        expect(body.overall.practiceTimeMin).toBe(10);
    });
});
