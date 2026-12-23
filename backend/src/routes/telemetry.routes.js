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
    responseLatencyMs: z.number().int().min(0).nullable().optional()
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

export function createTelemetryRoutes({ db, analyticsService }) {
    const router = Router();
    const controller = createTelemetryController({ db, analyticsService });
    const requireUserForRead = createUserContextMiddleware({ db, allowQuery: true });
    const requireUserForWrite = createUserContextMiddleware({ db, allowBody: true });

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

    return router;
}
