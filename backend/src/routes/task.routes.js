import { Router } from "express";
import { z } from "zod";
import { SUPPORTED_TASK_TYPES } from "../config/shaping-weeks.js";
import { createTaskController } from "../controllers/task.controller.js";
import { createUserContextMiddleware } from "../middleware/user-context.middleware.js";
import { validateRequest } from "../middleware/validation.middleware.js";

const TASK_STATUSES = ["available", "consumed", "completed", "dismissed"];

const generateBodySchema = z
    .object({
        userId: z.string().uuid().optional(),
        count: z.number().int().min(1).max(6).optional(),
        taskType: z.enum(SUPPORTED_TASK_TYPES).optional(),
        force: z.boolean().optional()
    })
    .default({});

const availableQuerySchema = z.object({
    userId: z.string().uuid().optional(),
    limit: z.coerce.number().int().min(1).max(50).optional(),
    targetDomain: z.string().trim().min(1).optional(),
    taskType: z.enum(SUPPORTED_TASK_TYPES).optional()
});

const historyQuerySchema = z.object({
    userId: z.string().uuid().optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
    status: z.enum(TASK_STATUSES).optional()
});

const updateStatusParamsSchema = z.object({
    taskId: z.string().uuid("taskId must be a valid UUID")
});

const updateStatusBodySchema = z.object({
    userId: z.string().uuid().optional(),
    status: z.enum(TASK_STATUSES)
});

const syncBodySchema = z
    .object({
        userId: z.string().uuid().optional(),
        limit: z.number().int().min(1).max(50).optional()
    })
    .default({});

const evaluateAnswerBodySchema = z.object({
    userId: z.string().uuid().optional(),
    submittedAnswer: z.string().trim().min(1, "submittedAnswer is required").max(2000),
    source: z.enum(["dashboard", "extension"]).optional(),
    targetUrl: z.string().trim().min(1).max(200).optional(),
    responseLatencyMs: z.number().int().min(0).nullable().optional()
});

const postTaskActionBodySchema = z.object({
    userId: z.string().uuid().optional(),
    action: z.enum(["open_vscode", "continue_browsing", "workspace_handoff"]),
    justificationText: z.string().trim().max(1000).nullable().optional()
});

export function createTaskRoutes({
    db,
    taskGenerationService,
    answerEvaluationService = null,
    nowFn
}) {
    const router = Router();
    const controller = createTaskController({
        db,
        taskGenerationService,
        answerEvaluationService
    });
    const requireUserForRead = createUserContextMiddleware({ db, allowQuery: true, nowFn });
    const requireUserForWrite = createUserContextMiddleware({ db, allowBody: true, nowFn });

    router.post(
        "/generate",
        validateRequest({ body: generateBodySchema }),
        requireUserForWrite,
        controller.generateTasks
    );

    router.get(
        "/available",
        validateRequest({ query: availableQuerySchema }),
        requireUserForRead,
        controller.getAvailableTasks
    );

    router.get("/status", requireUserForRead, controller.getTaskStatus);

    router.get(
        "/history",
        validateRequest({ query: historyQuerySchema }),
        requireUserForRead,
        controller.getTaskHistory
    );

    router.patch(
        "/:taskId/status",
        validateRequest({ params: updateStatusParamsSchema, body: updateStatusBodySchema }),
        requireUserForWrite,
        controller.updateTaskStatus
    );

    router.post(
        "/sync",
        validateRequest({ body: syncBodySchema }),
        requireUserForWrite,
        controller.syncTasks
    );

    if (answerEvaluationService) {
        router.post(
            "/:taskId/evaluate",
            validateRequest({ params: updateStatusParamsSchema, body: evaluateAnswerBodySchema }),
            requireUserForWrite,
            controller.evaluateTaskAnswer
        );
        router.post(
            "/:taskId/post-task",
            validateRequest({ params: updateStatusParamsSchema, body: postTaskActionBodySchema }),
            requireUserForWrite,
            controller.recordPostTaskAction
        );
    }

    return router;
}
