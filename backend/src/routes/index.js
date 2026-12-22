import { Router } from "express";
import { createHealthRoutes } from "./health.routes.js";
import { createAuthRoutes } from "./auth.routes.js";
import { createScheduleRoutes } from "./schedule.routes.js";

/**
 * Central API router mounted at `/api`.
 *
 * Mounted modules:
 * - /api/health    (WP2 A: API + PostgreSQL health check)
 * - /api/auth      (WP2 C: Google Calendar OAuth 2.0 authorization & callback)
 * - /api/schedule  (WP2 C/D: calendar FreeBusy sync & deterministic schedule matrix)
 *
 * Future WP2–WP3 module routers:
 * - /api/users     (WP2 F: user onboarding and learning profile)
 * - /api/tasks     (WP2 E: Gemini micro-task generation & extension sync)
 * - /api/telemetry (WP3/WP4: interception events, telemetry sessions & FSI analytics)
 */
export function createApiRouter({
    db,
    googleOAuthService,
    tokenService,
    scheduleSyncService
}) {
    const router = Router();

    router.use("/health", createHealthRoutes({ db }));

    if (googleOAuthService && tokenService) {
        router.use("/auth", createAuthRoutes({ db, googleOAuthService, tokenService }));
    }

    if (scheduleSyncService) {
        router.use("/schedule", createScheduleRoutes({ db, scheduleSyncService }));
    }

    return router;
}
