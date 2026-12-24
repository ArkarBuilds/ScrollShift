-- Migration 010: Auth token versioning and revocation support (CRIT-01)
-- Strictly additive: preserves all existing users, user_ids, OAuth credentials, and telemetry.

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS revoked_tokens (
    jti VARCHAR(64) PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_revoked_tokens_expires_at
    ON revoked_tokens (expires_at);

CREATE INDEX IF NOT EXISTS idx_revoked_tokens_user_id
    ON revoked_tokens (user_id);
