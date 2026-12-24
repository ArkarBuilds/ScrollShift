import { Router } from "express";
import { z } from "zod";
import { SUPPORTED_SKILL_LEVELS, SUPPORTED_TASK_TYPES } from "../config/shaping-weeks.js";
import { createUserController } from "../controllers/user.controller.js";
import { createUserContextMiddleware } from "../middleware/user-context.middleware.js";
import { createPasswordAttemptLimiters, createRateLimiter } from "../middleware/rate-limit.middleware.js";
import { validateRequest } from "../middleware/validation.middleware.js";
import { AUTH_TOKEN_SCOPES } from "../services/auth-token.service.js";
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from "../utils/password.js";

const timeOfDaySchema = z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/, "Expected HH:MM format");

const passwordSchema = z
    .string()
    .min(MIN_PASSWORD_LENGTH, `Password must be at least ${MIN_PASSWORD_LENGTH} characters`)
    .max(MAX_PASSWORD_LENGTH, `Password must be ${MAX_PASSWORD_LENGTH} characters or fewer`);

const registerBodySchema = z.object({
    email: z.string().trim().email("A valid email address is required"),
    password: passwordSchema,
    displayName: z.string().trim().min(1).max(120).optional(),
    timezone: z.string().trim().min(1).max(64).optional(),
    consentVersion: z.string().max(40).optional()
});

const loginBodySchema = z.object({
    email: z.string().trim().email("A valid email address is required"),
    password: z.string().min(1, "Password is required").max(MAX_PASSWORD_LENGTH),
    clientType: z.enum(["dashboard", "companion"]).optional()
});

const onboardBodySchema = z.object({
    email: z.string().trim().email("A valid email address is required"),
    password: passwordSchema,
    displayName: z.string().trim().min(1).max(120).optional(),
    targetDomain: z.string().trim().min(1, "Target programming domain is required").max(100),
    skillLevel: z.enum(SUPPORTED_SKILL_LEVELS),
    learningObjective: z.string().trim().min(3, "Learning objective is required").max(500),
    consentVersion: z.string().max(40).optional(),
    preferredTaskTypes: z.array(z.enum(SUPPORTED_TASK_TYPES)).min(1).max(7).optional(),
    preferredTaskDurationSec: z.number().int().min(15).max(60).optional(),
    wakeUpTime: timeOfDaySchema.optional(),
    timezone: z.string().trim().min(1).max(64).optional(),
    currentShapingWeek: z.number().int().min(1).max(4).optional(),
    staminaBaselineSec: z.number().int().min(0).optional(),
    preferredWorkspaceUri: z.string().trim().max(500).nullable().optional()
});

const updateProfileBodySchema = z.object({
    displayName: z.string().trim().min(1).max(120).optional(),
    targetDomain: z.string().trim().min(1).max(100).optional(),
    skillLevel: z.enum(SUPPORTED_SKILL_LEVELS).optional(),
    learningObjective: z.string().trim().min(3).max(500).optional(),
    preferredTaskTypes: z.array(z.enum(SUPPORTED_TASK_TYPES)).min(1).max(7).optional(),
    // "auto" (or null) clears the preference so the current week's default duration applies.
    preferredTaskDurationSec: z
        .union([z.number().int().min(15).max(60), z.literal("auto"), z.null()])
        .transform((value) => (value === "auto" ? null : value))
        .optional(),
    wakeUpTime: timeOfDaySchema.optional(),
    timezone: z.string().trim().min(1).max(64).optional(),
    currentShapingWeek: z.number().int().min(1).max(4).optional(),
    staminaBaselineSec: z.number().int().min(0).optional(),
    preferredWorkspaceUri: z.string().trim().max(500).nullable().optional(),
    onboardingCompleted: z.boolean().optional()
});

const consentBodySchema = z.object({ consentVersion: z.string().max(40) });
const deleteAccountBodySchema = z.object({
    password: z.string().max(MAX_PASSWORD_LENGTH).optional(),
    confirmEmail: z.string().trim().max(255).optional()
});

const companionExchangeBodySchema = z.object({
    code: z.string().trim().min(4, "Pairing code is required").max(32)
});

export function createUserRoutes({
    db,
    taskGenerationService = null,
    companionPairingService = null,
    authTokenService = null,
    tokenService = null,
    googleOAuthService = null,
    requireConsent = false,
    nowFn
}) {
    const router = Router();
    const controller = createUserController({
        db,
        tokenService,
        googleOAuthService,
        requireConsent,
        taskGenerationService,
        companionPairingService,
        authTokenService,
        nowFn
    });
    const requireDashboardUser = createUserContextMiddleware({
        db,
        authTokenService,
        allowedScopes: [AUTH_TOKEN_SCOPES.DASHBOARD],
        nowFn
    });

    // Shared by both account-creating routes. Testers may sign up from one network.
    const signupLimit = createRateLimiter({ limit: 20, windowMs: 60 * 60_000, nowFn });
    const passwordLimits = createPasswordAttemptLimiters(nowFn);
    const pairingCodeLimit = createRateLimiter({
        limit: 10, windowMs: 15 * 60_000, keyFn: (req) => req.user.userId, nowFn
    });
    // The pairing code is the only credential here, so guesses are what get limited.
    const pairingExchangeLimit = createRateLimiter({ limit: 10, windowMs: 15 * 60_000, failuresOnly: true, nowFn });

    router.post("/register", signupLimit, validateRequest({ body: registerBodySchema }), controller.registerUser);
    router.post("/login", ...passwordLimits, validateRequest({ body: loginBodySchema }), controller.loginUser);
    router.post("/onboard", signupLimit, validateRequest({ body: onboardBodySchema }), controller.onboardUser);
    const byUser = (req) => req.user.userId;
    const exportLimit = createRateLimiter({ limit: 10, windowMs: 60 * 60_000, keyFn: byUser, nowFn });
    const deleteLimit = createRateLimiter({ limit: 5, windowMs: 15 * 60_000, keyFn: byUser, failuresOnly: true, nowFn });

    router.post("/me/consent", requireDashboardUser, validateRequest({ body: consentBodySchema }), controller.acceptConsent);
    router.get("/me/export", requireDashboardUser, exportLimit, controller.exportMyData);
    router.delete("/me", requireDashboardUser, deleteLimit, validateRequest({ body: deleteAccountBodySchema }), controller.deleteMyAccount);
    router.get("/me", requireDashboardUser, controller.getMyProfile);
    router.put(
        "/me",
        requireDashboardUser,
        validateRequest({ body: updateProfileBodySchema }),
        controller.updateMyProfile
    );
    router.post("/companion-code", requireDashboardUser, pairingCodeLimit, controller.createCompanionPairingCode);
    router.post("/extension-token", requireDashboardUser, controller.createExtensionToken);
    router.post(
        "/companion-exchange",
        pairingExchangeLimit,
        validateRequest({ body: companionExchangeBodySchema }),
        controller.exchangeCompanionPairingCode
    );

    return router;
}
