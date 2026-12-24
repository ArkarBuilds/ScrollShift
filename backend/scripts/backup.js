// Operator-run encrypted database backup. See docs/backup-and-restore.md.
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { loadEnv } from "../src/config/env.js";
import { closeDatabasePool, createDatabasePool, withTransaction } from "../src/config/database.js";

// Parents before children, so a restore satisfies the foreign keys.
export const BACKUP_TABLES = [
    "users",
    "oauth_credentials",
    "calendar_blocks",
    "micro_tasks",
    "interception_events",
    "telemetry_sessions",
    "scroll_reflection_events",
    "workspace_launch_events",
    "revoked_tokens",
    "deletion_log"
];
const MAGIC = Buffer.from("SSBK1");
export const MIN_PASSPHRASE_LENGTH = 16;

function deriveKey(passphrase, salt) {
    if (typeof passphrase !== "string" || passphrase.length < MIN_PASSPHRASE_LENGTH) {
        throw new Error(`BACKUP_PASSPHRASE must be at least ${MIN_PASSPHRASE_LENGTH} characters.`);
    }
    return crypto.scryptSync(passphrase, salt, 32);
}

/** Reads every table in one snapshot. PostgreSQL renders the JSON, so timestamps keep full precision. */
export async function dumpDatabase(db) {
    return withTransaction(db, async (tx) => {
        await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
        const migrations = (await tx.query("SELECT version FROM schema_migrations ORDER BY version")).rows;
        const tables = {};
        const counts = {};
        for (const table of BACKUP_TABLES) {
            const { rows } = await tx.query(
                `SELECT COUNT(*)::int AS count, COALESCE(json_agg(t), '[]'::json)::text AS data FROM ${table} t`
            );
            tables[table] = rows[0].data;
            counts[table] = rows[0].count;
        }
        return { createdAt: new Date().toISOString(), migrations: migrations.map((m) => m.version), counts, tables };
    });
}

export function encryptBackup(dump, passphrase) {
    const salt = crypto.randomBytes(16);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", deriveKey(passphrase, salt), iv);
    const body = Buffer.concat([cipher.update(zlib.gzipSync(JSON.stringify(dump))), cipher.final()]);
    return Buffer.concat([MAGIC, salt, iv, cipher.getAuthTag(), body]);
}

export function decryptBackup(file, passphrase) {
    if (!file.subarray(0, 5).equals(MAGIC)) {
        throw new Error("That is not a ScrollShift backup file.");
    }
    const salt = file.subarray(5, 21);
    const decipher = crypto.createDecipheriv("aes-256-gcm", deriveKey(passphrase, salt), file.subarray(21, 33));
    decipher.setAuthTag(file.subarray(33, 49));
    try {
        const zipped = Buffer.concat([decipher.update(file.subarray(49)), decipher.final()]);
        return JSON.parse(zlib.gunzipSync(zipped).toString("utf8"));
    } catch {
        throw new Error("Wrong passphrase, or the backup file is damaged.");
    }
}

async function runFromCli() {
    const env = loadEnv();
    const passphrase = process.env.BACKUP_PASSPHRASE;
    const directory = path.resolve(process.argv[2] || process.env.BACKUP_DIR || "backups");
    const pool = createDatabasePool(env);
    try {
        const dump = await dumpDatabase(pool);
        const encrypted = encryptBackup(dump, passphrase);
        await fs.mkdir(directory, { recursive: true });
        const target = path.join(directory, `scrollshift-${dump.createdAt.replace(/[:.]/g, "-")}.ssbk`);
        await fs.writeFile(target, encrypted, { flag: "wx" });
        // Read it back: an unreadable backup is worse than none.
        decryptBackup(await fs.readFile(target), passphrase);
        console.log(`Backup written and verified: ${target}`);
        console.log(Object.entries(dump.counts).map(([t, n]) => `  ${t}: ${n}`).join("\n"));
    } finally {
        await closeDatabasePool(pool);
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    runFromCli().catch((error) => {
        console.error(`[backup] ${error.message}`);
        process.exitCode = 1;
    });
}
