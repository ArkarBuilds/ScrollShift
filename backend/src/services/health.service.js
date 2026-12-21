import { pingDatabase } from "../queries/health.queries.js";

/**
 * Evaluates API and PostgreSQL availability separately so callers can tell
 * whether the Express API itself is up even when PostgreSQL is unreachable.
 */
export async function getHealthStatus(db) {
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
        return {
            httpStatus: 503,
            body: {
                status: "degraded",
                api: "ok",
                database: {
                    status: "unavailable",
                    message: error?.message || "Unable to reach PostgreSQL"
                },
                timestamp
            }
        };
    }
}
