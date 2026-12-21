import cors from "cors";
import express from "express";
import { createApiRouter } from "./routes/index.js";
import { createErrorHandler, notFoundHandler } from "./middleware/error.middleware.js";
import { AppError } from "./utils/app-error.js";

function buildCorsOptions(corsOrigins = []) {
    const allowAll = corsOrigins.includes("*");

    return {
        origin(origin, callback) {
            // Allow non-browser / same-origin / CLI requests with no Origin header.
            if (!origin || allowAll || corsOrigins.includes(origin)) {
                return callback(null, true);
            }

            return callback(
                new AppError("Origin is not allowed by CORS policy", {
                    statusCode: 403,
                    code: "CORS_NOT_ALLOWED"
                })
            );
        },
        credentials: true
    };
}

/**
 * Creates a configured Express application instance.
 * Dependencies (`db`, `corsOrigins`, `nodeEnv`) are injected so the app can be
 * tested cleanly without side effects.
 */
export function createApp({ db, corsOrigins = [], nodeEnv = "development", extraRoutes = null } = {}) {
    const app = express();

    app.disable("x-powered-by");
    app.use(cors(buildCorsOptions(corsOrigins)));
    app.use(express.json({ limit: "1mb" }));

    app.use("/api", createApiRouter({ db }));

    if (typeof extraRoutes === "function") {
        extraRoutes(app);
    }

    app.use(notFoundHandler);
    app.use(createErrorHandler({ nodeEnv }));

    return app;
}
