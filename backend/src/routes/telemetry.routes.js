import { Router } from "express";
import { z } from "zod";
import { createTelemetryController } from "../controllers/telemetry.controller.js";
import { createUserContextMiddleware } from "../middleware/user-context.middleware.js";
import { validateRequest } from "../middleware/validation.middleware.js";

const eventBodySchema = z.object({
    userId: z.string().uuid().optional(),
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

const sessionBodySchema = z.object({
    userId: z.string().uuid().optional(),
    startTimestamp: z.string().datetime({ offset: true }),
    endTimestamp: z.string().datetime({ offset: true }).nullable().optional(),
    t1DistractionMin: z.number().min(0).optional(),
    t2EducationalMin: z.number().min(0).optional(),
    t3WorkspaceMin: z.number().min(0).optional(),
    wlrFlag: z.boolean().optional()
});

const analyticsQuerySchema = z.object({
    userId: z.string().uuid().optional(),
    range: z.enum(["7d", "30d", "all"]).optional(),
    timezone: z.string().trim().min(1).optional()
});

const reflectionBodySchema = z.object({
    userId: z.string().uuid().optional(),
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
    userId: z.string().uuid().optional(),
    limit: z.coerce.number().int().min(1).max(200).optional()
});

const workspaceLaunchBodySchema = z.object({
    userId: z.string().uuid().optional(),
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

export function createTelemetryRoutes({ db, analyticsService, nowFn }) {
    const router = Router();
    const controller = createTelemetryController({ db, analyticsService });
    const requireUserForRead = createUserContextMiddleware({ db, allowQuery: true, nowFn });
    const requireUserForWrite = createUserContextMiddleware({ db, allowBody: true, nowFn });

    router.post(
        "/events",
        validateRequest({ body: eventBodySchema }),
        requireUserForWrite,
        controller.recordEvent
    );

    router.post(
        "/sessions",
        validateRequest({ body: sessionBodySchema }),
        requireUserForWrite,
        controller.recordSession
    );

    router.get(
        "/analytics",
        validateRequest({ query: analyticsQuerySchema }),
        requireUserForRead,
        controller.getAnalytics
    );

    router.post(
        "/reflections",
        validateRequest({ body: reflectionBodySchema }),
        requireUserForWrite,
        controller.recordReflectionEvent
    );

    router.get(
        "/reflections",
        validateRequest({ query: reflectionQuerySchema }),
        requireUserForRead,
        controller.getReflectionEvents
    );

    router.post(
        "/workspace-launches",
        validateRequest({ body: workspaceLaunchBodySchema }),
        requireUserForWrite,
        controller.recordWorkspaceLaunchEvent
    );

    router.get(
        "/workspace-launches",
        validateRequest({ query: reflectionQuerySchema }),
        requireUserForRead,
        controller.getWorkspaceLaunchEvents
    );

    return router;
}
