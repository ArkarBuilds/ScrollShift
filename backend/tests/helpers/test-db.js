import crypto from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import { createPoolMigrationAdapter, runMigrations } from "../../migrations/run.js";

const { Pool } = pg;

/**
 * Creates a safe, isolated PostgreSQL test database:
 * - If TEST_DATABASE_URL is set, connects via `pg.Pool` inside an isolated temporary schema
 *   so existing databases/tables are never touched or dropped.
 * - Otherwise, runs embedded PostgreSQL (`@electric-sql/pglite`) in memory.
 */
export async function createTestDatabase() {
    const testUrl = process.env.TEST_DATABASE_URL;

    if (testUrl) {
        const schemaName = `test_${crypto.randomBytes(6).toString("hex")}`;
        const adminPool = new Pool({ connectionString: testUrl, max: 2 });
        await adminPool.query(`CREATE SCHEMA "${schemaName}"`);

        const pool = new Pool({
            connectionString: testUrl,
            max: 5,
            options: `-c search_path=${schemaName},public`
        });

        const adapter = createPoolMigrationAdapter(pool);

        return {
            engine: "pg",
            schemaName,
            query: (sql, params) => pool.query(sql, params),
            exec: (sql) => pool.query(sql),
            runInTransaction: (work) => adapter.runInTransaction(work),
            migrate: () => runMigrations(adapter),
            async close() {
                await pool.end();
                await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
                await adminPool.end();
            }
        };
    }

    const pglite = new PGlite();

    const adapter = {
        exec: (sql) => pglite.exec(sql),
        query: (sql, params) => pglite.query(sql, params),
        runInTransaction: (work) =>
            pglite.transaction(async (tx) => {
                const txAdapter = {
                    exec: (sql) => tx.exec(sql),
                    query: (sql, params) => tx.query(sql, params)
                };
                return work(txAdapter);
            })
    };

    return {
        engine: "pglite",
        query: (sql, params) => pglite.query(sql, params),
        exec: (sql) => pglite.exec(sql),
        runInTransaction: (work) => adapter.runInTransaction(work),
        migrate: () => runMigrations(adapter),
        async close() {
            await pglite.close();
        }
    };
}
