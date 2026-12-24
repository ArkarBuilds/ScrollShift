// HIGH-22 (auto task duration), HIGH-23 (operator password reset) and HIGH-01 (rate limits).
import crypto from "node:crypto";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetUserPassword } from "../scripts/reset-password.js";
import { createApp } from "../src/app.js";
import { createTestDatabase } from "./helpers/test-db.js";

describe("Batch 3", () => {
    let db;
    let app;
    let now;

    beforeEach(async () => {
        db = await createTestDatabase();
        await db.migrate();
        now = Date.parse("2026-01-01T08:00:00.000Z");
        app = createApp({
            db,
            env: {
                NODE_ENV: "test",
                CORS_ORIGINS: ["http://localhost:5173"],
                TOKEN_ENCRYPTION_KEY: crypto.randomBytes(32).toString("hex")
            },
            nowFn: () => now
        });
    });

    afterEach(async () => {
        await db.close();
    });

    const register = (email, password = "password-123") =>
        request(app).post("/api/users/register").send({ email, password });
    const login = (email, password) => request(app).post("/api/users/login").send({ email, password });
    const me = (token) => request(app).get("/api/users/me").set("Authorization", `Bearer ${token}`);
    const save = (token, body) =>
        request(app).put("/api/users/me").set("Authorization", `Bearer ${token}`).send(body);

    it("stores auto task duration as no preference", async () => {
        const token = (await register("auto@example.com")).body.authToken;
        expect((await save(token, { preferredTaskDurationSec: 45 })).body.user.preferredTaskDurationSec).toBe(45);
        const cleared = await save(token, { preferredTaskDurationSec: "auto" });
        expect(cleared.status).toBe(200);
        expect(cleared.body.user.preferredTaskDurationSec).toBeNull();
        expect((await save(token, { preferredTaskDurationSec: "soon" })).status).toBe(400);
        expect((await save(token, { preferredTaskDurationSec: 90 })).status).toBe(400);
    });

    it("resets a password, revokes old tokens and refuses unsuitable accounts", async () => {
        const token = (await register("reset@example.com")).body.authToken;
        const other = (await register("other@example.com")).body.authToken;
        expect((await me(token)).status).toBe(200);

        await resetUserPassword(db, { email: "RESET@example.com", password: "new-password-456" });

        expect((await me(token)).status).toBe(401);
        expect((await me(other)).status).toBe(200);
        expect((await login("reset@example.com", "password-123")).status).toBe(401);
        const signedIn = await login("reset@example.com", "new-password-456");
        expect(signedIn.status).toBe(200);
        expect((await me(signedIn.body.authToken)).status).toBe(200);
        const stored = await db.query(`SELECT password_hash FROM users WHERE email = 'reset@example.com'`);
        expect(stored.rows[0].password_hash).toMatch(/^scrypt\$/);
        expect(stored.rows[0].password_hash).not.toContain("new-password-456");

        await expect(resetUserPassword(db, { email: "nobody@example.com", password: "whatever-123" }))
            .rejects.toThrow(/No account/);
        await expect(resetUserPassword(db, { email: "other@example.com", password: "short" })).rejects.toThrow(/between/);
        await db.query(`UPDATE users SET password_hash = NULL WHERE email = 'other@example.com'`);
        await expect(resetUserPassword(db, { email: "other@example.com", password: "whatever-123" }))
            .rejects.toThrow(/Google/);
    });

    it("limits failed logins per account without counting successful ones", async () => {
        await register("limit@example.com");
        await register("neighbour@example.com");
        for (let i = 0; i < 15; i += 1) {
            expect((await login("limit@example.com", "password-123")).status).toBe(200);
        }
        for (let i = 0; i < 10; i += 1) {
            expect((await login("limit@example.com", "wrong-password")).status).toBe(401);
        }
        const blocked = await login("Limit@example.com", "password-123");
        expect(blocked.status).toBe(429);
        expect(blocked.body.error.code).toBe("RATE_LIMITED");
        expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
        expect((await login("neighbour@example.com", "password-123")).status).toBe(200);

        now += 15 * 60_000;
        expect((await login("limit@example.com", "password-123")).status).toBe(200);
    });

    it("limits signup, pairing and AI requests but not telemetry or profile reads", async () => {
        const token = (await register("user@example.com")).body.authToken;
        const auth = { Authorization: `Bearer ${token}` };
        const statuses = async (times, send) => {
            const seen = [];
            for (let i = 0; i < times; i += 1) seen.push((await send(i)).status);
            return seen;
        };

        const signups = await statuses(20, (i) => register(`s${i}@example.com`));
        expect(signups.slice(0, 19).every((s) => s === 201)).toBe(true);
        expect(signups[19]).toBe(429);

        const codes = await statuses(11, () => request(app).post("/api/users/companion-code").set(auth));
        expect(codes.slice(0, 10).every((s) => s < 300)).toBe(true);
        expect(codes[10]).toBe(429);

        const guesses = await statuses(11, () =>
            request(app).post("/api/users/companion-exchange").send({ code: "WRONGCODE" }));
        expect(guesses.slice(0, 10)).not.toContain(429);
        expect(guesses[10]).toBe(429);

        const generated = await statuses(21, () => request(app).post("/api/tasks/generate").set(auth).send({}));
        expect(generated.slice(0, 20)).not.toContain(429);
        expect(generated[20]).toBe(429);

        const answers = await statuses(61, () =>
            request(app).post(`/api/tasks/${crypto.randomUUID()}/evaluate`).set(auth).send({ submittedAnswer: "a" }));
        expect(answers.slice(0, 60)).not.toContain(429);
        expect(answers[60]).toBe(429);

        const telemetry = await statuses(80, (i) =>
            request(app).post("/api/telemetry/events").set(auth)
                .send({ clientEventId: `e${i}`, targetUrl: "YOUTUBE_SHORTS", interactionStatus: "dismissed" }));
        expect(telemetry.every((s) => s === 201)).toBe(true);
        expect((await statuses(80, () => me(token))).every((s) => s === 200)).toBe(true);
    });
});
