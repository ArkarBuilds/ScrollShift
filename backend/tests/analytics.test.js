import crypto from "node:crypto";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestDatabase } from "./helpers/test-db.js";
import { insertMicroTasks } from "../src/queries/task.queries.js";

describe("Phase 4 Behavioural Analytics API", () => {
    let db;
    let app;
    // Fixed reference time: 2026-12-23 12:00:00 in Asia/Kuala_Lumpur (04:00:00Z, Wednesday)
    const fixedNowMs = Date.parse("2026-12-23T04:00:00.000Z");

    beforeEach(async () => {
        db = await createTestDatabase();
        await db.migrate();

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
                TOKEN_ENCRYPTION_KEY: crypto.randomBytes(32).toString("hex")
            },
            nowFn: () => fixedNowMs,
            services: {
                geminiService: mockGeminiService
            }
        });
    });

    afterEach(async () => {
        await db.close();
    });

    async function onboardUser(email, timezone = "Asia/Kuala_Lumpur") {
        const res = await request(app).post("/api/users/onboard").send({
            password: "Password123!",
            email,
            displayName: email.split("@")[0],
            targetDomain: "JavaScript",
            skillLevel: "intermediate",
            learningObjective: "Master async JavaScript",
            timezone
        });
        expect(res.status).toBe(201);
        return res.body.user.userId;
    }

    function bearerFor(uid) {
        return `Bearer ${app.locals.authTokenService.issueAccessToken({ userId: uid, scope: "dashboard" }).token}`;
    }

    it("returns genuine empty/zero analytics with complete 7-day baseline and canonical breakdowns for a new user", async () => {
        const userId = await onboardUser("fresh@sunway.edu.my");

        const res = await request(app)
            .get("/api/telemetry/analytics")
            .set("Authorization", bearerFor(userId));

        expect(res.status).toBe(200);
        expect(res.body.hasData).toBe(false);
        expect(res.body.range).toBe("7d");
        expect(res.body.timezone).toBe("Asia/Kuala_Lumpur");
        expect(res.body.focusStaminaIndex).toBeNull();
        expect(res.body.taskCompletionRate).toBeNull();
        expect(res.body.workspaceLaunchRate).toBeNull();

        expect(res.body.overall).toEqual({
            tasksCompleted: 0,
            attemptedTasks: 0,
            taskCompletionRate: null,
            practiceTimeMin: 0,
            workspaceLaunchEligible: 0,
            workspaceLaunches: 0,
            focusStaminaIndex: null,
            interventions: 0,
            interventionsCompleted: 0,
            dashboardPracticeCompleted: 0,
            workspaceLaunchRate: null,
            sessionCount: 0
        });

        expect(res.body.period).toMatchObject({
            range: "7d",
            granularity: "day",
            startDate: "2026-12-17",
            endDate: "2026-12-23",
            tasksCompleted: 0,
            practiceTimeMin: 0,
            interventions: 0,
            interventionsCompleted: 0,
            sessionCount: 0,
            workspaceLaunches: 0,
            focusStaminaIndex: null,
            workspaceLaunchRate: null,
            hasPracticeTime: false
        });

        expect(res.body.activitySeries).toHaveLength(7);
        expect(res.body.activitySeries[0].startDate).toBe("2026-12-17");
        expect(res.body.activitySeries[6].startDate).toBe("2026-12-23");
        expect(res.body.activitySeries.every((b) => b.tasksCompleted === 0 && b.practiceTimeMin === 0)).toBe(true);
        expect(res.body.behaviouralTrend).toEqual([]);

        expect(res.body.taskTypeBreakdown).toHaveLength(7);
        expect(res.body.taskTypeBreakdown.every((row) => row.count === 0 && row.sharePct === 0)).toBe(true);

        expect(res.body.weekdayBreakdown).toHaveLength(7);
        expect(res.body.weekdayBreakdown.map((d) => d.shortLabel)).toEqual([
            "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"
        ]);
        expect(res.body.weekdayBreakdown.every((d) => d.count === 0)).toBe(true);
    });

    it("deduplicates repeated completion events, uses attempted tasks as completion-rate denominator, aggregates sessions, and respects user isolation", async () => {
        const userA = await onboardUser("student-a@sunway.edu.my");
        const userB = await onboardUser("student-b@sunway.edu.my");

        // Insert 5 tasks for User A (only 3 will be attempted: 2 completed, 1 dismissed; 2 remain available)
        const insertedA = await insertMicroTasks(db, userA, [
            {
                target_domain: "JavaScript",
                skill_tier: "Week_1",
                task_type: "code_reading",
                prompt_text: "Prompt 1",
                expected_answer: "A",
                est_duration_sec: 30
            },
            {
                target_domain: "JavaScript",
                skill_tier: "Week_1",
                task_type: "bug_fix",
                prompt_text: "Prompt 2",
                expected_answer: "B",
                est_duration_sec: 45
            },
            {
                target_domain: "JavaScript",
                skill_tier: "Week_1",
                task_type: "multiple_choice",
                prompt_text: "Prompt 3",
                expected_answer: "C",
                est_duration_sec: 15
            },
            {
                target_domain: "JavaScript",
                skill_tier: "Week_1",
                task_type: "concept_recall",
                prompt_text: "Prompt 4 (unattempted available)",
                expected_answer: "D",
                est_duration_sec: 15
            },
            {
                target_domain: "JavaScript",
                skill_tier: "Week_1",
                task_type: "logic_exercise",
                prompt_text: "Prompt 5 (unattempted available)",
                expected_answer: "E",
                est_duration_sec: 60
            }
        ]);

        // Mark Task 1 & Task 2 completed, Task 3 dismissed
        await db.query(
            `UPDATE micro_tasks SET status = 'completed', updated_at = '2026-12-23T02:00:00Z' WHERE task_id = $1`,
            [insertedA[0].task_id]
        );
        await db.query(
            `UPDATE micro_tasks SET status = 'completed', updated_at = '2026-12-22T02:00:00Z' WHERE task_id = $1`,
            [insertedA[1].task_id]
        );
        await db.query(
            `UPDATE micro_tasks SET status = 'dismissed', updated_at = '2026-12-22T03:00:00Z' WHERE task_id = $1`,
            [insertedA[2].task_id]
        );

        // Post DUPLICATE completed interception events for Task 1 + 1 dismissed event for Task 3
        await request(app).post("/api/telemetry/events").set("Authorization", bearerFor(userA)).send({
            taskId: insertedA[0].task_id,
            targetUrl: "YOUTUBE_SHORTS",
            triggerTimestamp: "2026-12-23T02:00:00.000Z",
            interactionStatus: "completed",
            responseLatencyMs: 2000
        });
        await request(app).post("/api/telemetry/events").set("Authorization", bearerFor(userA)).send({
            taskId: insertedA[0].task_id,
            targetUrl: "YOUTUBE_SHORTS",
            triggerTimestamp: "2026-12-23T02:00:05.000Z",
            interactionStatus: "completed",
            responseLatencyMs: 2200
        });
        await request(app).post("/api/telemetry/events").set("Authorization", bearerFor(userA)).send({
            taskId: insertedA[2].task_id,
            targetUrl: "INSTAGRAM_REELS",
            triggerTimestamp: "2026-12-22T03:00:00.000Z",
            interactionStatus: "dismissed",
            responseLatencyMs: 1200
        });

        // Two telemetry sessions on different days for User A
        await request(app).post("/api/telemetry/sessions").set("Authorization", bearerFor(userA)).send({
            startTimestamp: "2026-12-21T02:00:00.000Z",
            endTimestamp: "2026-12-21T02:30:00.000Z",
            t1DistractionMin: 20,
            t2EducationalMin: 10,
            t3WorkspaceMin: 0,
            wlrFlag: false
        });
        await request(app).post("/api/telemetry/sessions").set("Authorization", bearerFor(userA)).send({
            startTimestamp: "2026-12-23T02:00:00.000Z",
            endTimestamp: "2026-12-23T02:30:00.000Z",
            t1DistractionMin: 10,
            t2EducationalMin: 10,
            t3WorkspaceMin: 10,
            wlrFlag: true
        });

        // Insert unrelated data for User B to confirm strict isolation
        const insertedB = await insertMicroTasks(db, userB, [
            {
                target_domain: "Python Programming",
                skill_tier: "Week_1",
                task_type: "output_prediction",
                prompt_text: "Bob task",
                expected_answer: "42",
                est_duration_sec: 30
            }
        ]);
        await db.query(
            `UPDATE micro_tasks SET status = 'completed', updated_at = '2026-12-23T01:00:00Z' WHERE task_id = $1`,
            [insertedB[0].task_id]
        );
        await request(app).post("/api/telemetry/sessions").set("Authorization", bearerFor(userB)).send({
            startTimestamp: "2026-12-23T01:00:00.000Z",
            t1DistractionMin: 0,
            t2EducationalMin: 0,
            t3WorkspaceMin: 60,
            wlrFlag: true
        });

        const resA = await request(app)
            .get("/api/telemetry/analytics")
            .query({ range: "7d" })
            .set("Authorization", bearerFor(userA));

        expect(resA.status).toBe(200);
        expect(resA.body.hasData).toBe(true);

        // 2 completed (Task 1 deduplicated + Task 2 from micro_tasks), 1 dismissed = 2/3 (66.7%), NOT 2/5
        expect(resA.body.overall.tasksCompleted).toBe(2);
        expect(resA.body.overall.attemptedTasks).toBe(3);
        expect(resA.body.overall.taskCompletionRate).toBe(66.7);
        expect(resA.body.taskCompletionRate).toBe(66.7);

        // Practice time = actual recorded T2 + T3 only = (10 + 0) + (10 + 10) = 30 min (not estimated task seconds)
        expect(resA.body.overall.practiceTimeMin).toBe(30);
        expect(resA.body.overall.workspaceLaunches).toBe(0);
        expect(resA.body.overall.sessionCount).toBe(2);
        expect(resA.body.overall.workspaceLaunchRate).toBe(0);

        // Overall FSI: T1=30, T2=20, T3=10 => ((1.0*20 + 2.5*10)/60)*100 = 75.0
        expect(resA.body.overall.focusStaminaIndex).toBe(60);
        expect(resA.body.focusStaminaIndex).toBe(60);

        // Interventions: 3 raw events, 1 deduplicated completed intervention exercise
        expect(resA.body.overall.interventions).toBe(3);
        expect(resA.body.overall.interventionsCompleted).toBe(1);

        // Behavioural trend has 2 valid session days (no intervention on Dec 21; one on Dec 23 without a VS Code handoff)
        expect(resA.body.behaviouralTrend).toHaveLength(2);
        expect(resA.body.behaviouralTrend[0]).toMatchObject({
            startDate: "2026-12-21",
            focusStaminaIndex: 33.3,
            workspaceLaunchRate: null
        });
        expect(resA.body.behaviouralTrend[1]).toMatchObject({
            startDate: "2026-12-23",
            focusStaminaIndex: 77.8,
            workspaceLaunchRate: 0
        });

        // Task type breakdown: only completed tasks (code_reading=1, bug_fix=1); dismissed multiple_choice=0; User B's output_prediction=0
        const byType = Object.fromEntries(
            resA.body.taskTypeBreakdown.map((item) => [item.taskType, item.count])
        );
        expect(byType.code_reading).toBe(1);
        expect(byType.bug_fix).toBe(1);
        expect(byType.multiple_choice).toBe(0);
        expect(byType.output_prediction).toBe(0);
    });

    it("filters date ranges accurately (7d, 30d, all with weekly bucketing) and respects timezone boundaries", async () => {
        const userId = await onboardUser("timezone-range@sunway.edu.my", "Asia/Kuala_Lumpur");

        const tasks = await insertMicroTasks(db, userId, [
            {
                target_domain: "JavaScript",
                skill_tier: "Week_1",
                task_type: "concept_recall",
                prompt_text: "Recent boundary task",
                expected_answer: "A",
                est_duration_sec: 15
            },
            {
                target_domain: "JavaScript",
                skill_tier: "Week_1",
                task_type: "code_reading",
                prompt_text: "15 days ago task",
                expected_answer: "B",
                est_duration_sec: 30
            },
            {
                target_domain: "JavaScript",
                skill_tier: "Week_1",
                task_type: "bug_fix",
                prompt_text: "50 days ago task",
                expected_answer: "C",
                est_duration_sec: 60
            }
        ]);

        // Task 0: 2026-12-22T17:30:00Z -> Dec 23 (Wed) 01:30 in Asia/Kuala_Lumpur, Dec 22 (Tue) in UTC
        await db.query(
            `UPDATE micro_tasks SET status = 'completed', updated_at = '2026-12-22T17:30:00Z' WHERE task_id = $1`,
            [tasks[0].task_id]
        );
        // Task 1: 15 days ago (2026-12-08)
        await db.query(
            `UPDATE micro_tasks SET status = 'completed', updated_at = '2026-12-08T04:00:00Z' WHERE task_id = $1`,
            [tasks[1].task_id]
        );
        // Task 2: 50 days ago (2026-11-03)
        await db.query(
            `UPDATE micro_tasks SET status = 'completed', updated_at = '2026-11-03T04:00:00Z' WHERE task_id = $1`,
            [tasks[2].task_id]
        );

        // 7d in Asia/Kuala_Lumpur: only Task 0 falls in 7d, and lands on 2026-12-23 (Wed)
        const res7dKualaLumpur = await request(app)
            .get("/api/telemetry/analytics")
            .query({ range: "7d" })
            .set("Authorization", bearerFor(userId));
        expect(res7dKualaLumpur.status).toBe(200);
        expect(res7dKualaLumpur.body.period.tasksCompleted).toBe(1);
        expect(res7dKualaLumpur.body.overall.tasksCompleted).toBe(3);
        const dec23Kl = res7dKualaLumpur.body.activitySeries.find((b) => b.startDate === "2026-12-23");
        const dec22Kl = res7dKualaLumpur.body.activitySeries.find((b) => b.startDate === "2026-12-22");
        expect(dec23Kl.tasksCompleted).toBe(1);
        expect(dec22Kl.tasksCompleted).toBe(0);

        // Same query in UTC shifts Task 0 to 2026-12-22 (Tue)
        const res7dUtc = await request(app)
            .get("/api/telemetry/analytics")
            .query({ range: "7d", timezone: "UTC" })
            .set("Authorization", bearerFor(userId));
        expect(res7dUtc.status).toBe(200);
        const dec23Utc = res7dUtc.body.activitySeries.find((b) => b.startDate === "2026-12-23");
        const dec22Utc = res7dUtc.body.activitySeries.find((b) => b.startDate === "2026-12-22");
        expect(dec23Utc.tasksCompleted).toBe(0);
        expect(dec22Utc.tasksCompleted).toBe(1);

        // 30d includes Task 0 and Task 1 (2 completed), excludes 50-day-old Task 2
        const res30d = await request(app)
            .get("/api/telemetry/analytics")
            .query({ range: "30d" })
            .set("Authorization", bearerFor(userId));
        expect(res30d.status).toBe(200);
        expect(res30d.body.activitySeries).toHaveLength(30);
        expect(res30d.body.period.granularity).toBe("day");
        expect(res30d.body.period.tasksCompleted).toBe(2);

        // All time spans 50 days (> 31 days) -> weekly granularity and includes all 3 tasks
        const resAll = await request(app)
            .get("/api/telemetry/analytics")
            .query({ range: "all" })
            .set("Authorization", bearerFor(userId));
        expect(resAll.status).toBe(200);
        expect(resAll.body.period.granularity).toBe("week");
        expect(resAll.body.period.tasksCompleted).toBe(3);

        // Validation errors for invalid range or invalid timezone
        const badRange = await request(app)
            .get("/api/telemetry/analytics")
            .query({ range: "999d" })
            .set("Authorization", bearerFor(userId));
        expect(badRange.status).toBe(400);

        const badTz = await request(app)
            .get("/api/telemetry/analytics")
            .query({ range: "7d", timezone: "Mars/Olympus" })
            .set("Authorization", bearerFor(userId));
        expect(badTz.status).toBe(400);
    });

    it("distinguishes 4 dashboard practice completions from 1 extension intervention completion", async () => {
        const userId = await onboardUser("attribution@sunway.edu.my");

        const tasks = await insertMicroTasks(db, userId, [
            {
                target_domain: "JavaScript",
                skill_tier: "Week_1",
                task_type: "concept_recall",
                prompt_text: "Dashboard Task 1",
                expected_answer: "const",
                est_duration_sec: 15
            },
            {
                target_domain: "JavaScript",
                skill_tier: "Week_1",
                task_type: "concept_recall",
                prompt_text: "Dashboard Task 2",
                expected_answer: "let",
                est_duration_sec: 15
            },
            {
                target_domain: "JavaScript",
                skill_tier: "Week_1",
                task_type: "code_reading",
                prompt_text: "Dashboard Task 3",
                expected_answer: "2",
                est_duration_sec: 30
            },
            {
                target_domain: "JavaScript",
                skill_tier: "Week_1",
                task_type: "multiple_choice",
                prompt_text: "Dashboard Task 4",
                options: ["map", "forEach"],
                expected_answer: "map",
                est_duration_sec: 15
            },
            {
                target_domain: "JavaScript",
                skill_tier: "Week_1",
                task_type: "output_prediction",
                prompt_text: "Extension Intervention Task 5",
                expected_answer: "42",
                est_duration_sec: 30
            }
        ]);

        // 4 tasks completed directly through the dashboard Practice page
        const dashboardAnswers = ["const", "let", "2", "map"];
        for (let i = 0; i < 4; i += 1) {
            const evalRes = await request(app)
                .post(`/api/tasks/${tasks[i].task_id}/evaluate`)
                .set("Authorization", bearerFor(userId))
                .send({ submittedAnswer: dashboardAnswers[i], source: "dashboard" });
            expect(evalRes.status).toBe(200);
            expect(evalRes.body.isCorrect).toBe(true);
        }

        // 1 task completed through a Chrome extension intervention on YouTube Shorts
        const extEvalRes = await request(app)
            .post(`/api/tasks/${tasks[4].task_id}/evaluate`)
            .set("Authorization", bearerFor(userId))
            .send({
                submittedAnswer: "42",
                source: "extension",
                targetUrl: "YOUTUBE_SHORTS",
                responseLatencyMs: 1800
            });
        expect(extEvalRes.status).toBe(200);
        expect(extEvalRes.body.isCorrect).toBe(true);

        // Verify dashboard completions did not insert interception_events rows
        const eventRows = await db.query(
            `SELECT target_url, interaction_status FROM interception_events WHERE user_id = $1`,
            [userId]
        );
        expect(eventRows.rows).toHaveLength(1);
        expect(eventRows.rows[0].target_url).toBe("YOUTUBE_SHORTS");

        // Also simulate a legacy DASHBOARD_PRACTICE row to ensure historical data is excluded too
        await db.query(
            `INSERT INTO interception_events (user_id, task_id, target_url, interaction_status)
             VALUES ($1, $2, 'DASHBOARD_PRACTICE', 'completed')`,
            [userId, tasks[0].task_id]
        );

        // The database stamps these rows with the real clock, while analytics uses fixedNowMs.
        // Move them inside the 7-day window so the result does not depend on today's date.
        const activityAt = new Date(fixedNowMs - 60 * 60 * 1000).toISOString();
        await db.query(`UPDATE micro_tasks SET updated_at = $2 WHERE user_id = $1`, [userId, activityAt]);
        await db.query(`UPDATE interception_events SET trigger_timestamp = $2 WHERE user_id = $1`, [
            userId,
            activityAt
        ]);

        const analyticsRes = await request(app)
            .get("/api/telemetry/analytics")
            .query({ range: "7d" })
            .set("Authorization", bearerFor(userId));

        expect(analyticsRes.status).toBe(200);
        expect(analyticsRes.body.overall.tasksCompleted).toBe(5);
        expect(analyticsRes.body.overall.attemptedTasks).toBe(5);
        expect(analyticsRes.body.overall.taskCompletionRate).toBe(100);
        expect(analyticsRes.body.overall.interventions).toBe(1);
        expect(analyticsRes.body.overall.interventionsCompleted).toBe(1);
        expect(analyticsRes.body.overall.dashboardPracticeCompleted).toBe(4);
        expect(analyticsRes.body.interventions.total).toBe(1);
        expect(analyticsRes.body.interventions.completedExercises).toBe(1);
        expect(analyticsRes.body.period.tasksCompleted).toBe(5);
        expect(analyticsRes.body.period.interventions).toBe(1);
        expect(analyticsRes.body.period.interventionsCompleted).toBe(1);
        expect(analyticsRes.body.period.dashboardPracticeCompleted).toBe(4);
    });

    it("surfaces workspace_launch_events in workspaceHandoffs without fabricating telemetry_sessions", async () => {
        const userId = await onboardUser("ws-handoff-analytics@sunway.edu.my");

        await request(app)
            .post("/api/telemetry/workspace-launches")
            .set("Authorization", bearerFor(userId))
            .send({
                launchId: "launch-a1",
                shapingWeek: 1,
                workspaceUri: "vscode://",
                launchOutcome: "apparently_opened"
            });

        await request(app)
            .post("/api/telemetry/workspace-launches")
            .set("Authorization", bearerFor(userId))
            .send({
                launchId: "launch-a2",
                shapingWeek: 1,
                workspaceUri: "vscode://",
                launchOutcome: "outcome_unknown"
            });

        const res = await request(app)
            .get("/api/telemetry/analytics")
            .set("Authorization", bearerFor(userId));

        expect(res.status).toBe(200);
        expect(res.body.hasData).toBe(true);
        expect(res.body.workspaceHandoffs).toEqual({
            totalAttempts: 2,
            apparentlyOpened: 1,
            returnedToBrowser: 0,
            outcomeUnknown: 1,
            failed: 0,
            initiatedOnly: 0
        });
        expect(res.body.overall.workspaceLaunches).toBe(0);
        expect(res.body.overall.workspaceLaunchRate).toBeNull();
    });

    it("coalesces contiguous telemetry session segments into distinct focus sessions without altering FSI totals", async () => {
        const userId = await onboardUser("segments@sunway.edu.my");

        // 5 contiguous segments from a single continuous sitting (T1 + T2 + three 1-min VS Code T3 flushes)
        const segments = [
            {
                startTimestamp: "2026-12-23T01:00:00.000Z",
                endTimestamp: "2026-12-23T01:02:00.000Z",
                t1DistractionMin: 2,
                t2EducationalMin: 0,
                t3WorkspaceMin: 0,
                wlrFlag: false
            },
            {
                startTimestamp: "2026-12-23T01:02:00.000Z",
                endTimestamp: "2026-12-23T01:03:00.000Z",
                t1DistractionMin: 0,
                t2EducationalMin: 1,
                t3WorkspaceMin: 0,
                wlrFlag: false
            },
            {
                startTimestamp: "2026-12-23T01:03:00.000Z",
                endTimestamp: "2026-12-23T01:04:00.000Z",
                t1DistractionMin: 0,
                t2EducationalMin: 0,
                t3WorkspaceMin: 1,
                wlrFlag: true
            },
            {
                startTimestamp: "2026-12-23T01:04:00.000Z",
                endTimestamp: "2026-12-23T01:05:00.000Z",
                t1DistractionMin: 0,
                t2EducationalMin: 0,
                t3WorkspaceMin: 1,
                wlrFlag: true
            },
            {
                startTimestamp: "2026-12-23T01:05:00.000Z",
                endTimestamp: "2026-12-23T01:06:00.000Z",
                t1DistractionMin: 0,
                t2EducationalMin: 0,
                t3WorkspaceMin: 1,
                wlrFlag: true
            }
        ];

        for (const seg of segments) {
            await request(app)
                .post("/api/telemetry/sessions")
                .set("Authorization", bearerFor(userId))
                .send(seg);
        }

        const firstRes = await request(app)
            .get("/api/telemetry/analytics")
            .query({ range: "7d" })
            .set("Authorization", bearerFor(userId));

        expect(firstRes.status).toBe(200);
        // All 5 contiguous segments belong to 1 distinct focus session
        expect(firstRes.body.overall.sessionCount).toBe(1);
        expect(firstRes.body.engagement.sessionCount).toBe(1);
        expect(firstRes.body.overall.workspaceLaunches).toBe(0);
        expect(firstRes.body.overall.workspaceLaunchRate).toBeNull();
        expect(firstRes.body.behaviouralTrend).toHaveLength(1);
        expect(firstRes.body.behaviouralTrend[0].sessionCount).toBe(1);
        // Exact T1/T2/T3 totals and FSI formula preserved: T1=2, T2=1, T3=3 => (8.5 / 10.5)*100 = 81.0
        expect(firstRes.body.engagement.t1DistractionMin).toBe(2);
        expect(firstRes.body.engagement.t2EducationalMin).toBe(1);
        expect(firstRes.body.engagement.t3WorkspaceMin).toBe(3);
        expect(firstRes.body.overall.focusStaminaIndex).toBe(81);

        // A later session separated by >10 minutes on the same day counts as a 2nd distinct focus session
        await request(app).post("/api/telemetry/sessions").set("Authorization", bearerFor(userId)).send({
            startTimestamp: "2026-12-23T02:00:00.000Z",
            endTimestamp: "2026-12-23T02:05:00.000Z",
            t1DistractionMin: 3,
            t2EducationalMin: 2,
            t3WorkspaceMin: 0,
            wlrFlag: false
        });

        const secondRes = await request(app)
            .get("/api/telemetry/analytics")
            .query({ range: "7d" })
            .set("Authorization", bearerFor(userId));

        expect(secondRes.body.overall.sessionCount).toBe(2);
        expect(secondRes.body.engagement.sessionCount).toBe(2);
        expect(secondRes.body.overall.workspaceLaunches).toBe(0);
        expect(secondRes.body.overall.workspaceLaunchRate).toBeNull();
        expect(secondRes.body.behaviouralTrend).toHaveLength(1);
        expect(secondRes.body.behaviouralTrend[0].sessionCount).toBe(2);
    });
});
