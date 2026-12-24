import { normalizeShapingWeek, resolveAutomaticShapingWeek } from "../config/shaping-weeks.js";

/**
 * Database queries for user onboarding, profile retrieval, and learning goal updates.
 */

const USER_PROFILE_COLUMNS = `
    user_id, email, display_name, target_domain, skill_level, learning_objective,
    preferred_task_types, preferred_task_duration_sec, wake_up_time, timezone,
    stamina_baseline_sec, current_shaping_week, progression_started_at, selected_calendar_ids,
    preferred_workspace_uri, onboarding_completed, last_task_generation_at,
    last_task_generation_error, google_sub, (password_hash IS NOT NULL) AS has_password,
    token_version, consent_version, consent_accepted_at, created_at, updated_at
`;

const USER_AUTH_COLUMNS = `
    ${USER_PROFILE_COLUMNS},
    password_hash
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

    // The four-week programme has not started until onboarding is complete.
    if (userRow.onboarding_completed === false) {
        return userRow;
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

/**
 * Internal-only auth lookups that include `password_hash` for credential verification.
 * Never pass the returned row directly to HTTP responses; always format via `formatUserProfile`.
 */
export async function getUserAuthRecordByEmail(db, email, options = {}) {
    const result = await db.query(
        `SELECT ${USER_AUTH_COLUMNS}
         FROM users
         WHERE LOWER(email) = LOWER($1)`,
        [email.trim()]
    );
    return syncUserShapingWeek(db, result.rows[0] || null, options);
}

export async function getUserAuthRecordById(db, userId, options = {}) {
    const result = await db.query(
        `SELECT ${USER_AUTH_COLUMNS}
         FROM users
         WHERE user_id = $1`,
        [userId]
    );
    return syncUserShapingWeek(db, result.rows[0] || null, options);
}

export async function getUserAuthRecordByGoogleSub(db, googleSub, options = {}) {
    const result = await db.query(
        `SELECT ${USER_AUTH_COLUMNS}
         FROM users
         WHERE google_sub = $1`,
        [String(googleSub).trim()]
    );
    return syncUserShapingWeek(db, result.rows[0] || null, options);
}

export async function createEmailPasswordUser(
    db,
    { email, passwordHash, displayName = null, timezone = "Asia/Kuala_Lumpur" },
    options = {}
) {
    const progressionStartedAtIso = options.now ? resolveNowDate(options.now).toISOString() : null;
    const result = await db.query(
        `INSERT INTO users (
            email, password_hash, display_name, timezone,
            current_shaping_week, stamina_baseline_sec,
            progression_started_at, onboarding_completed
        ) VALUES ($1, $2, $3, $4, 1, 0, COALESCE($5::timestamptz, NOW()), FALSE)
        RETURNING ${USER_PROFILE_COLUMNS}`,
        [email.trim(), passwordHash, displayName ?? null, timezone ?? "Asia/Kuala_Lumpur", progressionStartedAtIso]
    );
    return result.rows[0];
}

export async function createGoogleUser(
    db,
    { email, displayName = null, googleSub, timezone = "Asia/Kuala_Lumpur" },
    options = {}
) {
    const progressionStartedAtIso = options.now ? resolveNowDate(options.now).toISOString() : null;
    const result = await db.query(
        `INSERT INTO users (
            email, password_hash, display_name, google_sub, timezone,
            current_shaping_week, stamina_baseline_sec,
            progression_started_at, onboarding_completed
        ) VALUES ($1, NULL, $2, $3, $4, 1, 0, COALESCE($5::timestamptz, NOW()), FALSE)
        RETURNING ${USER_PROFILE_COLUMNS}`,
        [email.trim(), displayName ?? null, String(googleSub).trim(), timezone ?? "Asia/Kuala_Lumpur", progressionStartedAtIso]
    );
    return result.rows[0];
}

export async function linkGoogleAccountToUser(
    db,
    { userId, googleSub, displayName = null },
    options = {}
) {
    const result = await db.query(
        `UPDATE users
         SET google_sub = $2,
             display_name = COALESCE(display_name, $3),
             updated_at = NOW()
         WHERE user_id = $1
         RETURNING ${USER_PROFILE_COLUMNS}`,
        [userId, String(googleSub).trim(), displayName ?? null]
    );
    return syncUserShapingWeek(db, result.rows[0] || null, options);
}

export async function upsertOnboardedUser(
    db,
    {
        email,
        passwordHash = null,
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
        const completedAtIso = resolveNowDate(options.now).toISOString();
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
                 current_shaping_week = COALESCE(
                     $10, CASE WHEN onboarding_completed THEN current_shaping_week ELSE 1 END
                 ),
                 stamina_baseline_sec = COALESCE($11, stamina_baseline_sec),
                 preferred_workspace_uri = COALESCE($12, preferred_workspace_uri),
                 password_hash = COALESCE($13, password_hash),
                 progression_started_at = CASE
                     WHEN onboarding_completed THEN COALESCE(progression_started_at, created_at, NOW())
                     ELSE $14::timestamptz
                 END,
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
                preferredWorkspaceUri ?? null,
                passwordHash ?? null,
                completedAtIso
            ]
        );
        const syncedUser = await syncUserShapingWeek(db, result.rows[0], options);
        return { user: syncedUser, isNewUser: false };
    }

    const progressionStartedAtIso = options.now ? resolveNowDate(options.now).toISOString() : null;

    const result = await db.query(
        `INSERT INTO users (
            email, password_hash, display_name, target_domain, skill_level, learning_objective,
            preferred_task_types, preferred_task_duration_sec, wake_up_time, timezone,
            current_shaping_week, stamina_baseline_sec, preferred_workspace_uri,
            progression_started_at, onboarding_completed
        ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, $13, COALESCE($14::timestamptz, NOW()), TRUE)
        RETURNING ${USER_PROFILE_COLUMNS}`,
        [
            email.trim(),
            passwordHash ?? null,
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
    if (onboardingCompleted === true) {
        // Column references on the right-hand side are the values before this update, so only the
        // first completion starts the four-week programme; later saves leave progression alone.
        params.push(resolveNowDate(options.now).toISOString());
        sets.push(
            `progression_started_at = CASE WHEN onboarding_completed THEN progression_started_at ELSE $${params.length}::timestamptz END`
        );
        if (currentShapingWeek === undefined) {
            sets.push("current_shaping_week = CASE WHEN onboarding_completed THEN current_shaping_week ELSE 1 END");
        }
    }
    addField("current_shaping_week", currentShapingWeek);
    addField("stamina_baseline_sec", staminaBaselineSec);
    addField("preferred_workspace_uri", preferredWorkspaceUri);
    // Onboarding cannot be undone, which would otherwise let a later save restart the programme.
    if (onboardingCompleted !== undefined) {
        params.push(onboardingCompleted);
        sets.push(`onboarding_completed = onboarding_completed OR $${params.length}`);
    }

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
