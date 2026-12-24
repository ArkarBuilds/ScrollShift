import crypto from "node:crypto";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { insertMicroTasks } from "../src/queries/task.queries.js";
import { createTestDatabase } from "./helpers/test-db.js";

describe("CRIT-02 Telemetry Reliability — Idempotency, Atomicity, Validation & Attribution", () => {
    let db;
    let app;
    const fixedNowMs = Date.parse("2026-12-24T04:00:00.000Z");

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

    async function registerAndOnboard(email, password = "Password123!") {
        const reg = await request(app).post("/api/users/onboard").send({
            email,
            password,
            displayName: email.split("@")[0],
            targetDomain: "JavaScript",
            skillLevel: "intermediate",
            learningObjective: "Improve async focus",
            timezone: "Asia/Kuala_Lumpur"
        });
        expect(reg.status).toBe(201);
        return {
            userId: reg.body.user.userId,
            authToken: reg.body.authToken,
            bearer: `Bearer ${reg.body.authToken}`
        };
    }

    it("deduplicates duplicate telemetry_sessions (sequential & concurrent) and distinguishes recorded vs duplicate", async () => {
        const alice = await registerAndOnboard("alice-idemp@sunway.edu.my");
        const bob = await registerAndOnboard("bob-idemp@sunway.edu.my");
        const start = "2026-12-24T02:00:00.000Z";
        const end = "2026-12-24T02:05:00.000Z";
        const payload = {
            clientSessionId: "t3:session-unique-001",
            startTimestamp: start,
            endTimestamp: end,
            t1DistractionMin: 0,
            t2EducationalMin: 0,
            t3WorkspaceMin: 5,
            wlrFlag: true
        };

        // 1. First submission -> 201 recorded
        const first = await request(app)
            .post("/api/telemetry/sessions")
            .set("Authorization", alice.bearer)
            .send(payload);
        expect(first.status).toBe(201);
        expect(first.body.status).toBe("recorded");
        expect(first.body.duplicate).toBe(false);

        // 2. Sequential duplicate -> 200 duplicate (same session_id)
        const second = await request(app)
            .post("/api/telemetry/sessions")
            .set("Authorization", alice.bearer)
            .send(payload);
        expect(second.status).toBe(200);
        expect(second.body.status).toBe("duplicate");
        expect(second.body.duplicate).toBe(true);
        expect(second.body.session.session_id).toBe(first.body.session.session_id);

        // 3. Concurrent duplicate burst with a new clientSessionId -> exactly 1 row inserted
        const burstPayload = { ...payload, clientSessionId: "t1:concurrent-burst-002", t1DistractionMin: 3, t3WorkspaceMin: 0, wlrFlag: false };
        const burst = await Promise.all(
            Array.from({ length: 5 }, () =>
                request(app)
                    .post("/api/telemetry/sessions")
                    .set("Authorization", alice.bearer)
                    .send(burstPayload)
            )
        );
        const statuses = burst.map((r) => r.status).sort();
        expect(statuses).toEqual([200, 200, 200, 200, 201]);

        // 4. Same clientSessionId under a DIFFERENT account (Bob) is isolated and accepted independently
        const bobRes = await request(app)
            .post("/api/telemetry/sessions")
            .set("Authorization", bob.bearer)
            .send(payload);
        expect(bobRes.status).toBe(201);
        expect(bobRes.body.duplicate).toBe(false);

        // Verify exact row counts and analytics totals (no double-counting!)
        const aliceRows = await db.query(
            `SELECT COUNT(*)::int AS cnt FROM telemetry_sessions WHERE user_id = $1`,
            [alice.userId]
        );
        expect(aliceRows.rows[0].cnt).toBe(2);

        const analytics = await request(app)
            .get("/api/telemetry/analytics")
            .set("Authorization", alice.bearer);
        expect(analytics.status).toBe(200);
        expect(analytics.body.engagement.t1DistractionMin).toBe(3);
        expect(analytics.body.engagement.t3WorkspaceMin).toBe(5);
        // FSI = (0 + 2.5*5) / (3 + 0 + 2.5*5) * 100 = 12.5 / 15.5 * 100 = 80.6
        expect(analytics.body.focusStaminaIndex).toBe(80.6);
    });

    it("deduplicates interception_events by (user_id, client_event_id) and rejects invalid intervals", async () => {
        const alice = await registerAndOnboard("events-idemp@sunway.edu.my");
        const eventPayload = {
            clientEventId: "dismiss:evt-001",
            targetUrl: "YOUTUBE_SHORTS",
            triggerTimestamp: "2026-12-24T03:00:00.000Z",
            interactionStatus: "dismissed",
            responseLatencyMs: 2400
        };

        const r1 = await request(app)
            .post("/api/telemetry/events")
            .set("Authorization", alice.bearer)
            .send(eventPayload);
        expect(r1.status).toBe(201);
        expect(r1.body.duplicate).toBe(false);

        const r2 = await request(app)
            .post("/api/telemetry/events")
            .set("Authorization", alice.bearer)
            .send(eventPayload);
        expect(r2.status).toBe(200);
        expect(r2.body.status).toBe("duplicate");
        expect(r2.body.duplicate).toBe(true);
        expect(r2.body.event.event_id).toBe(r1.body.event.event_id);

        const rowCount = await db.query(
            `SELECT COUNT(*)::int AS cnt FROM interception_events WHERE user_id = $1`,
            [alice.userId]
        );
        expect(rowCount.rows[0].cnt).toBe(1);

        // Invalid telemetry rejected with 400
        const badInterval = await request(app)
            .post("/api/telemetry/sessions")
            .set("Authorization", alice.bearer)
            .send({
                clientSessionId: "bad-interval",
                startTimestamp: "2026-12-24T03:10:00.000Z",
                endTimestamp: "2026-12-24T03:00:00.000Z",
                t1DistractionMin: 2
            });
        expect(badInterval.status).toBe(400);
        expect(badInterval.body.error.code).toBe("VALIDATION_ERROR");

        const badNegative = await request(app)
            .post("/api/telemetry/sessions")
            .set("Authorization", alice.bearer)
            .send({
                clientSessionId: "bad-neg",
                startTimestamp: "2026-12-24T03:00:00.000Z",
                t3WorkspaceMin: -5
            });
        expect(badNegative.status).toBe(400);
    });

    it("prevents out-of-order regression on workspace_launch_events and preserves first reflection choice", async () => {
        const alice = await registerAndOnboard("ordering@sunway.edu.my");

        // Workspace launch reaches returned_to_browser, then delayed initiated & apparently_opened arrive
        await request(app)
            .post("/api/telemetry/workspace-launches")
            .set("Authorization", alice.bearer)
            .send({
                launchId: "launch-order-1",
                shapingWeek: 4,
                workspaceUri: "vscode://file/c:/proj",
                launchOutcome: "returned_to_browser",
                initiatedAt: "2026-12-24T03:00:00.000Z",
                resolvedAt: "2026-12-24T03:00:02.000Z",
                returnedAt: "2026-12-24T03:05:00.000Z"
            });
        const lateInit = await request(app)
            .post("/api/telemetry/workspace-launches")
            .set("Authorization", alice.bearer)
            .send({
                launchId: "launch-order-1",
                shapingWeek: 4,
                workspaceUri: "vscode://file/c:/proj",
                launchOutcome: "initiated",
                initiatedAt: "2026-12-24T03:00:00.000Z"
            });
        expect(lateInit.body.event.launch_outcome).toBe("returned_to_browser");

        const lateOpen = await request(app)
            .post("/api/telemetry/workspace-launches")
            .set("Authorization", alice.bearer)
            .send({
                launchId: "launch-order-1",
                shapingWeek: 4,
                workspaceUri: "vscode://file/c:/proj",
                launchOutcome: "apparently_opened",
                initiatedAt: "2026-12-24T03:00:00.000Z"
            });
        expect(lateOpen.body.event.launch_outcome).toBe("returned_to_browser");

        // Reflection response_choice is not overwritten by a later conflicting retry
        await request(app)
            .post("/api/telemetry/reflections")
            .set("Authorization", alice.bearer)
            .send({
                reflectionId: "ref-order-1",
                shapingWeek: 2,
                targetFeed: "YOUTUBE_SHORTS",
                continuousDurationMs: 900000,
                requireTaskPivot: false,
                responseChoice: "task_pivot",
                triggeredAt: "2026-12-24T03:00:00.000Z",
                respondedAt: "2026-12-24T03:00:05.000Z"
            });
        const lateRef = await request(app)
            .post("/api/telemetry/reflections")
            .set("Authorization", alice.bearer)
            .send({
                reflectionId: "ref-order-1",
                shapingWeek: 2,
                targetFeed: "YOUTUBE_SHORTS",
                continuousDurationMs: 900000,
                requireTaskPivot: false,
                responseChoice: "intentional_browsing",
                triggeredAt: "2026-12-24T03:00:00.000Z",
                respondedAt: "2026-12-24T03:00:10.000Z"
            });
        expect(lateRef.body.event.response_choice).toBe("task_pivot");
    });

    it("keeps T1/T2/T3 attribution accurate and deduplicates concurrent post-task events atomically", async () => {
        const alice = await registerAndOnboard("t123@sunway.edu.my");
        const [task] = await insertMicroTasks(db, alice.userId, [
            {
                target_domain: "JavaScript",
                skill_tier: "Week_1_Recall_beginner",
                task_type: "multiple_choice",
                prompt_text: "Which keyword declares a constant?",
                options: ["var", "let", "const", "static"],
                expected_answer: "const",
                est_duration_sec: 15,
                explanation: "const creates a read-only binding."
            }
        ]);

        // Complete via extension -> creates micro_task completion + single ext_completed:<taskId> event atomically
        const evalRes = await request(app)
            .post(`/api/tasks/${task.task_id}/evaluate`)
            .set("Authorization", alice.bearer)
            .send({
                submittedAnswer: "const",
                source: "extension",
                targetUrl: "YOUTUBE_SHORTS",
                responseLatencyMs: 2200
            });
        expect(evalRes.status).toBe(200);
        expect(evalRes.body.isCorrect).toBe(true);

        // Retry of the same extension completion event does NOT duplicate
        const dupCompletion = await request(app)
            .post("/api/telemetry/events")
            .set("Authorization", alice.bearer)
            .send({
                clientEventId: `ext_completed:${task.task_id}`,
                taskId: task.task_id,
                targetUrl: "YOUTUBE_SHORTS",
                interactionStatus: "completed",
                responseLatencyMs: 2200
            });
        expect(dupCompletion.status).toBe(200);
        expect(dupCompletion.body.duplicate).toBe(true);

        // Concurrent post-task calls update the single completed interception event without duplicating
        await Promise.all([
            request(app)
                .post(`/api/tasks/${task.task_id}/post-task`)
                .set("Authorization", alice.bearer)
                .send({ action: "open_vscode" }),
            request(app)
                .post(`/api/tasks/${task.task_id}/post-task`)
                .set("Authorization", alice.bearer)
                .send({ action: "open_vscode" })
        ]);

        const eventCount = await db.query(
            `SELECT COUNT(*)::int AS cnt FROM interception_events WHERE user_id = $1`,
            [alice.userId]
        );
        expect(eventCount.rows[0].cnt).toBe(1);

        // Submit distinct T1, T2, T3 segments separated by >10m gaps -> 3 distinct sessions, exact totals
        await request(app)
            .post("/api/telemetry/sessions")
            .set("Authorization", alice.bearer)
            .send({
                clientSessionId: "seg-t1",
                startTimestamp: "2026-12-24T01:00:00.000Z",
                endTimestamp: "2026-12-24T01:04:00.000Z",
                t1DistractionMin: 4,
                t2EducationalMin: 0,
                t3WorkspaceMin: 0,
                wlrFlag: false
            });
        await request(app)
            .post("/api/telemetry/sessions")
            .set("Authorization", alice.bearer)
            .send({
                clientSessionId: "seg-t2",
                startTimestamp: "2026-12-24T01:20:00.000Z",
                endTimestamp: "2026-12-24T01:22:00.000Z",
                t1DistractionMin: 0,
                t2EducationalMin: 2,
                t3WorkspaceMin: 0,
                wlrFlag: false
            });
        await request(app)
            .post("/api/telemetry/sessions")
            .set("Authorization", alice.bearer)
            .send({
                clientSessionId: "seg-t3",
                startTimestamp: "2026-12-24T01:40:00.000Z",
                endTimestamp: "2026-12-24T01:44:00.000Z",
                t1DistractionMin: 0,
                t2EducationalMin: 0,
                t3WorkspaceMin: 4,
                wlrFlag: true
            });

        const analytics = await request(app)
            .get("/api/telemetry/analytics")
            .set("Authorization", alice.bearer);
        expect(analytics.status).toBe(200);
        expect(analytics.body.engagement.t1DistractionMin).toBe(4);
        expect(analytics.body.engagement.t2EducationalMin).toBe(2);
        expect(analytics.body.engagement.t3WorkspaceMin).toBe(4);
        expect(analytics.body.engagement.sessionCount).toBe(3);
        // FSI = (2 + 2.5*4) / (4 + 2 + 2.5*4) * 100 = 12 / 16 * 100 = 75
        expect(analytics.body.focusStaminaIndex).toBe(75);
    });
});
