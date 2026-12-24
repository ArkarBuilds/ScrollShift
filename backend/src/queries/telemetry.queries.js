import { withTransaction } from "../config/database.js";

/**
 * Database queries for interception events and behavioural telemetry sessions.
 */

const INTERCEPTION_EVENT_COLUMNS = `
    event_id, user_id, task_id, client_event_id, target_url, trigger_timestamp, interaction_status,
    response_latency_ms, shaping_week, post_task_action, justification_text, created_at
`;

const TELEMETRY_SESSION_COLUMNS = `
    session_id, user_id, client_session_id, start_timestamp, end_timestamp,
    t1_distraction_min, t2_educational_min, t3_workspace_min, wlr_flag, created_at
`;

export async function insertInterceptionEventIdempotent(
    db,
    {
        userId,
        taskId = null,
        clientEventId = null,
        targetUrl,
        triggerTimestamp = null,
        interactionStatus,
        responseLatencyMs = null,
        shapingWeek = null,
        postTaskAction = null,
        justificationText = null
    }
) {
    const normalizedClientEventId =
        typeof clientEventId === "string" && clientEventId.trim() ? clientEventId.trim() : null;

    if (!normalizedClientEventId) {
        const result = await db.query(
            `INSERT INTO interception_events (
                user_id, task_id, client_event_id, target_url, trigger_timestamp, interaction_status,
                response_latency_ms, shaping_week, post_task_action, justification_text
            ) VALUES ($1, $2, NULL, $3, COALESCE($4::timestamptz, NOW()), $5, $6, $7, $8, $9)
            RETURNING ${INTERCEPTION_EVENT_COLUMNS}`,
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
        return { event: result.rows[0], duplicate: false };
    }

    const inserted = await db.query(
        `INSERT INTO interception_events (
            user_id, task_id, client_event_id, target_url, trigger_timestamp, interaction_status,
            response_latency_ms, shaping_week, post_task_action, justification_text
        ) VALUES ($1, $2, $3, $4, COALESCE($5::timestamptz, NOW()), $6, $7, $8, $9, $10)
        ON CONFLICT (user_id, client_event_id) WHERE client_event_id IS NOT NULL DO NOTHING
        RETURNING ${INTERCEPTION_EVENT_COLUMNS}`,
        [
            userId,
            taskId,
            normalizedClientEventId,
            targetUrl,
            triggerTimestamp,
            interactionStatus,
            responseLatencyMs,
            shapingWeek,
            postTaskAction,
            justificationText
        ]
    );

    if (inserted.rows[0]) {
        return { event: inserted.rows[0], duplicate: false };
    }

    const existing = await db.query(
        `SELECT ${INTERCEPTION_EVENT_COLUMNS}
         FROM interception_events
         WHERE user_id = $1 AND client_event_id = $2
         LIMIT 1`,
        [userId, normalizedClientEventId]
    );
    return { event: existing.rows[0] || null, duplicate: true };
}

export async function insertInterceptionEvent(db, payload) {
    const { event } = await insertInterceptionEventIdempotent(db, payload);
    return event;
}

export async function recordPostTaskActionForIntervention(
    db,
    { userId, taskId, shapingWeek = null, postTaskAction, justificationText = null }
) {
    return withTransaction(db, async (tx) => {
        // Serialize concurrent post-task updates per user so duplicate synthetic rows cannot form.
        await tx.query(`SELECT user_id FROM users WHERE user_id = $1 FOR UPDATE`, [userId]);

        const updated = await tx.query(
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
             RETURNING ${INTERCEPTION_EVENT_COLUMNS}`,
            [userId, taskId, postTaskAction, justificationText, shapingWeek]
        );

        if (updated.rows[0]) {
            return updated.rows[0];
        }

        return insertInterceptionEvent(tx, {
            userId,
            taskId,
            clientEventId: `post_task:${taskId}`,
            targetUrl: "TARGET_FEED",
            interactionStatus: "completed",
            shapingWeek,
            postTaskAction,
            justificationText
        });
    });
}

export async function insertTelemetrySessionIdempotent(
    db,
    {
        userId,
        clientSessionId = null,
        startTimestamp,
        endTimestamp = null,
        t1DistractionMin = 0,
        t2EducationalMin = 0,
        t3WorkspaceMin = 0,
        wlrFlag = false
    }
) {
    const normalizedClientSessionId =
        typeof clientSessionId === "string" && clientSessionId.trim()
            ? clientSessionId.trim()
            : null;

    if (!normalizedClientSessionId) {
        const result = await db.query(
            `INSERT INTO telemetry_sessions (
                user_id, client_session_id, start_timestamp, end_timestamp,
                t1_distraction_min, t2_educational_min, t3_workspace_min, wlr_flag
            ) VALUES ($1, NULL, $2, $3, $4, $5, $6, $7)
            RETURNING ${TELEMETRY_SESSION_COLUMNS}`,
            [userId, startTimestamp, endTimestamp, t1DistractionMin, t2EducationalMin, t3WorkspaceMin, wlrFlag]
        );
        return { session: result.rows[0], duplicate: false };
    }

    const inserted = await db.query(
        `INSERT INTO telemetry_sessions (
            user_id, client_session_id, start_timestamp, end_timestamp,
            t1_distraction_min, t2_educational_min, t3_workspace_min, wlr_flag
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (user_id, client_session_id) WHERE client_session_id IS NOT NULL DO NOTHING
        RETURNING ${TELEMETRY_SESSION_COLUMNS}`,
        [
            userId,
            normalizedClientSessionId,
            startTimestamp,
            endTimestamp,
            t1DistractionMin,
            t2EducationalMin,
            t3WorkspaceMin,
            wlrFlag
        ]
    );

    if (inserted.rows[0]) {
        return { session: inserted.rows[0], duplicate: false };
    }

    const existing = await db.query(
        `SELECT ${TELEMETRY_SESSION_COLUMNS}
         FROM telemetry_sessions
         WHERE user_id = $1 AND client_session_id = $2
         LIMIT 1`,
        [userId, normalizedClientSessionId]
    );
    return { session: existing.rows[0] || null, duplicate: true };
}

export async function insertTelemetrySession(db, payload) {
    const { session } = await insertTelemetrySessionIdempotent(db, payload);
    return session;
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
        `SELECT event_id, task_id, target_url, trigger_timestamp, interaction_status, response_latency_ms,
                post_task_action
         FROM interception_events
         WHERE user_id = $1
         ORDER BY trigger_timestamp ASC, event_id ASC`,
        [userId]
    );
    return result.rows;
}

// Launches started from the post-task screen. A task counts as failed only if no launch got further.
export async function getPostTaskLaunchesForAnalytics(db, userId) {
    const result = await db.query(
        `SELECT task_id, BOOL_AND(launch_outcome = 'failed') AS all_failed
         FROM workspace_launch_events
         WHERE user_id = $1 AND launch_source = 'post_task_overlay' AND task_id IS NOT NULL
         GROUP BY task_id`,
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
            response_choice = COALESCE(scroll_reflection_events.response_choice, EXCLUDED.response_choice),
            responded_at = COALESCE(scroll_reflection_events.responded_at, EXCLUDED.responded_at),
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
                WHEN (
                    CASE workspace_launch_events.launch_outcome
                        WHEN 'returned_to_browser' THEN 4
                        WHEN 'apparently_opened' THEN 3
                        WHEN 'outcome_unknown' THEN 2
                        WHEN 'failed' THEN 2
                        ELSE 1
                    END
                ) > (
                    CASE EXCLUDED.launch_outcome
                        WHEN 'returned_to_browser' THEN 4
                        WHEN 'apparently_opened' THEN 3
                        WHEN 'outcome_unknown' THEN 2
                        WHEN 'failed' THEN 2
                        ELSE 1
                    END
                )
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
