/**
 * Database queries for interception events and behavioural telemetry sessions.
 */

export async function insertInterceptionEvent(
    db,
    { userId, taskId = null, targetUrl, triggerTimestamp = null, interactionStatus, responseLatencyMs = null }
) {
    const result = await db.query(
        `INSERT INTO interception_events (
            user_id, task_id, target_url, trigger_timestamp, interaction_status, response_latency_ms
        ) VALUES ($1, $2, $3, COALESCE($4::timestamptz, NOW()), $5, $6)
        RETURNING event_id, user_id, task_id, target_url, trigger_timestamp, interaction_status, response_latency_ms, created_at`,
        [userId, taskId, targetUrl, triggerTimestamp, interactionStatus, responseLatencyMs]
    );

    return result.rows[0];
}

export async function insertTelemetrySession(
    db,
    {
        userId,
        startTimestamp,
        endTimestamp = null,
        t1DistractionMin = 0,
        t2EducationalMin = 0,
        t3WorkspaceMin = 0,
        wlrFlag = false
    }
) {
    const result = await db.query(
        `INSERT INTO telemetry_sessions (
            user_id, start_timestamp, end_timestamp,
            t1_distraction_min, t2_educational_min, t3_workspace_min, wlr_flag
        ) VALUES ($1, $2, $3, $4, $5, $6, $7)
        RETURNING session_id, user_id, start_timestamp, end_timestamp,
                  t1_distraction_min, t2_educational_min, t3_workspace_min, wlr_flag, created_at`,
        [userId, startTimestamp, endTimestamp, t1DistractionMin, t2EducationalMin, t3WorkspaceMin, wlrFlag]
    );

    return result.rows[0];
}

export async function getInterceptionSummaryForUser(db, userId) {
    const statusResult = await db.query(
        `SELECT interaction_status, COUNT(*)::int AS count,
                ROUND(AVG(response_latency_ms))::int AS avg_latency_ms
         FROM interception_events
         WHERE user_id = $1
         GROUP BY interaction_status`,
        [userId]
    );

    const recentResult = await db.query(
        `SELECT event_id, task_id, target_url, trigger_timestamp, interaction_status, response_latency_ms
         FROM interception_events
         WHERE user_id = $1
         ORDER BY trigger_timestamp DESC
         LIMIT 20`,
        [userId]
    );

    const dailyResult = await db.query(
        `SELECT TO_CHAR(trigger_timestamp AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
                COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE interaction_status = 'completed')::int AS completed,
                COUNT(*) FILTER (WHERE interaction_status = 'dismissed')::int AS dismissed
         FROM interception_events
         WHERE user_id = $1
         GROUP BY day
         ORDER BY day DESC
         LIMIT 14`,
        [userId]
    );

    return {
        byStatus: statusResult.rows,
        recentEvents: recentResult.rows,
        dailyBreakdown: dailyResult.rows.reverse()
    };
}

export async function getTelemetrySessionsSummaryForUser(db, userId) {
    const aggResult = await db.query(
        `SELECT COUNT(*)::int AS session_count,
                COALESCE(SUM(t1_distraction_min), 0)::float AS t1_total_min,
                COALESCE(SUM(t2_educational_min), 0)::float AS t2_total_min,
                COALESCE(SUM(t3_workspace_min), 0)::float AS t3_total_min,
                COUNT(*) FILTER (WHERE wlr_flag = TRUE)::int AS workspace_launch_sessions
         FROM telemetry_sessions
         WHERE user_id = $1`,
        [userId]
    );

    return aggResult.rows[0] || {
        session_count: 0,
        t1_total_min: 0,
        t2_total_min: 0,
        t3_total_min: 0,
        workspace_launch_sessions: 0
    };
}

export async function getInterceptionEventsForAnalytics(db, userId) {
    const result = await db.query(
        `SELECT event_id, task_id, target_url, trigger_timestamp, interaction_status, response_latency_ms
         FROM interception_events
         WHERE user_id = $1
         ORDER BY trigger_timestamp ASC, event_id ASC`,
        [userId]
    );
    return result.rows;
}

export async function getTelemetrySessionsForAnalytics(db, userId) {
    const result = await db.query(
        `SELECT session_id, start_timestamp, end_timestamp,
                COALESCE(t1_distraction_min, 0)::float AS t1_distraction_min,
                COALESCE(t2_educational_min, 0)::float AS t2_educational_min,
                COALESCE(t3_workspace_min, 0)::float AS t3_workspace_min,
                COALESCE(wlr_flag, FALSE) AS wlr_flag
         FROM telemetry_sessions
         WHERE user_id = $1
         ORDER BY start_timestamp ASC, session_id ASC`,
        [userId]
    );
    return result.rows;
}

export async function getResolvedMicroTasksForAnalytics(db, userId) {
    const result = await db.query(
        `SELECT task_id, task_type, status, target_domain, created_at, updated_at
         FROM micro_tasks
         WHERE user_id = $1
           AND status IN ('completed', 'dismissed')
         ORDER BY updated_at ASC, task_id ASC`,
        [userId]
    );
    return result.rows;
}
