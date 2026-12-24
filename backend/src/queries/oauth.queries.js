import { syncUserShapingWeek } from "./user.queries.js";

/**
 * Database queries for application user lookup and encrypted OAuth credentials.
 */

export async function findUserById(db, userId, options = {}) {
    const result = await db.query(
        `SELECT user_id, email, stamina_baseline_sec, current_shaping_week,
                progression_started_at, onboarding_completed, token_version, consent_version, created_at
         FROM users
         WHERE user_id = $1`,
        [userId]
    );
    return syncUserShapingWeek(db, result.rows[0] || null, options);
}

export async function getOAuthCredentialsByUserId(db, userId) {
    const result = await db.query(
        `SELECT auth_id, user_id, encrypted_access_token, encrypted_refresh_token,
                token_expiry, scope, created_at, updated_at
         FROM oauth_credentials
         WHERE user_id = $1`,
        [userId]
    );
    return result.rows[0] || null;
}

export async function upsertOAuthCredentials(
    db,
    { userId, encryptedAccessToken, encryptedRefreshToken, tokenExpiry, scope }
) {
    const result = await db.query(
        `INSERT INTO oauth_credentials (
            user_id, encrypted_access_token, encrypted_refresh_token, token_expiry, scope
        ) VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (user_id) DO UPDATE SET
            encrypted_access_token = EXCLUDED.encrypted_access_token,
            encrypted_refresh_token = EXCLUDED.encrypted_refresh_token,
            token_expiry = EXCLUDED.token_expiry,
            scope = EXCLUDED.scope,
            updated_at = NOW()
        RETURNING auth_id, user_id, token_expiry, scope, created_at, updated_at`,
        [userId, encryptedAccessToken, encryptedRefreshToken, tokenExpiry, scope]
    );

    return result.rows[0];
}

export async function updateOAuthAccessToken(
    db,
    { userId, encryptedAccessToken, encryptedRefreshToken, tokenExpiry, scope }
) {
    const result = await db.query(
        `UPDATE oauth_credentials
         SET encrypted_access_token = $2,
             encrypted_refresh_token = COALESCE($3, encrypted_refresh_token),
             token_expiry = $4,
             scope = COALESCE($5, scope),
             updated_at = NOW()
         WHERE user_id = $1
         RETURNING auth_id, user_id, token_expiry, scope, updated_at`,
        [userId, encryptedAccessToken, encryptedRefreshToken ?? null, tokenExpiry, scope ?? null]
    );

    return result.rows[0] || null;
}

export async function deleteOAuthCredentialsByUserId(db, userId) {
    const result = await db.query(
        `DELETE FROM oauth_credentials
         WHERE user_id = $1
         RETURNING auth_id, user_id`,
        [userId]
    );

    return result.rows[0] || null;
}
