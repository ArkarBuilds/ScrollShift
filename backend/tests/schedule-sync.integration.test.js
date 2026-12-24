import { BOUND, VERIFIER } from "./helpers/oauth-binding.js";
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { getOAuthCredentialsByUserId } from "../src/queries/oauth.queries.js";
import { createTestDatabase } from "./helpers/test-db.js";

function makeJsonResponse(body, status = 200) {
    return {
        ok: status >= 200 && status < 300,
        status,
        async json() {
            return body;
        }
    };
}

describe("WP2 C + D end-to-end API integration (OAuth -> FreeBusy -> Buffer Engine -> PostgreSQL)", () => {
    let db;
    let userId;

    beforeAll(async () => {
        db = await createTestDatabase();
        await db.migrate();

        const res = await db.query(
            `INSERT INTO users (email) VALUES ($1) RETURNING user_id`,
            ["integration-user@sunway.edu.my"]
        );
        userId = res.rows[0].user_id;
    });

    afterAll(async () => {
        await db.close();
    });

    it("enforces Bearer authentication and rejects raw x-user-id or unknown application users", async () => {
        const app = createApp({
            db,
            env: {
                NODE_ENV: "test",
                GOOGLE_CLIENT_ID: "cid",
                GOOGLE_CLIENT_SECRET: "csec",
                GOOGLE_REDIRECT_URI: "http://localhost:4000/api/auth/google/callback",
                TOKEN_ENCRYPTION_KEY: crypto.randomBytes(32).toString("hex")
            }
        });

        const missing = await request(app).get("/api/auth/google");
        expect(missing.status).toBe(401);
        expect(missing.body.error.code).toBe("AUTHENTICATION_REQUIRED");

        // Raw x-user-id header alone is rejected
        const rawHeader = await request(app)
            .get("/api/auth/google")
            .set("x-user-id", userId);
        expect(rawHeader.status).toBe(401);
        expect(rawHeader.body.error.code).toBe("AUTHENTICATION_REQUIRED");

        // Signed token for non-existent user is rejected with 401
        const ghostToken = app.locals.authTokenService.issueAccessToken({
            userId: "00000000-0000-4000-8000-000000000099",
            scope: "dashboard"
        }).token;
        const unknown = await request(app)
            .get("/api/auth/google")
            .set("Authorization", `Bearer ${ghostToken}`);
        expect(unknown.status).toBe(401);
        expect(unknown.body.error.code).toBe("INVALID_AUTH_TOKEN");
    });

    it("runs full OAuth connect -> 7-day schedule sync -> persisted schedule query -> automatic token refresh", async () => {
        let now = Date.parse("2026-12-22T01:00:00Z"); // 09:00 Asia/Kuala_Lumpur
        const encKey = crypto.randomBytes(32).toString("hex");

        const fetchMock = vi.fn(async (url) => {
            if (url === "https://oauth2.googleapis.com/token") {
                return makeJsonResponse({
                    access_token: "live-access-token-v1",
                    refresh_token: "live-refresh-token-v1",
                    expires_in: 3600,
                    scope: "https://www.googleapis.com/auth/calendar.readonly"
                });
            }

            if (url === "https://www.googleapis.com/calendar/v3/freeBusy") {
                return makeJsonResponse({
                    calendars: {
                        primary: {
                            busy: [
                                // Day 1 lecture 10:00-11:00 +08:00
                                { start: "2026-12-22T10:00:00+08:00", end: "2026-12-22T11:00:00+08:00" },
                                // Day 2 lab 14:00-16:00 +08:00
                                { start: "2026-12-23T14:00:00+08:00", end: "2026-12-23T16:00:00+08:00" }
                            ]
                        }
                    }
                });
            }

            throw new Error(`Unexpected fetch URL: ${url}`);
        });

        const app = createApp({
            db,
            env: {
                NODE_ENV: "test",
                CORS_ORIGINS: ["http://localhost:5173"],
                DASHBOARD_URL: "http://localhost:5173",
                GOOGLE_CLIENT_ID: "cid.apps.googleusercontent.com",
                GOOGLE_CLIENT_SECRET: "csecret",
                GOOGLE_REDIRECT_URI: "http://localhost:4000/api/auth/google/callback",
                TOKEN_ENCRYPTION_KEY: encKey,
                DEFAULT_TIMEZONE: "Asia/Kuala_Lumpur"
            },
            fetchImpl: fetchMock,
            nowFn: () => now
        });

        const authToken = app.locals.authTokenService.issueAccessToken({
            userId,
            scope: "dashboard"
        }).token;

        // Step 1: Status before connecting
        const statusBefore = await request(app)
            .get("/api/auth/google/status")
            .set("Authorization", `Bearer ${authToken}`);
        expect(statusBefore.status).toBe(200);
        expect(statusBefore.body.connected).toBe(false);

        // Step 2: Initiate OAuth and extract CSRF state
        const initRes = await request(app)
            .get("/api/auth/google")
            .query(BOUND)
            .set("Authorization", `Bearer ${authToken}`);
        expect(initRes.status).toBe(200);
        const authUrl = new URL(initRes.body.authorizationUrl);
        const state = authUrl.searchParams.get("state");
        expect(state).toBeTruthy();

        // Step 3: Callback stores nothing; the signed-in browser completes the connection
        const cbRes = await request(app)
            .get("/api/auth/google/callback")
            .query({ code: "mock-google-auth-code", state });
        expect(cbRes.status).toBe(302);
        expect(await getOAuthCredentialsByUserId(db, userId)).toBeNull();
        const completeRes = await request(app)
            .post("/api/auth/google/calendar/complete")
            .set("Authorization", `Bearer ${authToken}`)
            .send({ code: new URL(cbRes.headers.location).searchParams.get("googleCalendarCode"), verifier: VERIFIER });
        expect(completeRes.status).toBe(200);
        expect(completeRes.body.status).toBe("connected");
        expect(completeRes.body.accessToken).toBeUndefined();

        // Confirm tokens stored encrypted in DB
        const credRow = await getOAuthCredentialsByUserId(db, userId);
        expect(credRow.encrypted_access_token).not.toContain("live-access-token-v1");
        expect(credRow.encrypted_refresh_token).not.toContain("live-refresh-token-v1");

        // Step 4: Status now connected
        const statusAfter = await request(app)
            .get("/api/auth/google/status")
            .set("Authorization", `Bearer ${authToken}`);
        expect(statusAfter.status).toBe(200);
        expect(statusAfter.body.connected).toBe(true);

        // Step 5: Sync 7-day schedule (C -> D -> PostgreSQL)
        const syncRes = await request(app)
            .post("/api/schedule/sync")
            .set("Authorization", `Bearer ${authToken}`)
            .send({
                timezone: "Asia/Kuala_Lumpur",
                referenceDate: "2026-12-22T09:00:00+08:00",
                wakeUpTime: "08:00"
            });

        expect(syncRes.status).toBe(200);
        expect(syncRes.body.status).toBe("synced");
        expect(syncRes.body.timezone).toBe("Asia/Kuala_Lumpur");
        expect(syncRes.body.allocatedCount).toBe(2);
        // 5 free days * 3 windows + Day 1 (4 windows) + Day 2 (4 windows) = 23 unallocated learning windows
        expect(syncRes.body.unallocatedCount).toBe(23);
        expect(syncRes.body.totalBlocksPersisted).toBe(25);
        expect(syncRes.body.warnings).toEqual([]);

        // Step 6: Query persisted unallocated learning windows via GET /api/schedule
        const scheduleRes = await request(app)
            .get("/api/schedule")
            .set("Authorization", `Bearer ${authToken}`)
            .query({ slotType: "Unallocated" });

        expect(scheduleRes.status).toBe(200);
        expect(scheduleRes.body.count).toBe(23);

        // Step 7: Advance clock past token expiry (2 hours) and re-sync -> auto-refreshes token & avoids duplicate rows
        now += 2 * 60 * 60 * 1000;
        const resyncRes = await request(app)
            .post("/api/schedule/sync")
            .set("Authorization", `Bearer ${authToken}`)
            .send({
                timezone: "Asia/Kuala_Lumpur",
                referenceDate: "2026-12-22T09:00:00+08:00",
                wakeUpTime: "08:00"
            });

        expect(resyncRes.status).toBe(200);
        expect(resyncRes.body.totalBlocksPersisted).toBe(25);

        const allStoredRes = await request(app)
            .get("/api/schedule")
            .set("Authorization", `Bearer ${authToken}`);
        expect(allStoredRes.body.count).toBe(25); // Zero duplicate rows after resync
    });
});
