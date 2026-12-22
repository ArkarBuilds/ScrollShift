import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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
                GEMINI_MODEL: "gemini-2.5-flash",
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
            getModel: () => "gemini-2.5-flash",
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
            maxAvailableBuffer: 4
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

        // 1. Onboard User A
        const onboardA = await request(app).post("/api/users/onboard").send({
            email: "alice@sunway.edu.my",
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

        // Returning user lookup by email works
        const lookupA = await request(app).get("/api/users/lookup").query({ email: "alice@sunway.edu.my" });
        expect(lookupA.status).toBe(200);
        expect(lookupA.body.user.userId).toBe(userAId);

        // Onboard User B (for isolation tests)
        const onboardB = await request(app).post("/api/users/onboard").send({
            email: "bob@sunway.edu.my",
            targetDomain: "Python Programming",
            skillLevel: "intermediate",
            learningObjective: "Generators and decorators"
        });
        const userBId = onboardB.body.user.userId;

        // 2. Empty behavioural analytics state before any usage
        const emptyAnalytics = await request(app).get("/api/telemetry/analytics").set("x-user-id", userAId);
        expect(emptyAnalytics.status).toBe(200);
        expect(emptyAnalytics.body.hasData).toBe(false);
        expect(emptyAnalytics.body.focusStaminaIndex).toBeNull();

        // 3. Generate tasks for User A
        const gen1 = await request(app)
            .post("/api/tasks/generate")
            .set("x-user-id", userAId)
            .send({ count: 2, force: true });
        expect(gen1.status).toBe(200);
        expect(gen1.body.generatedCount).toBe(2);
        expect(gen1.body.skippedDuplicates).toBe(0);
        const firstTaskId = gen1.body.tasks[0].task_id;

        // 4. Update learning goals (Week 2, intermediate) without repeating onboarding
        const updatedProfile = await request(app)
            .put("/api/users/me")
            .set("x-user-id", userAId)
            .send({ skillLevel: "intermediate", currentShapingWeek: 2 });
        expect(updatedProfile.status).toBe(200);
        expect(updatedProfile.body.user.currentShapingWeek).toBe(2);

        // 5. Generate again -> skips duplicate prompt and saves only the unique new task
        const gen2 = await request(app)
            .post("/api/tasks/generate")
            .set("x-user-id", userAId)
            .send({ count: 2, force: true });
        expect(gen2.status).toBe(200);
        expect(gen2.body.generatedCount).toBe(1);
        expect(gen2.body.skippedDuplicates).toBe(1);

        // 6. User isolation: User B sees 0 tasks and cannot modify User A's task
        const bobAvailable = await request(app).get("/api/tasks/available").set("x-user-id", userBId);
        expect(bobAvailable.body.count).toBe(0);

        const bobPatchAlice = await request(app)
            .patch(`/api/tasks/${firstTaskId}/status`)
            .set("x-user-id", userBId)
            .send({ status: "completed" });
        expect(bobPatchAlice.status).toBe(404);

        // 7. Extension sync returns extension-ready payloads and marks synced_at
        const syncRes = await request(app)
            .post("/api/tasks/sync")
            .set("x-user-id", userAId)
            .send({ limit: 10 });
        expect(syncRes.status).toBe(200);
        expect(syncRes.body.syncedCount).toBe(3);
        expect(syncRes.body.tasks[0]).toMatchObject({
            task_id: firstTaskId,
            target_domain: "JavaScript",
            prompt: "What does `Array.isArray([])` return?",
            estimated_duration_sec: 15
        });

        // 8. Complete task + record telemetry event & session -> analytics populated accurately
        const completeRes = await request(app)
            .patch(`/api/tasks/${firstTaskId}/status`)
            .set("x-user-id", userAId)
            .send({ status: "completed" });
        expect(completeRes.status).toBe(200);
        expect(completeRes.body.task.status).toBe("completed");

        await request(app).post("/api/telemetry/events").set("x-user-id", userAId).send({
            taskId: firstTaskId,
            targetUrl: "YOUTUBE_SHORTS",
            interactionStatus: "completed",
            responseLatencyMs: 3200
        });

        await request(app).post("/api/telemetry/sessions").set("x-user-id", userAId).send({
            startTimestamp: "2026-12-22T10:00:00Z",
            endTimestamp: "2026-12-22T10:30:00Z",
            t1DistractionMin: 10,
            t2EducationalMin: 10,
            t3WorkspaceMin: 10,
            wlrFlag: true
        });

        const statusRes = await request(app).get("/api/tasks/status").set("x-user-id", userAId);
        expect(statusRes.status).toBe(200);
        expect(statusRes.body.generationActive).toBe(true);
        expect(statusRes.body.counts.completed).toBe(1);
        expect(statusRes.body.counts.available).toBe(2);

        const analytics = await request(app).get("/api/telemetry/analytics").set("x-user-id", userAId);
        expect(analytics.status).toBe(200);
        expect(analytics.body.hasData).toBe(true);
        // FSI = ((1.0*10 + 2.5*10) / (10+10+10)) * 100 = 116.7
        expect(analytics.body.focusStaminaIndex).toBe(116.7);
        expect(analytics.body.taskCompletionRate).toBe(100);
        expect(analytics.body.workspaceLaunchRate).toBe(100);

        // 9. Disconnect Google endpoint works cleanly
        const disconnectRes = await request(app).delete("/api/auth/google").set("x-user-id", userAId);
        expect(disconnectRes.status).toBe(200);
        expect(disconnectRes.body.status).toBe("disconnected");
    });
});
