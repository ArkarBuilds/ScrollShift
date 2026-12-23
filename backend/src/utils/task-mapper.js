/**
 * Maps between PostgreSQL `micro_tasks` rows (WP2 schema) and client-facing
 * dashboard / Chrome extension task payloads.
 *
 * Security / integrity rule:
 *   `expected_answer`, `accepted_answers`, and `evaluation_criteria` are NEVER
 *   exposed in client-facing payloads unless `includeEvaluationData: true` is
 *   explicitly requested for internal server-side use.
 *   `explanation` is only included once a task is `completed` (or when explicitly
 *   returned by the evaluation endpoint after a correct submission).
 */

export function dbRowToExtensionTask(row, { includeEvaluationData = false } = {}) {
    if (!row || typeof row !== "object") {
        return null;
    }

    const status = row.status ?? "available";
    const isCompleted = status === "completed";

    const payload = {
        task_id: row.task_id,
        user_id: row.user_id ?? null,
        target_domain: row.target_domain,
        skill_tier: row.skill_tier,
        task_type: row.task_type,
        prompt: row.prompt_text,
        code_snippet: row.code_snippet ?? null,
        options: Array.isArray(row.options) ? row.options : null,
        estimated_duration_sec: row.est_duration_sec,
        target_workspace_uri: row.target_workspace_uri ?? "vscode://",
        learning_objective: row.learning_objective ?? null,
        difficulty: row.difficulty ?? null,
        shaping_week: row.shaping_week ?? null,
        explanation: isCompleted || includeEvaluationData ? (row.explanation ?? null) : null,
        reflection_prompt: isCompleted || includeEvaluationData ? (row.reflection_prompt ?? null) : null,
        status,
        created_at: row.created_at ? new Date(row.created_at).toISOString() : null
    };

    if (includeEvaluationData) {
        payload.expected_answer = row.expected_answer;
        payload.accepted_answers = Array.isArray(row.accepted_answers) ? row.accepted_answers : [];
        payload.evaluation_criteria = row.evaluation_criteria ?? null;
    }

    return payload;
}

export function extensionTaskToDbInput(task) {
    if (!task || typeof task !== "object") {
        return null;
    }

    return {
        task_id: task.task_id ?? null,
        user_id: task.user_id ?? null,
        target_domain: task.target_domain,
        skill_tier: task.skill_tier,
        task_type: task.task_type ?? "multiple_choice",
        prompt_text: task.prompt ?? task.prompt_text,
        code_snippet: task.code_snippet ?? null,
        options: Array.isArray(task.options) ? task.options : null,
        expected_answer: task.expected_answer,
        accepted_answers: Array.isArray(task.accepted_answers) ? task.accepted_answers : null,
        evaluation_criteria: task.evaluation_criteria ?? null,
        est_duration_sec: task.estimated_duration_sec ?? task.est_duration_sec,
        target_workspace_uri: task.target_workspace_uri ?? "vscode://",
        learning_objective: task.learning_objective ?? null,
        difficulty: task.difficulty ?? null,
        shaping_week: task.shaping_week ?? null,
        explanation: task.explanation ?? null,
        reflection_prompt: task.reflection_prompt ?? null,
        source: task.source ?? "gemini"
    };
}
