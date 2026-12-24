/**
 * Database queries for micro-task persistence, inventory tracking, history, and extension sync.
 * Every query is strictly scoped to `user_id` for user-level isolation.
 */

const TASK_COLUMNS = `
    task_id, user_id, target_domain, skill_tier, task_type, prompt_text,
    code_snippet, options, expected_answer, accepted_answers, evaluation_criteria,
    est_duration_sec, target_workspace_uri, learning_objective, difficulty,
    shaping_week, explanation, reflection_prompt, source, status, synced_at,
    created_at, updated_at
`;

// Open tasks are only offered and counted in the progression week they were generated for.
// Older rows stay in the table, so existing telemetry can still reference them.
const CURRENT_WEEK_CONDITION =
    "(shaping_week IS NULL OR shaping_week = (SELECT current_shaping_week FROM users WHERE user_id = $1))";

export async function insertMicroTasks(db, userId, tasks) {
    const inserted = [];

    for (const task of tasks) {
        const res = await db.query(
            `INSERT INTO micro_tasks (
                user_id, target_domain, skill_tier, task_type, prompt_text,
                code_snippet, options, expected_answer, accepted_answers, evaluation_criteria,
                est_duration_sec, target_workspace_uri, learning_objective, difficulty,
                shaping_week, explanation, reflection_prompt, source, status
            ) VALUES (
                $1, $2, $3, $4, $5,
                $6, $7::jsonb, $8, $9::jsonb, $10,
                $11, $12, $13, $14,
                $15, $16, $17, $18, 'available'
            )
            RETURNING ${TASK_COLUMNS}`,
            [
                userId,
                task.target_domain,
                task.skill_tier,
                task.task_type,
                task.prompt_text ?? task.prompt,
                task.code_snippet ?? null,
                Array.isArray(task.options) ? JSON.stringify(task.options) : null,
                task.expected_answer,
                Array.isArray(task.accepted_answers) && task.accepted_answers.length > 0
                    ? JSON.stringify(task.accepted_answers)
                    : null,
                task.evaluation_criteria ?? null,
                task.est_duration_sec ?? task.estimated_duration_sec,
                task.target_workspace_uri ?? "vscode://",
                task.learning_objective ?? null,
                task.difficulty ?? null,
                task.shaping_week ?? null,
                task.explanation ?? null,
                task.reflection_prompt ?? null,
                task.source ?? "gemini"
            ]
        );
        inserted.push(res.rows[0]);
    }

    return inserted;
}

export async function getMicroTaskByIdForUser(db, { userId, taskId }) {
    const result = await db.query(
        `SELECT ${TASK_COLUMNS}
         FROM micro_tasks
         WHERE user_id = $1
           AND task_id = $2`,
        [userId, taskId]
    );

    return result.rows[0] || null;
}

export async function getAvailableTasksForUser(db, { userId, limit = 20, targetDomain, taskType } = {}) {
    const conditions = ["user_id = $1", "status = 'available'", CURRENT_WEEK_CONDITION];
    const params = [userId];

    if (targetDomain) {
        params.push(targetDomain);
        conditions.push(`target_domain = $${params.length}`);
    }

    if (taskType) {
        params.push(taskType);
        conditions.push(`task_type = $${params.length}`);
    }

    params.push(limit);

    const result = await db.query(
        `SELECT ${TASK_COLUMNS}
         FROM micro_tasks
         WHERE ${conditions.join(" AND ")}
         ORDER BY created_at ASC
         LIMIT $${params.length}`,
        params
    );

    return result.rows;
}

export async function getTaskHistoryForUser(db, { userId, limit = 50, status } = {}) {
    // Resolved tasks are history from every week; open ones only from the current week.
    const conditions = ["user_id = $1", `(status IN ('completed', 'dismissed') OR ${CURRENT_WEEK_CONDITION})`];
    const params = [userId];

    if (status) {
        params.push(status);
        conditions.push(`status = $${params.length}`);
    }

    params.push(limit);

    const result = await db.query(
        `SELECT ${TASK_COLUMNS}
         FROM micro_tasks
         WHERE ${conditions.join(" AND ")}
         ORDER BY created_at DESC
         LIMIT $${params.length}`,
        params
    );

    return result.rows;
}

export async function getRecentPromptsForUser(db, userId, limit = 50) {
    const result = await db.query(
        `SELECT prompt_text
         FROM micro_tasks
         WHERE user_id = $1
         ORDER BY created_at DESC
         LIMIT $2`,
        [userId, limit]
    );
    return result.rows.map((row) => row.prompt_text);
}

export async function getTaskCountsForUser(db, userId, { currentWeekOnly = false } = {}) {
    const weekFilter = currentWeekOnly
        ? `AND (status IN ('completed', 'dismissed') OR ${CURRENT_WEEK_CONDITION})`
        : "";
    const result = await db.query(
        `SELECT status, COUNT(*)::int AS count
         FROM micro_tasks
         WHERE user_id = $1 ${weekFilter}
         GROUP BY status`,
        [userId]
    );

    const counts = {
        available: 0,
        consumed: 0,
        completed: 0,
        dismissed: 0,
        total: 0
    };

    for (const row of result.rows) {
        if (row.status in counts) {
            counts[row.status] = Number(row.count) || 0;
            counts.total += Number(row.count) || 0;
        }
    }

    return counts;
}

export async function updateMicroTaskStatus(db, { userId, taskId, status, allowedCurrentStatuses = null }) {
    const params = [userId, taskId, status];
    let statusClause = "";

    if (Array.isArray(allowedCurrentStatuses) && allowedCurrentStatuses.length > 0) {
        params.push(allowedCurrentStatuses);
        statusClause = ` AND status = ANY($${params.length}::text[])`;
    }

    const result = await db.query(
        `UPDATE micro_tasks
         SET status = $3,
             updated_at = NOW()
         WHERE user_id = $1
           AND task_id = $2${statusClause}
         RETURNING ${TASK_COLUMNS}`,
        params
    );

    return result.rows[0] || null;
}

export async function incrementMicroTaskAttemptCount(db, { userId, taskId }) {
    const result = await db.query(
        `UPDATE micro_tasks
         SET attempt_count = attempt_count + 1,
             updated_at = NOW()
         WHERE user_id = $1
           AND task_id = $2
         RETURNING attempt_count`,
        [userId, taskId]
    );

    return result.rows[0]?.attempt_count ?? null;
}

export async function deleteAvailableTasksForOtherDomain(db, { userId, targetDomain }) {
    const result = await db.query(
        `DELETE FROM micro_tasks
         WHERE user_id = $1
           AND status = 'available'
           AND LOWER(target_domain) <> LOWER($2)
         RETURNING task_id`,
        [userId, targetDomain]
    );

    return result.rows.length;
}

export async function getAvailableTaskIdsForUser(db, userId) {
    const result = await db.query(
        `SELECT task_id
         FROM micro_tasks
         WHERE user_id = $1
           AND status = 'available'
           AND ${CURRENT_WEEK_CONDITION}`,
        [userId]
    );

    return result.rows.map((row) => row.task_id);
}

export async function getResolvedTaskStatusesForUser(db, { userId, limit = 100 } = {}) {
    const result = await db.query(
        `SELECT task_id, status, updated_at
         FROM micro_tasks
         WHERE user_id = $1
           AND status IN ('completed', 'dismissed')
         ORDER BY updated_at DESC
         LIMIT $2`,
        [userId, limit]
    );

    return result.rows;
}

export async function markTasksAsSynced(db, { userId, taskIds }) {
    if (!Array.isArray(taskIds) || taskIds.length === 0) {
        return [];
    }

    const result = await db.query(
        `UPDATE micro_tasks
         SET synced_at = NOW(),
             updated_at = NOW()
         WHERE user_id = $1
           AND task_id = ANY($2::uuid[])
         RETURNING ${TASK_COLUMNS}`,
        [userId, taskIds]
    );

    return result.rows;
}
