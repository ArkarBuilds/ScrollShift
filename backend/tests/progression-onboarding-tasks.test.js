// HIGH-13 (progression starts at onboarding completion) and HIGH-14 (current-week task inventory).
import crypto from "node:crypto";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { MS_PER_DAY } from "../src/config/shaping-weeks.js";
import { insertMicroTasks } from "../src/queries/task.queries.js";
import { createTestDatabase } from "./helpers/test-db.js";

const PROFILE = {
    targetDomain: "JavaScript",
    skillLevel: "beginner",
    learningObjective: "Practise the language basics"
};

describe("Progression start and weekly task inventory", () => {
    const startMs = Date.parse("2026-01-01T08:00:00.000Z");
    let db;
    let app;
    let now;
    let generated;

    beforeEach(async () => {
        db = await createTestDatabase();
        await db.migrate();
        now = startMs;
        generated = 0;
        app = createApp({
            db,
            env: {
                NODE_ENV: "test",
                CORS_ORIGINS: ["http://localhost:5173"],
                TOKEN_ENCRYPTION_KEY: crypto.randomBytes(32).toString("hex")
            },
            nowFn: () => now,
            services: {
                geminiService: {
                    isConfigured: () => true,
                    getModel: () => "test-model",
                    generateMicroTasks: async (ctx) =>
                        Array.from({ length: ctx.count }, () => {
                            generated += 1;
                            return task(ctx.shapingWeek, `Generated ${generated}`);
                        })
                }
            }
        });
    });

    afterEach(async () => {
        await db.close();
    });

    function task(week, prompt) {
        return {
            target_domain: "JavaScript",
            skill_tier: `Week_${week}`,
            task_type: "concept_recall",
            prompt_text: prompt,
            prompt,
            expected_answer: "a",
            est_duration_sec: 15,
            estimated_duration_sec: 15,
            shaping_week: week
        };
    }

    const bearer = (userId) =>
        `Bearer ${app.locals.authTokenService.issueAccessToken({ userId, scope: "dashboard" }).token}`;
    const get = (userId, url) => request(app).get(url).set("Authorization", bearer(userId));
    const post = (userId, url, body) => request(app).post(url).set("Authorization", bearer(userId)).send(body);
    const save = (userId, body) => request(app).put("/api/users/me").set("Authorization", bearer(userId)).send(body);
    const row = async (userId) =>
        (await db.query(
            `SELECT current_shaping_week, progression_started_at, onboarding_completed FROM users WHERE user_id = $1`,
            [userId]
        )).rows[0];
    const startedAt = async (userId) => new Date((await row(userId)).progression_started_at).getTime();

    async function register(email) {
        const res = await request(app).post("/api/users/register").send({ email, password: "password-123" });
        expect(res.status).toBe(201);
        return res.body.user.userId;
    }

    it("keeps a new account in Week 1 until onboarding is completed, then starts the four weeks", async () => {
        const userId = await register("late-onboarding@example.com");

        now = startMs + 30 * MS_PER_DAY;
        expect((await get(userId, "/api/users/me")).body.user.currentShapingWeek).toBe(1);

        const completedAt = now;
        const done = await save(userId, { ...PROFILE, onboardingCompleted: true });
        expect(done.body.user.currentShapingWeek).toBe(1);
        expect(await startedAt(userId)).toBe(completedAt);

        for (const [day, week] of [[6, 1], [7, 2], [14, 3], [21, 4], [60, 4]]) {
            now = completedAt + day * MS_PER_DAY;
            expect((await get(userId, "/api/users/me")).body.user.currentShapingWeek).toBe(week);
        }
    });

    it("leaves already-onboarded accounts on their existing timeline", async () => {
        const userId = await register("existing@example.com");
        await save(userId, { ...PROFILE, onboardingCompleted: true });

        now = startMs + 15 * MS_PER_DAY;
        const later = await save(userId, { learningObjective: "Something else", onboardingCompleted: true });
        expect(later.body.user.currentShapingWeek).toBe(3);
        expect(await startedAt(userId)).toBe(startMs);

        // Turning the flag off is ignored, so it cannot be used to restart the programme.
        await save(userId, { onboardingCompleted: false });
        now += MS_PER_DAY;
        await save(userId, { onboardingCompleted: true });
        expect((await row(userId)).onboarding_completed).toBe(true);
        expect((await row(userId)).current_shaping_week).toBe(3);
        expect(await startedAt(userId)).toBe(startMs);
    });

    it("corrects an incomplete account that had already advanced under the old rule", async () => {
        const userId = await register("advanced-early@example.com");
        await db.query(`UPDATE users SET current_shaping_week = 3 WHERE user_id = $1`, [userId]);
        now = startMs + 16 * MS_PER_DAY;
        const done = await save(userId, { ...PROFILE, onboardingCompleted: true });
        expect(done.body.user.currentShapingWeek).toBe(1);
        expect(await startedAt(userId)).toBe(now);
    });

    it("serves and counts only the current week's tasks across all four transitions, keeping old rows", async () => {
        const userId = await register("weeks@example.com");
        await save(userId, { ...PROFILE, onboardingCompleted: true });
        await new Promise((resolve) => setTimeout(resolve, 50)); // background onboarding generation
        await db.query(`DELETE FROM micro_tasks WHERE user_id = $1`, [userId]);

        const byWeek = {};
        for (const week of [1, 2, 3, 4]) {
            now = startMs + (week - 1) * 7 * MS_PER_DAY;

            // Nothing from earlier weeks is offered or counted before this week's tasks exist...
            expect((await get(userId, "/api/tasks/available")).body.count).toBe(0);
            expect((await get(userId, "/api/tasks/status")).body.counts.available).toBe(0);

            // ...and six stale tasks do not stop this week's tasks from being generated.
            const made = await post(userId, "/api/tasks/generate", {});
            expect(made.status).toBe(200);
            if (made.body.status === "already_in_progress") {
                await new Promise((resolve) => setTimeout(resolve, 50));
            }

            const offered = (await get(userId, "/api/tasks/available?limit=20")).body.tasks;
            expect(offered.length).toBeGreaterThan(0);
            const ids = offered.map((t) => t.task_id).sort();
            const stored = await db.query(
                `SELECT task_id, shaping_week FROM micro_tasks WHERE user_id = $1`,
                [userId]
            );
            expect(ids).toEqual(stored.rows.filter((r) => r.shaping_week === week).map((r) => r.task_id).sort());

            const synced = (await post(userId, "/api/tasks/sync", { limit: 20 })).body;
            expect(synced.availableTaskIds.slice().sort()).toEqual(ids);
            expect(synced.tasks.map((t) => t.task_id).sort()).toEqual(ids);

            const history = (await get(userId, "/api/tasks/history?limit=100")).body.tasks;
            expect(history.filter((t) => t.status === "available").map((t) => t.task_id).sort()).toEqual(ids);

            byWeek[week] = ids;
        }

        const total = await db.query(`SELECT COUNT(*)::int AS count FROM micro_tasks WHERE user_id = $1`, [userId]);
        expect(total.rows[0].count).toBe(Object.values(byWeek).flat().length);

        // A queued event that refers to a Week 1 task is still accepted.
        const event = await post(userId, "/api/telemetry/events", {
            clientEventId: "old-week-event",
            taskId: byWeek[1][0],
            targetUrl: "YOUTUBE_SHORTS",
            interactionStatus: "dismissed"
        });
        expect(event.status).toBe(201);
    });

    it("keeps completed tasks from earlier weeks in history and counts", async () => {
        const userId = await register("history@example.com");
        await save(userId, { ...PROFILE, onboardingCompleted: true });
        await new Promise((resolve) => setTimeout(resolve, 50));
        await db.query(`DELETE FROM micro_tasks WHERE user_id = $1`, [userId]);
        const [first] = await insertMicroTasks(db, userId, [task(1, "Week one done"), task(1, "Week one left")]);
        expect((await post(userId, `/api/tasks/${first.task_id}/evaluate`, { submittedAnswer: "a" })).status).toBe(200);

        now = startMs + 7 * MS_PER_DAY;
        const status = (await get(userId, "/api/tasks/status")).body;
        expect(status.counts.completed).toBe(1);
        const history = (await get(userId, "/api/tasks/history?limit=100")).body.tasks;
        expect(history.map((t) => t.task_id)).toContain(first.task_id);
    });
});
