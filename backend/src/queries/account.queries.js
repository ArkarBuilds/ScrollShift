import { withTransaction } from "../config/database.js";

export async function recordConsent(db, userId, version) {
    await db.query(
        `UPDATE users SET consent_version = $2, consent_accepted_at = NOW(), updated_at = NOW()
         WHERE user_id = $1`,
        [userId, version]
    );
}

// Tables holding one participant's rows. SELECT * so columns added later are exported too.
const EXPORTED_TABLES = [
    ["calendarBlocks", "calendar_blocks", "start_time"],
    ["microTasks", "micro_tasks", "created_at"],
    ["interceptionEvents", "interception_events", "trigger_timestamp"],
    ["telemetrySessions", "telemetry_sessions", "start_timestamp"],
    ["scrollReflections", "scroll_reflection_events", "triggered_at"],
    ["workspaceLaunches", "workspace_launch_events", "initiated_at"]
];

export async function collectAccountData(db, userId) {
    const profile = (await db.query(`SELECT * FROM users WHERE user_id = $1`, [userId])).rows[0];
    if (!profile) return null;
    const { password_hash, google_sub, token_version, ...account } = profile;

    const calendar = (await db.query(
        `SELECT scope, created_at, updated_at FROM oauth_credentials WHERE user_id = $1`,
        [userId]
    )).rows[0];

    const data = {
        account: { ...account, has_password: Boolean(password_hash), google_linked: Boolean(google_sub) },
        googleCalendarConnection: calendar ?? null
    };
    for (const [key, table, order] of EXPORTED_TABLES) {
        data[key] = (await db.query(`SELECT * FROM ${table} WHERE user_id = $1 ORDER BY ${order}`, [userId])).rows;
    }
    // Answers to exercises not yet attempted would spoil them.
    data.microTasks = data.microTasks.map((task) => {
        if (task.status !== "available" && task.status !== "consumed") return task;
        const { expected_answer, accepted_answers, explanation, ...rest } = task;
        return rest;
    });
    return data;
}

/** Removes the account and, through ON DELETE CASCADE, every row belonging to it. */
export async function deleteAccount(db, userId) {
    await withTransaction(db, async (tx) => {
        await tx.query(`INSERT INTO deletion_log (user_id) VALUES ($1) ON CONFLICT DO NOTHING`, [userId]);
        await tx.query(`DELETE FROM users WHERE user_id = $1`, [userId]);
    });
}
