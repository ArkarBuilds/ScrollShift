import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CREATE_MIGRATIONS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
    version VARCHAR(255) PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

/**
 * Wraps a pg Pool into the minimal adapter interface expected by runMigrations().
 */
export function createPoolMigrationAdapter(pool) {
    return {
        async exec(sql) {
            await pool.query(sql);
        },
        async query(sql, params) {
            return pool.query(sql, params);
        },
        async runInTransaction(work) {
            const client = await pool.connect();
            try {
                await client.query("BEGIN");
                const tx = {
                    exec: (sql) => client.query(sql),
                    query: (sql, params) => client.query(sql, params)
                };
                const result = await work(tx);
                await client.query("COMMIT");
                return result;
            } catch (error) {
                try {
                    await client.query("ROLLBACK");
                } catch {
                    // Preserve original error if rollback fails.
                }
                throw error;
            } finally {
                client.release();
            }
        }
    };
}

const MIGRATION_ADVISORY_LOCK_ID = 84729103;

/**
 * Executes pending SQL migration files in lexical order.
 * Acquires a PostgreSQL advisory lock when supported so concurrent replicas/deploys
 * cannot race on schema_migrations, and runs each migration inside its own transaction.
 */
export async function runMigrations(adapter, { migrationsDir = __dirname } = {}) {
    let lockAcquired = false;
    try {
        await adapter.query("SELECT pg_advisory_lock($1)", [MIGRATION_ADVISORY_LOCK_ID]);
        lockAcquired = true;
    } catch {
        // Test adapters without pg_advisory_lock continue safely in single-process tests.
    }

    try {
        await adapter.exec(CREATE_MIGRATIONS_TABLE_SQL);

        const entries = await fs.readdir(migrationsDir);
        const sqlFiles = entries.filter((name) => name.endsWith(".sql")).sort();

        const appliedResult = await adapter.query(
            "SELECT version FROM schema_migrations ORDER BY version ASC"
        );
        const appliedSet = new Set(appliedResult.rows.map((row) => row.version));

        const applied = [];
        const skipped = [];

        for (const fileName of sqlFiles) {
            if (appliedSet.has(fileName)) {
                skipped.push(fileName);
                continue;
            }

            const fullPath = path.join(migrationsDir, fileName);
            const sql = await fs.readFile(fullPath, "utf8");

            await adapter.runInTransaction(async (tx) => {
                await tx.exec(sql);
                await tx.query("INSERT INTO schema_migrations (version) VALUES ($1)", [fileName]);
            });

            applied.push(fileName);
        }

        return { applied, skipped };
    } finally {
        if (lockAcquired) {
            await adapter
                .query("SELECT pg_advisory_unlock($1)", [MIGRATION_ADVISORY_LOCK_ID])
                .catch(() => {});
        }
    }
}

async function runFromCli() {
    const { loadEnv } = await import("../src/config/env.js");
    const { createDatabasePool, closeDatabasePool } = await import("../src/config/database.js");

    const env = loadEnv();
    const pool = createDatabasePool(env);

    try {
        const result = await runMigrations(createPoolMigrationAdapter(pool));
        console.log("[Migrations] Applied:", result.applied.length ? result.applied.join(", ") : "none");
        console.log("[Migrations] Skipped:", result.skipped.length ? result.skipped.join(", ") : "none");
    } finally {
        await closeDatabasePool(pool);
    }
}

const isDirectExecution = process.argv[1] && path.resolve(process.argv[1]) === __filename;

if (isDirectExecution) {
    runFromCli().catch((error) => {
        console.error("[Migrations] Failed:", error.message);
        process.exitCode = 1;
    });
}
