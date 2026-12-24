import { Router } from "express";
import { z } from "zod";
import { createTelemetryController } from "../controllers/telemetry.controller.js";
import { createUserContextMiddleware } from "../middleware/user-context.middleware.js";
import { validateRequest } from "../middleware/validation.middleware.js";
import { AUTH_TOKEN_SCOPES } from "../services/auth-token.service.js";

const eventBodySchema = z.object({
    clientEventId: z.string().trim().min(1).max(120).optional(),
    taskId: z.string().uuid().nullable().optional(),
    targetUrl: z.string().trim().min(1),
    triggerTimestamp: z.string().datetime({ offset: true }).optional(),
    interactionStatus: z.enum([
        "pending",
        "completed",
        "dismissed",
        "skipped",
        "bypassed",
        "hard_blocked"
    ]),
    responseLatencyMs: z.number().int().min(0).nullable().optional(),
    shapingWeek: z.number().int().min(1).max(4).nullable().optional(),
    postTaskAction: z.string().trim().max(40).nullable().optional(),
    justificationText: z.string().trim().max(1000).nullable().optional()
});

const sessionBodySchema = z
    .object({
        clientSessionId: z.string().trim().min(1).max(120).optional(),
        startTimestamp: z.string().datetime({ offset: true }),
        endTimestamp: z.string().datetime({ offset: true }).nullable().optional(),
        t1DistractionMin: z.number().min(0).optional(),
        t2EducationalMin: z.number().min(0).optional(),
        t3WorkspaceMin: z.number().min(0).optional(),
        wlrFlag: z.boolean().optional()
    })
    .refine(
        (data) => {
            if (!data.endTimestamp) {
                return true;
            }
            const startMs = Date.parse(data.startTimestamp);
            const endMs = Date.parse(data.endTimestamp);
            return Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs;
        },
        {
            message: "endTimestamp must be greater than or equal to startTimestamp",
            path: ["endTimestamp"]
        }
    );

const analyticsQuerySchema = z.object({
    range: z.enum(["7d", "30d", "all"]).optional(),
    timezone: z.string().trim().min(1).optional()
});

const reflectionBodySchema = z.object({
    reflectionId: z.string().trim().min(1).max(100),
    shapingWeek: z.number().int().min(1).max(4),
    targetFeed: z.string().trim().min(1).max(100),
    continuousDurationMs: z.number().int().min(0),
    requireTaskPivot: z.boolean().optional(),
    responseChoice: z.enum(["intentional_browsing", "task_pivot"]).nullable().optional(),
    triggeredAt: z.string().datetime({ offset: true }).optional(),
    respondedAt: z.string().datetime({ offset: true }).nullable().optional()
});

const reflectionQuerySchema = z.object({
    limit: z.coerce.number().int().min(1).max(200).optional()
});

const workspaceLaunchBodySchema = z.object({
    launchId: z.string().trim().min(1).max(100),
    taskId: z.string().uuid().nullable().optional(),
    sessionId: z.string().trim().max(100).nullable().optional(),
    shapingWeek: z.number().int().min(1).max(4),
    targetFeed: z.string().trim().max(100).nullable().optional(),
    workspaceUri: z.string().trim().min(1).max(500),
    launchSource: z.enum(["post_task_overlay", "reflection_pivot"]).optional(),
    launchOutcome: z.enum([
        "initiated",
        "apparently_opened",
        "outcome_unknown",
        "failed",
        "returned_to_browser"
    ]),
    failureReason: z.string().trim().max(120).nullable().optional(),
    initiatedAt: z.string().datetime({ offset: true }).optional(),
    resolvedAt: z.string().datetime({ offset: true }).nullable().optional(),
    returnedAt: z.string().datetime({ offset: true }).nullable().optional()
});

export function createTelemetryRoutes({ db, analyticsService, authTokenService = null, nowFn }) {
    const router = Router();
    const controller = createTelemetryController({ db, analyticsService });
    const requireDashboardUser = createUserContextMiddleware({
        db,
        authTokenService,
        allowedScopes: [AUTH_TOKEN_SCOPES.DASHBOARD],
        nowFn
    });
    const requireDashboardOrExtension = createUserContextMiddleware({
        db,
        authTokenService,
        allowedScopes: [AUTH_TOKEN_SCOPES.DASHBOARD, AUTH_TOKEN_SCOPES.EXTENSION],
        nowFn
    });
    const requireSessionWriter = createUserContextMiddleware({
        db,
        authTokenService,
        allowedScopes: [
            AUTH_TOKEN_SCOPES.DASHBOARD,
            AUTH_TOKEN_SCOPES.EXTENSION,
            AUTH_TOKEN_SCOPES.COMPANION
        ],
        nowFn
    });

    router.post(
        "/events",
        requireDashboardOrExtension,
        validateRequest({ body: eventBodySchema }),
        controller.recordEvent
    );

    router.post(
        "/sessions",
        requireSessionWriter,
        validateRequest({ body: sessionBodySchema }),
        controller.recordSession
    );

    router.get(
        "/analytics",
        requireDashboardUser,
        validateRequest({ query: analyticsQuerySchema }),
        controller.getAnalytics
    );

    router.post(
        "/reflections",
        requireDashboardOrExtension,
        validateRequest({ body: reflectionBodySchema }),
        controller.recordReflectionEvent
    );

    router.get(
        "/reflections",
        requireDashboardUser,
        validateRequest({ query: reflectionQuerySchema }),
        controller.getReflectionEvents
    );

    router.post(
        "/workspace-launches",
        requireDashboardOrExtension,
        validateRequest({ body: workspaceLaunchBodySchema }),
        controller.recordWorkspaceLaunchEvent
    );

    router.get(
        "/workspace-launches",
        requireDashboardUser,
        validateRequest({ query: reflectionQuerySchema }),
        controller.getWorkspaceLaunchEvents
    );

    return router;
}
