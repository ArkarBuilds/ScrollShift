import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { decryptSecret, encryptSecret, parseEncryptionKey } from "../src/utils/encryption.js";
import { createGoogleOAuthService } from "../src/services/google-oauth.service.js";
import { createTokenService } from "../src/services/token.service.js";
import { createCalendarService } from "../src/services/calendar.service.js";
import { getOAuthCredentialsByUserId } from "../src/queries/oauth.queries.js";
import { createTestDatabase } from "./helpers/test-db.js";

const TEST_HEX_KEY = crypto.randomBytes(32).toString("hex");
const TEST_BASE64_KEY = crypto.randomBytes(32).toString("base64");

function makeJsonResponse(body, status = 200) {
    return {
        ok: status >= 200 && status < 300,
        status,
        async json() {
            return body;
        }
    };
}

function makeTestEnv(overrides = {}) {
    return {
        GOOGLE_CLIENT_ID: "test-client-id.apps.googleusercontent.com",
        GOOGLE_CLIENT_SECRET: "test-client-secret",
        GOOGLE_REDIRECT_URI: "http://localhost:4000/api/auth/google/callback",
        TOKEN_ENCRYPTION_KEY: TEST_HEX_KEY,
        DEFAULT_TIMEZONE: "Asia/Kuala_Lumpur",
        ...overrides
    };
}

describe("AES-256-GCM credential encryption utility", () => {
    it("accepts 64-char hex and 32-byte base64 keys and rejects invalid keys", () => {
        expect(parseEncryptionKey(TEST_HEX_KEY)).toHaveLength(32);
        expect(parseEncryptionKey(TEST_BASE64_KEY)).toHaveLength(32);

        expect(() => parseEncryptionKey("")).toThrow(/TOKEN_ENCRYPTION_KEY/);
        expect(() => parseEncryptionKey("short-key")).toThrow(/32-byte/);
        expect(() => parseEncryptionKey("z".repeat(64))).toThrow(/32-byte/);
    });

    it("encrypts and decrypts secrets with unique IVs and detects tampering or wrong keys", () => {
        const secret = "ya29.super-secret-access-token";
        const aad = "user-123:access_token";

        const enc1 = encryptSecret(secret, TEST_HEX_KEY, { aad });
        const enc2 = encryptSecret(secret, TEST_HEX_KEY, { aad });

        expect(enc1).toMatch(/^v1:[^:]+:[^:]+:[^:]+$/);
        expect(enc1).not.toBe(enc2); // fresh IV every encryption
        expect(enc1).not.toContain(secret);

        expect(decryptSecret(enc1, TEST_HEX_KEY, { aad })).toBe(secret);
        expect(decryptSecret(enc2, TEST_HEX_KEY, { aad })).toBe(secret);

        // Wrong key fails safely
        expect(() => decryptSecret(enc1, TEST_BASE64_KEY, { aad })).toThrow(/decrypt/i);

        // Wrong AAD fails safely
        expect(() => decryptSecret(enc1, TEST_HEX_KEY, { aad: "other-user:access_token" })).toThrow(/decrypt/i);

        // Tampered ciphertext fails authentication tag verification
        const parts = enc1.split(":");
        const tamperedCipher = Buffer.from(parts[3], "base64");
        tamperedCipher[0] ^= 0xff;
        const tampered = [parts[0], parts[1], parts[2], tamperedCipher.toString("base64")].join(":");
        expect(() => decryptSecret(tampered, TEST_HEX_KEY, { aad })).toThrow(/decrypt/i);

        // Unsupported format rejected
        expect(() => decryptSecret("v2:abc:def:ghi", TEST_HEX_KEY, { aad })).toThrow(/unsupported format/i);
    });
});

describe("Google OAuth 2.0 flow, token refresh, and FreeBusy retrieval", () => {
    let db;
    let userId;

    beforeAll(async () => {
        db = await createTestDatabase();
        await db.migrate();

        const res = await db.query(
            `INSERT INTO users (email) VALUES ($1) RETURNING user_id`,
            ["oauth-module@sunway.edu.my"]
        );
        userId = res.rows[0].user_id;
    });

    afterAll(async () => {
        await db.close();
    });

    it("generates Google OAuth URL with required scopes and validates single-use CSRF state", () => {
        let now = Date.parse("2026-12-22T01:00:00Z");
        const oauthService = createGoogleOAuthService({
            env: makeTestEnv(),
            nowFn: () => now,
            stateTtlMs: 5 * 60 * 1000
        });

        const { authorizationUrl, state } = oauthService.buildAuthorizationUrl({ userId });
        const url = new URL(authorizationUrl);

        expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
        expect(url.searchParams.get("client_id")).toBe("test-client-id.apps.googleusercontent.com");
        expect(url.searchParams.get("redirect_uri")).toBe("http://localhost:4000/api/auth/google/callback");
        expect(url.searchParams.get("response_type")).toBe("code");
        expect(url.searchParams.get("access_type")).toBe("offline");
        expect(url.searchParams.get("prompt")).toBe("consent");
        expect(url.searchParams.get("scope")).toContain("calendar.readonly");
        expect(url.searchParams.get("state")).toBe(state);

        // Tampered state rejected
        expect(() => oauthService.verifyAndConsumeStateToken(`${state}tamper`)).toThrow(/signature/i);

        // Valid state accepted once
        const verified = oauthService.verifyAndConsumeStateToken(state);
        expect(verified.userId).toBe(userId);

        // Replaying consumed state rejected
        expect(() => oauthService.verifyAndConsumeStateToken(state)).toThrow(/already been used|unrecognized/i);

        // Expired state rejected
        const { state: expiringState } = oauthService.buildAuthorizationUrl({ userId });
        now += 6 * 60 * 1000;
        expect(() => oauthService.verifyAndConsumeStateToken(expiringState)).toThrow(/expired/i);
    });

    it("exchanges authorization code, encrypts credentials at rest, and never persists plaintext tokens", async () => {
        const now = Date.parse("2026-12-22T02:00:00Z");
        const fetchMock = vi.fn().mockResolvedValue(
            makeJsonResponse({
                access_token: "plain-access-token-abc",
                refresh_token: "plain-refresh-token-xyz",
                expires_in: 3600,
                scope: "https://www.googleapis.com/auth/calendar.readonly"
            })
        );

        const env = makeTestEnv();
        const oauthService = createGoogleOAuthService({ env, fetchImpl: fetchMock, nowFn: () => now });
        const tokenService = createTokenService({ env, googleOAuthService: oauthService, nowFn: () => now });

        const exchanged = await oauthService.exchangeCodeForTokens({ code: "auth-code-123" });
        expect(exchanged.accessToken).toBe("plain-access-token-abc");
        expect(exchanged.refreshToken).toBe("plain-refresh-token-xyz");

        await tokenService.storeCredentials(db, {
            userId,
            accessToken: exchanged.accessToken,
            refreshToken: exchanged.refreshToken,
            tokenExpiry: exchanged.tokenExpiry,
            scope: exchanged.scope
        });

        const rawRow = await getOAuthCredentialsByUserId(db, userId);
        expect(rawRow.encrypted_access_token).toMatch(/^v1:/);
        expect(rawRow.encrypted_refresh_token).toMatch(/^v1:/);
        expect(rawRow.encrypted_access_token).not.toContain("plain-access-token-abc");
        expect(rawRow.encrypted_refresh_token).not.toContain("plain-refresh-token-xyz");

        // Fresh token returned without calling refresh
        const valid = await tokenService.getValidAccessToken(db, { userId });
        expect(valid.accessToken).toBe("plain-access-token-abc");
        expect(valid.refreshed).toBe(false);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("automatically refreshes expired or near-expiry tokens and supports refresh-token rotation", async () => {
        let now = Date.parse("2026-12-22T02:56:00Z"); // 4 min before 03:00 expiry (< 5 min buffer)
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(
                makeJsonResponse({
                    access_token: "rotated-access-token-1",
                    refresh_token: "rotated-refresh-token-1",
                    expires_in: 3600,
                    scope: "https://www.googleapis.com/auth/calendar.readonly"
                })
            )
            .mockResolvedValueOnce(
                makeJsonResponse({
                    access_token: "rotated-access-token-2",
                    expires_in: 3600
                })
            );

        const env = makeTestEnv();
        const oauthService = createGoogleOAuthService({ env, fetchImpl: fetchMock, nowFn: () => now });
        const tokenService = createTokenService({ env, googleOAuthService: oauthService, nowFn: () => now });

        // Approaching expiry triggers proactive refresh + refresh-token rotation
        const firstRefresh = await tokenService.getValidAccessToken(db, { userId });
        expect(firstRefresh.refreshed).toBe(true);
        expect(firstRefresh.accessToken).toBe("rotated-access-token-1");

        // Advance past expiry (2 hours later) -> expired token triggers second refresh using rotated refresh token
        now += 2 * 60 * 60 * 1000;
        const secondRefresh = await tokenService.getValidAccessToken(db, { userId });
        expect(secondRefresh.refreshed).toBe(true);
        expect(secondRefresh.accessToken).toBe("rotated-access-token-2");

        // Verify the second refresh request sent the rotated refresh token
        const secondCallBody = fetchMock.mock.calls[1][1].body;
        expect(secondCallBody).toContain("refresh_token=rotated-refresh-token-1");
    });

    it("handles revoked refresh tokens by clearing invalid credentials and avoiding repeated refresh attempts", async () => {
        const revokedUserRes = await db.query(
            `INSERT INTO users (email) VALUES ($1) RETURNING user_id`,
            ["revoked@sunway.edu.my"]
        );
        const revokedUserId = revokedUserRes.rows[0].user_id;

        const now = Date.parse("2026-12-22T05:00:00Z");
        const fetchMock = vi.fn().mockResolvedValue(
            makeJsonResponse({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, 400)
        );

        const env = makeTestEnv();
        const oauthService = createGoogleOAuthService({ env, fetchImpl: fetchMock, nowFn: () => now });
        const tokenService = createTokenService({ env, googleOAuthService: oauthService, nowFn: () => now });

        // Store already-expired token
        await tokenService.storeCredentials(db, {
            userId: revokedUserId,
            accessToken: "old-access",
            refreshToken: "revoked-refresh",
            tokenExpiry: new Date(now - 60_000).toISOString(),
            scope: "https://www.googleapis.com/auth/calendar.readonly"
        });

        await expect(tokenService.getValidAccessToken(db, { userId: revokedUserId })).rejects.toMatchObject({
            statusCode: 401,
            code: "GOOGLE_RECONNECT_REQUIRED"
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);

        // Permanently revoked credentials were removed so a second attempt does NOT call Google again
        expect(await getOAuthCredentialsByUserId(db, revokedUserId)).toBeNull();
        await expect(tokenService.getValidAccessToken(db, { userId: revokedUserId })).rejects.toMatchObject({
            statusCode: 401,
            code: "GOOGLE_RECONNECT_REQUIRED"
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("returns GOOGLE_RECONNECT_REQUIRED when credentials are missing", async () => {
        const noCredUserRes = await db.query(
            `INSERT INTO users (email) VALUES ($1) RETURNING user_id`,
            ["nocreds@sunway.edu.my"]
        );
        const env = makeTestEnv();
        const oauthService = createGoogleOAuthService({ env });
        const tokenService = createTokenService({ env, googleOAuthService: oauthService });

        await expect(
            tokenService.getValidAccessToken(db, { userId: noCredUserRes.rows[0].user_id })
        ).rejects.toMatchObject({
            statusCode: 401,
            code: "GOOGLE_RECONNECT_REQUIRED"
        });
    });

    it("retrieves and normalizes 7-day FreeBusy intervals (empty, multiple calendars, overlaps, all-day, warnings)", async () => {
        const now = Date.parse("2026-12-22T02:00:00Z");
        const env = makeTestEnv();
        const fetchMock = vi.fn();
        const oauthService = createGoogleOAuthService({ env, fetchImpl: fetchMock, nowFn: () => now });
        const tokenService = createTokenService({ env, googleOAuthService: oauthService, nowFn: () => now });
        const calendarService = createCalendarService({
            tokenService,
            fetchImpl: fetchMock,
            defaultTimezone: "Asia/Kuala_Lumpur"
        });

        await tokenService.storeCredentials(db, {
            userId,
            accessToken: "valid-token",
            refreshToken: "valid-refresh",
            tokenExpiry: new Date(now + 3600_000).toISOString(),
            scope: "https://www.googleapis.com/auth/calendar.readonly"
        });

        // 1. Empty calendar response
        fetchMock.mockResolvedValueOnce(
            makeJsonResponse({ calendars: { primary: { busy: [] } } })
        );
        const emptyResult = await calendarService.fetchSevenDayFreeBusy(db, {
            userId,
            timezone: "Asia/Kuala_Lumpur",
            referenceDate: "2026-12-22T09:00:00+08:00"
        });
        expect(emptyResult.busyIntervals).toEqual([]);
        expect(emptyResult.rangeStart).toBe("2026-12-21T16:00:00.000Z"); // 2026-12-22 00:00 +08:00
        expect(emptyResult.rangeEnd).toBe("2026-12-28T16:00:00.000Z");   // 2026-12-29 00:00 +08:00
        expect(emptyResult.warnings).toEqual([]);

        // 2. Multiple calendars, overlapping intervals, all-day event, and inaccessible secondary calendar
        fetchMock.mockResolvedValueOnce(
            makeJsonResponse({
                calendars: {
                    primary: {
                        busy: [
                            { start: "2026-12-22T09:00:00+08:00", end: "2026-12-22T10:30:00+08:00" },
                            // All-day event on Dec 24
                            { start: "2026-12-24T00:00:00+08:00", end: "2026-12-25T00:00:00+08:00" }
                        ]
                    },
                    "classes@group.calendar.google.com": {
                        busy: [
                            // Overlaps with primary 09:00-10:30
                            { start: "2026-12-22T10:00:00+08:00", end: "2026-12-22T11:30:00+08:00" }
                        ]
                    },
                    "missing@group.calendar.google.com": {
                        errors: [{ domain: "global", reason: "notFound" }],
                        busy: []
                    }
                }
            })
        );

        const multiResult = await calendarService.fetchSevenDayFreeBusy(db, {
            userId,
            timezone: "Asia/Kuala_Lumpur",
            calendarIds: [
                "primary",
                "classes@group.calendar.google.com",
                "missing@group.calendar.google.com"
            ],
            referenceDate: "2026-12-22T09:00:00+08:00"
        });

        expect(multiResult.busyIntervals).toEqual([
            {
                start: "2026-12-22T01:00:00.000Z", // 09:00 +08:00
                end: "2026-12-22T03:30:00.000Z",   // merged to 11:30 +08:00
                source: "google_calendar"
            },
            {
                start: "2026-12-23T16:00:00.000Z", // Dec 24 00:00 +08:00
                end: "2026-12-24T16:00:00.000Z",   // Dec 25 00:00 +08:00
                source: "google_calendar"
            }
        ]);
        expect(multiResult.warnings).toHaveLength(1);
        expect(multiResult.warnings[0]).toContain("notFound");
    });

    it("handles Google Calendar API rate limits, 5xx errors, and network failures cleanly", async () => {
        const now = Date.parse("2026-12-22T02:00:00Z");
        const env = makeTestEnv();
        const fetchMock = vi.fn();
        const oauthService = createGoogleOAuthService({ env, fetchImpl: fetchMock, nowFn: () => now });
        const tokenService = createTokenService({ env, googleOAuthService: oauthService, nowFn: () => now });
        const calendarService = createCalendarService({ tokenService, fetchImpl: fetchMock });

        // 429 rate limit
        fetchMock.mockResolvedValueOnce(makeJsonResponse({ error: { message: "Rate Limit Exceeded" } }, 429));
        await expect(
            calendarService.fetchSevenDayFreeBusy(db, { userId, referenceDate: "2026-12-22T09:00:00+08:00" })
        ).rejects.toMatchObject({ statusCode: 429, code: "GOOGLE_API_RATE_LIMITED" });

        // 503 Google server error
        fetchMock.mockResolvedValueOnce(makeJsonResponse({ error: { message: "Backend Error" } }, 503));
        await expect(
            calendarService.fetchSevenDayFreeBusy(db, { userId, referenceDate: "2026-12-22T09:00:00+08:00" })
        ).rejects.toMatchObject({ statusCode: 502, code: "GOOGLE_CALENDAR_API_ERROR" });

        // Network failure
        fetchMock.mockRejectedValueOnce(new Error("ECONNRESET"));
        await expect(
            calendarService.fetchSevenDayFreeBusy(db, { userId, referenceDate: "2026-12-22T09:00:00+08:00" })
        ).rejects.toMatchObject({ statusCode: 502, code: "GOOGLE_API_NETWORK_ERROR" });
    });
});
