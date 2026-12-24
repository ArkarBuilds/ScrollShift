import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
    closeDatabasePool,
    createDatabasePool,
    withTransaction
} from "../src/config/database.js";
import { dbRowToExtensionTask, extensionTaskToDbInput } from "../src/utils/task-mapper.js";
import { createTestDatabase } from "./helpers/test-db.js";

describe("PostgreSQL connection pool configuration and transaction wrapper", () => {
    it("creates a pg Pool with configured limits and closes cleanly", async () => {
        const pool = createDatabasePool({
            DATABASE_URL: "postgresql://postgres:secret@localhost:5432/unified_self_control",
            PG_POOL_MAX: 7,
            PG_IDLE_TIMEOUT_MS: 15000,
            PG_CONNECTION_TIMEOUT_MS: 3000
        });

        expect(pool.options.max).toBe(7);
        expect(pool.options.idleTimeoutMillis).toBe(15000);
        expect(pool.options.connectionTimeoutMillis).toBe(3000);
        expect(pool.listenerCount("error")).toBeGreaterThanOrEqual(1);

        await closeDatabasePool(pool);
        expect(pool.ended).toBe(true);
    });

    it("withTransaction commits on success and rolls back + releases client on failure", async () => {
        const calls = [];
        const release = vi.fn();
        const fakePool = {
            async connect() {
                return {
                    async query(sql) {
                        calls.push(sql);
                        return { rows: [] };
                    },
                    release
                };
            }
        };

        const value = await withTransaction(fakePool, async (client) => {
            await client.query("INSERT INTO demo VALUES (1)");
            return "committed";
        });
        expect(value).toBe("committed");
        expect(calls).toEqual(["BEGIN", "INSERT INTO demo VALUES (1)", "COMMIT"]);
        expect(release).toHaveBeenCalledTimes(1);

        calls.length = 0;
        await expect(
            withTransaction(fakePool, async (client) => {
                await client.query("INSERT INTO demo VALUES (2)");
                throw new Error("Simulated failure");
            })
        ).rejects.toThrow("Simulated failure");

        expect(calls).toEqual(["BEGIN", "INSERT INTO demo VALUES (2)", "ROLLBACK"]);
        expect(release).toHaveBeenCalledTimes(2);
    });
});

describe("Database migrations, schema constraints, and relational integrity", () => {
    let db;

    beforeAll(async () => {
        db = await createTestDatabase();
    });

    afterAll(async () => {
        await db.close();
    });

    it("runs migrations cleanly, creates all 6 relational tables, and is idempotent on re-run", async () => {
        const firstRun = await db.migrate();
        expect(firstRun.applied).toEqual([
            "001_initial_schema.sql",
            "002_user_calendar_preferences.sql",
            "003_learning_profile_and_gemini_tasks.sql",
            "004_task_evaluation_fields.sql",
            "005_task_completion_router.sql",
            "006_scroll_reflection_events.sql",
            "007_workspace_launch_events.sql",
            "008_progression_started_at.sql",
            "009_user_password_and_google_auth.sql",
            "010_auth_token_revocation.sql",
            "011_telemetry_reliability.sql",
            "012_consent_and_account_deletion.sql"
        ]);
        expect(firstRun.skipped).toEqual([]);

        const secondRun = await db.migrate();
        expect(secondRun.applied).toEqual([]);
        expect(secondRun.skipped).toEqual([
            "001_initial_schema.sql",
            "002_user_calendar_preferences.sql",
            "003_learning_profile_and_gemini_tasks.sql",
            "004_task_evaluation_fields.sql",
            "005_task_completion_router.sql",
            "006_scroll_reflection_events.sql",
            "007_workspace_launch_events.sql",
            "008_progression_started_at.sql",
            "009_user_password_and_google_auth.sql",
            "010_auth_token_revocation.sql",
            "011_telemetry_reliability.sql",
            "012_consent_and_account_deletion.sql"
        ]);

        const tablesResult = await db.query(
            `SELECT table_name
             FROM information_schema.tables
             WHERE table_schema = current_schema()
               AND table_type = 'BASE TABLE'
             ORDER BY table_name ASC`
        );
        const tableNames = tablesResult.rows.map((row) => row.table_name);

        expect(tableNames).toEqual([
            "calendar_blocks",
            "deletion_log",
            "interception_events",
            "micro_tasks",
            "oauth_credentials",
            "revoked_tokens",
            "schema_migrations",
            "scroll_reflection_events",
            "telemetry_sessions",
            "users",
            "workspace_launch_events"
        ]);
    });

    it("enforces users defaults, unique emails (including case-insensitive), and CHECK bounds", async () => {
        const inserted = await db.query(
            `INSERT INTO users (email) VALUES ($1) RETURNING *`,
            ["Student@Sunway.edu.my"]
        );
        const user = inserted.rows[0];
        expect(user.user_id).toMatch(/^[0-9a-f-]{36}$/i);
        expect(user.stamina_baseline_sec).toBe(0);
        expect(user.current_shaping_week).toBe(1);
        expect(user.progression_started_at).toBeTruthy();
        expect(user.password_hash).toBeNull();
        expect(user.google_sub).toBeNull();

        // Exact duplicate email fails
        await expect(
            db.query(`INSERT INTO users (email) VALUES ($1)`, ["Student@Sunway.edu.my"])
        ).rejects.toThrow(/unique|duplicate/i);

        // Case-insensitive duplicate email fails
        await expect(
            db.query(`INSERT INTO users (email) VALUES ($1)`, ["student@sunway.edu.my"])
        ).rejects.toThrow(/unique|duplicate/i);

        // Invalid shaping week fails (must be 1..4)
        await expect(
            db.query(`INSERT INTO users (email, current_shaping_week) VALUES ($1, $2)`, [
                "week5@sunway.edu.my",
                5
            ])
        ).rejects.toThrow(/check|constraint/i);

        // Negative stamina baseline fails
        await expect(
            db.query(`INSERT INTO users (email, stamina_baseline_sec) VALUES ($1, $2)`, [
                "neg@sunway.edu.my",
                -10
            ])
        ).rejects.toThrow(/check|constraint/i);
    });

    it("enforces oauth_credentials foreign key, 1:1 user uniqueness, and ON DELETE CASCADE", async () => {
        const fakeUserId = "00000000-0000-4000-8000-000000000001";

        // Foreign-key check: non-existent user must fail
        await expect(
            db.query(
                `INSERT INTO oauth_credentials (
                    user_id, encrypted_access_token, encrypted_refresh_token, token_expiry, scope
                ) VALUES ($1, $2, $3, $4, $5)`,
                [fakeUserId, "enc_access", "enc_refresh", "2026-12-30T10:00:00Z", "calendar.readonly"]
            )
        ).rejects.toThrow(/foreign key/i);

        const userRes = await db.query(
            `INSERT INTO users (email) VALUES ($1) RETURNING user_id`,
            ["oauth-user@sunway.edu.my"]
        );
        const userId = userRes.rows[0].user_id;

        await db.query(
            `INSERT INTO oauth_credentials (
                user_id, encrypted_access_token, encrypted_refresh_token, token_expiry, scope
            ) VALUES ($1, $2, $3, $4, $5)`,
            [userId, "enc_v1_access", "enc_v1_refresh", "2026-12-30T10:00:00Z", "calendar.readonly"]
        );

        // Deleting user cascades to oauth_credentials
        await db.query(`DELETE FROM users WHERE user_id = $1`, [userId]);
        const remaining = await db.query(`SELECT * FROM oauth_credentials WHERE user_id = $1`, [userId]);
        expect(remaining.rows).toHaveLength(0);
    });

    it("enforces calendar_blocks valid time intervals and slot_type values", async () => {
        const userRes = await db.query(
            `INSERT INTO users (email) VALUES ($1) RETURNING user_id`,
            ["calendar-user@sunway.edu.my"]
        );
        const userId = userRes.rows[0].user_id;

        // Valid block succeeds
        const ok = await db.query(
            `INSERT INTO calendar_blocks (user_id, start_time, end_time, slot_type, buffer_applied)
             VALUES ($1, $2, $3, $4, $5)
             RETURNING *`,
            [userId, "2026-12-22T09:00:00Z", "2026-12-22T10:30:00Z", "Allocated", true]
        );
        expect(ok.rows[0].slot_type).toBe("Allocated");
        expect(ok.rows[0].buffer_applied).toBe(true);

        // end_time < start_time rejected
        await expect(
            db.query(
                `INSERT INTO calendar_blocks (user_id, start_time, end_time, slot_type)
                 VALUES ($1, $2, $3, $4)`,
                [userId, "2026-12-22T11:00:00Z", "2026-12-22T10:00:00Z", "Unallocated"]
            )
        ).rejects.toThrow(/chk_calendar_blocks_valid_interval|check/i);

        // end_time == start_time rejected
        await expect(
            db.query(
                `INSERT INTO calendar_blocks (user_id, start_time, end_time, slot_type)
                 VALUES ($1, $2, $3, $4)`,
                [userId, "2026-12-22T11:00:00Z", "2026-12-22T11:00:00Z", "Unallocated"]
            )
        ).rejects.toThrow(/chk_calendar_blocks_valid_interval|check/i);

        // Invalid slot_type rejected
        await expect(
            db.query(
                `INSERT INTO calendar_blocks (user_id, start_time, end_time, slot_type)
                 VALUES ($1, $2, $3, $4)`,
                [userId, "2026-12-22T14:00:00Z", "2026-12-22T15:00:00Z", "Busy"]
            )
        ).rejects.toThrow(/check|constraint/i);
    });

    it("stores micro_tasks with JSONB options, validates bounds, and maps to WP1 extension payload", async () => {
        const userRes = await db.query(
            `INSERT INTO users (email) VALUES ($1) RETURNING user_id`,
            ["task-user@sunway.edu.my"]
        );
        const userId = userRes.rows[0].user_id;

        const input = extensionTaskToDbInput({
            user_id: userId,
            target_domain: "JavaScript",
            skill_tier: "Week_1_Recall",
            task_type: "multiple_choice",
            prompt: "What is the output of `typeof null` in JavaScript?",
            code_snippet: "console.log(typeof null);",
            options: ['"null"', '"object"', '"undefined"', '"boolean"'],
            expected_answer: '"object"',
            estimated_duration_sec: 15,
            target_workspace_uri: "vscode://"
        });

        const inserted = await db.query(
            `INSERT INTO micro_tasks (
                user_id, target_domain, skill_tier, task_type, prompt_text,
                code_snippet, options, expected_answer, est_duration_sec, target_workspace_uri
            ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10)
            RETURNING *`,
            [
                input.user_id,
                input.target_domain,
                input.skill_tier,
                input.task_type,
                input.prompt_text,
                input.code_snippet,
                JSON.stringify(input.options),
                input.expected_answer,
                input.est_duration_sec,
                input.target_workspace_uri
            ]
        );

        const row = inserted.rows[0];
        expect(row.status).toBe("available");
        expect(row.options).toEqual(['"null"', '"object"', '"undefined"', '"boolean"']);

        const extPayload = dbRowToExtensionTask(row);
        expect(extPayload.task_id).toBe(row.task_id);
        expect(extPayload.prompt).toBe("What is the output of `typeof null` in JavaScript?");
        expect(extPayload.estimated_duration_sec).toBe(15);
        expect(extPayload.options).toEqual(['"null"', '"object"', '"undefined"', '"boolean"']);

        // Duration outside 15..60s rejected (NFR-06)
        await expect(
            db.query(
                `INSERT INTO micro_tasks (
                    user_id, target_domain, skill_tier, prompt_text, expected_answer, est_duration_sec
                ) VALUES ($1, $2, $3, $4, $5, $6)`,
                [userId, "Go", "Week_1_Recall", "Short?", "yes", 5]
            )
        ).rejects.toThrow(/check|constraint/i);

        // Non-array JSONB options rejected
        await expect(
            db.query(
                `INSERT INTO micro_tasks (
                    user_id, target_domain, skill_tier, prompt_text, options, expected_answer, est_duration_sec
                ) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
                [userId, "Go", "Week_1_Recall", "Bad options?", '{"a": 1}', "yes", 30]
            )
        ).rejects.toThrow(/check|constraint/i);
    });

    it("enforces interception_events FK + ON DELETE SET NULL and telemetry_sessions interval checks", async () => {
        const userRes = await db.query(
            `INSERT INTO users (email) VALUES ($1) RETURNING user_id`,
            ["telemetry-user@sunway.edu.my"]
        );
        const userId = userRes.rows[0].user_id;

        const taskRes = await db.query(
            `INSERT INTO micro_tasks (
                user_id, target_domain, skill_tier, task_type, prompt_text, expected_answer, est_duration_sec
            ) VALUES ($1, 'Go', 'Week_2_Recall', 'code_reading', 'Output?', '6', 30)
            RETURNING task_id`,
            [userId]
        );
        const taskId = taskRes.rows[0].task_id;

        const eventRes = await db.query(
            `INSERT INTO interception_events (
                user_id, task_id, target_url, interaction_status, response_latency_ms
            ) VALUES ($1, $2, $3, $4, $5)
            RETURNING event_id`,
            [userId, taskId, "https://www.youtube.com/shorts/abc123", "completed", 4200]
        );
        const eventId = eventRes.rows[0].event_id;

        // Deleting micro_task sets interception_events.task_id to NULL rather than deleting telemetry
        await db.query(`DELETE FROM micro_tasks WHERE task_id = $1`, [taskId]);
        const preservedEvent = await db.query(
            `SELECT event_id, task_id, interaction_status FROM interception_events WHERE event_id = $1`,
            [eventId]
        );
        expect(preservedEvent.rows).toHaveLength(1);
        expect(preservedEvent.rows[0].task_id).toBeNull();
        expect(preservedEvent.rows[0].interaction_status).toBe("completed");

        // Valid telemetry session
        const sessionRes = await db.query(
            `INSERT INTO telemetry_sessions (
                user_id, start_timestamp, end_timestamp,
                t1_distraction_min, t2_educational_min, t3_workspace_min, wlr_flag
            ) VALUES ($1, $2, $3, $4, $5, $6, $7)
            RETURNING *`,
            [userId, "2026-12-22T10:00:00Z", "2026-12-22T10:45:00Z", 5.5, 10.0, 29.5, true]
        );
        expect(sessionRes.rows[0].wlr_flag).toBe(true);

        // end_timestamp < start_timestamp rejected
        await expect(
            db.query(
                `INSERT INTO telemetry_sessions (user_id, start_timestamp, end_timestamp)
                 VALUES ($1, $2, $3)`,
                [userId, "2026-12-22T12:00:00Z", "2026-12-22T11:00:00Z"]
            )
        ).rejects.toThrow(/chk_telemetry_sessions_valid_interval|check/i);
    });

    it("rolls back related multi-table writes inside a transaction when a later statement fails", async () => {
        const email = "tx-rollback@sunway.edu.my";

        await expect(
            db.runInTransaction(async (tx) => {
                const res = await tx.query(
                    `INSERT INTO users (email) VALUES ($1) RETURNING user_id`,
                    [email]
                );
                const userId = res.rows[0].user_id;

                // Deliberately violate chk_calendar_blocks_valid_interval
                await tx.query(
                    `INSERT INTO calendar_blocks (user_id, start_time, end_time, slot_type)
                     VALUES ($1, $2, $3, 'Allocated')`,
                    [userId, "2026-12-22T15:00:00Z", "2026-12-22T14:00:00Z"]
                );
            })
        ).rejects.toThrow(/chk_calendar_blocks_valid_interval|check/i);

        const checkUser = await db.query(`SELECT * FROM users WHERE email = $1`, [email]);
        expect(checkUser.rows).toHaveLength(0);
    });
});
