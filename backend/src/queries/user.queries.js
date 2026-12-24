import { normalizeShapingWeek, resolveAutomaticShapingWeek } from "../config/shaping-weeks.js";

/**
 * Database queries for user onboarding, profile retrieval, and learning goal updates.
 */

const USER_PROFILE_COLUMNS = `
    user_id, email, display_name, target_domain, skill_level, learning_objective,
    preferred_task_types, preferred_task_duration_sec, wake_up_time, timezone,
    stamina_baseline_sec, current_shaping_week, progression_started_at, selected_calendar_ids,
    preferred_workspace_uri, onboarding_completed, last_task_generation_at,
    last_task_generation_error, created_at, updated_at
`;

function resolveNowDate(now) {
    if (now instanceof Date) {
        return now;
    }
    if (typeof now === "number" || typeof now === "string") {
        const parsed = new Date(now);
        if (!Number.isNaN(parsed.getTime())) {
            return parsed;
        }
    }
    return new Date();
}

/**
 * Evaluates time-based progression from `progression_started_at` (falling back to `created_at`)
 * and atomically persists forward-only advancement to PostgreSQL when a higher week is reached.
 * Week 4 is permanent and never advances further or resets.
 */
export async function syncUserShapingWeek(db, userRow, { now } = {}) {
    if (!userRow) {
        return null;
    }

    const storedWeek = normalizeShapingWeek(userRow.current_shaping_week ?? 1);
    const targetWeek = resolveAutomaticShapingWeek({
        currentShapingWeek: storedWeek,
        progressionStartedAt: userRow.progression_started_at,
        createdAt: userRow.created_at,
        now: resolveNowDate(now)
    });

    if (targetWeek <= storedWeek) {
        return userRow;
    }

    const updated = await db.query(
        `UPDATE users
         SET current_shaping_week = GREATEST(current_shaping_week, $2),
             updated_at = NOW()
         WHERE user_id = $1
           AND current_shaping_week < $2
         RETURNING current_shaping_week, updated_at`,
        [userRow.user_id, targetWeek]
    );

    const persisted = updated.rows[0];
    return {
        ...userRow,
        current_shaping_week: persisted?.current_shaping_week ?? Math.max(storedWeek, targetWeek),
        updated_at: persisted?.updated_at ?? userRow.updated_at
    };
}

export async function getUserProfileById(db, userId, options = {}) {
    const result = await db.query(
        `SELECT ${USER_PROFILE_COLUMNS}
         FROM users
         WHERE user_id = $1`,
        [userId]
    );
    return syncUserShapingWeek(db, result.rows[0] || null, options);
}

export async function getUserProfileByEmail(db, email, options = {}) {
    const result = await db.query(
        `SELECT ${USER_PROFILE_COLUMNS}
         FROM users
         WHERE LOWER(email) = LOWER($1)`,
        [email.trim()]
    );
    return syncUserShapingWeek(db, result.rows[0] || null, options);
}

export async function upsertOnboardedUser(
    db,
    {
        email,
        displayName,
        targetDomain,
        skillLevel,
        learningObjective,
        preferredTaskTypes,
        preferredTaskDurationSec,
        wakeUpTime,
        timezone,
        currentShapingWeek,
        staminaBaselineSec,
        preferredWorkspaceUri = null
    },
    options = {}
) {
    const existing = await getUserProfileByEmail(db, email, options);

    if (existing) {
        const result = await db.query(
            `UPDATE users
             SET display_name = COALESCE($2, display_name),
                 target_domain = COALESCE($3, target_domain),
                 skill_level = COALESCE($4, skill_level),
                 learning_objective = COALESCE($5, learning_objective),
                 preferred_task_types = COALESCE($6::jsonb, preferred_task_types),
                 preferred_task_duration_sec = COALESCE($7, preferred_task_duration_sec),
                 wake_up_time = COALESCE($8, wake_up_time),
                 timezone = COALESCE($9, timezone),
                 current_shaping_week = COALESCE($10, current_shaping_week),
                 stamina_baseline_sec = COALESCE($11, stamina_baseline_sec),
                 preferred_workspace_uri = COALESCE($12, preferred_workspace_uri),
                 progression_started_at = COALESCE(progression_started_at, created_at, NOW()),
                 onboarding_completed = TRUE,
                 updated_at = NOW()
             WHERE user_id = $1
             RETURNING ${USER_PROFILE_COLUMNS}`,
            [
                existing.user_id,
                displayName ?? null,
                targetDomain ?? null,
                skillLevel ?? null,
                learningObjective ?? null,
                preferredTaskTypes ? JSON.stringify(preferredTaskTypes) : null,
                preferredTaskDurationSec ?? null,
                wakeUpTime ?? null,
                timezone ?? null,
                currentShapingWeek ?? null,
                staminaBaselineSec ?? null,
                preferredWorkspaceUri ?? null
            ]
        );
        const syncedUser = await syncUserShapingWeek(db, result.rows[0], options);
        return { user: syncedUser, isNewUser: false };
    }

    const progressionStartedAtIso = options.now ? resolveNowDate(options.now).toISOString() : null;

    const result = await db.query(
        `INSERT INTO users (
            email, display_name, target_domain, skill_level, learning_objective,
            preferred_task_types, preferred_task_duration_sec, wake_up_time, timezone,
            current_shaping_week, stamina_baseline_sec, preferred_workspace_uri,
            progression_started_at, onboarding_completed
        ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12, COALESCE($13::timestamptz, NOW()), TRUE)
        RETURNING ${USER_PROFILE_COLUMNS}`,
        [
            email.trim(),
            displayName ?? null,
            targetDomain ?? null,
            skillLevel ?? null,
            learningObjective ?? null,
            preferredTaskTypes ? JSON.stringify(preferredTaskTypes) : null,
            preferredTaskDurationSec ?? null,
            wakeUpTime ?? "08:00",
            timezone ?? "Asia/Kuala_Lumpur",
            currentShapingWeek ?? 1,
            staminaBaselineSec ?? 0,
            preferredWorkspaceUri ?? null,
            progressionStartedAtIso
        ]
    );

    return { user: result.rows[0], isNewUser: true };
}

export async function updateUserProfile(
    db,
    userId,
    {
        displayName,
        targetDomain,
        skillLevel,
        learningObjective,
        preferredTaskTypes,
        preferredTaskDurationSec,
        wakeUpTime,
        timezone,
        currentShapingWeek,
        staminaBaselineSec,
        preferredWorkspaceUri,
        onboardingCompleted
    },
    options = {}
) {
    const sets = [];
    const params = [userId];

    const addField = (column, value, cast = "") => {
        if (value !== undefined) {
            params.push(value);
            sets.push(`${column} = $${params.length}${cast}`);
        }
    };

    addField("display_name", displayName);
    addField("target_domain", targetDomain);
    addField("skill_level", skillLevel);
    addField("learning_objective", learningObjective);
    if (preferredTaskTypes !== undefined) {
        addField(
            "preferred_task_types",
            preferredTaskTypes === null ? null : JSON.stringify(preferredTaskTypes),
            "::jsonb"
        );
    }
    addField("preferred_task_duration_sec", preferredTaskDurationSec);
    addField("wake_up_time", wakeUpTime);
    addField("timezone", timezone);
    addField("current_shaping_week", currentShapingWeek);
    addField("stamina_baseline_sec", staminaBaselineSec);
    addField("preferred_workspace_uri", preferredWorkspaceUri);
    addField("onboarding_completed", onboardingCompleted);

    if (sets.length === 0) {
        return getUserProfileById(db, userId, options);
    }

    sets.push("updated_at = NOW()");

    const result = await db.query(
        `UPDATE users
         SET ${sets.join(", ")}
         WHERE user_id = $1
         RETURNING ${USER_PROFILE_COLUMNS}`,
        params
    );

    return syncUserShapingWeek(db, result.rows[0] || null, options);
}

export async function recordTaskGenerationRun(db, { userId, errorMessage = null, generatedAt = null }) {
    await db.query(
        `UPDATE users
         SET last_task_generation_at = COALESCE($2, last_task_generation_at),
             last_task_generation_error = $3,
             updated_at = NOW()
         WHERE user_id = $1`,
        [userId, generatedAt, errorMessage]
    );
}
