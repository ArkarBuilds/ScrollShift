import cors from "cors";
import express from "express";
import { createApiRouter } from "./routes/index.js";
import { createErrorHandler, notFoundHandler } from "./middleware/error.middleware.js";
import { createGoogleOAuthService } from "./services/google-oauth.service.js";
import { createTokenService } from "./services/token.service.js";
import { createCalendarService } from "./services/calendar.service.js";
import { createScheduleSyncService } from "./services/schedule-sync.service.js";
import { createGeminiService } from "./services/gemini.service.js";
import { createTaskGenerationService } from "./services/task-generation.service.js";
import { createAnswerEvaluationService } from "./services/answer-evaluation.service.js";
import { createAnalyticsService } from "./services/analytics.service.js";
import { createCompanionPairingService } from "./services/companion-pairing.service.js";
import { createAuthTokenService } from "./services/auth-token.service.js";
import { AppError } from "./utils/app-error.js";

function buildCorsOptions(corsOrigins = [], { nodeEnv = "development" } = {}) {
    const normalizedOrigins = Array.from(
        new Set(
            corsOrigins
                .map((origin) => String(origin || "").trim().replace(/\/+$/, ""))
                .filter(Boolean)
        )
    );
    const allowAll = nodeEnv !== "production" && normalizedOrigins.includes("*");

    return {
        origin(origin, callback) {
            const normalizedOrigin = origin ? String(origin).trim().replace(/\/+$/, "") : "";

            // Allow non-browser / same-origin / CLI requests with no Origin header.
            if (!normalizedOrigin || allowAll || normalizedOrigins.includes(normalizedOrigin)) {
                return callback(null, true);
            }

            return callback(
                new AppError("Origin is not allowed by CORS policy", {
                    statusCode: 403,
                    code: "CORS_NOT_ALLOWED"
                })
            );
        },
        exposedHeaders: ["Content-Disposition"],
        methods: ["GET", "HEAD", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
        allowedHeaders: ["Content-Type", "Authorization", "Accept"],
        credentials: true,
        optionsSuccessStatus: 204
    };
}

/**
 * Creates a configured Express application instance.
 * Dependencies (`db`, `env`, `fetchImpl`, `services`) are injected so the app can be
 * tested cleanly without hitting external Google or Gemini APIs.
 */
export function createApp({
    db,
    env = {},
    corsOrigins,
    nodeEnv,
    fetchImpl,
    nowFn,
    services = {},
    extraRoutes = null
} = {}) {
    const resolvedCorsOrigins =
        corsOrigins ?? [
            ...(env.CORS_ORIGINS ?? []),
            ...(env.EXTENSION_CORS_ORIGINS ?? [])
        ];
    const resolvedNodeEnv = nodeEnv ?? env.NODE_ENV ?? "development";
    const resolvedTimezone = env.DEFAULT_TIMEZONE || "Asia/Kuala_Lumpur";

    const googleOAuthService =
        services.googleOAuthService ||
        createGoogleOAuthService({
            env,
            fetchImpl,
            nowFn
        });

    const tokenService =
        services.tokenService ||
        createTokenService({
            env,
            googleOAuthService,
            nowFn
        });

    const calendarService =
        services.calendarService ||
        createCalendarService({
            tokenService,
            fetchImpl,
            defaultTimezone: resolvedTimezone,
            nowFn: nowFn ? () => new Date(nowFn()) : undefined
        });

    const geminiService =
        services.geminiService ||
        createGeminiService({
            env,
            fetchImpl
        });

    const taskGenerationService =
        services.taskGenerationService ||
        createTaskGenerationService({
            geminiService,
            nowFn: nowFn ? () => new Date(nowFn()) : undefined
        });

    const scheduleSyncService =
        services.scheduleSyncService ||
        createScheduleSyncService({
            calendarService,
            defaultTimezone: resolvedTimezone,
            onScheduleSynced: ({ db: syncDb, userId }) =>
                taskGenerationService.triggerReplenishmentAsync(syncDb, {
                    userId,
                    trigger: "schedule_sync"
                })
        });

    const analyticsService =
        services.analyticsService ||
        createAnalyticsService({
            nowFn: nowFn ? () => new Date(nowFn()) : undefined,
            defaultTimezone: resolvedTimezone
        });

    const answerEvaluationService =
        services.answerEvaluationService ||
        createAnswerEvaluationService({
            geminiService,
            taskGenerationService,
            analyticsService,
            confidenceThreshold: env.EVALUATION_CONFIDENCE_THRESHOLD,
            nowFn: nowFn ? () => new Date(nowFn()) : undefined
        });

    const companionPairingService =
        services.companionPairingService ||
        createCompanionPairingService({
            nowFn
        });

    const authTokenService =
        services.authTokenService ||
        createAuthTokenService({
            env,
            nowFn
        });

    const app = express();
    app.locals.authTokenService = authTokenService;
    if (resolvedNodeEnv === "production") {
        app.set("trust proxy", 1);
    }

    const corsMiddleware = cors(buildCorsOptions(resolvedCorsOrigins, { nodeEnv: resolvedNodeEnv }));

    app.disable("x-powered-by");
    app.use((req, res, next) => {
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("X-Frame-Options", "DENY");
        res.setHeader("Referrer-Policy", "no-referrer");
        if (resolvedNodeEnv === "production") {
            res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
        }
        next();
    });
    app.use(corsMiddleware);
    app.options("*", corsMiddleware);
    app.use(express.json({ limit: "1mb" }));

    app.use(
        "/api",
        createApiRouter({
            db,
            googleOAuthService,
            tokenService,
            scheduleSyncService,
            taskGenerationService,
            answerEvaluationService,
            analyticsService,
            companionPairingService,
            authTokenService,
            requireConsent: resolvedNodeEnv === "production" || env.REQUIRE_CONSENT === true,
            nodeEnv: resolvedNodeEnv,
            nowFn
        })
    );

    if (typeof extraRoutes === "function") {
        extraRoutes(app);
    }

    app.use(notFoundHandler);
    app.use(createErrorHandler({ nodeEnv: resolvedNodeEnv }));

    return app;
}
