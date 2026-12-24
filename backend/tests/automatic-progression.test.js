import crypto from "node:crypto";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import {
    MS_PER_DAY,
    computeShapingWeekFromStartDate,
    resolveAutomaticShapingWeek
} from "../src/config/shaping-weeks.js";
import { createTestDatabase } from "./helpers/test-db.js";

describe("Automatic behavioural-shaping week calculation", () => {
    const startIso = "2026-01-01T09:00:00.000Z";
    const startMs = Date.parse(startIso);

    it("advances cleanly across 7-day boundaries and caps permanently at Week 4", () => {
        // Day 1 (0 elapsed days) and Day 7 (6d 23h 59m 59s elapsed) -> Week 1
        expect(computeShapingWeekFromStartDate(startIso, new Date(startMs))).toBe(1);
        expect(computeShapingWeekFromStartDate(startIso, new Date(startMs + 6 * MS_PER_DAY))).toBe(1);
        expect(
            computeShapingWeekFromStartDate(startIso, new Date(startMs + 7 * MS_PER_DAY - 1000))
        ).toBe(1);

        // Day 8 (7 elapsed days) through Day 14 -> Week 2
        expect(computeShapingWeekFromStartDate(startIso, new Date(startMs + 7 * MS_PER_DAY))).toBe(2);
        expect(
            computeShapingWeekFromStartDate(startIso, new Date(startMs + 14 * MS_PER_DAY - 1000))
        ).toBe(2);

        // Day 15 (14 elapsed days) through Day 21 -> Week 3
        expect(computeShapingWeekFromStartDate(startIso, new Date(startMs + 14 * MS_PER_DAY))).toBe(3);
        expect(
            computeShapingWeekFromStartDate(startIso, new Date(startMs + 21 * MS_PER_DAY - 1000))
        ).toBe(3);

        // Day 22 (21 elapsed days) onwards -> permanently Week 4 (never Week 5, never resets to Week 1)
        expect(computeShapingWeekFromStartDate(startIso, new Date(startMs + 21 * MS_PER_DAY))).toBe(4);
        expect(computeShapingWeekFromStartDate(startIso, new Date(startMs + 28 * MS_PER_DAY))).toBe(4);
        expect(computeShapingWeekFromStartDate(startIso, new Date(startMs + 90 * MS_PER_DAY))).toBe(4);
        expect(computeShapingWeekFromStartDate(startIso, new Date(startMs + 365 * MS_PER_DAY))).toBe(4);
    });

    it("handles forward-only protection, createdAt fallback, and invalid/future timestamps safely", () => {
        // Never downgrades a user already at a higher week
        expect(
            resolveAutomaticShapingWeek({
                currentShapingWeek: 3,
                progressionStartedAt: startIso,
                now: new Date(startMs + 2 * MS_PER_DAY)
            })
        ).toBe(3);

        // Falls back to createdAt if progressionStartedAt is missing
        expect(
            resolveAutomaticShapingWeek({
                currentShapingWeek: 1,
                progressionStartedAt: null,
                createdAt: startIso,
                now: new Date(startMs + 14 * MS_PER_DAY)
            })
        ).toBe(3);

        // Future start timestamp or missing timestamps safely preserve stored week (min 1)
        expect(
            resolveAutomaticShapingWeek({
                currentShapingWeek: 1,
                progressionStartedAt: "2026-02-01T00:00:00.000Z",
                now: new Date(startMs)
            })
        ).toBe(1);
        expect(
            resolveAutomaticShapingWeek({
                currentShapingWeek: 2,
                progressionStartedAt: "not-a-date",
                now: new Date(startMs)
            })
        ).toBe(2);
    });
});

describe("Automatic progression stage persistence across backend APIs", () => {
    let db;
    let currentNowMs;
    let app;
    let geminiCalls;

    beforeEach(async () => {
        db = await createTestDatabase();
        await db.migrate();

        currentNowMs = Date.parse("2026-01-01T08:00:00.000Z");
        geminiCalls = [];

        const mockGeminiService = {
            isConfigured: () => true,
            getModel: () => "gemini-2.5-flash",
            generateMicroTasks: vi.fn(async (ctx) => {
                geminiCalls.push(ctx);
                return [
                    {
                        task_type: ctx.taskType,
                        prompt: `Week ${ctx.shapingWeek} challenge #${geminiCalls.length} for ${ctx.targetDomain}`,
                        code_snippet: "const x = 1;",
                        options: ctx.taskType === "multiple_choice" ? ["1", "2", "3", "4"] : null,
                        expected_answer: "1",
                        estimated_duration_sec: ctx.durationSec,
                        difficulty: ctx.shapingWeek >= 4 ? "hard" : "easy",
                        explanation: "Test explanation",
                        reflection_prompt: ctx.shapingWeek >= 3 ? "What will you build next?" : null,
                        target_workspace_uri: "vscode://",
                        target_domain: ctx.targetDomain,
                        skill_tier: `Week_${ctx.shapingWeek}_Tier`,
                        learning_objective: ctx.learningObjective,
                        shaping_week: ctx.shapingWeek,
                        source: "gemini"
                    }
                ];
            })
        };

        app = createApp({
            db,
            env: {
                NODE_ENV: "test",
                CORS_ORIGINS: ["http://localhost:5173"],
                TOKEN_ENCRYPTION_KEY: crypto.randomBytes(32).toString("hex")
            },
            nowFn: () => currentNowMs,
            services: {
                geminiService: mockGeminiService
            }
        });
    });

    function bearerFor(uid) {
        return `Bearer ${app.locals.authTokenService.issueAccessToken({ userId: uid, scope: "dashboard" }).token}`;
    }

    afterEach(async () => {
        await db.close();
    });

    it("starts at Week 1 on onboarding, advances automatically across Days 8/15/22+, and persists to PostgreSQL", async () => {
        // Day 1: Onboard new user -> starts at Week 1
        const onboardRes = await request(app).post("/api/users/onboard").send({
            email: "progress@sunway.edu.my",
            password: "Password123!",
            displayName: "Progress Student",
            targetDomain: "JavaScript",
            skillLevel: "beginner",
            learningObjective: "Build strong async JS fundamentals"
        });
        expect(onboardRes.status).toBe(201);
        const userId = onboardRes.body.user.userId;
        expect(onboardRes.body.user.currentShapingWeek).toBe(1);
        expect(onboardRes.body.user.shapingWeekProfile.label).toBe("Low-Friction Introduction");
        expect(onboardRes.body.user.progressionStartedAt).toBe("2026-01-01T08:00:00.000Z");

        // Day 7 (6 days 23 hours elapsed): still Week 1
        currentNowMs = Date.parse("2026-01-08T07:00:00.000Z");
        const day7Profile = await request(app).get("/api/users/me").set("Authorization", bearerFor(userId));
        expect(day7Profile.status).toBe(200);
        expect(day7Profile.body.user.currentShapingWeek).toBe(1);

        // Day 8 (exactly 7 days elapsed): automatically advances to Week 2 and persists in DB
        currentNowMs = Date.parse("2026-01-08T08:00:00.000Z");
        const day8Status = await request(app).get("/api/tasks/status").set("Authorization", bearerFor(userId));
        expect(day8Status.status).toBe(200);
        expect(day8Status.body.shapingWeek).toBe(2);
        expect(day8Status.body.shapingWeekLabel).toBe("Increased Engagement");

        const dbAfterWeek2 = await db.query(
            `SELECT current_shaping_week FROM users WHERE user_id = $1`,
            [userId]
        );
        expect(dbAfterWeek2.rows[0].current_shaping_week).toBe(2);

        // Day 15 (14 days elapsed): automatically advances to Week 3 via email+password login
        currentNowMs = Date.parse("2026-01-15T08:00:00.000Z");
        const day15Login = await request(app)
            .post("/api/users/login")
            .send({ email: "progress@sunway.edu.my", password: "Password123!" });
        expect(day15Login.status).toBe(200);
        expect(day15Login.body.user.currentShapingWeek).toBe(3);
        expect(day15Login.body.user.shapingWeekProfile.label).toBe("Stronger Intentionality");

        const dbAfterWeek3 = await db.query(
            `SELECT current_shaping_week FROM users WHERE user_id = $1`,
            [userId]
        );
        expect(dbAfterWeek3.rows[0].current_shaping_week).toBe(3);

        // Profile update does NOT reset progression_started_at or downgrade week
        const updateRes = await request(app)
            .put("/api/users/me")
            .set("Authorization", `Bearer ${day15Login.body.authToken}`)
            .send({ learningObjective: "Master TypeScript and Node.js testing" });
        expect(updateRes.status).toBe(200);
        expect(updateRes.body.user.currentShapingWeek).toBe(3);
        expect(updateRes.body.user.progressionStartedAt).toBe("2026-01-01T08:00:00.000Z");

        // Day 22 (21 days elapsed): automatically advances to Week 4 via extension sync
        currentNowMs = Date.parse("2026-01-22T08:00:00.000Z");
        const day22Sync = await request(app)
            .post("/api/tasks/sync")
            .set("Authorization", bearerFor(userId))
            .send({ limit: 5 });
        expect(day22Sync.status).toBe(200);
        expect(day22Sync.body.shapingWeek).toBe(4);
        expect(day22Sync.body.shapingWeekProfile.label).toBe("Productive Workspace Transition");
        expect(day22Sync.body.shapingWeekProfile.postTaskRouting.handoffToWorkspace).toBe(true);

        const dbAfterWeek4 = await db.query(
            `SELECT current_shaping_week FROM users WHERE user_id = $1`,
            [userId]
        );
        expect(dbAfterWeek4.rows[0].current_shaping_week).toBe(4);

        // Day 60 (well beyond 4 weeks): permanently stays at Week 4 (never Week 5, never resets to Week 1)
        currentNowMs = Date.parse("2026-03-02T08:00:00.000Z");
        const day60Status = await request(app).get("/api/tasks/status").set("Authorization", bearerFor(userId));
        expect(day60Status.status).toBe(200);
        expect(day60Status.body.shapingWeek).toBe(4);
        expect(day60Status.body.shapingWeekLabel).toBe("Productive Workspace Transition");

        // Task generation continues normally at Week 4
        const genRes = await request(app)
            .post("/api/tasks/generate")
            .set("Authorization", bearerFor(userId))
            .send({ count: 1, force: true });
        expect(genRes.status).toBe(200);
        expect(genRes.body.shapingWeek).toBe(4);
    });

    it("jumps directly to the correct elapsed week even if the user did not open the app during earlier weeks", async () => {
        const onboardRes = await request(app).post("/api/users/onboard").send({
            password: "Password123!",
            email: "away@sunway.edu.my",
            displayName: "Returning Student",
            targetDomain: "Python Programming",
            skillLevel: "intermediate",
            learningObjective: "Practice data structures"
        });
        const userId = onboardRes.body.user.userId;
        expect(onboardRes.body.user.currentShapingWeek).toBe(1);

        // User does not open the app for 25 days -> jumps straight from Week 1 to Week 4
        currentNowMs = Date.parse("2026-01-26T08:00:00.000Z");
        const profileRes = await request(app).get("/api/users/me").set("Authorization", bearerFor(userId));
        expect(profileRes.status).toBe(200);
        expect(profileRes.body.user.currentShapingWeek).toBe(4);
        expect(profileRes.body.user.shapingWeekProfile.label).toBe("Productive Workspace Transition");

        const dbRow = await db.query(
            `SELECT current_shaping_week FROM users WHERE user_id = $1`,
            [userId]
        );
        expect(dbRow.rows[0].current_shaping_week).toBe(4);
    });

    it("preserves existing users' timelines without resetting and never downgrades higher stored weeks", async () => {
        // Simulate an existing user created 15 days ago whose progression_started_at was backfilled from created_at
        const createdIso = "2025-12-17T08:00:00.000Z";
        const inserted = await db.query(
            `INSERT INTO users (
                email, display_name, target_domain, skill_level, learning_objective,
                current_shaping_week, created_at, progression_started_at, onboarding_completed
            ) VALUES ($1, $2, $3, $4, $5, 1, $6, $6, TRUE)
            RETURNING user_id`,
            [
                "existing@sunway.edu.my",
                "Existing User",
                "JavaScript",
                "beginner",
                "Learn JS",
                createdIso
            ]
        );
        const existingUserId = inserted.rows[0].user_id;

        const res = await request(app).get("/api/users/me").set("Authorization", bearerFor(existingUserId));
        expect(res.status).toBe(200);
        // 15 days elapsed (2025-12-17 -> 2026-01-01) -> Week 3
        expect(res.body.user.currentShapingWeek).toBe(3);
        expect(res.body.user.progressionStartedAt).toBe(createdIso);

        // Manually advancing a user to Week 4 is never downgraded back to Week 3
        await db.query(`UPDATE users SET current_shaping_week = 4 WHERE user_id = $1`, [
            existingUserId
        ]);
        const afterManualAdvance = await request(app)
            .get("/api/users/me")
            .set("Authorization", bearerFor(existingUserId));
        expect(afterManualAdvance.status).toBe(200);
        expect(afterManualAdvance.body.user.currentShapingWeek).toBe(4);
    });
});
