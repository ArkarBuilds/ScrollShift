/**
 * Minimal database connectivity probe used by the health-check service.
 */
export async function pingDatabase(db) {
    if (!db || typeof db.query !== "function") {
        throw new Error("Database connection pool is not configured");
    }

    const start = Date.now();
    await db.query("SELECT 1 AS ok");
    return {
        latencyMs: Date.now() - start
    };
}
