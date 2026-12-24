// HIGH-11: Workspace Launch Rate = completed interventions followed by a post-task VS Code handoff.
import crypto from "node:crypto";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { insertMicroTasks } from "../src/queries/task.queries.js";
import { createTestDatabase } from "./helpers/test-db.js";

describe("Workspace Launch Rate", () => {
    let db;
    let app;
    let auth;
    let userId;

    beforeEach(async () => {
        db = await createTestDatabase();
        await db.migrate();
        app = createApp({
            db,
            env: {
                NODE_ENV: "test",
                CORS_ORIGINS: ["http://localhost:5173"],
                TOKEN_ENCRYPTION_KEY: crypto.randomBytes(32).toString("hex")
            }
        });
        const res = await request(app)
            .post("/api/users/register")
            .send({ email: "wlr@example.com", password: "password-123" });
        userId = res.body.user.userId;
        auth = { Authorization: `Bearer ${res.body.authToken}` };
    });

    afterEach(async () => {
        await db.close();
    });

    const post = (url, body) => request(app).post(url).set(auth).send(body);
    const analytics = async () => (await request(app).get("/api/telemetry/analytics").set(auth)).body;

    async function newTask(label) {
        const [row] = await insertMicroTasks(db, userId, [{
            target_domain: "JavaScript", skill_tier: "Week_1", task_type: "concept_recall",
            prompt_text: label, prompt: label, expected_answer: "a", est_duration_sec: 15
        }]);
        return row.task_id;
    }
    // The same calls the extension makes.
    async function completed(label) {
        const taskId = await newTask(label);
        expect((await post(`/api/tasks/${taskId}/evaluate`, { submittedAnswer: "a", source: "extension" })).status).toBe(200);
        return taskId;
    }
    const choose = (taskId, action) => post(`/api/tasks/${taskId}/post-task`, { action });
    const launch = (taskId, launchOutcome, launchId = crypto.randomUUID()) =>
        post("/api/telemetry/workspace-launches", {
            launchId, taskId, shapingWeek: 1, workspaceUri: "vscode://",
            launchSource: "post_task_overlay", launchOutcome
        });
    const ignored = (status, id) =>
        post("/api/telemetry/events", { clientEventId: id, targetUrl: "YOUTUBE_SHORTS", interactionStatus: status });
    const coding = () => {
        const now = Date.now();
        return post("/api/telemetry/sessions", {
            clientSessionId: "t3", startTimestamp: new Date(now - 600_000).toISOString(),
            endTimestamp: new Date(now).toISOString(), t3WorkspaceMin: 10, wlrFlag: true
        });
    };

    it("ignores VS Code opened independently, while still counting its time", async () => {
        await coding();
        let body = await analytics();
        expect(body.workspaceLaunchRate).toBeNull();
        expect(body.engagement.t3WorkspaceMin).toBe(10);
        expect(body.overall.practiceTimeMin).toBe(10);
        expect(body.overall.focusStaminaIndex).toBe(100);

        await completed("no handoff");
        body = await analytics();
        expect(body.workspaceLaunchRate).toBe(0);
        expect(body.overall).toMatchObject({ workspaceLaunches: 0, workspaceLaunchEligible: 1 });
        expect(body.engagement.t3WorkspaceMin).toBe(10);
    });

    it("counts the post-task action, whatever was observed afterwards, once per intervention", async () => {
        // Weeks 1-3 button, VS Code already running so the page never saw the outcome.
        const running = await completed("already running");
        await choose(running, "open_vscode");
        await launch(running, "outcome_unknown");
        // Week 4 handoff, clicked twice.
        const week4 = await completed("week four");
        await choose(week4, "workspace_handoff");
        await choose(week4, "workspace_handoff");
        await launch(week4, "apparently_opened", "l1");
        await launch(week4, "apparently_opened", "l1");
        await launch(week4, "returned_to_browser", "l2");
        // Opened VS Code, then pressed Continue Browsing, which replaces the stored action.
        const both = await completed("then continued");
        await choose(both, "open_vscode");
        await launch(both, "apparently_opened");
        await choose(both, "continue_browsing");
        // Chose to keep browsing.
        await choose(await completed("kept browsing"), "continue_browsing");

        const body = await analytics();
        expect(body.overall).toMatchObject({ workspaceLaunches: 3, workspaceLaunchEligible: 4 });
        expect(body.workspaceLaunchRate).toBe(75);
        expect(body.period).toMatchObject({ workspaceLaunches: 3, workspaceLaunchEligible: 4, workspaceLaunchRate: 75 });
        expect(body.behaviouralTrend.at(-1)).toMatchObject({ workspaceLaunches: 3, workspaceLaunchEligible: 4 });
    });

    it("does not count a launch that could not be started, unless a later try got through", async () => {
        const broken = await completed("bad address");
        await choose(broken, "open_vscode");
        await launch(broken, "failed");
        const retried = await completed("second try");
        await choose(retried, "open_vscode");
        await launch(retried, "failed");
        await launch(retried, "apparently_opened");
        expect((await analytics()).overall).toMatchObject({ workspaceLaunches: 1, workspaceLaunchEligible: 2 });
    });

    it("leaves dismissed, skipped, bypassed, blocked and dashboard-only work out of both sides", async () => {
        for (const [i, status] of ["dismissed", "skipped", "bypassed", "hard_blocked", "pending"].entries()) {
            expect((await ignored(status, `e${i}`)).status).toBe(201);
        }
        const practice = await newTask("dashboard practice");
        await post(`/api/tasks/${practice}/evaluate`, { submittedAnswer: "a", source: "dashboard" });
        await launch(practice, "apparently_opened");
        expect((await analytics()).workspaceLaunchRate).toBeNull();

        const taskId = await completed("real");
        await launch(taskId, "apparently_opened"); // the launch record alone is enough
        expect((await analytics()).overall).toMatchObject({ workspaceLaunches: 1, workspaceLaunchEligible: 1 });
    });
});
