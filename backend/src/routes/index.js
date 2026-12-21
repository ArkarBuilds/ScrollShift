import { Router } from "express";
import { createHealthRoutes } from "./health.routes.js";

/**
 * Central API router mounted at `/api`.
 *
 * Future WP2–WP3 module routers will be mounted here as each section is implemented:
 * - /api/users      (WP2 F: user onboarding and learning profile)
 * - /api/auth       (WP2 C: Google Calendar OAuth 2.0 authorization & callback)
 * - /api/schedule   (WP2 C/D: calendar FreeBusy sync & buffer schedule matrix)
 * - /api/tasks      (WP2 E: Gemini micro-task generation & extension sync)
 * - /api/telemetry  (WP3/WP4: interception events, telemetry sessions & FSI analytics)
 */
export function createApiRouter({ db }) {
    const router = Router();

    router.use("/health", createHealthRoutes({ db }));

    return router;
}
