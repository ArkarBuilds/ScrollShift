import crypto from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import {
    buildMicroTaskPrompt,
    createGeminiService,
    validateGeminiTaskResponse
} from "../src/services/gemini.service.js";
import { createTaskGenerationService } from "../src/services/task-generation.service.js";
import { createTestDatabase } from "./helpers/test-db.js";

function makeGeminiHttpResponse(tasksPayload, status = 200) {
    const body =
        status >= 200 && status < 300
            ? {
                  candidates: [
                      {
                          content: {
                              parts: [
                                  {
                                      text:
                                          typeof tasksPayload === "string"
                                              ? tasksPayload
                                              : JSON.stringify(tasksPayload)
                                  }
                              ]
                          }
                      }
                  ]
              }
            : { error: { message: typeof tasksPayload === "string" ? tasksPayload : "API Error" } };

    return {
        ok: status >= 200 && status < 300,
        status,
        async json() {
            return body;
        }
    };
}

describe("Gemini service — prompt building, schema validation, retries, timeouts, and progression", () => {
    const noopSleep = async () => {};

    it("includes all 7 user context fields and week-dependent progression in generated prompt", () => {
        const week1Prompt = buildMicroTaskPrompt({
            targetDomain: "Python Programming",
            skillLevel: "beginner",
            learningObjective: "Understand list comprehensions",
            availableMinutes: 45,
            shapingWeek: 1,
            taskType: "multiple_choice",
            durationSec: 15,
            count: 1
        });
        expect(week1Prompt).toContain("Python Programming");
        expect(week1Prompt).toContain("beginner");
        expect(week1Prompt).toContain("Understand list comprehensions");
        expect(week1Prompt).toContain("45 minutes");
        expect(week1Prompt).toContain("Week 1");
        expect(week1Prompt).toContain("multiple_choice");
        expect(week1Prompt).toContain("15 seconds");

        const week4Prompt = buildMicroTaskPrompt({
            targetDomain: "Go Programming",
            skillLevel: "advanced",
            learningObjective: "Fix race conditions in goroutines",
            availableMinutes: 60,
            shapingWeek: 4,
            taskType: "bug_fix",
            durationSec: 60,
            count: 1
        });
        expect(week4Prompt).toContain("Week 4");
        expect(week4Prompt).toContain("reflection_prompt");
        expect(week4Prompt).toContain("VS Code");
    });

    it("generates validated structured JSON tasks across domains, skill levels, and weeks", async () => {
        const fetchMock = vi.fn().mockResolvedValueOnce(
            makeGeminiHttpResponse({
                tasks: [
                    {
                        task_type: "bug_fix",
                        difficulty: "hard",
                        estimated_duration_sec: 60,
                        prompt: "Find the concurrency bug in this Go goroutine loop.",
                        code_snippet: "for _, v := range items { go func() { fmt.Println(v) }() }",
                        options: null,
                        expected_answer: "Pass v as a parameter or shadow v inside the loop.",
                        explanation: "Capturing the loop variable directly can cause all goroutines to observe the last value.",
                        reflection_prompt: "Ready to open VS Code and write a quick concurrency test?",
                        target_workspace_uri: "vscode://"
                    }
                ]
            })
        );

        const gemini = createGeminiService({
            env: {
                GEMINI_API_KEY: "test-gemini-key",
                GEMINI_MODEL: "gemini-3.5-flash-lite",
                GEMINI_TIMEOUT_MS: 5000,
                GEMINI_MAX_RETRIES: 1
            },
            fetchImpl: fetchMock,
            sleepFn: noopSleep
        });

        const tasks = await gemini.generateMicroTasks({
            targetDomain: "Go Programming",
            skillLevel: "advanced",
            learningObjective: "Avoid goroutine bugs",
            availableMinutes: 30,
            shapingWeek: 4,
            taskType: "bug_fix",
            durationSec: 60,
            count: 1
        });

        expect(tasks).toHaveLength(1);
        expect(tasks[0].target_domain).toBe("Go Programming");
        expect(tasks[0].skill_tier).toBe("Week_4_Synthesis_advanced");
        expect(tasks[0].shaping_week).toBe(4);
        expect(tasks[0].reflection_prompt).toContain("VS Code");
        // Verify API key sent in header, not URL query string
        expect(fetchMock.mock.calls[0][0]).not.toContain("test-gemini-key");
        expect(fetchMock.mock.calls[0][1].headers["x-goog-api-key"]).toBe("test-gemini-key");
    });

    it("rejects malformed JSON, out-of-range duration, invalid MCQ options, and missing Week 3/4 reflection", () => {
        const ctxW1 = { targetDomain: "JS", skillLevel: "beginner", learningObjective: "Basics", shapingWeek: 1 };
        const ctxW3 = { targetDomain: "JS", skillLevel: "intermediate", learningObjective: "Async", shapingWeek: 3 };

        expect(() => validateGeminiTaskResponse("{ invalid json", ctxW1)).toThrow(/malformed JSON/i);

        // Duration < 15s rejected
        expect(() =>
            validateGeminiTaskResponse(
                JSON.stringify({
                    tasks: [
                        {
                            task_type: "concept_recall",
                            difficulty: "easy",
                            estimated_duration_sec: 5,
                            prompt: "What does const do in JS?",
                            expected_answer: "Declares a constant binding",
                            explanation: "const prevents reassignment."
                        }
                    ]
                }),
                ctxW1
            )
        ).toThrow(/schema validation/i);

        // Multiple-choice answer not in options rejected
        expect(() =>
            validateGeminiTaskResponse(
                JSON.stringify({
                    tasks: [
                        {
                            task_type: "multiple_choice",
                            difficulty: "easy",
                            estimated_duration_sec: 15,
                            prompt: "What is typeof [] in JS?",
                            options: ["array", "object"],
                            expected_answer: "list",
                            explanation: "Arrays are objects in JavaScript."
                        }
                    ]
                }),
                ctxW1
            )
        ).toThrow(/expected_answer not in options/i);

        // Week 3 missing reflection_prompt rejected
        expect(() =>
            validateGeminiTaskResponse(
                JSON.stringify({
                    tasks: [
                        {
                            task_type: "fill_in_blank",
                            difficulty: "medium",
                            estimated_duration_sec: 45,
                            prompt: "Complete the async keyword in this function.",
                            code_snippet: "____ function load() { await fetch('/api'); }",
                            options: null,
                            expected_answer: "async",
                            explanation: "await requires an async function.",
                            reflection_prompt: null
                        }
                    ]
                }),
                ctxW3
            )
        ).toThrow(/reflection_prompt/i);
    });

    it("retries transient 503 errors, handles timeouts, and rejects missing or invalid API keys", async () => {
        // Missing key -> 503 GEMINI_NOT_CONFIGURED
        const unconfigured = createGeminiService({ env: {} });
        await expect(
            unconfigured.generateMicroTasks({
                targetDomain: "JS",
                skillLevel: "beginner",
                learningObjective: "Basics",
                shapingWeek: 1,
                taskType: "concept_recall",
                durationSec: 15
            })
        ).rejects.toMatchObject({ statusCode: 503, code: "GEMINI_NOT_CONFIGURED" });

        // Transient 503 then 200 succeeds after 1 retry
        const retryFetch = vi
            .fn()
            .mockResolvedValueOnce(makeGeminiHttpResponse("Temporarily unavailable", 503))
            .mockResolvedValueOnce(
                makeGeminiHttpResponse({
                    tasks: [
                        {
                            task_type: "concept_recall",
                            difficulty: "easy",
                            estimated_duration_sec: 15,
                            prompt: "Which array method creates a new transformed array?",
                            options: null,
                            expected_answer: "map",
                            explanation: "Array.prototype.map returns a new array of the same length."
                        }
                    ]
                })
            );

        const retryGemini = createGeminiService({
            env: { GEMINI_API_KEY: "k", GEMINI_MAX_RETRIES: 2, GEMINI_TIMEOUT_MS: 2000 },
            fetchImpl: retryFetch,
            sleepFn: noopSleep
        });

        const recovered = await retryGemini.generateMicroTasks({
            targetDomain: "JavaScript",
            skillLevel: "beginner",
            learningObjective: "Array methods",
            shapingWeek: 1,
            taskType: "concept_recall",
            durationSec: 15
        });
        expect(recovered).toHaveLength(1);
        expect(retryFetch).toHaveBeenCalledTimes(2);

        // Timeout (AbortError) -> 504 GEMINI_TIMEOUT
        const abortErr = new Error("Aborted");
        abortErr.name = "AbortError";
        const timeoutFetch = vi.fn().mockRejectedValue(abortErr);
        const timeoutGemini = createGeminiService({
            env: { GEMINI_API_KEY: "k", GEMINI_MAX_RETRIES: 1, GEMINI_TIMEOUT_MS: 100 },
            fetchImpl: timeoutFetch,
            sleepFn: noopSleep
        });
        await expect(
            timeoutGemini.generateMicroTasks({
                targetDomain: "JavaScript",
                skillLevel: "beginner",
                learningObjective: "Array methods",
                shapingWeek: 1,
                taskType: "concept_recall",
                durationSec: 15
            })
        ).rejects.toMatchObject({ statusCode: 504, code: "GEMINI_TIMEOUT" });
        expect(timeoutFetch).toHaveBeenCalledTimes(2);

        // 403 auth error fails immediately without retry
        const authFetch = vi.fn().mockResolvedValue(makeGeminiHttpResponse("API key invalid", 403));
        const authGemini = createGeminiService({
            env: { GEMINI_API_KEY: "bad", GEMINI_MAX_RETRIES: 2 },
            fetchImpl: authFetch,
            sleepFn: noopSleep
        });
        await expect(
            authGemini.generateMicroTasks({
                targetDomain: "JavaScript",
                skillLevel: "beginner",
                learningObjective: "Array methods",
                shapingWeek: 1,
                taskType: "concept_recall",
                durationSec: 15
            })
        ).rejects.toMatchObject({ statusCode: 502, code: "GEMINI_AUTH_ERROR" });
        expect(authFetch).toHaveBeenCalledTimes(1);
    });
});

describe("WP2 E + F Backend APIs — Onboarding, Task Management, Isolation, Sync, Auth Disconnect, Analytics", () => {
    let db;

    beforeAll(async () => {
        db = await createTestDatabase();
        await db.migrate();
    });

    afterAll(async () => {
        await db.close();
    });

    it("supports onboarding, returning-user profile, Gemini task generation, deduplication, user isolation, sync, and analytics", async () => {
        let genCall = 0;
        const mockGeminiService = {
            isConfigured: () => true,
            getModel: () => "gemini-3.5-flash-lite",
            generateMicroTasks: vi.fn(async (ctx) => {
                genCall += 1;
                if (genCall === 1) {
                    return [
                        {
                            task_type: "multiple_choice",
                            difficulty: "easy",
                            estimated_duration_sec: 15,
                            prompt: "What does `Array.isArray([])` return?",
                            code_snippet: "console.log(Array.isArray([]));",
                            options: ["true", "false", "null", "undefined"],
                            expected_answer: "true",
                            explanation: "Array.isArray checks whether a value is an array.",
                            reflection_prompt: null,
                            target_workspace_uri: "vscode://",
                            target_domain: ctx.targetDomain,
                            skill_tier: "Week_1_Recall_beginner",
                            learning_objective: ctx.learningObjective,
                            shaping_week: ctx.shapingWeek,
                            source: "gemini"
                        },
                        {
                            task_type: "multiple_choice",
                            difficulty: "easy",
                            estimated_duration_sec: 15,
                            prompt: "Which method removes the last element from an array?",
                            code_snippet: "const arr = [1, 2, 3];",
                            options: ["pop()", "shift()", "push()", "slice()"],
                            expected_answer: "pop()",
                            explanation: "pop() removes and returns the last element.",
                            reflection_prompt: null,
                            target_workspace_uri: "vscode://",
                            target_domain: ctx.targetDomain,
                            skill_tier: "Week_1_Recall_beginner",
                            learning_objective: ctx.learningObjective,
                            shaping_week: ctx.shapingWeek,
                            source: "gemini"
                        }
                    ];
                }
                // Second call returns 1 duplicate prompt + 1 new unique prompt
                return [
                    {
                        task_type: "multiple_choice",
                        difficulty: "easy",
                        estimated_duration_sec: 15,
                        prompt: "What does `Array.isArray([])` return?", // duplicate!
                        code_snippet: null,
                        options: ["true", "false"],
                        expected_answer: "true",
                        explanation: "Duplicate test.",
                        reflection_prompt: null,
                        target_workspace_uri: "vscode://",
                        target_domain: ctx.targetDomain,
                        skill_tier: "Week_1_Recall_beginner",
                        learning_objective: ctx.learningObjective,
                        shaping_week: ctx.shapingWeek,
                        source: "gemini"
                    },
                    {
                        task_type: "output_prediction",
                        difficulty: "easy",
                        estimated_duration_sec: 30,
                        prompt: "Predict the output of `[1, 2].map(x => x * 2).join(',')`.",
                        code_snippet: "console.log([1, 2].map(x => x * 2).join(','));",
                        options: null,
                        expected_answer: "2,4",
                        explanation: "map doubles each element and join concatenates them.",
                        reflection_prompt: null,
                        target_workspace_uri: "vscode://",
                        target_domain: ctx.targetDomain,
                        skill_tier: "Week_2_Analysis_intermediate",
                        learning_objective: ctx.learningObjective,
                        shaping_week: ctx.shapingWeek,
                        source: "gemini"
                    }
                ];
            })
        };

        const taskGenerationService = createTaskGenerationService({
            geminiService: mockGeminiService,
            maxAvailableBuffer: 4,
            autoReplenish: false
        });

        const app = createApp({
            db,
            env: {
                NODE_ENV: "test",
                CORS_ORIGINS: ["http://localhost:5173"],
                TOKEN_ENCRYPTION_KEY: crypto.randomBytes(32).toString("hex")
            },
            services: { geminiService: mockGeminiService, taskGenerationService }
        });
        const bearerFor = (uid) =>
            `Bearer ${app.locals.authTokenService.issueAccessToken({ userId: uid, scope: "dashboard" }).token}`;

        // 1. Onboard User A
        const onboardA = await request(app).post("/api/users/onboard").send({
            email: "alice@sunway.edu.my",
            password: "AlicePassword123!",
            displayName: "Alice",
            targetDomain: "JavaScript",
            skillLevel: "beginner",
            learningObjective: "Master JavaScript array methods",
            preferredTaskTypes: ["multiple_choice", "output_prediction"],
            preferredTaskDurationSec: 20,
            currentShapingWeek: 1
        });
        expect(onboardA.status).toBe(201);
        const userAId = onboardA.body.user.userId;
        expect(onboardA.body.user.onboardingCompleted).toBe(true);

        // Email-only lookup endpoint is removed; returning-user login requires verified password
        const removedLookup = await request(app)
            .get("/api/users/lookup")
            .query({ email: "alice@sunway.edu.my" });
        expect(removedLookup.status).toBe(404);

        const loginA = await request(app)
            .post("/api/users/login")
            .send({ email: "alice@sunway.edu.my", password: "AlicePassword123!" });
        expect(loginA.status).toBe(200);
        expect(loginA.body.user.userId).toBe(userAId);

        // Duplicate signup with an existing email is blocked with 409 Conflict
        const duplicateOnboard = await request(app).post("/api/users/onboard").send({
            password: "Password123!",
            email: "ALICE@sunway.edu.my",
            displayName: "Imposter",
            targetDomain: "Go Programming",
            skillLevel: "advanced",
            learningObjective: "Overwrite existing user"
        });
        expect(duplicateOnboard.status).toBe(409);
        expect(duplicateOnboard.body.error.code).toBe("EMAIL_ALREADY_EXISTS");
        expect(duplicateOnboard.body.error.message).toMatch(/already associated with an account/i);

        // Onboard User B (for isolation tests)
        const onboardB = await request(app).post("/api/users/onboard").send({
            password: "Password123!",
            email: "bob@sunway.edu.my",
            targetDomain: "Python Programming",
            skillLevel: "intermediate",
            learningObjective: "Generators and decorators"
        });
        const userBId = onboardB.body.user.userId;

        // 2. Empty behavioural analytics state before any usage
        const emptyAnalytics = await request(app).get("/api/telemetry/analytics").set("Authorization", bearerFor(userAId));
        expect(emptyAnalytics.status).toBe(200);
        expect(emptyAnalytics.body.hasData).toBe(false);
        expect(emptyAnalytics.body.focusStaminaIndex).toBeNull();

        // 3. Generate tasks for User A
        const gen1 = await request(app)
            .post("/api/tasks/generate")
            .set("Authorization", bearerFor(userAId))
            .send({ count: 2, force: true });
        expect(gen1.status).toBe(200);
        expect(gen1.body.generatedCount).toBe(2);
        expect(gen1.body.skippedDuplicates).toBe(0);
        const firstTaskId = gen1.body.tasks[0].task_id;

        // 4. Update learning goals (Week 2, intermediate) without repeating onboarding
        const updatedProfile = await request(app)
            .put("/api/users/me")
            .set("Authorization", bearerFor(userAId))
            .send({ skillLevel: "intermediate", currentShapingWeek: 2 });
        expect(updatedProfile.status).toBe(200);
        expect(updatedProfile.body.user.currentShapingWeek).toBe(2);

        // 5. Generate again -> skips duplicate prompt and saves only the unique new task
        const gen2 = await request(app)
            .post("/api/tasks/generate")
            .set("Authorization", bearerFor(userAId))
            .send({ count: 2, force: true });
        expect(gen2.status).toBe(200);
        expect(gen2.body.generatedCount).toBe(1);
        expect(gen2.body.skippedDuplicates).toBe(1);

        // 6. User isolation: User B sees 0 tasks and cannot modify User A's task
        const bobAvailable = await request(app).get("/api/tasks/available").set("Authorization", bearerFor(userBId));
        expect(bobAvailable.body.count).toBe(0);

        const bobPatchAlice = await request(app)
            .patch(`/api/tasks/${firstTaskId}/status`)
            .set("Authorization", bearerFor(userBId))
            .send({ status: "completed" });
        expect(bobPatchAlice.status).toBe(404);

        // 7. Extension sync returns extension-ready payloads and marks synced_at
        const syncRes = await request(app)
            .post("/api/tasks/sync")
            .set("Authorization", bearerFor(userAId))
            .send({ limit: 10 });
        expect(syncRes.status).toBe(200);
        // Only the Week 2 task is served; the two Week 1 tasks stay stored but are no longer offered.
        expect(syncRes.body.syncedCount).toBe(1);
        expect(syncRes.body.tasks[0].task_id).toBe(gen2.body.tasks[0].task_id);
        const stored = await db.query(`SELECT COUNT(*)::int AS count FROM micro_tasks WHERE user_id = $1`, [userAId]);
        expect(stored.rows[0].count).toBe(3);
        expect(gen1.body.tasks[0]).toMatchObject({
            task_id: firstTaskId,
            target_domain: "JavaScript",
            prompt: "What does `Array.isArray([])` return?",
            estimated_duration_sec: 15
        });

        // 8. Complete task + record telemetry event & session -> analytics populated accurately
        const completeRes = await request(app)
            .patch(`/api/tasks/${firstTaskId}/status`)
            .set("Authorization", bearerFor(userAId))
            .send({ status: "completed" });
        expect(completeRes.status).toBe(200);
        expect(completeRes.body.task.status).toBe("completed");

        // Subsequent extension sync excludes the completed task and includes it in resolvedTasks
        const syncAfterComplete = await request(app)
            .post("/api/tasks/sync")
            .set("Authorization", bearerFor(userAId))
            .send({ limit: 10 });
        expect(syncAfterComplete.status).toBe(200);
        expect(syncAfterComplete.body.tasks.some((t) => t.task_id === firstTaskId)).toBe(false);
        expect(syncAfterComplete.body.resolvedTasks).toContainEqual({
            task_id: firstTaskId,
            status: "completed"
        });

        await request(app).post("/api/telemetry/events").set("Authorization", bearerFor(userAId)).send({
            taskId: firstTaskId,
            targetUrl: "YOUTUBE_SHORTS",
            interactionStatus: "completed",
            responseLatencyMs: 3200
        });

        await request(app).post("/api/telemetry/sessions").set("Authorization", bearerFor(userAId)).send({
            startTimestamp: "2026-12-22T10:00:00Z",
            endTimestamp: "2026-12-22T10:30:00Z",
            t1DistractionMin: 10,
            t2EducationalMin: 10,
            t3WorkspaceMin: 10,
            wlrFlag: true
        });

        const statusRes = await request(app).get("/api/tasks/status").set("Authorization", bearerFor(userAId));
        expect(statusRes.status).toBe(200);
        expect(statusRes.body.generationActive).toBe(true);
        expect(statusRes.body.counts.completed).toBe(1);
        // Only the Week 2 task counts as open inventory.
        expect(statusRes.body.counts.available).toBe(1);

        const analytics = await request(app).get("/api/telemetry/analytics").set("Authorization", bearerFor(userAId));
        expect(analytics.status).toBe(200);
        expect(analytics.body.hasData).toBe(true);
        // FSI = ((10 + 2.5*10) / (10 + 10 + 2.5*10)) * 100 = 77.8
        expect(analytics.body.focusStaminaIndex).toBe(77.8);
        expect(analytics.body.taskCompletionRate).toBe(100);
        expect(analytics.body.workspaceLaunchRate).toBe(0); // completed, but no VS Code handoff

        // 9. Disconnect Google endpoint clears credentials, calendar_blocks, and saved selection
        await db.query(
            `INSERT INTO calendar_blocks (user_id, start_time, end_time, slot_type, buffer_applied)
             VALUES ($1, '2026-12-23T02:00:00Z', '2026-12-23T03:00:00Z', 'Unallocated', TRUE)`,
            [userAId]
        );
        await db.query(
            `UPDATE users SET selected_calendar_ids = '["primary","classes"]'::jsonb WHERE user_id = $1`,
            [userAId]
        );

        const disconnectRes = await request(app).delete("/api/auth/google").set("Authorization", bearerFor(userAId));
        expect(disconnectRes.status).toBe(200);
        expect(disconnectRes.body.status).toBe("disconnected");
        expect(disconnectRes.body.clearedBlocks).toBe(1);

        const scheduleAfterDisconnect = await request(app).get("/api/schedule").set("Authorization", bearerFor(userAId));
        expect(scheduleAfterDisconnect.status).toBe(200);
        expect(scheduleAfterDisconnect.body.count).toBe(0);
        expect(scheduleAfterDisconnect.body.blocks).toEqual([]);

        const profileAfterDisconnect = await request(app).get("/api/users/me").set("Authorization", bearerFor(userAId));
        expect(profileAfterDisconnect.body.user.selectedCalendarIds).toBeNull();
    });
});

describe("Centralized Automatic Gemini Task Replenishment", () => {
    let db;

    beforeEach(async () => {
        db = await createTestDatabase();
        await db.migrate();
    });

    afterEach(async () => {
        await db.close();
    });

    it("replenishes on onboarding, completion, dismissal, extension sync, schedule sync, and profile updates with concurrency locking, cooldown recovery, and history preservation", async () => {
        let currentNowMs = Date.parse("2026-12-23T08:00:00.000Z");
        let seq = 0;
        let shouldFailGemini = false;
        let artificialDelayMs = 0;
        const geminiRequests = [];

        const mockGeminiService = {
            isConfigured: () => true,
            getModel: () => "gemini-3.5-flash-lite",
            generateMicroTasks: vi.fn(async (ctx) => {
                geminiRequests.push({
                    targetDomain: ctx.targetDomain,
                    skillLevel: ctx.skillLevel,
                    learningObjective: ctx.learningObjective,
                    count: ctx.count
                });

                if (artificialDelayMs > 0) {
                    await new Promise((r) => setTimeout(r, artificialDelayMs));
                }

                if (shouldFailGemini) {
                    throw new Error("Transient Gemini outage");
                }

                const items = [];
                for (let i = 0; i < ctx.count; i += 1) {
                    seq += 1;
                    items.push({
                        task_type: "concept_recall",
                        difficulty: "easy",
                        estimated_duration_sec: 15,
                        prompt: `[${ctx.targetDomain}/${ctx.skillLevel}] Exercise #${seq}: explain concept ${seq}`,
                        code_snippet: null,
                        options: null,
                        expected_answer: `answer_${seq}`,
                        explanation: `Explanation for exercise ${seq}.`,
                        reflection_prompt: null,
                        target_workspace_uri: "vscode://",
                        target_domain: ctx.targetDomain,
                        skill_tier: `Week_${ctx.shapingWeek}_Recall_${ctx.skillLevel}`,
                        learning_objective: ctx.learningObjective,
                        shaping_week: ctx.shapingWeek,
                        source: "gemini"
                    });
                }
                return items;
            })
        };

        const taskGenerationService = createTaskGenerationService({
            geminiService: mockGeminiService,
            targetBufferSize: 3,
            maxAvailableBuffer: 6,
            failureCooldownMs: 60_000,
            nowFn: () => new Date(currentNowMs)
        });

        const fakeCalendarService = {
            fetchCalendarList: vi.fn(async () => []),
            fetchSevenDayFreeBusy: vi.fn(async () => ({
                timezone: "Asia/Kuala_Lumpur",
                rangeStart: "2026-12-23T00:00:00.000Z",
                rangeEnd: "2026-12-30T00:00:00.000Z",
                calendarIds: ["primary"],
                busyIntervals: [],
                warnings: []
            }))
        };

        const app = createApp({
            db,
            env: {
                NODE_ENV: "test",
                CORS_ORIGINS: ["http://localhost:5173"],
                TOKEN_ENCRYPTION_KEY: crypto.randomBytes(32).toString("hex")
            },
            nowFn: () => currentNowMs,
            services: {
                geminiService: mockGeminiService,
                taskGenerationService,
                calendarService: fakeCalendarService
            }
        });

        // 1. Onboarding trigger: returns 201 immediately and asynchronously fills target buffer (3 tasks)
        const onboardRes = await request(app).post("/api/users/onboard").send({
            password: "Password123!",
            email: "auto@sunway.edu.my",
            displayName: "Auto Student",
            targetDomain: "JavaScript",
            skillLevel: "beginner",
            learningObjective: "Master closures and promises"
        });
        expect(onboardRes.status).toBe(201);
        const userId = onboardRes.body.user.userId;

        await taskGenerationService.waitForInFlightReplenishment(userId);
        expect(geminiRequests).toHaveLength(1);
        expect(geminiRequests[0]).toMatchObject({
            targetDomain: "JavaScript",
            skillLevel: "beginner",
            count: 3
        });

        let avail = await request(app).get("/api/tasks/available").set("Authorization", `Bearer ${app.locals.authTokenService.issueAccessToken({ userId, scope: "dashboard" }).token}`);
        expect(avail.body.count).toBe(3);

        // 2. Inventory already sufficient: replenishment skips calling Gemini
        const sufficient = await taskGenerationService.replenishTasksForUser(db, {
            userId,
            trigger: "manual_check"
        });
        expect(sufficient.status).toBe("sufficient_inventory");
        expect(geminiRequests).toHaveLength(1);

        // 3. Completion trigger: completing 1 task drops available to 2 -> generates ONLY 1 missing task
        const firstTaskId = avail.body.tasks[0].task_id;
        const completeRes = await request(app)
            .patch(`/api/tasks/${firstTaskId}/status`)
            .set("Authorization", `Bearer ${app.locals.authTokenService.issueAccessToken({ userId, scope: "dashboard" }).token}`)
            .send({ status: "completed" });
        expect(completeRes.status).toBe(200);

        await taskGenerationService.waitForInFlightReplenishment(userId);
        expect(geminiRequests).toHaveLength(2);
        expect(geminiRequests[1].count).toBe(1);

        avail = await request(app).get("/api/tasks/available").set("Authorization", `Bearer ${app.locals.authTokenService.issueAccessToken({ userId, scope: "dashboard" }).token}`);
        expect(avail.body.count).toBe(3);
        expect(avail.body.tasks.some((t) => t.task_id === firstTaskId)).toBe(false);

        // 4. Dismissal trigger: dismissing 1 task generates ONLY 1 missing task
        const secondTaskId = avail.body.tasks[0].task_id;
        const dismissRes = await request(app)
            .patch(`/api/tasks/${secondTaskId}/status`)
            .set("Authorization", `Bearer ${app.locals.authTokenService.issueAccessToken({ userId, scope: "dashboard" }).token}`)
            .send({ status: "dismissed" });
        expect(dismissRes.status).toBe(200);

        await taskGenerationService.waitForInFlightReplenishment(userId);
        expect(geminiRequests).toHaveLength(3);
        expect(geminiRequests[2].count).toBe(1);

        // 5. Concurrent triggers do not produce duplicate generation
        // Delete 2 available tasks directly so inventory is 1 (missing 2)
        await db.query(
            `DELETE FROM micro_tasks WHERE task_id IN (
                SELECT task_id FROM micro_tasks WHERE user_id = $1 AND status = 'available' LIMIT 2
             )`,
            [userId]
        );
        artificialDelayMs = 40;
        const concurrentRuns = await Promise.all([
            taskGenerationService.replenishTasksForUser(db, { userId, trigger: "t1" }),
            taskGenerationService.replenishTasksForUser(db, { userId, trigger: "t2" }),
            taskGenerationService.replenishTasksForUser(db, { userId, trigger: "t3" })
        ]);
        artificialDelayMs = 0;

        const statuses = concurrentRuns.map((r) => r.status).sort();
        expect(statuses).toEqual(["already_in_progress", "already_in_progress", "generated"]);
        expect(geminiRequests).toHaveLength(4);
        expect(geminiRequests[3].count).toBe(2);

        // 6. Gemini failure does NOT break task completion or extension sync, applies cooldown, then recovers
        shouldFailGemini = true;
        const currentAvail = await request(app).get("/api/tasks/available").set("Authorization", `Bearer ${app.locals.authTokenService.issueAccessToken({ userId, scope: "dashboard" }).token}`);
        const thirdTaskId = currentAvail.body.tasks[0].task_id;

        const completeDuringOutage = await request(app)
            .patch(`/api/tasks/${thirdTaskId}/status`)
            .set("Authorization", `Bearer ${app.locals.authTokenService.issueAccessToken({ userId, scope: "dashboard" }).token}`)
            .send({ status: "completed" });
        expect(completeDuringOutage.status).toBe(200);
        await taskGenerationService.waitForInFlightReplenishment(userId);
        expect(geminiRequests).toHaveLength(5);

        // Extension sync during cooldown still succeeds and returns resolvedTasks without hammering Gemini
        const syncDuringCooldown = await request(app)
            .post("/api/tasks/sync")
            .set("Authorization", `Bearer ${app.locals.authTokenService.issueAccessToken({ userId, scope: "dashboard" }).token}`)
            .send({ limit: 10 });
        expect(syncDuringCooldown.status).toBe(200);
        expect(syncDuringCooldown.body.tasks.some((t) => t.task_id === firstTaskId)).toBe(false);
        expect(syncDuringCooldown.body.tasks.some((t) => t.task_id === thirdTaskId)).toBe(false);
        expect(syncDuringCooldown.body.resolvedTasks).toContainEqual({
            task_id: firstTaskId,
            status: "completed"
        });
        expect(syncDuringCooldown.body.resolvedTasks).toContainEqual({
            task_id: thirdTaskId,
            status: "completed"
        });
        await taskGenerationService.waitForInFlightReplenishment(userId);
        // Cooldown prevented a duplicate Gemini attempt
        expect(geminiRequests).toHaveLength(5);

        // Advance time past cooldown & restore Gemini -> extension sync automatically triggers replenishment
        shouldFailGemini = false;
        currentNowMs += 65_000;
        const syncAfterCooldown = await request(app)
            .post("/api/tasks/sync")
            .set("Authorization", `Bearer ${app.locals.authTokenService.issueAccessToken({ userId, scope: "dashboard" }).token}`)
            .send({ limit: 10 });
        expect(syncAfterCooldown.status).toBe(200);
        await taskGenerationService.waitForInFlightReplenishment(userId);
        expect(geminiRequests).toHaveLength(6);
        expect(geminiRequests[5].count).toBe(1);

        // 7. Schedule sync trigger replenishes asynchronously when inventory is below target
        await db.query(
            `DELETE FROM micro_tasks WHERE task_id IN (
                SELECT task_id FROM micro_tasks WHERE user_id = $1 AND status = 'available' LIMIT 1
             )`,
            [userId]
        );
        const schedSyncRes = await request(app)
            .post("/api/schedule/sync")
            .set("Authorization", `Bearer ${app.locals.authTokenService.issueAccessToken({ userId, scope: "dashboard" }).token}`)
            .send({ timezone: "Asia/Kuala_Lumpur" });
        expect(schedSyncRes.status).toBe(200);
        await taskGenerationService.waitForInFlightReplenishment(userId);
        expect(geminiRequests).toHaveLength(7);
        expect(geminiRequests[6].count).toBe(1);

        // 8. Profile domain change preserves completed JavaScript history, replaces stale available tasks, and generates Python tasks
        const profileUpdate = await request(app)
            .put("/api/users/me")
            .set("Authorization", `Bearer ${app.locals.authTokenService.issueAccessToken({ userId, scope: "dashboard" }).token}`)
            .send({
                targetDomain: "Python Programming",
                skillLevel: "intermediate",
                learningObjective: "Write idiomatic Python generators"
            });
        expect(profileUpdate.status).toBe(200);
        await taskGenerationService.waitForInFlightReplenishment(userId);

        expect(geminiRequests).toHaveLength(8);
        expect(geminiRequests[7]).toMatchObject({
            targetDomain: "Python Programming",
            skillLevel: "intermediate",
            learningObjective: "Write idiomatic Python generators",
            count: 3
        });

        const pythonAvail = await request(app).get("/api/tasks/available").set("Authorization", `Bearer ${app.locals.authTokenService.issueAccessToken({ userId, scope: "dashboard" }).token}`);
        expect(pythonAvail.body.count).toBe(3);
        expect(pythonAvail.body.tasks.every((t) => t.target_domain === "Python Programming")).toBe(true);

        // Completed JavaScript tasks remain intact in history
        const completedHistory = await request(app)
            .get("/api/tasks/history")
            .query({ status: "completed" })
            .set("Authorization", `Bearer ${app.locals.authTokenService.issueAccessToken({ userId, scope: "dashboard" }).token}`);
        expect(completedHistory.body.count).toBe(2);
        expect(completedHistory.body.tasks.every((t) => t.target_domain === "JavaScript")).toBe(true);
    });

    it("maintains a 6-task Gemini-only pool per user on onboarding and replenishes without creating fallback tasks", async () => {
        let counter = 0;
        const geminiRequests = [];
        const mockGeminiService = {
            isConfigured: () => true,
            getModel: () => "gemini-3.5-flash-lite",
            async generateMicroTasks(ctx) {
                geminiRequests.push({
                    targetDomain: ctx.targetDomain,
                    skillLevel: ctx.skillLevel,
                    shapingWeek: ctx.shapingWeek,
                    taskType: ctx.taskType,
                    durationSec: ctx.durationSec,
                    count: ctx.count
                });
                const batch = [];
                for (let i = 0; i < ctx.count; i += 1) {
                    counter += 1;
                    batch.push({
                        task_type: ctx.taskType,
                        difficulty: "easy",
                        estimated_duration_sec: ctx.durationSec,
                        prompt: `Backend Dev Task #${counter}: Explain HTTP status ${200 + counter}`,
                        code_snippet: null,
                        options: ["Option A", "Option B", "Option C", "Option D"],
                        expected_answer: "Option A",
                        accepted_answers: [],
                        evaluation_criteria: null,
                        explanation: "Backend HTTP explanation.",
                        reflection_prompt: null,
                        target_workspace_uri: "vscode://",
                        target_domain: ctx.targetDomain,
                        skill_tier: `Week_${ctx.shapingWeek}_Recall_${ctx.skillLevel}`,
                        shaping_week: ctx.shapingWeek,
                        source: "gemini"
                    });
                }
                return batch;
            }
        };

        const defaultPoolService = createTaskGenerationService({
            geminiService: mockGeminiService
        });

        const app = createApp({
            db,
            config: { CORS_ORIGINS: ["http://localhost:5173"] },
            services: {
                geminiService: mockGeminiService,
                taskGenerationService: defaultPoolService
            }
        });

        const onboardRes = await request(app).post("/api/users/onboard").send({
            password: "Password123!",
            email: "sixpool@sunway.edu.my",
            displayName: "Six Pool User",
            targetDomain: "Backend Development",
            skillLevel: "intermediate",
            learningObjective: "Build REST APIs"
        });
        expect(onboardRes.status).toBe(201);
        const userId = onboardRes.body.user.userId;

        await defaultPoolService.waitForInFlightReplenishment(userId);
        expect(geminiRequests).toHaveLength(1);
        expect(geminiRequests[0]).toMatchObject({
            targetDomain: "Backend Development",
            skillLevel: "intermediate",
            shapingWeek: 1,
            durationSec: 15,
            count: 6
        });

        const avail = await request(app).get("/api/tasks/available").set("Authorization", `Bearer ${app.locals.authTokenService.issueAccessToken({ userId, scope: "dashboard" }).token}`);
        expect(avail.body.count).toBe(6);
        expect(avail.body.tasks.every((t) => t.target_domain === "Backend Development")).toBe(true);
        expect(avail.body.tasks.some((t) => String(t.task_id).startsWith("fallback_"))).toBe(false);
    });
});
