/**
 * Database queries for interception events and behavioural telemetry sessions.
 */

export async function insertInterceptionEvent(
    db,
    {
        userId,
        taskId = null,
        targetUrl,
        triggerTimestamp = null,
        interactionStatus,
        responseLatencyMs = null,
        shapingWeek = null,
        postTaskAction = null,
        justificationText = null
    }
) {
    const result = await db.query(
        `INSERT INTO interception_events (
            user_id, task_id, target_url, trigger_timestamp, interaction_status,
            response_latency_ms, shaping_week, post_task_action, justification_text
        ) VALUES ($1, $2, $3, COALESCE($4::timestamptz, NOW()), $5, $6, $7, $8, $9)
        RETURNING event_id, user_id, task_id, target_url, trigger_timestamp, interaction_status,
                  response_latency_ms, shaping_week, post_task_action, justification_text, created_at`,
        [
            userId,
            taskId,
            targetUrl,
            triggerTimestamp,
            interactionStatus,
            responseLatencyMs,
            shapingWeek,
            postTaskAction,
            justificationText
        ]
    );

    return result.rows[0];
}

export async function recordPostTaskActionForIntervention(
    db,
    { userId, taskId, shapingWeek = null, postTaskAction, justificationText = null }
) {
    const updated = await db.query(
        `UPDATE interception_events
         SET post_task_action = $3,
             justification_text = COALESCE($4, justification_text),
             shaping_week = COALESCE($5, shaping_week)
         WHERE event_id = (
             SELECT event_id
             FROM interception_events
             WHERE user_id = $1
               AND task_id = $2
               AND interaction_status = 'completed'
             ORDER BY trigger_timestamp DESC, created_at DESC
             LIMIT 1
         )
         RETURNING event_id, user_id, task_id, target_url, trigger_timestamp, interaction_status,
                   response_latency_ms, shaping_week, post_task_action, justification_text, created_at`,
        [userId, taskId, postTaskAction, justificationText, shapingWeek]
    );

    if (updated.rows[0]) {
        return updated.rows[0];
    }

    return insertInterceptionEvent(db, {
        userId,
        taskId,
        targetUrl: "TARGET_FEED",
        interactionStatus: "completed",
        shapingWeek,
        postTaskAction,
        justificationText
    });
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

export async function upsertScrollReflectionEvent(
    db,
    {
        userId,
        reflectionId,
        shapingWeek,
        targetFeed,
        continuousDurationMs,
        requireTaskPivot = false,
        responseChoice = null,
        triggeredAt = null,
        respondedAt = null
    }
) {
    const result = await db.query(
        `INSERT INTO scroll_reflection_events (
            user_id, reflection_id, shaping_week, target_feed, continuous_duration_ms,
            require_task_pivot, response_choice, triggered_at, responded_at
        ) VALUES (
            $1, $2, $3, $4, $5,
            $6, $7, COALESCE($8::timestamptz, NOW()), $9::timestamptz
        )
        ON CONFLICT (user_id, reflection_id)
        DO UPDATE SET
            continuous_duration_ms = GREATEST(scroll_reflection_events.continuous_duration_ms, EXCLUDED.continuous_duration_ms),
            response_choice = COALESCE(EXCLUDED.response_choice, scroll_reflection_events.response_choice),
            responded_at = COALESCE(EXCLUDED.responded_at, scroll_reflection_events.responded_at),
            updated_at = NOW()
        RETURNING event_id, user_id, reflection_id, shaping_week, target_feed, continuous_duration_ms,
                  require_task_pivot, response_choice, triggered_at, responded_at, created_at, updated_at`,
        [
            userId,
            reflectionId,
            shapingWeek,
            targetFeed,
            Math.max(0, Math.round(Number(continuousDurationMs) || 0)),
            Boolean(requireTaskPivot),
            responseChoice ?? null,
            triggeredAt ?? null,
            respondedAt ?? null
        ]
    );

    return result.rows[0];
}

export async function getScrollReflectionEventsForUser(db, userId, limit = 50) {
    const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
    const result = await db.query(
        `SELECT event_id, user_id, reflection_id, shaping_week, target_feed, continuous_duration_ms,
                require_task_pivot, response_choice, triggered_at, responded_at, created_at, updated_at
         FROM scroll_reflection_events
         WHERE user_id = $1
         ORDER BY triggered_at DESC, created_at DESC
         LIMIT $2`,
        [userId, safeLimit]
    );
    return result.rows;
}

export async function upsertWorkspaceLaunchEvent(
    db,
    {
        userId,
        launchId,
        taskId = null,
        sessionId = null,
        shapingWeek,
        targetFeed = null,
        workspaceUri,
        launchSource = "post_task_overlay",
        launchOutcome,
        failureReason = null,
        initiatedAt = null,
        resolvedAt = null,
        returnedAt = null
    }
) {
    const result = await db.query(
        `INSERT INTO workspace_launch_events (
            user_id, launch_id, task_id, session_id, shaping_week, target_feed,
            workspace_uri, launch_source, launch_outcome, failure_reason,
            initiated_at, resolved_at, returned_at
        ) VALUES (
            $1, $2, $3, $4, $5, $6,
            $7, $8, $9, $10,
            COALESCE($11::timestamptz, NOW()), $12::timestamptz, $13::timestamptz
        )
        ON CONFLICT (user_id, launch_id)
        DO UPDATE SET
            launch_outcome = CASE
                WHEN workspace_launch_events.launch_outcome = 'returned_to_browser'
                     AND EXCLUDED.launch_outcome = 'initiated'
                    THEN workspace_launch_events.launch_outcome
                ELSE EXCLUDED.launch_outcome
            END,
            failure_reason = COALESCE(EXCLUDED.failure_reason, workspace_launch_events.failure_reason),
            resolved_at = COALESCE(EXCLUDED.resolved_at, workspace_launch_events.resolved_at),
            returned_at = COALESCE(EXCLUDED.returned_at, workspace_launch_events.returned_at),
            updated_at = NOW()
        RETURNING event_id, user_id, launch_id, task_id, session_id, shaping_week, target_feed,
                  workspace_uri, launch_source, launch_outcome, failure_reason,
                  initiated_at, resolved_at, returned_at, created_at, updated_at`,
        [
            userId,
            launchId,
            taskId ?? null,
            sessionId ?? null,
            shapingWeek,
            targetFeed ?? null,
            workspaceUri,
            launchSource,
            launchOutcome,
            failureReason ?? null,
            initiatedAt ?? null,
            resolvedAt ?? null,
            returnedAt ?? null
        ]
    );

    return result.rows[0];
}

export async function getWorkspaceLaunchEventsForUser(db, userId, limit = 50) {
    const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
    const result = await db.query(
        `SELECT event_id, user_id, launch_id, task_id, session_id, shaping_week, target_feed,
                workspace_uri, launch_source, launch_outcome, failure_reason,
                initiated_at, resolved_at, returned_at, created_at, updated_at
         FROM workspace_launch_events
         WHERE user_id = $1
         ORDER BY initiated_at DESC, created_at DESC
         LIMIT $2`,
        [userId, safeLimit]
    );
    return result.rows;
}
