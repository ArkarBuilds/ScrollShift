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

const startAuthQuerySchema = z.object({
    redirect: z.enum(["true", "false"]).optional(),
    returnTo: z.string().url().optional()
});

const exchangeBodySchema = z.object({
    code: z.string().trim().min(1, "Authorization code is required")
});

const linkAccountBodySchema = z.object({
    linkToken: z.string().trim().min(1, "Link token is required"),
    password: z.string().min(1, "Password is required").max(128)
});

export function createAuthRoutes({ db, googleOAuthService, tokenService, nowFn }) {
    const router = Router();
    const controller = createAuthController({ db, googleOAuthService, tokenService, nowFn });
    const requireUserForInitiate = createUserContextMiddleware({ db, allowQuery: true, nowFn });
    const requireUserForStatus = createUserContextMiddleware({ db, allowQuery: true, nowFn });

    // Unauthenticated Google Sign-In / Sign-Up entry + handoff + ownership-verified linking
    router.get(
        "/google/start",
        validateRequest({ query: startAuthQuerySchema }),
        controller.initiateGoogleAuth
    );

    router.post(
        "/google/exchange",
        validateRequest({ body: exchangeBodySchema }),
        controller.exchangeGoogleAuthCode
    );

    router.post(
        "/google/link",
        validateRequest({ body: linkAccountBodySchema }),
        controller.confirmGoogleAccountLink
    );

    // Authenticated Google Calendar connect / status / disconnect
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
