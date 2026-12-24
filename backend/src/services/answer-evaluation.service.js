import {
    getMicroTaskByIdForUser,
    incrementMicroTaskAttemptCount,
    updateMicroTaskStatus
} from "../queries/task.queries.js";
import { getUserProfileById } from "../queries/user.queries.js";
import { recordPostTaskActionForIntervention } from "../queries/telemetry.queries.js";
import { withTransaction } from "../config/database.js";
import { getShapingWeekProfile, toClientProgressionProfile } from "../config/shaping-weeks.js";
import { dbRowToExtensionTask } from "../utils/task-mapper.js";
import { AppError } from "../utils/app-error.js";

const DEFAULT_CONFIDENCE_THRESHOLD = 0.75;

const DESCRIPTIVE_OUTPUT_HINTS = /\b(throws?|error|exception|prints?\s+nothing|infinite\s+loop|crash|undefined\s+behaviour|compile|syntax\s+error|typeerror|referenceerror|rangeerror|valueerror|keyerror|indexerror|panic)\b/i;

function stripOuterBackticks(value) {
    const trimmed = String(value || "").trim();
    if (trimmed.length >= 2 && trimmed.startsWith("`") && trimmed.endsWith("`")) {
        return trimmed.slice(1, -1).trim();
    }
    return trimmed;
}

function stripMatchingOuterQuotes(value) {
    const trimmed = String(value || "").trim();
    if (trimmed.length >= 2) {
        const first = trimmed[0];
        const last = trimmed[trimmed.length - 1];
        if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
            const inner = trimmed.slice(1, -1);
            if (!inner.includes(first)) {
                return inner;
            }
        }
    }
    return trimmed;
}

export function normalizeConceptText(value) {
    let text = String(value || "")
        .replace(/\r\n?/g, "\n")
        .replace(/\s+/g, " ")
        .trim()
        .replace(/[.!?;:]+$/g, "")
        .trim();
    text = stripOuterBackticks(text);
    text = stripMatchingOuterQuotes(text);
    return text
        .replace(/\s+/g, " ")
        .trim()
        .replace(/[.!?;:]+$/g, "")
        .trim()
        .toLowerCase();
}

export function normalizeCodeExpression(value) {
    let text = stripOuterBackticks(value)
        .replace(/\r\n?/g, "\n")
        .split("\n")
        .map((line) => line.trim())
        .filter((line, idx, arr) => !(line === "" && (idx === 0 || idx === arr.length - 1)))
        .join("\n")
        .trim();

    if (!text) return "";

    // Preserve string literals while normalizing harmless spacing around operators/punctuation.
    const tokens = [];
    const stringPattern = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g;
    let lastIndex = 0;
    let match;

    while ((match = stringPattern.exec(text)) !== null) {
        if (match.index > lastIndex) {
            tokens.push({ isLiteral: false, text: text.slice(lastIndex, match.index) });
        }
        tokens.push({ isLiteral: true, text: match[0] });
        lastIndex = match.index + match[0].length;
    }
    if (lastIndex < text.length) {
        tokens.push({ isLiteral: false, text: text.slice(lastIndex) });
    }

    const normalized = tokens
        .map((token) => {
            if (token.isLiteral) return token.text;
            return token.text
                .replace(/[ \t]+/g, " ")
                .replace(/\s*(===|!==|==|!=|<=|>=|=>|&&|\|\||:=|\+=|-=|\*=|\/=)\s*/g, " $1 ")
                .replace(/\s*([<>+\-*/=])\s*/g, " $1 ")
                .replace(/\s*([,;:])\s*/g, "$1 ")
                .replace(/\(\s+/g, "(")
                .replace(/\s+\)/g, ")")
                .replace(/\[\s+/g, "[")
                .replace(/\s+\]/g, "]")
                .replace(/\{\s+/g, "{")
                .replace(/\s+\}/g, "}")
                .replace(/\s*\.\s*/g, ".")
                .replace(/[ \t]+/g, " ");
        })
        .join("")
        .trim();

    // Strip a single trailing semicolon on single-line expressions.
    if (!normalized.includes("\n") && normalized.endsWith(";")) {
        return normalized.slice(0, -1).trim();
    }

    return normalized;
}

export function normalizeConsoleOutput(value) {
    const lines = String(value || "")
        .replace(/\r\n?/g, "\n")
        .split("\n")
        .map((line) => line.replace(/[ \t]+$/g, ""));

    while (lines.length > 0 && lines[0].trim() === "") {
        lines.shift();
    }
    while (lines.length > 0 && lines[lines.length - 1].trim() === "") {
        lines.pop();
    }

    return lines
        .map((line) =>
            line
                .trim()
                .replace(/\[\s+/g, "[")
                .replace(/\s+\]/g, "]")
                .replace(/,\s*/g, ", ")
        )
        .join("\n");
}

function normalizeBigO(value) {
    const cleaned = stripOuterBackticks(value).trim();
    if (!/^o\s*\(/i.test(cleaned)) {
        return null;
    }
    return cleaned
        .toLowerCase()
        .replace(/\s+/g, "")
        .replace(/log\(([^()]+)\)/g, "log$1")
        .replace(/\*/g, "");
}

function isSqlDomain(domain) {
    return /sql|database/i.test(String(domain || ""));
}

function isNaturalLanguagePhrase(value) {
    const trimmed = String(value || "").trim();
    const words = trimmed.split(/\s+/).filter(Boolean);
    if (words.length < 3) return false;
    return !/[{}[\]();=<>+\-*/]/.test(trimmed);
}

function isSimpleValueOutput(value) {
    const trimmed = stripOuterBackticks(value).trim();
    if (!trimmed) return false;
    if (DESCRIPTIVE_OUTPUT_HINTS.test(trimmed)) return false;

    const lines = trimmed.replace(/\r\n?/g, "\n").split("\n").map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) return false;

    // Multi-word natural language sentences are not simple literal outputs.
    if (lines.length === 1) {
        const single = stripMatchingOuterQuotes(lines[0]);
        if (/^-?\d+(\.\d+)?$/.test(single)) return true;
        if (/^(true|false|null|undefined|nan|none|nil|infinity|-infinity)$/i.test(single)) return true;
        if (/^[\[{(\s\w,"'.:+\-\])}]+$/.test(lines[0]) && lines[0].split(/\s+/).length <= 6) {
            return true;
        }
        return false;
    }

    // Multi-line concrete stdout (e.g. "1\n2\n3") where every line is concise.
    return lines.every((line) => line.split(/\s+/).length <= 4);
}

function isSingleCodeTokenCaseMismatch(submitted, acceptedPool) {
    const subNorm = normalizeCodeExpression(submitted);
    if (!subNorm || subNorm.includes(" ") || subNorm.includes("\n")) {
        return false;
    }
    return acceptedPool.some((ans) => {
        const expNorm = normalizeCodeExpression(ans);
        return (
            expNorm &&
            !expNorm.includes(" ") &&
            expNorm !== subNorm &&
            expNorm.toLowerCase() === subNorm.toLowerCase()
        );
    });
}

function escapeRegExp(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function sanitizeFeedbackNoLeak(feedback, expectedAnswer, acceptedAnswers = []) {
    const fallbackHint = "Not quite. Review the question carefully and try again.";
    if (typeof feedback !== "string" || !feedback.trim()) {
        return fallbackHint;
    }

    const candidates = [expectedAnswer, ...acceptedAnswers]
        .map((c) => String(c || "").trim())
        .filter((c) => c.length >= 4);

    for (const candidate of candidates) {
        const pattern = new RegExp(`(^|[^a-z0-9_])${escapeRegExp(candidate)}([^a-z0-9_]|$)`, "i");
        if (pattern.test(feedback)) {
            return fallbackHint;
        }
    }

    return feedback.trim();
}

function collectAcceptedPool(task) {
    const expected = String(task.expected_answer || "").trim();
    const extras = Array.isArray(task.accepted_answers)
        ? task.accepted_answers.filter((a) => typeof a === "string" && a.trim().length > 0)
        : [];
    return [expected, ...extras].filter(Boolean);
}

/**
 * Centralised micro-task answer evaluation service shared by both the React
 * dashboard and Chrome extension.
 *
 * Strategy:
 * 1. Deterministic matching always runs first where reliable.
 * 2. Gemini semantic evaluation is invoked ONLY for free-text / complex code
 *    answers when deterministic matching is insufficient.
 * 3. Low-confidence or failed AI evaluations NEVER mark an answer correct.
 */
export function createAnswerEvaluationService({
    geminiService,
    taskGenerationService = null,
    analyticsService = null,
    confidenceThreshold = DEFAULT_CONFIDENCE_THRESHOLD,
    nowFn = () => new Date()
} = {}) {
    const resolvedThreshold =
        Number.isFinite(Number(confidenceThreshold)) &&
        Number(confidenceThreshold) >= 0.5 &&
        Number(confidenceThreshold) <= 1
            ? Number(confidenceThreshold)
            : DEFAULT_CONFIDENCE_THRESHOLD;

    async function runSemanticEvaluation(task, submittedAnswer, acceptedPool) {
        if (!geminiService || typeof geminiService.evaluateAnswer !== "function" || !geminiService.isConfigured()) {
            return {
                outcome: "uncertain",
                isCorrect: false,
                confidence: null,
                evaluationMethod: "fallback",
                feedback:
                    "We couldn't verify your phrasing automatically right now. Try expressing your answer more directly and submit again."
            };
        }

        try {
            const aiResult = await geminiService.evaluateAnswer({
                taskType: task.task_type,
                targetDomain: task.target_domain,
                prompt: task.prompt_text ?? task.prompt,
                codeSnippet: task.code_snippet ?? null,
                expectedAnswer: task.expected_answer,
                acceptedAnswers: acceptedPool.slice(1),
                explanation: task.explanation ?? null,
                evaluationCriteria: task.evaluation_criteria ?? null,
                submittedAnswer
            });

            if (aiResult.confidence < resolvedThreshold) {
                return {
                    outcome: "uncertain",
                    isCorrect: false,
                    confidence: aiResult.confidence,
                    evaluationMethod: "ai",
                    feedback:
                        "Your answer is a bit ambiguous to verify automatically. Please clarify or rephrase it and try again."
                };
            }

            if (aiResult.isCorrect) {
                return {
                    outcome: "correct",
                    isCorrect: true,
                    confidence: aiResult.confidence,
                    evaluationMethod: "ai",
                    feedback: aiResult.feedback
                };
            }

            return {
                outcome: "incorrect",
                isCorrect: false,
                confidence: aiResult.confidence,
                evaluationMethod: "ai",
                feedback: sanitizeFeedbackNoLeak(
                    aiResult.feedback,
                    task.expected_answer,
                    acceptedPool.slice(1)
                )
            };
        } catch {
            // Never mark an answer correct when the evaluation API fails or returns malformed output.
            return {
                outcome: "uncertain",
                isCorrect: false,
                confidence: null,
                evaluationMethod: "fallback",
                feedback:
                    "We couldn't verify your answer right now. Please try again in a moment."
            };
        }
    }

    function evaluateMultipleChoice(task, submittedAnswer) {
        const submitted = String(submittedAnswer || "").trim();
        const expected = String(task.expected_answer || "").trim();

        if (submitted === expected) {
            return {
                outcome: "correct",
                isCorrect: true,
                confidence: 1,
                evaluationMethod: "deterministic",
                feedback: task.explanation || "Correct! Well done."
            };
        }

        // Allow case-insensitive match ONLY if options themselves have no case collisions
        const options = Array.isArray(task.options) ? task.options.map((o) => String(o).trim()) : [];
        const uniqueLowerOptions = new Set(options.map((o) => o.toLowerCase()));
        const hasNoCaseCollision = options.length === 0 || uniqueLowerOptions.size === options.length;

        if (hasNoCaseCollision && submitted.toLowerCase() === expected.toLowerCase()) {
            return {
                outcome: "correct",
                isCorrect: true,
                confidence: 1,
                evaluationMethod: "deterministic",
                feedback: task.explanation || "Correct! Well done."
            };
        }

        return {
            outcome: "incorrect",
            isCorrect: false,
            confidence: 1,
            evaluationMethod: "deterministic",
            feedback: "Not quite. Review the options carefully and try again."
        };
    }

    async function evaluateConceptRecall(task, submittedAnswer, acceptedPool) {
        const normalizedSubmitted = normalizeConceptText(submittedAnswer);
        const exactTrimmed = String(submittedAnswer || "").trim();

        const matched = acceptedPool.some(
            (ans) =>
                exactTrimmed === ans.trim() ||
                normalizeConceptText(ans) === normalizedSubmitted
        );

        if (matched) {
            return {
                outcome: "correct",
                isCorrect: true,
                confidence: 1,
                evaluationMethod: "deterministic",
                feedback: task.explanation || "Correct! Well done."
            };
        }

        return runSemanticEvaluation(task, submittedAnswer, acceptedPool);
    }

    async function evaluateFillInBlank(task, submittedAnswer, acceptedPool) {
        const normSubmitted = normalizeCodeExpression(submittedAnswer);
        const caseInsensitiveAllowed =
            isSqlDomain(task.target_domain) ||
            acceptedPool.every((ans) => isNaturalLanguagePhrase(ans));

        // 1. Exact token-normalised match (preserving case)
        const exactCodeMatch = acceptedPool.some((ans) => {
            const normExpected = normalizeCodeExpression(ans);
            if (normExpected === normSubmitted) return true;
            if (caseInsensitiveAllowed) {
                return (
                    normExpected.toLowerCase() === normSubmitted.toLowerCase() ||
                    normalizeConceptText(ans) === normalizeConceptText(submittedAnswer)
                );
            }
            return false;
        });

        if (exactCodeMatch) {
            return {
                outcome: "correct",
                isCorrect: true,
                confidence: 1,
                evaluationMethod: "deterministic",
                feedback: task.explanation || "Correct! Well done."
            };
        }

        // 2. Do not blindly accept case mismatches on case-sensitive code tokens (e.g. `False` vs `false`).
        if (!caseInsensitiveAllowed && isSingleCodeTokenCaseMismatch(submittedAnswer, acceptedPool)) {
            return {
                outcome: "incorrect",
                isCorrect: false,
                confidence: 1,
                evaluationMethod: "deterministic",
                feedback: "Not quite. Check the exact casing required by this language and try again."
            };
        }

        return runSemanticEvaluation(task, submittedAnswer, acceptedPool);
    }

    async function evaluateCodeReading(task, submittedAnswer, acceptedPool) {
        const normSubmitted = normalizeConsoleOutput(submittedAnswer);
        const unquotedSubmitted = stripMatchingOuterQuotes(normSubmitted);

        const matched = acceptedPool.some((ans) => {
            const normExpected = normalizeConsoleOutput(ans);
            const unquotedExpected = stripMatchingOuterQuotes(normExpected);
            if (normExpected === normSubmitted) return true;
            // Allow matching string output with or without surrounding display quotes (e.g. "object" vs object)
            if (
                !normExpected.includes("\n") &&
                !normSubmitted.includes("\n") &&
                unquotedExpected === unquotedSubmitted
            ) {
                return true;
            }
            if (isNaturalLanguagePhrase(ans) && normalizeConceptText(ans) === normalizeConceptText(submittedAnswer)) {
                return true;
            }
            return false;
        });

        if (matched) {
            return {
                outcome: "correct",
                isCorrect: true,
                confidence: 1,
                evaluationMethod: "deterministic",
                feedback: task.explanation || "Correct! Well done."
            };
        }

        // For simple concrete values/outputs where both expected and submitted are concrete literals,
        // reject deterministically to preserve meaningful value/ordering/casing differences without calling Gemini.
        if (
            acceptedPool.every((ans) => isSimpleValueOutput(ans)) &&
            isSimpleValueOutput(submittedAnswer)
        ) {
            return {
                outcome: "incorrect",
                isCorrect: false,
                confidence: 1,
                evaluationMethod: "deterministic",
                feedback: "Not quite. Trace each line carefully and check the exact value or order."
            };
        }

        return runSemanticEvaluation(task, submittedAnswer, acceptedPool);
    }

    async function evaluateOutputPrediction(task, submittedAnswer, acceptedPool) {
        const normSubmitted = normalizeConsoleOutput(submittedAnswer);
        const unquotedSubmitted = stripMatchingOuterQuotes(normSubmitted);

        const matched = acceptedPool.some((ans) => {
            const normExpected = normalizeConsoleOutput(ans);
            if (normExpected === normSubmitted) return true;
            // Allow matching a single-line printed string with or without surrounding quotes
            if (
                !normExpected.includes("\n") &&
                !normSubmitted.includes("\n") &&
                !/^\d+(\.\d+)?$/.test(normExpected) &&
                stripMatchingOuterQuotes(normExpected) === unquotedSubmitted
            ) {
                return true;
            }
            return false;
        });

        if (matched) {
            return {
                outcome: "correct",
                isCorrect: true,
                confidence: 1,
                evaluationMethod: "deterministic",
                feedback: task.explanation || "Correct! Well done."
            };
        }

        // Only use semantic evaluation for descriptive error/behaviour expectations (e.g. "Throws a TypeError").
        const expectsDescriptive = acceptedPool.some(
            (ans) => DESCRIPTIVE_OUTPUT_HINTS.test(ans) || isNaturalLanguagePhrase(ans)
        );
        if (expectsDescriptive) {
            return runSemanticEvaluation(task, submittedAnswer, acceptedPool);
        }

        return {
            outcome: "incorrect",
            isCorrect: false,
            confidence: 1,
            evaluationMethod: "deterministic",
            feedback: "Not quite. Check the exact values, types, and order printed by the code."
        };
    }

    async function evaluateBugFix(task, submittedAnswer, acceptedPool) {
        const normSubmitted = normalizeCodeExpression(submittedAnswer);

        // Immediately reject if the student resubmitted the unchanged buggy snippet.
        if (task.code_snippet) {
            const normBuggy = normalizeCodeExpression(task.code_snippet);
            if (normBuggy && normSubmitted === normBuggy) {
                return {
                    outcome: "incorrect",
                    isCorrect: false,
                    confidence: 1,
                    evaluationMethod: "deterministic",
                    feedback: "That matches the original snippet — update the part causing the bug and try again."
                };
            }
        }

        // Deterministic full normalized equivalence ONLY (never substring matching!).
        const exactFixMatch = acceptedPool.some((ans) => {
            const normExpected = normalizeCodeExpression(ans);
            return Boolean(normExpected) && normExpected === normSubmitted;
        });

        if (exactFixMatch) {
            return {
                outcome: "correct",
                isCorrect: true,
                confidence: 1,
                evaluationMethod: "deterministic",
                feedback: task.explanation || "Correct! That fixes the bug."
            };
        }

        return runSemanticEvaluation(task, submittedAnswer, acceptedPool);
    }

    async function evaluateLogicExercise(task, submittedAnswer, acceptedPool) {
        const normConceptSubmitted = normalizeConceptText(submittedAnswer);
        const normCodeSubmitted = normalizeCodeExpression(submittedAnswer);
        const normBigOSubmitted = normalizeBigO(submittedAnswer);

        const matched = acceptedPool.some((ans) => {
            if (normalizeConceptText(ans) === normConceptSubmitted) return true;
            if (normCodeSubmitted && normalizeCodeExpression(ans) === normCodeSubmitted) return true;
            const normBigOExpected = normalizeBigO(ans);
            if (normBigOExpected && normBigOSubmitted && normBigOExpected === normBigOSubmitted) {
                return true;
            }
            return false;
        });

        if (matched) {
            return {
                outcome: "correct",
                isCorrect: true,
                confidence: 1,
                evaluationMethod: "deterministic",
                feedback: task.explanation || "Correct! Well done."
            };
        }

        return runSemanticEvaluation(task, submittedAnswer, acceptedPool);
    }

    async function evaluateTaskAnswer(task, submittedAnswer) {
        const trimmed = String(submittedAnswer || "").trim();
        if (!trimmed) {
            return {
                outcome: "incorrect",
                isCorrect: false,
                confidence: 1,
                evaluationMethod: "deterministic",
                feedback: "Please enter or select an answer before submitting."
            };
        }

        const acceptedPool = collectAcceptedPool(task);
        if (acceptedPool.length === 0) {
            return {
                outcome: "uncertain",
                isCorrect: false,
                confidence: null,
                evaluationMethod: "fallback",
                feedback: "This exercise cannot be evaluated automatically right now."
            };
        }

        switch (task.task_type) {
            case "multiple_choice":
                return evaluateMultipleChoice(task, trimmed);
            case "concept_recall":
                return evaluateConceptRecall(task, trimmed, acceptedPool);
            case "fill_in_blank":
                return evaluateFillInBlank(task, trimmed, acceptedPool);
            case "code_reading":
                return evaluateCodeReading(task, trimmed, acceptedPool);
            case "output_prediction":
                return evaluateOutputPrediction(task, trimmed, acceptedPool);
            case "bug_fix":
                return evaluateBugFix(task, trimmed, acceptedPool);
            case "logic_exercise":
                return evaluateLogicExercise(task, trimmed, acceptedPool);
            default:
                return evaluateConceptRecall(task, trimmed, acceptedPool);
        }
    }

    /**
     * Full server-side submission flow:
     * 1. Retrieves task strictly for `userId` and ensures it is still open (`available`/`consumed`).
     * 2. Evaluates answer using deterministic-first + Gemini-assisted strategy.
     * 3. ONLY marks the task `completed`, logs telemetry, and triggers replenishment when `isCorrect === true`.
     */
    async function submitAndEvaluateTaskAnswer(
        db,
        {
            userId,
            taskId,
            submittedAnswer,
            source = "dashboard",
            targetUrl = null,
            responseLatencyMs = null
        }
    ) {
        const task = await getMicroTaskByIdForUser(db, { userId, taskId });
        if (!task) {
            throw new AppError("Micro-task not found for this user", {
                statusCode: 404,
                code: "TASK_NOT_FOUND"
            });
        }

        if (task.status === "completed") {
            throw new AppError("This exercise has already been completed.", {
                statusCode: 409,
                code: "TASK_ALREADY_COMPLETED"
            });
        }

        if (task.status !== "available" && task.status !== "consumed") {
            throw new AppError("This exercise is no longer available for submission.", {
                statusCode: 409,
                code: "TASK_NOT_AVAILABLE"
            });
        }

        const [evaluation, attemptCount, user] = await Promise.all([
            evaluateTaskAnswer(task, submittedAnswer),
            incrementMicroTaskAttemptCount(db, { userId, taskId }),
            getUserProfileById(db, userId, { now: nowFn() })
        ]);
        const weekProfile = getShapingWeekProfile(user?.current_shaping_week || 1);

        if (!evaluation.isCorrect) {
            return {
                taskId,
                outcome: evaluation.outcome,
                isCorrect: false,
                confidence: evaluation.confidence,
                evaluationMethod: evaluation.evaluationMethod,
                feedback: evaluation.feedback,
                attemptCount,
                shapingWeek: weekProfile.week,
                shapingWeekProfile: toClientProgressionProfile(weekProfile.week),
                workspaceTransitionMode: weekProfile.workspaceTransitionMode,
                explanation: null,
                reflectionPrompt: null,
                task: null
            };
        }

        // Commit task completion and extension interception telemetry atomically inside a transaction
        // with a deterministic clientEventId so retries cannot double-record or silently lose the event.
        const updatedRow = await withTransaction(db, async (tx) => {
            const row = await updateMicroTaskStatus(tx, {
                userId,
                taskId,
                status: "completed",
                allowedCurrentStatuses: ["available", "consumed"]
            });

            if (!row) {
                return null;
            }

            if (
                source === "extension" &&
                analyticsService &&
                typeof analyticsService.recordInterceptionEvent === "function"
            ) {
                await analyticsService.recordInterceptionEvent(tx, {
                    userId,
                    taskId,
                    clientEventId: `ext_completed:${taskId}`,
                    targetUrl: targetUrl || "TARGET_FEED",
                    interactionStatus: "completed",
                    shapingWeek: weekProfile.week,
                    responseLatencyMs:
                        Number.isFinite(responseLatencyMs) && responseLatencyMs >= 0
                            ? Math.round(responseLatencyMs)
                            : null
                });
            }

            return row;
        });

        if (!updatedRow) {
            throw new AppError("This exercise has already been completed.", {
                statusCode: 409,
                code: "TASK_ALREADY_COMPLETED"
            });
        }

        if (
            taskGenerationService &&
            typeof taskGenerationService.triggerReplenishmentAsync === "function"
        ) {
            taskGenerationService.triggerReplenishmentAsync(db, {
                userId,
                trigger: "task_completed"
            });
        }

        return {
            taskId,
            outcome: "correct",
            isCorrect: true,
            confidence: evaluation.confidence,
            evaluationMethod: evaluation.evaluationMethod,
            feedback: evaluation.feedback,
            attemptCount,
            shapingWeek: weekProfile.week,
            shapingWeekProfile: toClientProgressionProfile(weekProfile.week),
            workspaceTransitionMode: weekProfile.workspaceTransitionMode,
            targetWorkspaceUri:
                user?.preferred_workspace_uri || updatedRow.target_workspace_uri || "vscode://",
            explanation: updatedRow.explanation ?? null,
            reflectionPrompt: updatedRow.reflection_prompt ?? null,
            task: dbRowToExtensionTask(updatedRow)
        };
    }

    async function recordPostTaskAction(
        db,
        { userId, taskId, action, justificationText = null }
    ) {
        const [task, user] = await Promise.all([
            getMicroTaskByIdForUser(db, { userId, taskId }),
            getUserProfileById(db, userId, { now: nowFn() })
        ]);

        if (!task) {
            throw new AppError("Micro-task not found for this user", {
                statusCode: 404,
                code: "TASK_NOT_FOUND"
            });
        }

        const weekProfile = getShapingWeekProfile(user?.current_shaping_week || 1);
        const trimmedJustification =
            typeof justificationText === "string" ? justificationText.trim() : "";

        if (
            weekProfile.postTaskRouting?.requireWrittenJustification &&
            action === "continue_browsing" &&
            trimmedJustification.length === 0
        ) {
            throw new AppError(
                "A written justification is required in Week 3 before continuing browsing.",
                {
                    statusCode: 400,
                    code: "JUSTIFICATION_REQUIRED"
                }
            );
        }

        const event = await recordPostTaskActionForIntervention(db, {
            userId,
            taskId,
            shapingWeek: weekProfile.week,
            postTaskAction: action,
            justificationText: trimmedJustification || null
        });

        return {
            ok: true,
            taskId,
            shapingWeek: weekProfile.week,
            shapingWeekProfile: toClientProgressionProfile(weekProfile.week),
            workspaceTransitionMode: weekProfile.workspaceTransitionMode,
            action,
            justificationText: trimmedJustification || null,
            workspaceUri:
                user?.preferred_workspace_uri || task.target_workspace_uri || "vscode://",
            eventId: event?.event_id || null
        };
    }

    return {
        evaluateTaskAnswer,
        submitAndEvaluateTaskAnswer,
        recordPostTaskAction
    };
}
