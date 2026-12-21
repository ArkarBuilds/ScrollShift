/**
 * Maps between PostgreSQL `micro_tasks` rows (WP2 schema) and the
 * WP1 Chrome extension payload shape (task-vault.js / Proposal Listing 3.1).
 *
 * PostgreSQL field     <-> Extension field
 * -----------------------------------------
 * task_id              <-> task_id
 * user_id              <-> user_id
 * target_domain        <-> target_domain
 * skill_tier           <-> skill_tier
 * task_type            <-> task_type
 * prompt_text          <-> prompt
 * code_snippet         <-> code_snippet
 * options (JSONB)      <-> options (string[] | null)
 * expected_answer      <-> expected_answer
 * est_duration_sec     <-> estimated_duration_sec
 * target_workspace_uri <-> target_workspace_uri
 */

export function dbRowToExtensionTask(row) {
    if (!row || typeof row !== "object") {
        return null;
    }

    return {
        task_id: row.task_id,
        user_id: row.user_id ?? null,
        target_domain: row.target_domain,
        skill_tier: row.skill_tier,
        task_type: row.task_type,
        prompt: row.prompt_text,
        code_snippet: row.code_snippet ?? null,
        options: Array.isArray(row.options) ? row.options : null,
        expected_answer: row.expected_answer,
        estimated_duration_sec: row.est_duration_sec,
        target_workspace_uri: row.target_workspace_uri ?? "vscode://"
    };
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
        est_duration_sec: task.estimated_duration_sec ?? task.est_duration_sec,
        target_workspace_uri: task.target_workspace_uri ?? "vscode://"
    };
}
