import crypto from "node:crypto";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createTestDatabase } from "./helpers/test-db.js";
import { insertMicroTasks } from "../src/queries/task.queries.js";
import {
    buildMicroTaskPrompt,
    createGeminiService,
    validateGeminiEvaluationResponse,
    validateGeminiTaskResponse
} from "../src/services/gemini.service.js";
import { createAnswerEvaluationService } from "../src/services/answer-evaluation.service.js";

function makeGeminiResponse(payload, status = 200) {
    const body =
        status >= 200 && status < 300
            ? {
                  candidates: [
                      {
                          content: {
                              parts: [
                                  {
                                      text:
                                          typeof payload === "string"
                                              ? payload
                                              : JSON.stringify(payload)
                                  }
                              ]
                          }
                      }
                  ]
              }
            : { error: { message: typeof payload === "string" ? payload : "Gemini API error" } };

    return {
        ok: status >= 200 && status < 300,
        status,
        async json() {
            return body;
        }
    };
}

describe("Flexible Micro-Task Answer Evaluation", () => {
    let db;

    beforeEach(async () => {
        db = await createTestDatabase();
        await db.migrate();
    });

    afterEach(async () => {
        await db.close();
    });

    it("generates and validates accepted_answers and evaluation_criteria in Gemini prompts and responses", () => {
        const prompt = buildMicroTaskPrompt({
            targetDomain: "Go Programming",
            skillLevel: "beginner",
            learningObjective: "Understand Go zero values and slices",
            availableMinutes: 30,
            shapingWeek: 1,
            taskType: "concept_recall",
            durationSec: 15,
            count: 1
        });
        expect(prompt).toContain("accepted_answers");
        expect(prompt).toContain("evaluation_criteria");

        const tasks = validateGeminiTaskResponse(
            JSON.stringify({
                tasks: [
                    {
                        task_type: "concept_recall",
                        difficulty: "easy",
                        estimated_duration_sec: 15,
                        prompt: "What is the zero value of an uninitialised bool in Go?",
                        code_snippet: null,
                        options: null,
                        expected_answer: "false",
                        accepted_answers: ["false", "boolean false", "The zero value is false"],
                        evaluation_criteria: "Must identify that uninitialised booleans in Go default to false.",
                        explanation: "In Go, every uninitialised bool defaults to false.",
                        reflection_prompt: null,
                        target_workspace_uri: "vscode://"
                    }
                ]
            }),
            {
                targetDomain: "Go Programming",
                skillLevel: "beginner",
                learningObjective: "Go zero values",
                shapingWeek: 1
            }
        );

        expect(tasks).toHaveLength(1);
        // Deduplicates exact match of expected_answer out of accepted_answers
        expect(tasks[0].accepted_answers).toEqual(["boolean false", "The zero value is false"]);
        expect(tasks[0].evaluation_criteria).toContain("default to false");
    });

    it("evaluates all 7 exercise types accurately with deterministic-first logic and Gemini semantic fallback", async () => {
        const evaluateAnswerMock = vi.fn();
        const mockGeminiService = {
            isConfigured: () => true,
            getModel: () => "gemini-3.5-flash-lite",
            generateMicroTasks: vi.fn(async () => []),
            evaluateAnswer: evaluateAnswerMock
        };

        const evalService = createAnswerEvaluationService({
            geminiService: mockGeminiService,
            confidenceThreshold: 0.75
        });

        // A. Multiple-Choice Quiz: deterministic exact match only, NEVER calls Gemini
        const mcqTask = {
            task_type: "multiple_choice",
            target_domain: "JavaScript",
            prompt_text: "Which method transforms each element into a new array?",
            options: ["forEach", "map", "filter", "reduce"],
            expected_answer: "map",
            explanation: "map returns a new array."
        };
        const mcqOk = await evalService.evaluateTaskAnswer(mcqTask, "map");
        expect(mcqOk).toMatchObject({ outcome: "correct", isCorrect: true, evaluationMethod: "deterministic" });
        const mcqBad = await evalService.evaluateTaskAnswer(mcqTask, "forEach");
        expect(mcqBad).toMatchObject({ outcome: "incorrect", isCorrect: false, evaluationMethod: "deterministic" });
        expect(evaluateAnswerMock).not.toHaveBeenCalled();

        // B. Concept & Syntax Recall: whitespace/casing/punctuation normalisation + accepted_answers + semantic AI
        const recallTask = {
            task_type: "concept_recall",
            target_domain: "JavaScript",
            prompt_text: "What keyword declares a block-scoped constant binding?",
            expected_answer: "const",
            accepted_answers: ["const keyword", "the const keyword"],
            evaluation_criteria: "Must identify the const declaration keyword.",
            explanation: "const creates a read-only block-scoped binding."
        };
        expect(await evalService.evaluateTaskAnswer(recallTask, "  `CONST`! ")).toMatchObject({
            outcome: "correct",
            isCorrect: true,
            evaluationMethod: "deterministic"
        });
        expect(await evalService.evaluateTaskAnswer(recallTask, "The const keyword.")).toMatchObject({
            outcome: "correct",
            isCorrect: true,
            evaluationMethod: "deterministic"
        });
        expect(evaluateAnswerMock).not.toHaveBeenCalled();

        // Semantically equivalent free-text phrasing triggers Gemini
        evaluateAnswerMock.mockResolvedValueOnce({
            isCorrect: true,
            confidence: 0.91,
            feedback: "Correct — you identified that const creates a non-reassignable block-scoped binding."
        });
        const recallAi = await evalService.evaluateTaskAnswer(
            recallTask,
            "You use const to declare a variable whose binding cannot be reassigned."
        );
        expect(recallAi).toMatchObject({ outcome: "correct", isCorrect: true, evaluationMethod: "ai" });
        expect(evaluateAnswerMock).toHaveBeenCalledTimes(1);

        // C. Fill-in-the-Blank: normalises spacing, supports accepted_answers, preserves language casing
        const fillTask = {
            task_type: "fill_in_blank",
            target_domain: "JavaScript",
            prompt_text: "Complete the loop condition.",
            code_snippet: "for (let i = 0; ____; i++) {}",
            expected_answer: "i < arr.length",
            accepted_answers: ["i <= arr.length - 1"],
            explanation: "Use i < arr.length to stay in bounds."
        };
        expect(await evalService.evaluateTaskAnswer(fillTask, "i<arr.length;")).toMatchObject({
            outcome: "correct",
            isCorrect: true,
            evaluationMethod: "deterministic"
        });
        expect(await evalService.evaluateTaskAnswer(fillTask, "i <= arr.length-1")).toMatchObject({
            outcome: "correct",
            isCorrect: true,
            evaluationMethod: "deterministic"
        });

        // Language-sensitive casing must NOT blindly lowercase code tokens
        const pythonFillTask = {
            task_type: "fill_in_blank",
            target_domain: "Python Programming",
            prompt_text: "Fill in the Python boolean literal for truth.",
            code_snippet: "is_ready = ____",
            expected_answer: "True",
            accepted_answers: [],
            explanation: "Python booleans are capitalised: True and False."
        };
        const wrongCasePython = await evalService.evaluateTaskAnswer(pythonFillTask, "true");
        expect(wrongCasePython).toMatchObject({
            outcome: "incorrect",
            isCorrect: false,
            evaluationMethod: "deterministic"
        });
        expect(evaluateAnswerMock).toHaveBeenCalledTimes(1); // still 1 (no extra AI call)

        // SQL fill-in-the-blank accepts case-insensitive SQL keywords
        const sqlFillTask = {
            task_type: "fill_in_blank",
            target_domain: "Database Development",
            prompt_text: "Fill in the SQL clause to filter grouped rows.",
            code_snippet: "SELECT dept, COUNT(*) FROM staff GROUP BY dept ____ COUNT(*) > 5;",
            expected_answer: "HAVING",
            accepted_answers: [],
            explanation: "HAVING filters aggregated groups."
        };
        expect(await evalService.evaluateTaskAnswer(sqlFillTask, "having")).toMatchObject({
            outcome: "correct",
            isCorrect: true,
            evaluationMethod: "deterministic"
        });

        // D. Code Reading: normalises harmless spacing/quotes, preserves meaningful differences
        const readTask = {
            task_type: "code_reading",
            target_domain: "JavaScript",
            prompt_text: "What array does this expression evaluate to?",
            code_snippet: "[1, 2, 3].map((n) => n * 2)",
            expected_answer: "[2, 4, 6]",
            explanation: "Each element is doubled."
        };
        expect(await evalService.evaluateTaskAnswer(readTask, "[2,4,6]  ")).toMatchObject({
            outcome: "correct",
            isCorrect: true,
            evaluationMethod: "deterministic"
        });
        expect(await evalService.evaluateTaskAnswer(readTask, "[6, 4, 2]")).toMatchObject({
            outcome: "incorrect",
            isCorrect: false,
            evaluationMethod: "deterministic"
        });

        // E. Output Prediction: ignores trailing whitespace, preserves values & line ordering
        const outputTask = {
            task_type: "output_prediction",
            target_domain: "JavaScript",
            prompt_text: "Predict the console output.",
            code_snippet: "console.log(1);\nconsole.log(2);",
            expected_answer: "1\n2",
            explanation: "1 prints before 2."
        };
        expect(await evalService.evaluateTaskAnswer(outputTask, "1   \r\n2  \n")).toMatchObject({
            outcome: "correct",
            isCorrect: true,
            evaluationMethod: "deterministic"
        });
        expect(await evalService.evaluateTaskAnswer(outputTask, "2\n1")).toMatchObject({
            outcome: "incorrect",
            isCorrect: false,
            evaluationMethod: "deterministic"
        });

        // F. Bug Fixing: rejects unchanged snippet & rejects substring-only hacks; uses Gemini for equivalent fixes
        const bugFixTask = {
            task_type: "bug_fix",
            target_domain: "JavaScript",
            prompt_text: "Fix the off-by-one bug in this loop.",
            code_snippet: "for (let i = 0; i <= arr.length; i++) {}",
            expected_answer: "for (let i = 0; i < arr.length; i++) {}",
            accepted_answers: ["i < arr.length"],
            evaluation_criteria: "Loop must terminate before index reaches arr.length.",
            explanation: "Valid array indices end at arr.length - 1."
        };
        // Unchanged buggy snippet rejected deterministically
        expect(
            await evalService.evaluateTaskAnswer(bugFixTask, "for (let i = 0; i <= arr.length; i++) {}")
        ).toMatchObject({
            outcome: "incorrect",
            isCorrect: false,
            evaluationMethod: "deterministic"
        });
        // Full normalised match accepted deterministically
        expect(
            await evalService.evaluateTaskAnswer(bugFixTask, "for (let i=0; i<arr.length; i++) {}")
        ).toMatchObject({
            outcome: "correct",
            isCorrect: true,
            evaluationMethod: "deterministic"
        });
        // Substring-only non-fix ("// i < arr.length" comment) must NOT pass deterministically
        evaluateAnswerMock.mockResolvedValueOnce({
            isCorrect: false,
            confidence: 0.94,
            feedback: "Adding a comment does not fix the loop condition itself. Update the comparison operator."
        });
        const substringAttempt = await evalService.evaluateTaskAnswer(
            bugFixTask,
            "for (let i = 0; i <= arr.length; i++) { // i < arr.length }"
        );
        expect(substringAttempt).toMatchObject({
            outcome: "incorrect",
            isCorrect: false,
            evaluationMethod: "ai"
        });

        // G. Logic Exercise: Big-O normalisation + semantic AI evaluation
        const logicTask = {
            task_type: "logic_exercise",
            target_domain: "Data Structures & Algorithms",
            prompt_text: "What is the worst-case time complexity of binary search?",
            expected_answer: "O(log n)",
            accepted_answers: ["logarithmic"],
            evaluation_criteria: "Must specify O(log n) or logarithmic time complexity.",
            explanation: "Binary search halves the search range at each step."
        };
        expect(await evalService.evaluateTaskAnswer(logicTask, "o(log(n))")).toMatchObject({
            outcome: "correct",
            isCorrect: true,
            evaluationMethod: "deterministic"
        });
        evaluateAnswerMock.mockResolvedValueOnce({
            isCorrect: true,
            confidence: 0.95,
            feedback: "Correct — halving the array each step gives logarithmic complexity."
        });
        expect(
            await evalService.evaluateTaskAnswer(
                logicTask,
                "It runs in logarithmic time because the remaining search interval halves every iteration."
            )
        ).toMatchObject({
            outcome: "correct",
            isCorrect: true,
            evaluationMethod: "ai"
        });
    });

    it("handles ambiguous answers, malformed Gemini JSON, API failures, and feedback leak protection safely", async () => {
        // Direct schema validation rejects malformed or out-of-range Gemini evaluation JSON
        expect(() => validateGeminiEvaluationResponse("not json")).toThrow(/malformed/i);
        expect(() =>
            validateGeminiEvaluationResponse(JSON.stringify({ isCorrect: true, confidence: 1.5, feedback: "ok" }))
        ).toThrow(/schema/i);

        const fetchMock = vi
            .fn()
            // 1. Low confidence (ambiguous) -> must return uncertain and NOT mark correct
            .mockResolvedValueOnce(
                makeGeminiResponse({
                    isCorrect: true,
                    confidence: 0.52,
                    feedback: "Maybe right."
                })
            )
            // 2. Malformed JSON -> must fail safely as uncertain
            .mockResolvedValueOnce(makeGeminiResponse("{ broken json"))
            // 3. HTTP 500 failure -> must fail safely as uncertain
            .mockResolvedValueOnce(makeGeminiResponse("Internal failure", 500))
            // 4. Incorrect answer where Gemini accidentally mentions expected_answer -> sanitized!
            .mockResolvedValueOnce(
                makeGeminiResponse({
                    isCorrect: false,
                    confidence: 0.91,
                    feedback: "Not quite, the answer is polymorphism."
                })
            );

        const geminiService = createGeminiService({
            env: {
                GEMINI_API_KEY: "test-key",
                GEMINI_MODEL: "gemini-3.5-flash-lite",
                GEMINI_TIMEOUT_MS: 5000,
                GEMINI_MAX_RETRIES: 0
            },
            fetchImpl: fetchMock,
            sleepFn: async () => {}
        });

        const evalService = createAnswerEvaluationService({
            geminiService,
            confidenceThreshold: 0.75
        });

        const task = {
            task_type: "concept_recall",
            target_domain: "Java Programming",
            prompt_text: "What OOP principle lets one interface represent different underlying types?",
            expected_answer: "polymorphism",
            accepted_answers: null, // backward compatibility with legacy tasks lacking new columns
            evaluation_criteria: null,
            explanation: "Polymorphism allows objects of different classes to be treated via a common interface."
        };

        const ambiguous = await evalService.evaluateTaskAnswer(task, "something about objects");
        expect(ambiguous).toMatchObject({ outcome: "uncertain", isCorrect: false, evaluationMethod: "ai" });

        const malformed = await evalService.evaluateTaskAnswer(task, "another phrasing");
        expect(malformed).toMatchObject({ outcome: "uncertain", isCorrect: false, evaluationMethod: "fallback" });

        const apiFailure = await evalService.evaluateTaskAnswer(task, "yet another phrasing");
        expect(apiFailure).toMatchObject({ outcome: "uncertain", isCorrect: false, evaluationMethod: "fallback" });

        const leakedHint = await evalService.evaluateTaskAnswer(task, "encapsulation");
        expect(leakedHint).toMatchObject({ outcome: "incorrect", isCorrect: false, evaluationMethod: "ai" });
        expect(leakedHint.feedback.toLowerCase()).not.toContain("polymorphism");
    });

    it("enforces centralised HTTP /api/tasks/:taskId/evaluate flow, hides answers pre-submission, blocks re-submission, and works with legacy tasks", async () => {
        const mockGeminiService = {
            isConfigured: () => true,
            getModel: () => "gemini-3.5-flash-lite",
            generateMicroTasks: vi.fn(async () => []),
            evaluateAnswer: vi.fn(async ({ submittedAnswer }) => {
                if (submittedAnswer.toLowerCase().includes("cannot be reassigned")) {
                    return {
                        isCorrect: true,
                        confidence: 0.93,
                        feedback: "Correct — you described const accurately."
                    };
                }
                return {
                    isCorrect: false,
                    confidence: 0.9,
                    feedback: "Not quite. Think about whether the variable binding can be reassigned."
                };
            })
        };

        const app = createApp({
            db,
            env: {
                NODE_ENV: "test",
                CORS_ORIGINS: ["http://localhost:5173"],
                TOKEN_ENCRYPTION_KEY: crypto.randomBytes(32).toString("hex")
            },
            services: {
                geminiService: mockGeminiService
            }
        });

        const onboard = await request(app).post("/api/users/onboard").send({
            password: "Password123!",
            email: "eval-student@sunway.edu.my",
            displayName: "Eval Student",
            targetDomain: "JavaScript",
            skillLevel: "beginner",
            learningObjective: "Understand bindings and closures"
        });
        expect(onboard.status).toBe(201);
        const userId = onboard.body.user.userId;
        const authHeader = `Bearer ${onboard.body.authToken}`;

        // Insert a legacy task (no accepted_answers, no evaluation_criteria) and a new-format task
        const inserted = await insertMicroTasks(db, userId, [
            {
                target_domain: "JavaScript",
                skill_tier: "Week_1_Recall_beginner",
                task_type: "concept_recall",
                prompt_text: "What does const do in JavaScript?",
                expected_answer: "Declares a block-scoped constant binding",
                est_duration_sec: 15,
                explanation: "const prevents reassigning the variable identifier.",
                reflection_prompt: "Where could you use const instead of let today?"
            },
            {
                target_domain: "JavaScript",
                skill_tier: "Week_1_Recall_beginner",
                task_type: "multiple_choice",
                prompt_text: "What does typeof null return?",
                options: ["null", "object", "undefined", "boolean"],
                expected_answer: "object",
                accepted_answers: [],
                evaluation_criteria: null,
                est_duration_sec: 15,
                explanation: "typeof null returns 'object' due to a historic JS quirk."
            }
        ]);
        const legacyTaskId = inserted[0].task_id;
        const mcqTaskId = inserted[1].task_id;

        // 1. Client-facing APIs MUST NOT expose expected_answer, accepted_answers, or evaluation_criteria before submission
        const availRes = await request(app).get("/api/tasks/available").set("Authorization", authHeader);
        expect(availRes.status).toBe(200);
        for (const task of availRes.body.tasks) {
            expect(task).not.toHaveProperty("expected_answer");
            expect(task).not.toHaveProperty("accepted_answers");
            expect(task).not.toHaveProperty("evaluation_criteria");
            expect(task.explanation).toBeNull();
        }

        const syncRes = await request(app).post("/api/tasks/sync").set("Authorization", authHeader).send({ limit: 10 });
        expect(syncRes.status).toBe(200);
        for (const task of syncRes.body.tasks) {
            expect(task).not.toHaveProperty("expected_answer");
            expect(task).not.toHaveProperty("accepted_answers");
            expect(task).not.toHaveProperty("evaluation_criteria");
        }

        // 2. Incorrect submission does NOT complete the task and does NOT leak explanation
        const wrongRes = await request(app)
            .post(`/api/tasks/${legacyTaskId}/evaluate`)
            .set("Authorization", authHeader)
            .send({ submittedAnswer: "It creates a global function", source: "dashboard" });
        expect(wrongRes.status).toBe(200);
        expect(wrongRes.body).toMatchObject({
            outcome: "incorrect",
            isCorrect: false,
            explanation: null,
            reflectionPrompt: null,
            task: null
        });

        const stillAvailable = await request(app).get("/api/tasks/available").set("Authorization", authHeader);
        expect(stillAvailable.body.tasks.some((t) => t.task_id === legacyTaskId)).toBe(true);

        // 3. Semantically equivalent answer marks legacy task completed, records telemetry, and returns explanation + reflection
        const rightRes = await request(app)
            .post(`/api/tasks/${legacyTaskId}/evaluate`)
            .set("Authorization", authHeader)
            .send({
                submittedAnswer: "It declares a block-scoped variable that cannot be reassigned",
                source: "extension",
                targetUrl: "YOUTUBE_SHORTS",
                responseLatencyMs: 3100
            });
        expect(rightRes.status).toBe(200);
        expect(rightRes.body).toMatchObject({
            outcome: "correct",
            isCorrect: true,
            evaluationMethod: "ai",
            explanation: "const prevents reassigning the variable identifier.",
            reflectionPrompt: "Where could you use const instead of let today?"
        });
        expect(rightRes.body.task.status).toBe("completed");

        // Verify analytics recorded completion centrally
        const analyticsRes = await request(app).get("/api/telemetry/analytics").set("Authorization", authHeader);
        expect(analyticsRes.body.overall.tasksCompleted).toBe(1);
        expect(analyticsRes.body.interventions.total).toBe(1);

        // 4. Re-submitting an already-completed task is blocked with 409
        const resubmitCompleted = await request(app)
            .post(`/api/tasks/${legacyTaskId}/evaluate`)
            .set("Authorization", authHeader)
            .send({ submittedAnswer: "const", source: "dashboard" });
        expect(resubmitCompleted.status).toBe(409);
        expect(resubmitCompleted.body.error.code).toBe("TASK_ALREADY_COMPLETED");

        // 5. Dismissing a task blocks subsequent evaluation submissions with 409
        await request(app)
            .patch(`/api/tasks/${mcqTaskId}/status`)
            .set("Authorization", authHeader)
            .send({ status: "dismissed" });

        const submitDismissed = await request(app)
            .post(`/api/tasks/${mcqTaskId}/evaluate`)
            .set("Authorization", authHeader)
            .send({ submittedAnswer: "object", source: "dashboard" });
        expect(submitDismissed.status).toBe(409);
        expect(submitDismissed.body.error.code).toBe("TASK_NOT_AVAILABLE");
    });
});
