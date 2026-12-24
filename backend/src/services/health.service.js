import { pingDatabase } from "../queries/health.queries.js";

/**
 * Evaluates API and PostgreSQL availability separately so callers can tell
 * whether the Express API itself is up even when PostgreSQL is unreachable.
 */
export async function getHealthStatus(db, { nodeEnv = "development" } = {}) {
    const timestamp = new Date().toISOString();

    try {
        const { latencyMs } = await pingDatabase(db);

        return {
            httpStatus: 200,
            body: {
                status: "ok",
                api: "ok",
                database: {
                    status: "connected",
                    latencyMs
                },
                timestamp
            }
        };
    } catch (error) {
        if (nodeEnv === "production") {
            console.error("[Health] Database ping failed:", error?.message || error);
        }
        return {
            httpStatus: 503,
            body: {
                status: "degraded",
                api: "ok",
                database: {
                    status: "unavailable",
                    message:
                        nodeEnv === "production"
                            ? "Database unavailable"
                            : error?.message || "Unable to reach PostgreSQL"
                },
                timestamp
            }
        };
    }
}
