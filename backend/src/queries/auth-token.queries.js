/**
 * Database queries for durable auth token revocation and per-user token versioning.
 */

export async function revokeTokenJti(db, { jti, userId, expiresAt }) {
    const result = await db.query(
        `INSERT INTO revoked_tokens (jti, user_id, expires_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (jti) DO NOTHING
         RETURNING jti, user_id, expires_at, revoked_at`,
        [jti, userId, expiresAt]
    );
    return result.rows[0] || null;
}

export async function isTokenJtiRevoked(db, jti, { now = new Date() } = {}) {
    const result = await db.query(
        `SELECT 1
         FROM revoked_tokens
         WHERE jti = $1 AND expires_at > $2
         LIMIT 1`,
        [jti, now]
    );
    return result.rows.length > 0;
}

export async function incrementUserTokenVersion(db, userId) {
    const result = await db.query(
        `UPDATE users
         SET token_version = token_version + 1,
             updated_at = NOW()
         WHERE user_id = $1
         RETURNING user_id, token_version`,
        [userId]
    );
    return result.rows[0] || null;
}

export async function pruneExpiredRevokedTokens(db, { now = new Date() } = {}) {
    const result = await db.query(
        `DELETE FROM revoked_tokens
         WHERE expires_at <= $1`,
        [now]
    );
    return result.rowCount || 0;
}
