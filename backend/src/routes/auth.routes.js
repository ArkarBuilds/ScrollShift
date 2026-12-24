import { Router } from "express";
import { z } from "zod";
import { createAuthController } from "../controllers/auth.controller.js";
import { createUserContextMiddleware } from "../middleware/user-context.middleware.js";
import { validateRequest } from "../middleware/validation.middleware.js";

const initiateQuerySchema = z.object({
    userId: z.string().uuid().optional(),
    redirect: z.enum(["true", "false"]).optional(),
    returnTo: z.string().url().optional()
});

const callbackQuerySchema = z.object({
    code: z.string().min(1).optional(),
    state: z.string().min(1).optional(),
    error: z.string().min(1).optional()
});

export function createAuthRoutes({ db, googleOAuthService, tokenService, nowFn }) {
    const router = Router();
    const controller = createAuthController({ db, googleOAuthService, tokenService });
    const requireUserForInitiate = createUserContextMiddleware({ db, allowQuery: true, nowFn });
    const requireUserForStatus = createUserContextMiddleware({ db, allowQuery: true, nowFn });

    router.get(
        "/google",
        validateRequest({ query: initiateQuerySchema }),
        requireUserForInitiate,
        controller.initiateGoogleOAuth
    );

    router.get(
        "/google/callback",
        validateRequest({ query: callbackQuerySchema }),
        controller.handleGoogleCallback
    );

    router.get(
        "/google/status",
        requireUserForStatus,
        controller.getGoogleConnectionStatus
    );

    router.delete(
        "/google",
        requireUserForStatus,
        controller.disconnectGoogleCalendar
    );

    return router;
}
