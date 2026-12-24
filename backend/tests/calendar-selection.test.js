import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { createGoogleOAuthService } from "../src/services/google-oauth.service.js";
import { createTokenService } from "../src/services/token.service.js";
import { createCalendarService } from "../src/services/calendar.service.js";
import { getSelectedCalendarIds } from "../src/queries/calendar.queries.js";
import { createTestDatabase } from "./helpers/test-db.js";

const TEST_ENC_KEY = crypto.randomBytes(32).toString("hex");

function makeJsonResponse(body, status = 200) {
    return {
        ok: status >= 200 && status < 300,
        status,
        async json() {
            return body;
        }
    };
}

function makeEnv() {
    return {
        NODE_ENV: "test",
        CORS_ORIGINS: ["http://localhost:5173"],
        GOOGLE_CLIENT_ID: "cid.apps.googleusercontent.com",
        GOOGLE_CLIENT_SECRET: "csecret",
        GOOGLE_REDIRECT_URI: "http://localhost:4000/api/auth/google/callback",
        TOKEN_ENCRYPTION_KEY: TEST_ENC_KEY,
        DEFAULT_TIMEZONE: "Asia/Kuala_Lumpur"
    };
}

describe("Google CalendarList discovery, pagination, and API error handling", () => {
    let db;
    let userId;

    beforeAll(async () => {
        db = await createTestDatabase();
        await db.migrate();

        const res = await db.query(
            `INSERT INTO users (email) VALUES ($1) RETURNING user_id`,
            ["cal-list@sunway.edu.my"]
        );
        userId = res.rows[0].user_id;
    });

    afterAll(async () => {
        await db.close();
    });

    it("handles CalendarList pagination across multiple pages, deduplicates IDs, and maps errors", async () => {
        const now = Date.parse("2026-12-22T02:00:00Z");
        const env = makeEnv();
        const fetchMock = vi.fn();

        const oauthService = createGoogleOAuthService({ env, fetchImpl: fetchMock, nowFn: () => now });
        const tokenService = createTokenService({ env, googleOAuthService: oauthService, nowFn: () => now });
        const calendarService = createCalendarService({ tokenService, fetchImpl: fetchMock });

        await tokenService.storeCredentials(db, {
            userId,
            accessToken: "valid-token",
            refreshToken: "valid-refresh",
            tokenExpiry: new Date(now + 3600_000).toISOString(),
            scope: "https://www.googleapis.com/auth/calendar.readonly"
        });

        // Page 1 + Page 2 pagination
        fetchMock
            .mockResolvedValueOnce(
                makeJsonResponse({
                    items: [
                        {
                            id: "sam.calendar@example.com",
                            summary: "Sam Example",
                            primary: true,
                            selected: true,
                            accessRole: "owner",
                            timeZone: "Asia/Kuala_Lumpur",
                            backgroundColor: "#b39ddb"
                        },
                        {
                            id: "classes@group.calendar.google.com",
                            summary: "Classes",
                            primary: false,
                            selected: true,
                            accessRole: "owner"
                        }
                    ],
                    nextPageToken: "page-2-token"
                })
            )
            .mockResolvedValueOnce(
                makeJsonResponse({
                    items: [
                        // Duplicate item across pages should be deduplicated
                        {
                            id: "classes@group.calendar.google.com",
                            summary: "Classes",
                            primary: false,
                            accessRole: "owner"
                        },
                        {
                            id: "coding@group.calendar.google.com",
                            summary: "Coding and studying",
                            primary: false,
                            selected: true,
                            accessRole: "owner"
                        },
                        {
                            id: "en.malaysia#holiday@group.v.calendar.google.com",
                            summary: "Holidays in Malaysia",
                            primary: false,
                            selected: true,
                            accessRole: "reader"
                        }
                    ]
                })
            );

        const list = await calendarService.fetchCalendarList(db, { userId });

        expect(list).toHaveLength(4);
        expect(list.map((c) => c.summary)).toEqual([
            "Sam Example",
            "Classes",
            "Coding and studying",
            "Holidays in Malaysia"
        ]);
        expect(fetchMock.mock.calls[1][0]).toContain("pageToken=page-2-token");

        // Error handling: 429 rate limit
        fetchMock.mockResolvedValueOnce(makeJsonResponse({ error: { message: "Rate limit" } }, 429));
        await expect(calendarService.fetchCalendarList(db, { userId })).rejects.toMatchObject({
            statusCode: 429,
            code: "GOOGLE_API_RATE_LIMITED"
        });

        // Error handling: network error
        fetchMock.mockRejectedValueOnce(new Error("socket hang up"));
        await expect(calendarService.fetchCalendarList(db, { userId })).rejects.toMatchObject({
            statusCode: 502,
            code: "GOOGLE_API_NETWORK_ERROR"
        });
    });

    it("enforces non-empty JSONB array constraint on users.selected_calendar_ids", async () => {
        await expect(
            db.query(`UPDATE users SET selected_calendar_ids = '[]'::jsonb WHERE user_id = $1`, [userId])
        ).rejects.toThrow(/check|constraint/i);

        await expect(
            db.query(`UPDATE users SET selected_calendar_ids = '{"id":"primary"}'::jsonb WHERE user_id = $1`, [userId])
        ).rejects.toThrow(/check|constraint/i);
    });
});

describe("Calendar selection API, sync precedence, newly created calendars, overlaps, and holidays", () => {
    let db;
    let userId;

    beforeAll(async () => {
        db = await createTestDatabase();
        await db.migrate();

        const res = await db.query(
            `INSERT INTO users (email) VALUES ($1) RETURNING user_id`,
            ["multi-cal-user@sunway.edu.my"]
        );
        userId = res.rows[0].user_id;
    });

    afterAll(async () => {
        await db.close();
    });

    it("supports primary fallback, user-controlled selection, persisted precedence, new calendars, overlaps, and holiday exclusion", async () => {
        const now = Date.parse("2026-12-22T01:00:00Z"); // 2026-12-22 09:00 +08:00
        const env = makeEnv();

        let googleCalendars = [
            {
                id: "sam.calendar@example.com",
                summary: "Sam Example",
                primary: true,
                selected: true,
                accessRole: "owner",
                timeZone: "Asia/Kuala_Lumpur"
            },
            {
                id: "classes@group.calendar.google.com",
                summary: "Classes",
                primary: false,
                selected: true,
                accessRole: "owner"
            },
            {
                id: "coding@group.calendar.google.com",
                summary: "Coding and studying",
                primary: false,
                selected: true,
                accessRole: "owner"
            },
            {
                id: "holidays@group.v.calendar.google.com",
                summary: "Holidays in Malaysia",
                primary: false,
                selected: true,
                accessRole: "reader"
            }
        ];

        const freeBusyFixtures = {
            primary: {
                busy: [
                    // Primary: Lunch 12:40-13:10 on Dec 23
                    { start: "2026-12-23T12:40:00+08:00", end: "2026-12-23T13:10:00+08:00" }
                ]
            },
            "sam.calendar@example.com": {
                busy: [
                    { start: "2026-12-23T12:40:00+08:00", end: "2026-12-23T13:10:00+08:00" }
                ]
            },
            "classes@group.calendar.google.com": {
                busy: [
                    // Overlaps with Coding and studying (08:30-09:30)
                    { start: "2026-12-23T09:00:00+08:00", end: "2026-12-23T10:30:00+08:00" }
                ]
            },
            "coding@group.calendar.google.com": {
                busy: [
                    // Duplicate/overlapping with Classes
                    { start: "2026-12-23T08:30:00+08:00", end: "2026-12-23T09:30:00+08:00" },
                    // Exact duplicate of primary Lunch
                    { start: "2026-12-23T12:40:00+08:00", end: "2026-12-23T13:10:00+08:00" }
                ]
            },
            "holidays@group.v.calendar.google.com": {
                busy: [
                    // All-day Christmas Eve & Christmas Day
                    { start: "2026-12-24T00:00:00+08:00", end: "2026-12-26T00:00:00+08:00" }
                ]
            }
        };

        const freeBusyRequestedIds = [];

        const fetchMock = vi.fn(async (url, options = {}) => {
            if (url.startsWith("https://www.googleapis.com/calendar/v3/users/me/calendarList")) {
                return makeJsonResponse({ items: googleCalendars });
            }

            if (url === "https://www.googleapis.com/calendar/v3/freeBusy") {
                const body = JSON.parse(options.body);
                const ids = body.items.map((i) => i.id);
                freeBusyRequestedIds.push(ids);

                const calendars = {};
                for (const id of ids) {
                    calendars[id] = freeBusyFixtures[id] || { busy: [] };
                }
                return makeJsonResponse({ calendars });
            }

            throw new Error(`Unexpected URL: ${url}`);
        });

        const oauthService = createGoogleOAuthService({ env, fetchImpl: fetchMock, nowFn: () => now });
        const tokenService = createTokenService({ env, googleOAuthService: oauthService, nowFn: () => now });

        await tokenService.storeCredentials(db, {
            userId,
            accessToken: "valid-token",
            refreshToken: "valid-refresh",
            tokenExpiry: new Date(now + 3600_000).toISOString(),
            scope: "https://www.googleapis.com/auth/calendar.readonly"
        });

        const app = createApp({
            db,
            env,
            fetchImpl: fetchMock,
            nowFn: () => now,
            services: { googleOAuthService: oauthService, tokenService }
        });
        const authToken = app.locals.authTokenService.issueAccessToken({
            userId,
            scope: "dashboard"
        }).token;

        // 1. Discover calendars before saving preferences -> only primary is selected (holidays NOT selected)
        const listBefore = await request(app)
            .get("/api/schedule/calendars")
            .set("Authorization", `Bearer ${authToken}`);

        expect(listBefore.status).toBe(200);
        expect(listBefore.body.hasCustomSelection).toBe(false);
        expect(listBefore.body.selectedCalendarIds).toEqual(["primary"]);
        expect(listBefore.body.count).toBe(4);
        expect(listBefore.body.calendars.find((c) => c.primary).selected).toBe(true);
        expect(listBefore.body.calendars.find((c) => c.summary === "Classes").selected).toBe(false);
        expect(listBefore.body.calendars.find((c) => c.summary === "Holidays in Malaysia").selected).toBe(false);

        // 2. Sync without calendarIds and no saved preference -> falls back to ["primary"]
        const syncDefault = await request(app)
            .post("/api/schedule/sync")
            .set("Authorization", `Bearer ${authToken}`)
            .send({ timezone: "Asia/Kuala_Lumpur", referenceDate: "2026-12-22T09:00:00+08:00" });

        expect(syncDefault.status).toBe(200);
        expect(syncDefault.body.calendarSelectionSource).toBe("default_primary");
        expect(syncDefault.body.calendarIds).toEqual(["primary"]);
        expect(syncDefault.body.allocatedCount).toBe(1); // Only primary Lunch

        // 3. Reject empty calendar selection
        const badSave = await request(app)
            .put("/api/schedule/calendars")
            .set("Authorization", `Bearer ${authToken}`)
            .send({ calendarIds: [] });
        expect(badSave.status).toBe(400);
        expect(badSave.body.error.code).toBe("VALIDATION_ERROR");

        // 4. Save multiple calendars (Primary + Classes + Coding), deliberately excluding Holidays
        const saveRes = await request(app)
            .put("/api/schedule/calendars")
            .set("Authorization", `Bearer ${authToken}`)
            .send({
                calendarIds: [
                    "sam.calendar@example.com",
                    "classes@group.calendar.google.com",
                    "coding@group.calendar.google.com",
                    "classes@group.calendar.google.com" // duplicate should be deduplicated
                ]
            });

        expect(saveRes.status).toBe(200);
        expect(saveRes.body.status).toBe("saved");
        expect(saveRes.body.selectedCalendarIds).toEqual([
            "sam.calendar@example.com",
            "classes@group.calendar.google.com",
            "coding@group.calendar.google.com"
        ]);
        expect(await getSelectedCalendarIds(db, userId)).toEqual(saveRes.body.selectedCalendarIds);

        // 5. Subsequent sync without calendarIds uses saved preferences & merges duplicates/overlaps across calendars
        const syncSaved = await request(app)
            .post("/api/schedule/sync")
            .set("Authorization", `Bearer ${authToken}`)
            .send({ timezone: "Asia/Kuala_Lumpur", referenceDate: "2026-12-22T09:00:00+08:00" });

        expect(syncSaved.status).toBe(200);
        expect(syncSaved.body.calendarSelectionSource).toBe("saved_preferences");
        expect(syncSaved.body.calendarIds).toEqual([
            "sam.calendar@example.com",
            "classes@group.calendar.google.com",
            "coding@group.calendar.google.com"
        ]);
        // Overlapping 08:30-09:30 + 09:00-10:30 merged -> 1 block (08:30-10:30); duplicate 12:40-13:10 merged -> 1 block = 2 total
        expect(syncSaved.body.allocatedCount).toBe(2);

        // Verify Dec 24 & Dec 25 still have full learning windows (Holidays calendar was NOT included)
        const dec24Blocks = await request(app)
            .get("/api/schedule")
            .set("Authorization", `Bearer ${authToken}`)
            .query({
                from: "2026-12-24T00:00:00+08:00",
                to: "2026-12-25T00:00:00+08:00",
                slotType: "Unallocated"
            });
        expect(dec24Blocks.status).toBe(200);
        expect(dec24Blocks.body.count).toBe(3); // 08:00-12:00, 13:00-18:30, 19:30-24:00

        // 6. Explicit calendarIds in POST /api/schedule/sync overrides saved preferences (testing all-day holiday calendar)
        const syncExplicit = await request(app)
            .post("/api/schedule/sync")
            .set("Authorization", `Bearer ${authToken}`)
            .send({
                timezone: "Asia/Kuala_Lumpur",
                referenceDate: "2026-12-22T09:00:00+08:00",
                calendarIds: ["holidays@group.v.calendar.google.com"]
            });

        expect(syncExplicit.status).toBe(200);
        expect(syncExplicit.body.calendarSelectionSource).toBe("request");
        expect(syncExplicit.body.allocatedCount).toBe(1); // 48-hour Dec 24-26 holiday block

        // Dec 24 now has 0 unallocated learning windows because user explicitly included the all-day holiday calendar
        const dec24Blocked = await request(app)
            .get("/api/schedule")
            .set("Authorization", `Bearer ${authToken}`)
            .query({
                from: "2026-12-24T00:00:00+08:00",
                to: "2026-12-25T00:00:00+08:00",
                slotType: "Unallocated"
            });
        expect(dec24Blocked.body.count).toBe(0);

        // Saved preferences remain unchanged after an explicit override sync
        expect(await getSelectedCalendarIds(db, userId)).toEqual([
            "sam.calendar@example.com",
            "classes@group.calendar.google.com",
            "coding@group.calendar.google.com"
        ]);

        // 7. Newly created calendar appears on refresh with selected: false (opt-in required)
        googleCalendars = [
            ...googleCalendars,
            {
                id: "gym@group.calendar.google.com",
                summary: "Jim",
                primary: false,
                selected: true,
                accessRole: "owner"
            }
        ];

        const listAfterNewCal = await request(app)
            .get("/api/schedule/calendars")
            .set("Authorization", `Bearer ${authToken}`);

        expect(listAfterNewCal.status).toBe(200);
        expect(listAfterNewCal.body.count).toBe(5);
        const newCal = listAfterNewCal.body.calendars.find((c) => c.summary === "Jim");
        expect(newCal).toBeTruthy();
        expect(newCal.selected).toBe(false);
        expect(listAfterNewCal.body.calendars.find((c) => c.summary === "Classes").selected).toBe(true);
    });
});
