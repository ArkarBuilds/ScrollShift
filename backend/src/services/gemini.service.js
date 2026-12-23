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
    explanation: z.string().trim().min(5, "explanation is required"),
    reflection_prompt: z.string().trim().min(5).nullable().optional().default(null),
    target_workspace_uri: z.string().trim().min(1).optional().default("vscode://")
});

const geminiBatchResponseSchema = z.object({
    tasks: z.array(generatedTaskItemSchema).min(1)
});

function stripMarkdownFences(text) {
    const trimmed = String(text || "").trim();
    const fenceMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    return fenceMatch ? fenceMatch[1].trim() : trimmed;
}

/**
 * Builds a structured generation prompt incorporating all 7 required context inputs (WP2 E2).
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
            ? `Because task_type is "multiple_choice", provide an "options" array of 4 distinct answer strings and ensure "expected_answer" matches one of the options exactly.`
            : `For non-multiple-choice tasks, set "options" to null and provide a concise, unambiguous "expected_answer".`;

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
        target_domain: context.targetDomain,
        skill_tier: `${weekProfile.skillTierPrefix}_${context.skillLevel}`,
        learning_objective: context.learningObjective,
        shaping_week: weekProfile.week,
        source: "gemini"
    }));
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

    async function callGeminiWithRetry(promptText) {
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
                            temperature: 0.4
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
        const rawText = await callGeminiWithRetry(promptText);
        return validateGeminiTaskResponse(rawText, normalizedContext);
    }

    return {
        isConfigured,
        getModel,
        generateMicroTasks
    };
}
