import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { CURRENT_CONSENT_VERSION } from "../src/config/consent.js";
import { loadEnv } from "../src/config/env.js";
import { BACKUP_TABLES, decryptBackup, dumpDatabase, encryptBackup } from "../scripts/backup.js";
import { restoreDatabase } from "../scripts/restore.js";
import { createTestDatabase } from "./helpers/test-db.js";
import { BOUND, VERIFIER } from "./helpers/oauth-binding.js";

const PASSWORD = "Password123!";
const json = (body, status = 200) => ({ ok: status < 300, status, json: async () => body });

let db;
let app;
let now;
let grantedScope;
let fetchMock;

beforeEach(async () => {
    db = await createTestDatabase();
    await db.migrate();
    now = Date.parse("2026-12-24T02:00:00.000Z");
    grantedScope = "https://www.googleapis.com/auth/calendar.readonly";
    fetchMock = vi.fn(async (url) => {
        if (String(url).includes("/token")) {
            return json({ access_token: "at", refresh_token: "rt", expires_in: 3600, scope: grantedScope });
        }
        return json({});
    });
    app = createApp({
        db,
        env: {
            NODE_ENV: "test",
            REQUIRE_CONSENT: true,
            DASHBOARD_URL: "http://localhost:5173",
            CORS_ORIGINS: ["http://localhost:5173"],
            GOOGLE_CLIENT_ID: "cid.apps.googleusercontent.com",
            GOOGLE_CLIENT_SECRET: "secret",
            GOOGLE_REDIRECT_URI: "http://localhost:4000/api/auth/google/callback",
            TOKEN_ENCRYPTION_KEY: "ab".repeat(32),
            AUTH_TOKEN_SECRET: "test-auth-secret-at-least-32-characters"
        },
        fetchImpl: fetchMock,
        nowFn: () => now,
        services: { geminiService: { isConfigured: () => false, getModel: () => "m", generateMicroTasks: async () => [] } }
    });
});

afterEach(async () => {
    await db.close();
});

const bearer = (token) => ({ Authorization: `Bearer ${token}` });

async function register(email, extra = { consentVersion: CURRENT_CONSENT_VERSION }) {
    const res = await request(app).post("/api/users/register").send({ email, password: PASSWORD, ...extra });
    return { res, token: res.body.authToken, userId: res.body.user?.userId };
}

async function addData(userId) {
    await db.query(
        `INSERT INTO telemetry_sessions (user_id, start_timestamp, t1_distraction_min, client_session_id)
         VALUES ($1, '2026-12-24T01:00:00.123456Z', 3.25, $2)`,
        [userId, `s-${userId}`]
    );
    await db.query(
        `INSERT INTO micro_tasks (user_id, target_domain, skill_tier, prompt_text, expected_answer, est_duration_sec, options)
         VALUES ($1, 'Go', 'tier', 'Question?', 'secret-answer', 30, '["a","b"]')`,
        [userId]
    );
}

const count = async (table, userId) =>
    (await db.query(`SELECT COUNT(*)::int AS n FROM ${table} WHERE user_id = $1`, [userId])).rows[0].n;

describe("research consent", () => {
    it("is on by default when the environment is loaded", () => {
        const env = loadEnv({ DATABASE_URL: "postgresql://u:p@localhost/db" }, { skipDotenv: true });
        expect(env.REQUIRE_CONSENT).toBe(true);
    });

    it("is required to register, and records the accepted version", async () => {
        const refused = await register("a@example.com", {});
        expect(refused.res.status).toBe(403);
        expect(refused.res.body.error.code).toBe("CONSENT_REQUIRED");
        const stale = await register("a@example.com", { consentVersion: "old" });
        expect(stale.res.status).toBe(403);

        const { res } = await register("a@example.com");
        expect(res.status).toBe(201);
        expect(res.body.user.consentRequired).toBe(false);
    });

    it("blocks collection clients for an account without current consent until it accepts", async () => {
        const { token, userId } = await register("b@example.com");
        await db.query(`UPDATE users SET consent_version = NULL WHERE user_id = $1`, [userId]);

        for (const path of ["/api/users/extension-token", "/api/users/companion-code"]) {
            const res = await request(app).post(path).set(bearer(token));
            expect(res.body.error.code).toBe("CONSENT_REQUIRED");
        }
        const login = await request(app).post("/api/users/login")
            .send({ email: "b@example.com", password: PASSWORD, clientType: "companion" });
        expect(login.status).toBe(403);

        const accepted = await request(app).post("/api/users/me/consent").set(bearer(token))
            .send({ consentVersion: CURRENT_CONSENT_VERSION });
        expect(accepted.body.user.consentRequired).toBe(false);
        expect((await request(app).post("/api/users/extension-token").set(bearer(token))).status).toBe(201);
    });

    it("refuses passwordless onboarding", async () => {
        const res = await request(app).post("/api/users/onboard").send({
            email: "c@example.com",
            targetDomain: "Go",
            skillLevel: "beginner",
            learningObjective: "Learn Go",
            consentVersion: CURRENT_CONSENT_VERSION
        });
        expect(res.status).toBe(400);
    });
});

describe("data export and account deletion", () => {
    it("exports only the participant's data, without secrets or unanswered answers", async () => {
        const mine = await register("me@example.com");
        const other = await register("other@example.com");
        await addData(mine.userId);
        await addData(other.userId);

        const res = await request(app).get("/api/users/me/export").set(bearer(mine.token));
        expect(res.status).toBe(200);
        expect(res.headers["content-disposition"]).toContain("attachment");
        expect(res.body.account.email).toBe("me@example.com");
        expect(res.body.telemetrySessions).toHaveLength(1);
        expect(res.body.telemetrySessions[0].user_id).toBe(mine.userId);
        const text = JSON.stringify(res.body);
        for (const secret of ["password_hash", "scrypt$", "secret-answer", "encrypted_", "other@example.com"]) {
            expect(text).not.toContain(secret);
        }
    });

    it("deletes every row of one account after confirmation and leaves others alone", async () => {
        const mine = await register("me@example.com");
        const other = await register("other@example.com");
        await addData(mine.userId);
        await addData(other.userId);

        const wrong = await request(app).delete("/api/users/me").set(bearer(mine.token)).send({ password: "nope-nope" });
        expect(wrong.status).toBe(400);
        expect(await count("telemetry_sessions", mine.userId)).toBe(1);

        const res = await request(app).delete("/api/users/me").set(bearer(mine.token)).send({ password: PASSWORD });
        expect(res.status).toBe(200);
        for (const table of ["users", "telemetry_sessions", "micro_tasks"]) {
            expect(await count(table, mine.userId)).toBe(0);
            expect(await count(table, other.userId)).toBe(1);
        }
        expect(await count("deletion_log", mine.userId)).toBe(1);
        expect((await request(app).get("/api/users/me").set(bearer(mine.token))).status).toBe(401);
    });
});

describe("token renewal", () => {
    async function extensionToken(email) {
        const { token } = await register(email);
        return (await request(app).post("/api/users/extension-token").set(bearer(token))).body.authToken;
    }

    it("renews a valid client token without changing its scope", async () => {
        const token = await extensionToken("r@example.com");
        now += 5 * 86_400_000;
        const res = await request(app).post("/api/auth/renew").set(bearer(token));
        expect(res.status).toBe(200);
        now += 5 * 86_400_000; // the first token has expired, the renewed one has not
        expect((await request(app).post("/api/auth/renew").set(bearer(token))).status).toBe(401);
        expect((await request(app).post("/api/auth/renew").set(bearer(res.body.authToken))).status).toBe(200);
        expect((await request(app).get("/api/users/me").set(bearer(res.body.authToken))).status).toBe(403);
    });

    it("refuses dashboard tokens, revoked sessions and sessions older than 90 days", async () => {
        const { token, userId } = await register("s@example.com");
        expect((await request(app).post("/api/auth/renew").set(bearer(token))).status).toBe(403);

        let client = (await request(app).post("/api/users/extension-token").set(bearer(token))).body.authToken;
        for (let days = 6; days < 90; days += 6) {
            now += 6 * 86_400_000;
            client = (await request(app).post("/api/auth/renew").set(bearer(client))).body.authToken;
        }
        now += 6 * 86_400_000;
        const tooOld = await request(app).post("/api/auth/renew").set(bearer(client));
        expect(tooOld.body.error.code).toBe("SESSION_TOO_OLD");

        await db.query(`UPDATE users SET token_version = token_version + 1 WHERE user_id = $1`, [userId]);
        expect((await request(app).post("/api/auth/renew").set(bearer(client))).status).toBe(401);
    });
});

describe("Google Calendar is optional and bound to the initiating browser", () => {
    async function startConnect(token) {
        const start = await request(app).get("/api/auth/google").query(BOUND).set(bearer(token));
        const url = new URL(start.body.authorizationUrl);
        const callback = await request(app).get("/api/auth/google/callback")
            .query({ code: "google-code", state: url.searchParams.get("state") });
        return { url, code: new URL(callback.headers.location).searchParams.get("googleCalendarCode") };
    }
    const complete = (token, code, verifier = VERIFIER) =>
        request(app).post("/api/auth/google/calendar/complete").set(bearer(token)).send({ code, verifier });
    const stored = async (userId) => count("oauth_credentials", userId);

    it("asks only for the calendar scope and stores it only after the browser confirms", async () => {
        const { token, userId } = await register("g@example.com");
        const { url, code } = await startConnect(token);
        expect(url.searchParams.get("scope")).toBe("https://www.googleapis.com/auth/calendar.readonly");
        expect(await stored(userId)).toBe(0);
        expect((await complete(token, code)).status).toBe(200);
        expect(await stored(userId)).toBe(1);
    });

    it("stores nothing for another browser, another account, or a declined scope", async () => {
        const attacker = await register("attacker@example.com");
        const victim = await register("victim@example.com");

        const first = await startConnect(attacker.token);
        expect((await complete(victim.token, first.code, "x".repeat(43))).status).toBe(401);
        const second = await startConnect(attacker.token);
        expect((await complete(victim.token, second.code)).body.error.code).toBe("OAUTH_ACCOUNT_MISMATCH");

        grantedScope = "openid email";
        const third = await startConnect(attacker.token);
        expect((await complete(attacker.token, third.code)).body.error.code).toBe("CALENDAR_SCOPE_DECLINED");
        expect(await stored(attacker.userId)).toBe(0);
        expect(await stored(victim.userId)).toBe(0);
    });

    it("rejects a flow started without a browser challenge", async () => {
        expect((await request(app).get("/api/auth/google/start")).status).toBe(400);
        const res = await request(app).get("/api/auth/google/start").query(BOUND);
        expect(new URL(res.body.authorizationUrl).searchParams.get("scope")).toBe("openid email profile");
    });
});

describe("encrypted backup and restore", () => {
    const PASSPHRASE = "a-long-backup-passphrase";

    it("round-trips every table exactly and keeps deleted accounts deleted", async () => {
        const stays = await register("stays@example.com");
        const leaves = await register("leaves@example.com");
        await addData(stays.userId);
        await addData(leaves.userId);
        const dump = await dumpDatabase(db);
        const file = encryptBackup(dump, PASSPHRASE);
        expect(file.toString("latin1")).not.toContain("stays@example.com");
        expect(() => decryptBackup(file, "the-wrong-passphrase")).toThrow(/passphrase/i);
        expect(() => encryptBackup(dump, "short")).toThrow(/at least/);

        const target = await createTestDatabase();
        await target.migrate();
        try {
            await restoreDatabase(target, decryptBackup(file, PASSPHRASE), { deletedUserIds: [leaves.userId] });
            const restored = await dumpDatabase(target);
            for (const table of BACKUP_TABLES.filter((t) => t !== "deletion_log")) {
                const expected = JSON.parse(dump.tables[table]).filter((row) => row.user_id !== leaves.userId);
                expect(JSON.parse(restored.tables[table])).toEqual(expected);
            }
            expect(restored.tables.telemetry_sessions).toContain("01:00:00.123456");
            await expect(restoreDatabase(target, dump)).rejects.toThrow(/not empty/);
        } finally {
            await target.close();
        }
    });

    it("covers every application table", async () => {
        const { rows } = await db.query(
            `SELECT table_name FROM information_schema.tables
             WHERE table_schema = 'public' AND table_name <> 'schema_migrations'`
        );
        expect(rows.map((r) => r.table_name).sort()).toEqual([...BACKUP_TABLES].sort());
    });
});
