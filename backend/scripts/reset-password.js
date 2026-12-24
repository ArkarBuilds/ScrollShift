// Operator-run password reset. See docs/password-recovery.md.
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { loadEnv } from "../src/config/env.js";
import { closeDatabasePool, createDatabasePool, withTransaction } from "../src/config/database.js";
import { incrementUserTokenVersion } from "../src/queries/auth-token.queries.js";
import { hashPassword } from "../src/utils/password.js";

/** Returns the one password account for this email, or throws. */
export async function findResettableAccount(db, email) {
    const normalized = String(email || "").trim();
    if (!normalized) {
        throw new Error("Provide the account email address.");
    }
    const { rows } = await db.query(
        `SELECT user_id, email, password_hash IS NOT NULL AS has_password
         FROM users WHERE LOWER(email) = LOWER($1)`,
        [normalized]
    );
    if (rows.length === 0) {
        throw new Error("No account exists for that email address.");
    }
    if (rows.length > 1) {
        throw new Error("More than one account matches that email address. Nothing was changed.");
    }
    if (!rows[0].has_password) {
        throw new Error("That account signs in with Google and has no password to reset.");
    }
    return rows[0];
}

/** Stores the new password hash and revokes every token issued to the account, atomically. */
export async function resetUserPassword(db, { email, password }) {
    const account = await findResettableAccount(db, email);
    const passwordHash = await hashPassword(password);
    await withTransaction(db, async (tx) => {
        await tx.query(`UPDATE users SET password_hash = $2, updated_at = NOW() WHERE user_id = $1`, [
            account.user_id,
            passwordHash
        ]);
        await incrementUserTokenVersion(tx, account.user_id);
    });
    return { userId: account.user_id };
}

function promptHidden(question) {
    return new Promise((resolve) => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
        process.stdout.write(question);
        rl._writeToOutput = () => {}; // do not echo what is typed
        rl.question("", (answer) => {
            rl.close();
            process.stdout.write("\n");
            resolve(answer);
        });
    });
}

async function runFromCli() {
    const [email, ...rest] = process.argv.slice(2);
    if (!email || rest.length > 0) {
        throw new Error("Usage: npm run reset-password -- user@example.com (the password is prompted for)");
    }
    if (!process.stdin.isTTY) {
        throw new Error("Run this in an interactive terminal: the password is never read from a pipe or argument.");
    }
    const env = loadEnv();
    const pool = createDatabasePool(env);
    try {
        const account = await findResettableAccount(pool, email);
        console.log(`Resetting the password for ${account.email} (user ${account.user_id}).`);
        const password = await promptHidden("New password: ");
        if (password !== (await promptHidden("Repeat new password: "))) {
            throw new Error("The passwords did not match. Nothing was changed.");
        }
        await resetUserPassword(pool, { email, password });
        console.log("Password updated. All existing sessions for this account have been signed out.");
    } finally {
        await closeDatabasePool(pool);
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    runFromCli().catch((error) => {
        console.error(`[reset-password] ${error.message}`);
        process.exitCode = 1;
    });
}
