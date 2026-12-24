// Restores a backup into an empty, migrated database. See docs/backup-and-restore.md.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnv } from "../src/config/env.js";
import { closeDatabasePool, createDatabasePool, withTransaction } from "../src/config/database.js";
import { BACKUP_TABLES, decryptBackup } from "./backup.js";

/** All or nothing. Refuses a database that already holds rows: nothing is ever overwritten. */
export async function restoreDatabase(db, dump, { deletedUserIds = [] } = {}) {
    await withTransaction(db, async (tx) => {
        const applied = (await tx.query("SELECT version FROM schema_migrations ORDER BY version")).rows.map((r) => r.version);
        const missing = dump.migrations.filter((version) => !applied.includes(version));
        if (missing.length > 0) {
            throw new Error(`Run migrations first. Missing: ${missing.join(", ")}`);
        }
        for (const table of BACKUP_TABLES) {
            const { rows } = await tx.query(`SELECT COUNT(*)::int AS count FROM ${table}`);
            if (rows[0].count > 0) {
                throw new Error(`Table ${table} is not empty. Restore only into a new database.`);
            }
        }
        for (const table of BACKUP_TABLES) {
            await tx.query(
                `INSERT INTO ${table} SELECT * FROM json_populate_recordset(NULL::${table}, $1::json)`,
                [dump.tables[table] ?? "[]"]
            );
        }
        // People who deleted their accounts must not come back with an older backup.
        const logged = (await tx.query("SELECT user_id FROM deletion_log")).rows.map((r) => r.user_id);
        for (const userId of new Set([...logged, ...deletedUserIds])) {
            await tx.query("INSERT INTO deletion_log (user_id) VALUES ($1) ON CONFLICT DO NOTHING", [userId]);
            await tx.query("DELETE FROM users WHERE user_id = $1", [userId]);
        }
    });
}

async function runFromCli() {
    const [file, ...deletedUserIds] = process.argv.slice(2);
    if (!file) {
        throw new Error("Usage: npm run restore -- <backup.ssbk> [user ids deleted since that backup]");
    }
    const env = loadEnv();
    const dump = decryptBackup(await fs.readFile(file), process.env.BACKUP_PASSPHRASE);
    const pool = createDatabasePool(env);
    try {
        await restoreDatabase(pool, dump, { deletedUserIds });
        console.log(`Restored backup from ${dump.createdAt}.`);
    } finally {
        await closeDatabasePool(pool);
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    runFromCli().catch((error) => {
        console.error(`[restore] ${error.message}`);
        process.exitCode = 1;
    });
}
