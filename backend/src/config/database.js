import pg from "pg";

const { Pool } = pg;

/**
 * Creates a configured PostgreSQL connection pool with centralized idle-client error handling.
 */
export function createDatabasePool(env) {
    const useSsl = Boolean(env?.PG_SSL);
    const sslConfig = useSsl
        ? { rejectUnauthorized: env?.PG_SSL_REJECT_UNAUTHORIZED !== false }
        : undefined;

    const pool = new Pool({
        connectionString: env.DATABASE_URL,
        max: env.PG_POOL_MAX,
        idleTimeoutMillis: env.PG_IDLE_TIMEOUT_MS,
        connectionTimeoutMillis: env.PG_CONNECTION_TIMEOUT_MS,
        ...(sslConfig ? { ssl: sslConfig } : {})
    });

    pool.on("error", (error) => {
        console.error("[Database] Unexpected error on idle PostgreSQL client:", error.message);
    });

    return pool;
}

/**
 * Executes a callback inside a PostgreSQL transaction using a checked-out pool client
 * (or a custom test adapter exposing `runInTransaction`).
 * Rolls back automatically if the callback throws.
 */
export async function withTransaction(pool, work) {
    if (pool && typeof pool.runInTransaction === "function") {
        return pool.runInTransaction(work);
    }

    const client = await pool.connect();

    try {
        await client.query("BEGIN");
        const result = await work(client);
        await client.query("COMMIT");
        return result;
    } catch (error) {
        try {
            await client.query("ROLLBACK");
        } catch {
            // Preserve the original failure reason.
        }
        throw error;
    } finally {
        client.release();
    }
}

/**
 * Gracefully drains and closes the PostgreSQL connection pool.
 */
export async function closeDatabasePool(pool) {
    if (pool && typeof pool.end === "function" && !pool.ended) {
        await pool.end();
    }
}
