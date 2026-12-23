import { z } from "zod";
import {
    getShapingWeekProfile,
    SUPPORTED_SKILL_LEVELS,
    SUPPORTED_TASK_TYPES
} from "../config/shaping-weeks.js";
import { AppError } from "../utils/app-error.js";

const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";

const generatedTaskItemSchema = z.object({
    task_type: z.enum(SUPPORTED_TASK_TYPES),
    difficulty: z.enum(["easy", "medium", "hard"]),
    estimated_duration_sec: z.number().int().min(15).max(60),
    prompt: z.string().trim().min(8, "prompt must be at least 8 characters"),
    code_snippet: z.string().nullable().optional().default(null),
    options: z.array(z.string().trim().min(1)).min(2).max(6).nullable().optional().default(null),
    expected_answer: z.string().trim().min(1, "expected_answer is required"),
    accepted_answers: z
        .array(z.string().trim().min(1))
        .max(8)
        .nullable()
        .optional()
        .default([]),
    evaluation_criteria: z.string().trim().min(5).max(600).nullable().optional().default(null),
    explanation: z.string().trim().min(5, "explanation is required"),
    reflection_prompt: z.string().trim().min(5).nullable().optional().default(null),
    target_workspace_uri: z.string().trim().min(1).optional().default("vscode://")
});

const geminiBatchResponseSchema = z.object({
    tasks: z.array(generatedTaskItemSchema).min(1)
});

const geminiEvaluationResponseSchema = z.object({
    isCorrect: z.boolean(),
    confidence: z.number().min(0).max(1),
    feedback: z.string().trim().min(3).max(400)
});

function stripMarkdownFences(text) {
    const trimmed = String(text || "").trim();
    const fenceMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    return fenceMatch ? fenceMatch[1].trim() : trimmed;
}

function deduplicateAcceptedAnswers(expectedAnswer, acceptedAnswers) {
    if (!Array.isArray(acceptedAnswers) || acceptedAnswers.length === 0) {
        return [];
    }
    const seen = new Set([String(expectedAnswer || "").trim()]);
    const unique = [];
    for (const candidate of acceptedAnswers) {
        const trimmed = String(candidate || "").trim();
        if (!trimmed || seen.has(trimmed)) {
            continue;
        }
        seen.add(trimmed);
        unique.push(trimmed);
    }
    return unique;
}

/**
 * Builds a structured generation prompt incorporating all 7 required context inputs (WP2 E2)
 * plus flexible answer-evaluation metadata (`accepted_answers` and `evaluation_criteria`).
 */
export function buildMicroTaskPrompt(context) {
    const weekProfile = getShapingWeekProfile(context.shapingWeek);
    const taskCount = Math.min(5, Math.max(1, Number(context.count) || 1));

    const existingPromptNote =
        Array.isArray(context.existingPrompts) && context.existingPrompts.length > 0
            ? `\nAvoid repeating or closely paraphrasing these already-cached prompts:\n${context.existingPrompts
                  .slice(0, 10)
                  .map((p) => `- ${p}`)
                  .join("\n")}\n`
            : "";

    const reflectionRequirement = weekProfile.includeReflectionPrompt
        ? `Include a concise, constructive "reflection_prompt" (1 sentence) encouraging intentional technical practice or moving into VS Code.`
        : `Set "reflection_prompt" to null for Week ${weekProfile.week}.`;

    const optionsRequirement =
        context.taskType === "multiple_choice"
            ? `Because task_type is "multiple_choice", provide an "options" array of 4 distinct answer strings, ensure "expected_answer" matches one of the options exactly, and set "accepted_answers" to [] and "evaluation_criteria" to null.`
            : `For non-multiple-choice tasks, set "options" to null, provide a concise unambiguous "expected_answer", include genuinely equivalent alternative answers in "accepted_answers" (never loosely related keywords), and provide concise 1-sentence "evaluation_criteria" explaining what makes an answer technically correct.`;

    return [
        `You are a technical micro-learning exercise generator for ScrollShift.`,
        `Generate exactly ${taskCount} structured programming micro-task(s) as STRICT JSON matching the schema below.`,
        ``,
        `User Context:`,
        `1. Target programming domain: ${context.targetDomain}`,
        `2. Current skill level: ${context.skillLevel}`,
        `3. Learning objective: ${context.learningObjective}`,
        `4. Available learning window: ${context.availableMinutes} minutes`,
        `5. Current behavioural-shaping week: Week ${weekProfile.week} (${weekProfile.label}) — ${weekProfile.promptGuidance}`,
        `6. Required task type: ${context.taskType}`,
        `7. Required task duration: ${context.durationSec} seconds (must be strictly between 15 and 60 seconds)`,
        existingPromptNote,
        `Requirements:`,
        `- Every task must align with the target domain, skill level, and learning objective.`,
        `- Difficulty should be "${weekProfile.difficulty}" (or calibrated appropriately for ${context.skillLevel} in Week ${weekProfile.week}).`,
        `- ${optionsRequirement}`,
        `- ${reflectionRequirement}`,
        `- Every entry in "accepted_answers" must be genuinely equivalent to "expected_answer" (e.g., equivalent syntax, valid alternative wording, or equivalent expression), not merely a related topic or vague phrase.`,
        `- Return ONLY valid JSON with no markdown or extra commentary in this exact shape:`,
        `{`,
        `  "tasks": [`,
        `    {`,
        `      "task_type": "${context.taskType}",`,
        `      "difficulty": "${weekProfile.difficulty}",`,
        `      "estimated_duration_sec": ${context.durationSec},`,
        `      "prompt": "Clear exercise instructions",`,
        `      "code_snippet": "Optional concise code snippet or null",`,
        `      "options": ${context.taskType === "multiple_choice" ? '["Option A", "Option B", "Option C", "Option D"]' : "null"},`,
        `      "expected_answer": "Exact expected answer",`,
        `      "accepted_answers": ${context.taskType === "multiple_choice" ? "[]" : '["Equivalent answer 1", "Equivalent answer 2"]'},`,
        `      "evaluation_criteria": ${context.taskType === "multiple_choice" ? "null" : '"Concise criteria stating what must be present for technical correctness"'},`,
        `      "explanation": "Brief 1-2 sentence explanation or learning feedback",`,
        `      "reflection_prompt": ${weekProfile.includeReflectionPrompt ? '"Short reflection prompt"' : "null"},`,
        `      "target_workspace_uri": "vscode://"`,
        `    }`,
        `  ]`,
        `}`
    ].join("\n");
}

/**
 * Parses and strictly validates Gemini's raw JSON text against our micro-task schema.
 */
export function validateGeminiTaskResponse(rawText, context) {
    let parsedJson;
    try {
        parsedJson = JSON.parse(stripMarkdownFences(rawText));
    } catch {
        throw new AppError("Gemini returned malformed JSON that could not be parsed", {
            statusCode: 502,
            code: "GEMINI_INVALID_JSON"
        });
    }

    const normalizedEnvelope = Array.isArray(parsedJson)
        ? { tasks: parsedJson }
        : parsedJson && typeof parsedJson === "object" && !Array.isArray(parsedJson.tasks) && parsedJson.prompt
            ? { tasks: [parsedJson] }
            : parsedJson;

    const parsed = geminiBatchResponseSchema.safeParse(normalizedEnvelope);
    if (!parsed.success) {
        throw new AppError("Gemini output failed micro-task schema validation", {
            statusCode: 502,
            code: "GEMINI_SCHEMA_VALIDATION_FAILED",
            details: parsed.error.issues.map((i) => ({
                path: i.path.join("."),
                message: i.message
            }))
        });
    }

    const weekProfile = getShapingWeekProfile(context.shapingWeek);

    for (const [index, task] of parsed.data.tasks.entries()) {
        if (task.task_type === "multiple_choice") {
            if (!Array.isArray(task.options) || task.options.length < 2) {
                throw new AppError(
                    `Generated multiple_choice task at index ${index} is missing valid options`,
                    {
                        statusCode: 502,
                        code: "GEMINI_SCHEMA_VALIDATION_FAILED"
                    }
                );
            }
            const uniqueOptions = new Set(task.options.map((o) => o.trim().toLowerCase()));
            if (uniqueOptions.size < 2) {
                throw new AppError(
                    `Generated multiple_choice task at index ${index} has duplicate options`,
                    {
                        statusCode: 502,
                        code: "GEMINI_SCHEMA_VALIDATION_FAILED"
                    }
                );
            }
            const matchesOption = task.options.some(
                (o) => o.trim().toLowerCase() === task.expected_answer.trim().toLowerCase()
            );
            if (!matchesOption) {
                throw new AppError(
                    `Generated multiple_choice task at index ${index} has expected_answer not in options`,
                    {
                        statusCode: 502,
                        code: "GEMINI_SCHEMA_VALIDATION_FAILED"
                    }
                );
            }
        }

        if (weekProfile.includeReflectionPrompt && !task.reflection_prompt) {
            throw new AppError(
                `Generated Week ${weekProfile.week} task at index ${index} is missing reflection_prompt`,
                {
                    statusCode: 502,
                    code: "GEMINI_SCHEMA_VALIDATION_FAILED"
                }
            );
        }
    }

    return parsed.data.tasks.map((task) => ({
        ...task,
        accepted_answers:
            task.task_type === "multiple_choice"
                ? []
                : deduplicateAcceptedAnswers(task.expected_answer, task.accepted_answers),
        evaluation_criteria:
            task.task_type === "multiple_choice" ? null : task.evaluation_criteria ?? null,
        target_domain: context.targetDomain,
        skill_tier: `${weekProfile.skillTierPrefix}_${context.skillLevel}`,
        learning_objective: context.learningObjective,
        shaping_week: weekProfile.week,
        source: "gemini"
    }));
}

/**
 * Builds a strict grading prompt for Gemini-assisted semantic evaluation of free-text
 * or code answers when deterministic matching is insufficient.
 */
export function buildAnswerEvaluationPrompt({
    taskType,
    targetDomain,
    prompt,
    codeSnippet,
    expectedAnswer,
    acceptedAnswers = [],
    explanation,
    evaluationCriteria,
    submittedAnswer
}) {
    const acceptedList =
        Array.isArray(acceptedAnswers) && acceptedAnswers.length > 0
            ? acceptedAnswers.map((a) => `- ${a}`).join("\n")
            : "(none specified)";

    const codeBlock = codeSnippet ? `Code snippet:\n${codeSnippet}\n` : "";

    return [
        `You are a strict, fair technical exercise evaluator for ScrollShift.`,
        `Evaluate whether the student's submitted answer is technically correct for the exercise below.`,
        ``,
        `Exercise domain: ${targetDomain || "Programming"}`,
        `Exercise type: ${taskType}`,
        `Question: ${prompt}`,
        codeBlock,
        `Reference expected answer: ${expectedAnswer}`,
        `Accepted equivalent answers:\n${acceptedList}`,
        `Evaluation criteria: ${evaluationCriteria || "Must accurately satisfy the technical requirement of the question."}`,
        `Reference explanation: ${explanation || "(none)"}`,
        ``,
        `Student's submitted answer:`,
        submittedAnswer,
        ``,
        `Strict grading rules:`,
        `1. Accept answers that are technically correct and equivalent, even if phrased differently or with harmless formatting variations.`,
        `2. Reject answers that are conceptually wrong, reverse the logic, miss critical language-specific rules (such as case-sensitive keywords/types), or fail to fix the actual bug.`,
        `3. Do NOT accept vague answers just because they contain related keywords or restate the question.`,
        `4. If the answer is genuinely ambiguous or too incomplete to confirm understanding, set "isCorrect" to false and set a lower "confidence" (below 0.7).`,
        `5. IMPORTANT: When "isCorrect" is false, do NOT reveal the exact expected answer in "feedback". Provide a short, constructive 1-sentence hint to guide the student to try again.`,
        `6. When "isCorrect" is true, provide brief, encouraging 1-sentence confirmation feedback.`,
        `7. Return ONLY valid JSON with no markdown or commentary in this exact shape:`,
        `{`,
        `  "isCorrect": true or false,`,
        `  "confidence": 0.0 to 1.0,`,
        `  "feedback": "Concise 1-sentence feedback for the student"`,
        `}`
    ]
        .filter((line) => line !== "")
        .join("\n");
}

/**
 * Parses and strictly validates Gemini's structured answer-evaluation JSON response.
 */
export function validateGeminiEvaluationResponse(rawText) {
    let parsedJson;
    try {
        parsedJson = JSON.parse(stripMarkdownFences(rawText));
    } catch {
        throw new AppError("Gemini returned malformed evaluation JSON", {
            statusCode: 502,
            code: "GEMINI_INVALID_EVALUATION_JSON"
        });
    }

    const parsed = geminiEvaluationResponseSchema.safeParse(parsedJson);
    if (!parsed.success) {
        throw new AppError("Gemini evaluation output failed schema validation", {
            statusCode: 502,
            code: "GEMINI_EVALUATION_SCHEMA_FAILED",
            details: parsed.error.issues.map((i) => ({
                path: i.path.join("."),
                message: i.message
            }))
        });
    }

    return parsed.data;
}

function defaultSleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableStatus(status) {
    return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

/**
 * Dedicated server-side Gemini API service.
 * Reads API key and model from environment configuration; never exposes keys to clients.
 */
export function createGeminiService({
    env = {},
    fetchImpl = globalThis.fetch,
    sleepFn = defaultSleep
} = {}) {
    function isConfigured() {
        return Boolean(env?.GEMINI_API_KEY && env.GEMINI_API_KEY.trim().length > 0);
    }

    function getModel() {
        return env?.GEMINI_MODEL || "gemini-3.5-flash-lite";
    }

    async function callGeminiWithRetry(promptText, { temperature = 0.4 } = {}) {
        if (!isConfigured()) {
            throw new AppError(
                "Gemini API is not configured on the server. Set GEMINI_API_KEY in backend/.env.",
                {
                    statusCode: 503,
                    code: "GEMINI_NOT_CONFIGURED"
                }
            );
        }

        const model = getModel();
        const timeoutMs = Number(env?.GEMINI_TIMEOUT_MS) || 15000;
        const maxRetries = Number.isInteger(env?.GEMINI_MAX_RETRIES) ? env.GEMINI_MAX_RETRIES : 2;
        const endpoint = `${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent`;

        let lastError = null;

        for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeoutMs);

            try {
                const response = await fetchImpl(endpoint, {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        "x-goog-api-key": env.GEMINI_API_KEY
                    },
                    body: JSON.stringify({
                        contents: [
                            {
                                role: "user",
                                parts: [{ text: promptText }]
                            }
                        ],
                        generationConfig: {
                            responseMimeType: "application/json",
                            temperature
                        }
                    }),
                    signal: controller.signal
                });

                clearTimeout(timer);

                let data = {};
                try {
                    data = await response.json();
                } catch {
                    data = {};
                }

                if (!response.ok) {
                    const message = data?.error?.message || `Gemini API returned HTTP ${response.status}`;

                    if (isRetryableStatus(response.status) && attempt < maxRetries) {
                        lastError = new AppError(message, {
                            statusCode: response.status === 429 ? 429 : 502,
                            code: response.status === 429 ? "GEMINI_RATE_LIMITED" : "GEMINI_API_ERROR"
                        });
                        await sleepFn(250 * 2 ** attempt);
                        continue;
                    }

                    if (response.status === 429) {
                        throw new AppError("Gemini API rate limit exceeded. Please try again shortly.", {
                            statusCode: 429,
                            code: "GEMINI_RATE_LIMITED"
                        });
                    }

                    if (response.status === 401 || response.status === 403) {
                        throw new AppError("Gemini API authentication failed. Check GEMINI_API_KEY.", {
                            statusCode: 502,
                            code: "GEMINI_AUTH_ERROR"
                        });
                    }

                    throw new AppError(message, {
                        statusCode: response.status >= 500 ? 502 : 400,
                        code: "GEMINI_API_ERROR"
                    });
                }

                const text = data?.candidates?.[0]?.content?.parts
                    ?.map((part) => (typeof part?.text === "string" ? part.text : ""))
                    .join("")
                    .trim();

                if (!text) {
                    throw new AppError("Gemini API returned an empty response", {
                        statusCode: 502,
                        code: "GEMINI_EMPTY_RESPONSE"
                    });
                }

                return text;
            } catch (error) {
                clearTimeout(timer);

                if (error instanceof AppError) {
                    throw error;
                }

                const isTimeout = error?.name === "AbortError";
                lastError = new AppError(
                    isTimeout
                        ? `Gemini API request timed out after ${timeoutMs}ms`
                        : "Network failure while contacting Gemini API",
                    {
                        statusCode: isTimeout ? 504 : 502,
                        code: isTimeout ? "GEMINI_TIMEOUT" : "GEMINI_NETWORK_ERROR"
                    }
                );

                if (attempt < maxRetries) {
                    await sleepFn(250 * 2 ** attempt);
                    continue;
                }

                throw lastError;
            }
        }

        throw lastError || new AppError("Gemini API request failed", {
            statusCode: 502,
            code: "GEMINI_API_ERROR"
        });
    }

    async function generateMicroTasks(context) {
        const skillLevel = SUPPORTED_SKILL_LEVELS.includes(context.skillLevel)
            ? context.skillLevel
            : "beginner";

        const normalizedContext = {
            targetDomain: String(context.targetDomain || "JavaScript").trim(),
            skillLevel,
            learningObjective: String(
                context.learningObjective || `Strengthen core ${context.targetDomain || "programming"} skills`
            ).trim(),
            availableMinutes: Number(context.availableMinutes) || 15,
            shapingWeek: Math.min(4, Math.max(1, Number(context.shapingWeek) || 1)),
            taskType: context.taskType || "multiple_choice",
            durationSec: Math.min(60, Math.max(15, Number(context.durationSec) || 15)),
            count: Math.min(5, Math.max(1, Number(context.count) || 1)),
            existingPrompts: Array.isArray(context.existingPrompts) ? context.existingPrompts : []
        };

        const promptText = buildMicroTaskPrompt(normalizedContext);
        const rawText = await callGeminiWithRetry(promptText, { temperature: 0.4 });
        return validateGeminiTaskResponse(rawText, normalizedContext);
    }

    async function evaluateAnswer(context) {
        const promptText = buildAnswerEvaluationPrompt(context);
        const rawText = await callGeminiWithRetry(promptText, { temperature: 0.1 });
        return validateGeminiEvaluationResponse(rawText);
    }

    return {
        isConfigured,
        getModel,
        generateMicroTasks,
        evaluateAnswer
    };
}
