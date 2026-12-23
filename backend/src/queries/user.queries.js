/**
 * Database queries for user onboarding, profile retrieval, and learning goal updates.
 */

const USER_PROFILE_COLUMNS = `
    user_id, email, display_name, target_domain, skill_level, learning_objective,
    preferred_task_types, preferred_task_duration_sec, wake_up_time, timezone,
    stamina_baseline_sec, current_shaping_week, selected_calendar_ids,
    preferred_workspace_uri, onboarding_completed, last_task_generation_at,
    last_task_generation_error, created_at, updated_at
`;

export async function getUserProfileById(db, userId) {
    const result = await db.query(
        `SELECT ${USER_PROFILE_COLUMNS}
         FROM users
         WHERE user_id = $1`,
        [userId]
    );
    return result.rows[0] || null;
}

export async function getUserProfileByEmail(db, email) {
    const result = await db.query(
        `SELECT ${USER_PROFILE_COLUMNS}
         FROM users
         WHERE LOWER(email) = LOWER($1)`,
        [email.trim()]
    );
    return result.rows[0] || null;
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
    }
) {
    const existing = await getUserProfileByEmail(db, email);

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
        return { user: result.rows[0], isNewUser: false };
    }

    const result = await db.query(
        `INSERT INTO users (
            email, display_name, target_domain, skill_level, learning_objective,
            preferred_task_types, preferred_task_duration_sec, wake_up_time, timezone,
            current_shaping_week, stamina_baseline_sec, preferred_workspace_uri, onboarding_completed
        ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12, TRUE)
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
            preferredWorkspaceUri ?? null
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
    }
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
        return getUserProfileById(db, userId);
    }

    sets.push("updated_at = NOW()");

    const result = await db.query(
        `UPDATE users
         SET ${sets.join(", ")}
         WHERE user_id = $1
         RETURNING ${USER_PROFILE_COLUMNS}`,
        params
    );

    return result.rows[0] || null;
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
