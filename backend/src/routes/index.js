import { Router } from "express";
import { createHealthRoutes } from "./health.routes.js";
import { createAuthRoutes } from "./auth.routes.js";
import { createScheduleRoutes } from "./schedule.routes.js";
import { createUserRoutes } from "./user.routes.js";
import { createTaskRoutes } from "./task.routes.js";
import { createTelemetryRoutes } from "./telemetry.routes.js";

/**
 * Central API router mounted at `/api`.
 *
 * Mounted modules:
 * - /api/health    (WP2 A: API + PostgreSQL health check)
 * - /api/users     (WP2 F: user onboarding and learning goal profile)
 * - /api/auth      (WP2 C: Google Calendar OAuth 2.0 authorization, status & disconnect)
 * - /api/schedule  (WP2 C/D: calendar discovery, preferences & deterministic schedule matrix)
 * - /api/tasks     (WP2 E: Gemini micro-task generation, status, history & extension sync)
 * - /api/telemetry (WP2 F / WP3: interception events, telemetry sessions & FSI analytics)
 */
export function createApiRouter({
    db,
    googleOAuthService,
    tokenService,
    scheduleSyncService,
    taskGenerationService,
    answerEvaluationService,
    analyticsService,
    companionPairingService,
    authTokenService,
    requireConsent = false,
    nodeEnv = "development",
    nowFn
}) {
    const router = Router();

    router.use("/health", createHealthRoutes({ db, nodeEnv }));
    router.use(
        "/users",
        createUserRoutes({
            db,
            taskGenerationService,
            companionPairingService,
            authTokenService,
            tokenService,
            googleOAuthService,
            requireConsent,
            nowFn
        })
    );

    if (googleOAuthService && tokenService) {
        router.use(
            "/auth",
            createAuthRoutes({ db, googleOAuthService, tokenService, authTokenService, requireConsent, nowFn })
        );
    }

    if (scheduleSyncService) {
        router.use(
            "/schedule",
            createScheduleRoutes({ db, scheduleSyncService, authTokenService, nowFn })
        );
    }

    if (taskGenerationService) {
        router.use(
            "/tasks",
            createTaskRoutes({
                db,
                taskGenerationService,
                answerEvaluationService,
                authTokenService,
                nowFn
            })
        );
    }

    if (analyticsService) {
        router.use(
            "/telemetry",
            createTelemetryRoutes({ db, analyticsService, authTokenService, nowFn })
        );
    }

    return router;
}
