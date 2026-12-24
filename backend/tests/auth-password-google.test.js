import crypto from "node:crypto";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BOUND, VERIFIER } from "./helpers/oauth-binding.js";
import { createApp } from "../src/app.js";
import { hashPassword, verifyPassword } from "../src/utils/password.js";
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

describe("Password hashing utility (crypto.scrypt)", () => {
    it("hashes passwords with unique salts, verifies correctly, and never stores plaintext", async () => {
        const plain = "StrongPass!2026";
        const hash1 = await hashPassword(plain);
        const hash2 = await hashPassword(plain);

        expect(hash1).toMatch(/^scrypt\$16384\$8\$1\$[0-9a-f]+\$[0-9a-f]+$/);
        expect(hash1).not.toBe(hash2);
        expect(hash1).not.toContain(plain);

        expect(await verifyPassword(plain, hash1)).toBe(true);
        expect(await verifyPassword(plain, hash2)).toBe(true);
        expect(await verifyPassword("WrongPass!2026", hash1)).toBe(false);
        expect(await verifyPassword("", hash1)).toBe(false);
        expect(await verifyPassword(plain, "not-a-valid-hash")).toBe(false);
    });
});

describe("Email/Password Authentication, Google Sign-In/Linking, and VS Code Pairing", () => {
    let db;
    let app;
    let currentNowMs;
    let googleUserInfoPayload;
    let fetchMock;

    beforeEach(async () => {
        db = await createTestDatabase();
        await db.migrate();

        currentNowMs = Date.parse("2026-01-10T08:00:00.000Z");
        googleUserInfoPayload = {
            sub: "google-sub-default-001",
            email: "google.student@sunway.edu.my",
            email_verified: true,
            name: "Google Student"
        };

        fetchMock = vi.fn(async (url) => {
            const href = String(url);
            if (href.startsWith("https://oauth2.googleapis.com/token")) {
                return makeJsonResponse({
                    access_token: "ya29.mock-google-access",
                    refresh_token: "1//mock-google-refresh",
                    expires_in: 3600,
                    scope: "openid email profile https://www.googleapis.com/auth/calendar.readonly"
                });
            }
            if (href.startsWith("https://www.googleapis.com/oauth2/v3/userinfo")) {
                return makeJsonResponse(googleUserInfoPayload);
            }
            return makeJsonResponse({ error: "unexpected_url" }, 404);
        });

        const mockGeminiService = {
            isConfigured: () => false,
            getModel: () => "gemini-3.5-flash-lite",
            generateMicroTasks: async () => []
        };

        app = createApp({
            db,
            env: {
                NODE_ENV: "test",
                CORS_ORIGINS: ["http://localhost:5173"],
                DASHBOARD_URL: "http://localhost:5173",
                GOOGLE_CLIENT_ID: "test-client-id.apps.googleusercontent.com",
                GOOGLE_CLIENT_SECRET: "test-client-secret",
                GOOGLE_REDIRECT_URI: "http://localhost:4000/api/auth/google/callback",
                TOKEN_ENCRYPTION_KEY: crypto.randomBytes(32).toString("hex")
            },
            fetchImpl: fetchMock,
            nowFn: () => currentNowMs,
            services: {
                geminiService: mockGeminiService
            }
        });
    });

    afterEach(async () => {
        await db.close();
    });

    // Callback redirect followed by the dashboard's code exchange.
    async function signIn(code, state) {
        const callback = await request(app).get("/api/auth/google/callback").query({ code, state });
        const authCode = new URL(callback.headers.location).searchParams.get("googleAuthCode");
        return request(app).post("/api/auth/google/exchange").send({ code: authCode, verifier: VERIFIER });
    }

    it("supports email/password registration, blocks duplicates & email-only lookup, validates login, and hides password_hash", async () => {
        // Weak password rejected
        const weakRes = await request(app).post("/api/users/register").send({
            email: "student@sunway.edu.my",
            password: "short"
        });
        expect(weakRes.status).toBe(400);

        // Register valid account
        const registerRes = await request(app).post("/api/users/register").send({
            email: "student@sunway.edu.my",
            password: "SecurePassword123!",
            displayName: "Email Student",
            timezone: "Asia/Kuala_Lumpur"
        });
        expect(registerRes.status).toBe(201);
        expect(registerRes.body.user.email).toBe("student@sunway.edu.my");
        expect(registerRes.body.user.onboardingCompleted).toBe(false);
        expect(registerRes.body.user.hasPassword).toBe(true);
        expect(registerRes.body.user).not.toHaveProperty("password_hash");
        expect(registerRes.body.user).not.toHaveProperty("passwordHash");
        expect(registerRes.body.authToken).toBeTruthy();
        expect(registerRes.body.authTokenScope).toBe("dashboard");
        const userId = registerRes.body.user.userId;

        // Verify password stored as scrypt hash in DB, never plaintext
        const dbRow = await db.query(
            `SELECT password_hash FROM users WHERE user_id = $1`,
            [userId]
        );
        expect(dbRow.rows[0].password_hash).toMatch(/^scrypt\$/);
        expect(dbRow.rows[0].password_hash).not.toContain("SecurePassword123!");

        // Duplicate registration (case-insensitive) blocked
        const dupRes = await request(app).post("/api/users/register").send({
            email: "STUDENT@sunway.edu.my",
            password: "AnotherPassword123!"
        });
        expect(dupRes.status).toBe(409);
        expect(dupRes.body.error.code).toBe("EMAIL_ALREADY_EXISTS");

        // Email-only lookup endpoint is removed
        const lookupRes = await request(app)
            .get("/api/users/lookup")
            .query({ email: "student@sunway.edu.my" });
        expect(lookupRes.status).toBe(404);

        // Login with incorrect password rejected
        const wrongPassRes = await request(app).post("/api/users/login").send({
            email: "student@sunway.edu.my",
            password: "WrongPassword123!"
        });
        expect(wrongPassRes.status).toBe(401);
        expect(wrongPassRes.body.error.code).toBe("INVALID_CREDENTIALS");

        // Login with unknown email rejected
        const unknownRes = await request(app).post("/api/users/login").send({
            email: "nobody@sunway.edu.my",
            password: "SecurePassword123!"
        });
        expect(unknownRes.status).toBe(401);
        expect(unknownRes.body.error.code).toBe("INVALID_CREDENTIALS");

        // Login with valid credentials succeeds and never exposes password_hash
        const loginRes = await request(app).post("/api/users/login").send({
            email: "student@sunway.edu.my",
            password: "SecurePassword123!"
        });
        expect(loginRes.status).toBe(200);
        expect(loginRes.body.user.userId).toBe(userId);
        expect(loginRes.body.user).not.toHaveProperty("password_hash");
        expect(loginRes.body.authToken).toBeTruthy();
        const authToken = loginRes.body.authToken;

        // Complete onboarding via PUT /api/users/me
        const completeRes = await request(app)
            .put("/api/users/me")
            .set("Authorization", `Bearer ${authToken}`)
            .send({
                targetDomain: "JavaScript",
                skillLevel: "intermediate",
                learningObjective: "Master async JavaScript patterns",
                preferredTaskTypes: ["code_reading", "bug_fix"],
                onboardingCompleted: true
            });
        expect(completeRes.status).toBe(200);
        expect(completeRes.body.user.onboardingCompleted).toBe(true);
        expect(completeRes.body.user).not.toHaveProperty("password_hash");
    });

    it("supports new Google Sign-Up (nullable password_hash with identity scopes only), onboarding completion, and returning Google login", async () => {
        // 1. Start unauthenticated Google Sign-In / Sign-Up
        const startRes = await request(app).get("/api/auth/google/start").query(BOUND);
        expect(startRes.status).toBe(200);
        const authUrl = new URL(startRes.body.authorizationUrl);
        expect(authUrl.searchParams.get("scope")).toContain("openid");
        expect(authUrl.searchParams.get("scope")).toContain("email");
        expect(authUrl.searchParams.get("scope")).not.toContain("calendar");
        const state = authUrl.searchParams.get("state");

        // 2. Callback creates new Google user (no Google tokens stored) + redirects with single-use googleAuthCode
        const cbRes = await request(app)
            .get("/api/auth/google/callback")
            .query({ code: "mock-google-code-1", state });
        expect(cbRes.status).toBe(302);
        const redirectUrl = new URL(cbRes.headers.location);
        expect(redirectUrl.origin).toBe("http://localhost:5173");
        const authCode = redirectUrl.searchParams.get("googleAuthCode");
        expect(authCode).toBeTruthy();
        expect(redirectUrl.searchParams.get("authToken")).toBeNull();

        // 3. Exchange single-use googleAuthCode for user profile + signed authToken
        const exchangeRes = await request(app)
            .post("/api/auth/google/exchange")
            .send({ code: authCode, verifier: VERIFIER });
        expect(exchangeRes.status).toBe(200);
        expect(exchangeRes.body.status).toBe("authenticated");
        expect(exchangeRes.body.googleConnected).toBe(false);
        expect(exchangeRes.body.isNewUser).toBe(true);
        expect(exchangeRes.body.user.email).toBe("google.student@sunway.edu.my");
        expect(exchangeRes.body.user.onboardingCompleted).toBe(false);
        expect(exchangeRes.body.user.hasPassword).toBe(false);
        expect(exchangeRes.body.user.googleLinked).toBe(true);
        expect(exchangeRes.body.user).not.toHaveProperty("password_hash");
        expect(exchangeRes.body.authToken).toBeTruthy();
        const googleUserId = exchangeRes.body.user.userId;
        const googleAuthToken = exchangeRes.body.authToken;

        // Replaying consumed googleAuthCode fails
        const replayRes = await request(app)
            .post("/api/auth/google/exchange")
            .send({ code: authCode, verifier: VERIFIER });
        expect(replayRes.status).toBe(401);

        // Verify password_hash is NULL and signing in did not connect Google Calendar
        const dbCheck = await db.query(
            `SELECT password_hash, google_sub FROM users WHERE user_id = $1`,
            [googleUserId]
        );
        expect(dbCheck.rows[0].password_hash).toBeNull();
        expect(dbCheck.rows[0].google_sub).toBe("google-sub-default-001");

        const calStatus = await request(app)
            .get("/api/auth/google/status")
            .set("Authorization", `Bearer ${googleAuthToken}`);
        expect(calStatus.status).toBe(200);
        expect(calStatus.body.connected).toBe(false);

        // Google-only user cannot log in with email+password
        const passLoginRes = await request(app).post("/api/users/login").send({
            email: "google.student@sunway.edu.my",
            password: "AnyPassword123!"
        });
        expect(passLoginRes.status).toBe(401);
        expect(passLoginRes.body.error.code).toBe("GOOGLE_SIGNIN_REQUIRED");

        // 4. Complete onboarding for the new Google user
        const finishOnboarding = await request(app)
            .put("/api/users/me")
            .set("Authorization", `Bearer ${googleAuthToken}`)
            .send({
                targetDomain: "Python Programming",
                skillLevel: "beginner",
                learningObjective: "Build backend APIs in Python",
                preferredTaskTypes: ["concept_recall", "multiple_choice"],
                onboardingCompleted: true
            });
        expect(finishOnboarding.status).toBe(200);
        expect(finishOnboarding.body.user.onboardingCompleted).toBe(true);

        // 5. Returning Google login matches existing user without creating duplicate
        const startRes2 = await request(app).get("/api/auth/google/start").query(BOUND);
        const state2 = new URL(startRes2.body.authorizationUrl).searchParams.get("state");
        const cbRes2 = await signIn("mock-google-code-2", state2);
        expect(cbRes2.status).toBe(200);
        expect(cbRes2.body.status).toBe("authenticated");
        expect(cbRes2.body.isNewUser).toBe(false);
        expect(cbRes2.body.user.userId).toBe(googleUserId);
        expect(cbRes2.body.user.onboardingCompleted).toBe(true);

        const countRes = await db.query(
            `SELECT COUNT(*)::int AS total FROM users WHERE LOWER(email) = LOWER($1)`,
            ["google.student@sunway.edu.my"]
        );
        expect(countRes.rows[0].total).toBe(1);
    });

    it("verifies ownership before linking an existing email/password account to Google Sign-In without creating duplicates", async () => {
        const email = "shared@sunway.edu.my";
        const password = "OwnerPassword123!";
        googleUserInfoPayload = {
            sub: "google-sub-shared-777",
            email,
            email_verified: true,
            name: "Shared Owner"
        };

        // 1. Register originally with email & password
        const regRes = await request(app).post("/api/users/register").send({
            email,
            password,
            displayName: "Original User"
        });
        expect(regRes.status).toBe(201);
        const originalUserId = regRes.body.user.userId;
        const originalAuthToken = regRes.body.authToken;

        await request(app)
            .put("/api/users/me")
            .set("Authorization", `Bearer ${originalAuthToken}`)
            .send({
                targetDomain: "Go Programming",
                skillLevel: "intermediate",
                learningObjective: "Master concurrency",
                onboardingCompleted: true
            });

        // 2. Click Continue with Google using the same verified email -> requires ownership confirmation
        const startRes = await request(app).get("/api/auth/google/start").query(BOUND);
        const state = new URL(startRes.body.authorizationUrl).searchParams.get("state");

        const cbRes = await request(app)
            .get("/api/auth/google/callback")
            .query({ code: "mock-code-link", state });
        expect(cbRes.status).toBe(302);
        const authCode = new URL(cbRes.headers.location).searchParams.get("googleAuthCode");

        const exchangeRes = await request(app)
            .post("/api/auth/google/exchange")
            .send({ code: authCode, verifier: VERIFIER });
        expect(exchangeRes.status).toBe(200);
        expect(exchangeRes.body.status).toBe("link_required");
        expect(exchangeRes.body.email).toBe(email);
        const { linkToken } = exchangeRes.body;
        expect(linkToken).toBeTruthy();

        // Calendar is NOT linked yet prior to password confirmation
        const calBefore = await request(app)
            .get("/api/auth/google/status")
            .set("Authorization", `Bearer ${originalAuthToken}`);
        expect(calBefore.body.connected).toBe(false);

        // 3. Wrong password fails and does not link
        const wrongConfirm = await request(app)
            .post("/api/auth/google/link")
            .send({ linkToken, password: "WrongPassword!" });
        expect(wrongConfirm.status).toBe(401);

        // 4. Correct password verifies ownership, links google_sub (not Calendar) onto the SAME user_id
        const confirmRes = await request(app)
            .post("/api/auth/google/link")
            .send({ linkToken, password });
        expect(confirmRes.status).toBe(200);
        expect(confirmRes.body.status).toBe("linked");
        expect(confirmRes.body.googleConnected).toBe(false);
        expect(confirmRes.body.user.userId).toBe(originalUserId);
        expect(confirmRes.body.user.googleLinked).toBe(true);
        expect(confirmRes.body.user.hasPassword).toBe(true);
        expect(confirmRes.body.user).not.toHaveProperty("password_hash");

        // Confirm only 1 user row exists and Calendar was not connected
        const countRes = await db.query(
            `SELECT COUNT(*)::int AS total FROM users WHERE LOWER(email) = LOWER($1)`,
            [email]
        );
        expect(countRes.rows[0].total).toBe(1);

        const calAfter = await request(app)
            .get("/api/auth/google/status")
            .set("Authorization", `Bearer ${confirmRes.body.authToken}`);
        expect(calAfter.body.connected).toBe(false);

        // 5. Subsequent Google Sign-In logs directly into the linked account without re-prompting password
        const startRes2 = await request(app).get("/api/auth/google/start").query(BOUND);
        const state2 = new URL(startRes2.body.authorizationUrl).searchParams.get("state");
        const cbRes2 = await signIn("mock-code-return", state2);
        expect(cbRes2.status).toBe(200);
        expect(cbRes2.body.status).toBe("authenticated");
        expect(cbRes2.body.user.userId).toBe(originalUserId);

        // 6. Original email/password login still works
        const emailLogin = await request(app).post("/api/users/login").send({ email, password });
        expect(emailLogin.status).toBe(200);
        expect(emailLogin.body.user.userId).toBe(originalUserId);
    });

    it("rejects Google sign-in when Google reports email_verified = false", async () => {
        googleUserInfoPayload = {
            sub: "google-sub-unverified",
            email: "unverified@sunway.edu.my",
            email_verified: false,
            name: "Unverified User"
        };

        const startRes = await request(app).get("/api/auth/google/start").query(BOUND);
        const state = new URL(startRes.body.authorizationUrl).searchParams.get("state");
        const cbRes = await request(app)
            .get("/api/auth/google/callback")
            .query({ code: "mock-code-unverified", state });
        expect(cbRes.status).toBe(400);
        expect(cbRes.body.error.code).toBe("GOOGLE_EMAIL_UNVERIFIED");
    });

    it("supports secure single-use VS Code companion pairing codes and preserves T3 telemetry/analytics", async () => {
        // Create a Google-only user (proving pairing works even without a password!)
        const startRes = await request(app).get("/api/auth/google/start").query(BOUND);
        const state = new URL(startRes.body.authorizationUrl).searchParams.get("state");
        const cbRes = await signIn("mock-code-pairing", state);
        const userId = cbRes.body.user.userId;
        const dashboardToken = cbRes.body.authToken;
        expect(dashboardToken).toBeTruthy();

        // Unauthenticated pairing code generation fails
        const unauthRes = await request(app).post("/api/users/companion-code");
        expect(unauthRes.status).toBe(401);

        // Authenticated user issues a single-use pairing code
        const codeRes = await request(app)
            .post("/api/users/companion-code")
            .set("Authorization", `Bearer ${dashboardToken}`);
        expect(codeRes.status).toBe(201);
        expect(codeRes.body.code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
        expect(codeRes.body.vscodeUri).toContain("vscode://scrollshift.scrollshift-companion/connect?code=");

        // VS Code exchanges pairing code for userId + companion-scoped authToken
        const exchangeRes = await request(app)
            .post("/api/users/companion-exchange")
            .send({ code: codeRes.body.code });
        expect(exchangeRes.status).toBe(200);
        expect(exchangeRes.body.status).toBe("connected");
        expect(exchangeRes.body.user.userId).toBe(userId);
        expect(exchangeRes.body.user).not.toHaveProperty("password_hash");
        expect(exchangeRes.body.authToken).toBeTruthy();
        expect(exchangeRes.body.authTokenScope).toBe("companion");
        const companionToken = exchangeRes.body.authToken;

        // Replaying the same code fails
        const replayRes = await request(app)
            .post("/api/users/companion-exchange")
            .send({ code: codeRes.body.code });
        expect(replayRes.status).toBe(401);

        // Expired pairing code fails
        const codeRes2 = await request(app)
            .post("/api/users/companion-code")
            .set("Authorization", `Bearer ${dashboardToken}`);
        currentNowMs += 6 * 60 * 1000;
        const expiredRes = await request(app)
            .post("/api/users/companion-exchange")
            .send({ code: codeRes2.body.code });
        expect(expiredRes.status).toBe(401);

        // Linked VS Code user posts a T3 telemetry session with companion token and dashboard analytics reflects it
        const sessionStart = new Date(currentNowMs - 10 * 60 * 1000).toISOString();
        const sessionEnd = new Date(currentNowMs).toISOString();
        const telemetryRes = await request(app)
            .post("/api/telemetry/sessions")
            .set("Authorization", `Bearer ${companionToken}`)
            .send({
                startTimestamp: sessionStart,
                endTimestamp: sessionEnd,
                t3WorkspaceMin: 10,
                wlrFlag: true
            });
        expect(telemetryRes.status).toBe(201);

        const analyticsRes = await request(app)
            .get("/api/telemetry/analytics")
            .set("Authorization", `Bearer ${dashboardToken}`);
        expect(analyticsRes.status).toBe(200);
        expect(Number(analyticsRes.body.engagement.t3WorkspaceMin)).toBe(10);
    });

    it("enforces signed Bearer auth, strict token scopes, cross-user isolation, and single/global token revocation (CRIT-01)", async () => {
        const regA = await request(app).post("/api/users/register").send({
            email: "alice@sunway.edu.my",
            password: "AlicePassword123!"
        });
        const regB = await request(app).post("/api/users/register").send({
            email: "bob@sunway.edu.my",
            password: "BobPassword123!"
        });
        expect(regA.status).toBe(201);
        expect(regB.status).toBe(201);
        const userA = regA.body.user.userId;
        const tokenA = regA.body.authToken;
        const userB = regB.body.user.userId;

        // 1. Raw x-user-id / query.userId / body.userId without Bearer token are rejected
        expect((await request(app).get("/api/users/me").set("x-user-id", userA)).status).toBe(401);
        expect((await request(app).get(`/api/users/me?userId=${userA}`)).status).toBe(401);
        expect(
            (await request(app).put("/api/users/me").send({ userId: userA, displayName: "Hacked" }))
                .status
        ).toBe(401);

        // 2. Tampered token is rejected
        const tampered = `${tokenA.slice(0, -4)}AAAA`;
        expect(
            (await request(app).get("/api/users/me").set("Authorization", `Bearer ${tampered}`))
                .status
        ).toBe(401);

        // 3. User A cannot access or mutate User B by passing x-user-id / query / body userId
        const spoofedGet = await request(app)
            .get(`/api/users/me?userId=${userB}`)
            .set("Authorization", `Bearer ${tokenA}`)
            .set("x-user-id", userB);
        expect(spoofedGet.status).toBe(200);
        expect(spoofedGet.body.user.userId).toBe(userA);
        expect(spoofedGet.body.user.email).toBe("alice@sunway.edu.my");

        // 4. Scope enforcement: companion token can ONLY post /api/telemetry/sessions (and logout)
        const companionLogin = await request(app).post("/api/users/login").send({
            email: "alice@sunway.edu.my",
            password: "AlicePassword123!",
            clientType: "companion"
        });
        expect(companionLogin.status).toBe(200);
        expect(companionLogin.body.authTokenScope).toBe("companion");
        const companionToken = companionLogin.body.authToken;

        const compMe = await request(app)
            .get("/api/users/me")
            .set("Authorization", `Bearer ${companionToken}`);
        expect(compMe.status).toBe(403);
        expect(compMe.body.error.code).toBe("INSUFFICIENT_TOKEN_SCOPE");

        const compTasks = await request(app)
            .post("/api/tasks/sync")
            .set("Authorization", `Bearer ${companionToken}`)
            .send({});
        expect(compTasks.status).toBe(403);

        const compAnalytics = await request(app)
            .get("/api/telemetry/analytics")
            .set("Authorization", `Bearer ${companionToken}`);
        expect(compAnalytics.status).toBe(403);

        const compSession = await request(app)
            .post("/api/telemetry/sessions")
            .set("Authorization", `Bearer ${companionToken}`)
            .send({
                startTimestamp: new Date(currentNowMs - 60_000).toISOString(),
                endTimestamp: new Date(currentNowMs).toISOString(),
                t3WorkspaceMin: 1,
                wlrFlag: true
            });
        expect(compSession.status).toBe(201);

        // 5. Scope enforcement: extension token minted by dashboard can access sync/events/sessions, NOT /users/me or /auth/google
        const extMint = await request(app)
            .post("/api/users/extension-token")
            .set("Authorization", `Bearer ${tokenA}`);
        expect(extMint.status).toBe(201);
        expect(extMint.body.authTokenScope).toBe("extension");
        const extToken = extMint.body.authToken;

        const extMe = await request(app)
            .get("/api/users/me")
            .set("Authorization", `Bearer ${extToken}`);
        expect(extMe.status).toBe(403);
        expect(extMe.body.error.code).toBe("INSUFFICIENT_TOKEN_SCOPE");

        const extGoogle = await request(app)
            .get("/api/auth/google/status")
            .set("Authorization", `Bearer ${extToken}`);
        expect(extGoogle.status).toBe(403);

        const extSchedule = await request(app)
            .get("/api/schedule")
            .set("Authorization", `Bearer ${extToken}`);
        expect(extSchedule.status).toBe(200);

        // 6. Single-token revocation (/api/auth/logout) revokes only that token
        const logoutExt = await request(app)
            .post("/api/auth/logout")
            .set("Authorization", `Bearer ${extToken}`);
        expect(logoutExt.status).toBe(200);

        const extAfterLogout = await request(app)
            .get("/api/schedule")
            .set("Authorization", `Bearer ${extToken}`);
        expect(extAfterLogout.status).toBe(401);
        expect(extAfterLogout.body.error.code).toBe("TOKEN_REVOKED");

        // Dashboard token is still valid after revoking only the extension token
        expect(
            (await request(app).get("/api/users/me").set("Authorization", `Bearer ${tokenA}`))
                .status
        ).toBe(200);

        // 7. Global revocation (/api/auth/revoke-all) invalidates ALL tokens via token_version
        const revokeAllRes = await request(app)
            .post("/api/auth/revoke-all")
            .set("Authorization", `Bearer ${tokenA}`);
        expect(revokeAllRes.status).toBe(200);
        expect(revokeAllRes.body.tokenVersion).toBe(2);

        const dashAfterRevokeAll = await request(app)
            .get("/api/users/me")
            .set("Authorization", `Bearer ${tokenA}`);
        expect(dashAfterRevokeAll.status).toBe(401);
        expect(dashAfterRevokeAll.body.error.code).toBe("TOKEN_REVOKED");

        const compAfterRevokeAll = await request(app)
            .post("/api/telemetry/sessions")
            .set("Authorization", `Bearer ${companionToken}`)
            .send({
                startTimestamp: new Date(currentNowMs - 60_000).toISOString(),
                endTimestamp: new Date(currentNowMs).toISOString(),
                t3WorkspaceMin: 1,
                wlrFlag: true
            });
        expect(compAfterRevokeAll.status).toBe(401);
        expect(compAfterRevokeAll.body.error.code).toBe("TOKEN_REVOKED");

        // 8. Expired token is rejected
        const freshLogin = await request(app).post("/api/users/login").send({
            email: "alice@sunway.edu.my",
            password: "AlicePassword123!"
        });
        expect(freshLogin.status).toBe(200);
        currentNowMs += 25 * 60 * 60 * 1000; // > 24h dashboard TTL
        const expiredDash = await request(app)
            .get("/api/users/me")
            .set("Authorization", `Bearer ${freshLogin.body.authToken}`);
        expect(expiredDash.status).toBe(401);
        expect(expiredDash.body.error.code).toBe("TOKEN_EXPIRED");
    });
});
