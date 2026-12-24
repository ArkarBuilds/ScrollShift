import { Router } from "express";
import { z } from "zod";
import { createAuthController } from "../controllers/auth.controller.js";
import { createUserContextMiddleware } from "../middleware/user-context.middleware.js";
import { validateRequest } from "../middleware/validation.middleware.js";
import { AUTH_TOKEN_SCOPES } from "../services/auth-token.service.js";

const initiateQuerySchema = z.object({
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

export function createAuthRoutes({
    db,
    googleOAuthService,
    tokenService,
    authTokenService = null,
    nowFn
}) {
    const router = Router();
    const controller = createAuthController({
        db,
        googleOAuthService,
        tokenService,
        authTokenService,
        nowFn
    });
    const requireDashboardUser = createUserContextMiddleware({
        db,
        authTokenService,
        allowedScopes: [AUTH_TOKEN_SCOPES.DASHBOARD],
        nowFn
    });
    const requireAnyAuthenticatedUser = createUserContextMiddleware({
        db,
        authTokenService,
        allowedScopes: [
            AUTH_TOKEN_SCOPES.DASHBOARD,
            AUTH_TOKEN_SCOPES.EXTENSION,
            AUTH_TOKEN_SCOPES.COMPANION
        ],
        nowFn
    });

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

    // Authenticated Google Calendar connect / status / disconnect (dashboard scope only)
    router.get(
        "/google",
        requireDashboardUser,
        validateRequest({ query: initiateQuerySchema }),
        controller.initiateGoogleOAuth
    );

    router.get(
        "/google/callback",
        validateRequest({ query: callbackQuerySchema }),
        controller.handleGoogleCallback
    );

    router.get(
        "/google/status",
        requireDashboardUser,
        controller.getGoogleConnectionStatus
    );

    router.delete(
        "/google",
        requireDashboardUser,
        controller.disconnectGoogleCalendar
    );

    // Session token revocation
    router.post("/logout", requireAnyAuthenticatedUser, controller.logout);
    router.post("/revoke-all", requireDashboardUser, controller.revokeAllSessions);

    return router;
}
