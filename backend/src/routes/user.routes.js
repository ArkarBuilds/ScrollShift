import { Router } from "express";
import { z } from "zod";
import { SUPPORTED_SKILL_LEVELS, SUPPORTED_TASK_TYPES } from "../config/shaping-weeks.js";
import { createUserController } from "../controllers/user.controller.js";
import { createUserContextMiddleware } from "../middleware/user-context.middleware.js";
import { validateRequest } from "../middleware/validation.middleware.js";

const timeOfDaySchema = z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/, "Expected HH:MM format");

const onboardBodySchema = z.object({
    email: z.string().trim().email("A valid email address is required"),
    displayName: z.string().trim().min(1).max(120).optional(),
    targetDomain: z.string().trim().min(1, "Target programming domain is required").max(100),
    skillLevel: z.enum(SUPPORTED_SKILL_LEVELS),
    learningObjective: z.string().trim().min(3, "Learning objective is required").max(500),
    preferredTaskTypes: z.array(z.enum(SUPPORTED_TASK_TYPES)).min(1).max(7).optional(),
    preferredTaskDurationSec: z.number().int().min(15).max(60).optional(),
    wakeUpTime: timeOfDaySchema.optional(),
    timezone: z.string().trim().min(1).max(64).optional(),
    currentShapingWeek: z.number().int().min(1).max(4).optional(),
    staminaBaselineSec: z.number().int().min(0).optional(),
    preferredWorkspaceUri: z.string().trim().max(500).nullable().optional()
});

const updateProfileBodySchema = z.object({
    userId: z.string().uuid().optional(),
    displayName: z.string().trim().min(1).max(120).optional(),
    targetDomain: z.string().trim().min(1).max(100).optional(),
    skillLevel: z.enum(SUPPORTED_SKILL_LEVELS).optional(),
    learningObjective: z.string().trim().min(3).max(500).optional(),
    preferredTaskTypes: z.array(z.enum(SUPPORTED_TASK_TYPES)).min(1).max(7).optional(),
    preferredTaskDurationSec: z.number().int().min(15).max(60).optional(),
    wakeUpTime: timeOfDaySchema.optional(),
    timezone: z.string().trim().min(1).max(64).optional(),
    currentShapingWeek: z.number().int().min(1).max(4).optional(),
    staminaBaselineSec: z.number().int().min(0).optional(),
    preferredWorkspaceUri: z.string().trim().max(500).nullable().optional(),
    onboardingCompleted: z.boolean().optional()
});

const lookupQuerySchema = z.object({
    email: z.string().trim().email("Valid email query parameter is required")
});

export function createUserRoutes({ db, taskGenerationService = null, nowFn }) {
    const router = Router();
    const controller = createUserController({ db, taskGenerationService, nowFn });
    const requireUserForGet = createUserContextMiddleware({ db, allowQuery: true, nowFn });
    const requireUserForUpdate = createUserContextMiddleware({ db, allowBody: true, nowFn });

    router.post("/onboard", validateRequest({ body: onboardBodySchema }), controller.onboardUser);
    router.get("/lookup", validateRequest({ query: lookupQuerySchema }), controller.lookupUserByEmail);
    router.get("/me", requireUserForGet, controller.getMyProfile);
    router.put(
        "/me",
        validateRequest({ body: updateProfileBodySchema }),
        requireUserForUpdate,
        controller.updateMyProfile
    );

    return router;
}
