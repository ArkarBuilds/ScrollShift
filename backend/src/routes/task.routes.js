import { Router } from "express";
import { z } from "zod";
import { SUPPORTED_TASK_TYPES } from "../config/shaping-weeks.js";
import { createTaskController } from "../controllers/task.controller.js";
import { createUserContextMiddleware } from "../middleware/user-context.middleware.js";
import { validateRequest } from "../middleware/validation.middleware.js";
import { AUTH_TOKEN_SCOPES } from "../services/auth-token.service.js";

const TASK_STATUSES = ["available", "consumed", "completed", "dismissed"];

const generateBodySchema = z
    .object({
        count: z.number().int().min(1).max(6).optional(),
        taskType: z.enum(SUPPORTED_TASK_TYPES).optional(),
        force: z.boolean().optional()
    })
    .default({});

const availableQuerySchema = z.object({
    limit: z.coerce.number().int().min(1).max(50).optional(),
    targetDomain: z.string().trim().min(1).optional(),
    taskType: z.enum(SUPPORTED_TASK_TYPES).optional()
});

const historyQuerySchema = z.object({
    limit: z.coerce.number().int().min(1).max(100).optional(),
    status: z.enum(TASK_STATUSES).optional()
});

const updateStatusParamsSchema = z.object({
    taskId: z.string().uuid("taskId must be a valid UUID")
});

const updateStatusBodySchema = z.object({
    status: z.enum(TASK_STATUSES)
});

const syncBodySchema = z
    .object({
        limit: z.number().int().min(1).max(50).optional()
    })
    .default({});

const evaluateAnswerBodySchema = z.object({
    submittedAnswer: z.string().trim().min(1, "submittedAnswer is required").max(2000),
    source: z.enum(["dashboard", "extension"]).optional(),
    targetUrl: z.string().trim().min(1).max(200).optional(),
    responseLatencyMs: z.number().int().min(0).nullable().optional()
});

const postTaskActionBodySchema = z.object({
    action: z.enum(["open_vscode", "continue_browsing", "workspace_handoff"]),
    justificationText: z.string().trim().max(1000).nullable().optional()
});

export function createTaskRoutes({
    db,
    taskGenerationService,
    answerEvaluationService = null,
    authTokenService = null,
    nowFn
}) {
    const router = Router();
    const controller = createTaskController({
        db,
        taskGenerationService,
        answerEvaluationService
    });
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

    router.post(
        "/generate",
        requireDashboardUser,
        validateRequest({ body: generateBodySchema }),
        controller.generateTasks
    );

    router.get(
        "/available",
        requireDashboardUser,
        validateRequest({ query: availableQuerySchema }),
        controller.getAvailableTasks
    );

    router.get("/status", requireDashboardUser, controller.getTaskStatus);

    router.get(
        "/history",
        requireDashboardUser,
        validateRequest({ query: historyQuerySchema }),
        controller.getTaskHistory
    );

    router.patch(
        "/:taskId/status",
        requireDashboardOrExtension,
        validateRequest({ params: updateStatusParamsSchema, body: updateStatusBodySchema }),
        controller.updateTaskStatus
    );

    router.post(
        "/sync",
        requireDashboardOrExtension,
        validateRequest({ body: syncBodySchema }),
        controller.syncTasks
    );

    if (answerEvaluationService) {
        router.post(
            "/:taskId/evaluate",
            requireDashboardOrExtension,
            validateRequest({ params: updateStatusParamsSchema, body: evaluateAnswerBodySchema }),
            controller.evaluateTaskAnswer
        );
        router.post(
            "/:taskId/post-task",
            requireDashboardOrExtension,
            validateRequest({ params: updateStatusParamsSchema, body: postTaskActionBodySchema }),
            controller.recordPostTaskAction
        );
    }

    return router;
}
