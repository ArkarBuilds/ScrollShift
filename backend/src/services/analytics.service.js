import { getTaskCountsForUser } from "../queries/task.queries.js";
import {
    getInterceptionSummaryForUser,
    getTelemetrySessionsSummaryForUser,
    insertInterceptionEvent,
    insertTelemetrySession
} from "../queries/telemetry.queries.js";

/**
 * Computes real behavioural analytics from PostgreSQL telemetry & task data.
 * Never invents metrics: returns `hasData: false` and `null` ratios when insufficient data exists.
 *
 * Focus Stamina Index (CP1 Section 3.8.2):
 *   FSI = ((1.0 * T2 + 2.5 * T3) / (T1 + T2 + T3)) * 100
 */
export function createAnalyticsService() {
    async function recordInterceptionEvent(db, payload) {
        return insertInterceptionEvent(db, payload);
    }

    async function recordTelemetrySession(db, payload) {
        return insertTelemetrySession(db, payload);
    }

    async function getBehaviouralAnalytics(db, { userId }) {
        const [interceptionSummary, sessionAgg, taskCounts] = await Promise.all([
            getInterceptionSummaryForUser(db, userId),
            getTelemetrySessionsSummaryForUser(db, userId),
            getTaskCountsForUser(db, userId)
        ]);

        const statusCounts = {
            pending: 0,
            completed: 0,
            dismissed: 0,
            skipped: 0,
            bypassed: 0,
            hard_blocked: 0
        };
        let totalInterceptions = 0;
        let latencySum = 0;
        let latencyCount = 0;

        for (const row of interceptionSummary.byStatus) {
            const count = Number(row.count) || 0;
            if (row.interaction_status in statusCounts) {
                statusCounts[row.interaction_status] = count;
            }
            totalInterceptions += count;
            if (row.avg_latency_ms !== null && row.avg_latency_ms !== undefined && count > 0) {
                latencySum += Number(row.avg_latency_ms) * count;
                latencyCount += count;
            }
        }

        const t1 = Number(sessionAgg.t1_total_min) || 0;
        const t2 = Number(sessionAgg.t2_total_min) || 0;
        const t3 = Number(sessionAgg.t3_total_min) || 0;
        const totalTrackedMin = t1 + t2 + t3;

        const focusStaminaIndex =
            totalTrackedMin > 0
                ? Number((((1.0 * t2 + 2.5 * t3) / totalTrackedMin) * 100).toFixed(1))
                : null;

        const resolvedTaskInterceptions =
            statusCounts.completed +
            statusCounts.dismissed +
            statusCounts.skipped +
            statusCounts.bypassed;

        const taskCompletionRate =
            resolvedTaskInterceptions > 0
                ? Number(((statusCounts.completed / resolvedTaskInterceptions) * 100).toFixed(1))
                : taskCounts.completed + taskCounts.dismissed > 0
                    ? Number(
                          (
                              (taskCounts.completed / (taskCounts.completed + taskCounts.dismissed)) *
                              100
                          ).toFixed(1)
                      )
                    : null;

        const workspaceLaunchRate =
            Number(sessionAgg.session_count) > 0
                ? Number(
                      (
                          (Number(sessionAgg.workspace_launch_sessions) /
                              Number(sessionAgg.session_count)) *
                          100
                      ).toFixed(1)
                  )
                : null;

        const hasData =
            totalInterceptions > 0 ||
            Number(sessionAgg.session_count) > 0 ||
            taskCounts.completed > 0 ||
            taskCounts.dismissed > 0;

        return {
            userId,
            hasData,
            focusStaminaIndex,
            taskCompletionRate,
            workspaceLaunchRate,
            averageResponseLatencyMs: latencyCount > 0 ? Math.round(latencySum / latencyCount) : null,
            interventions: {
                total: totalInterceptions,
                ...statusCounts
            },
            tasks: taskCounts,
            engagement: {
                sessionCount: Number(sessionAgg.session_count) || 0,
                t1DistractionMin: Number(t1.toFixed(2)),
                t2EducationalMin: Number(t2.toFixed(2)),
                t3WorkspaceMin: Number(t3.toFixed(2)),
                workspaceLaunchSessions: Number(sessionAgg.workspace_launch_sessions) || 0
            },
            dailyProgress: interceptionSummary.dailyBreakdown,
            recentEvents: interceptionSummary.recentEvents
        };
    }

    return {
        recordInterceptionEvent,
        recordTelemetrySession,
        getBehaviouralAnalytics
    };
}
