-- Migration 012: Research consent record and account deletion log.
-- Strictly additive: existing users keep NULL consent and are asked at their next sign-in.

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS consent_version VARCHAR(40),
    ADD COLUMN IF NOT EXISTS consent_accepted_at TIMESTAMPTZ;

-- Only the random account ID and time, so deletions can be re-applied after restoring an older backup.
CREATE TABLE IF NOT EXISTS deletion_log (
    user_id UUID PRIMARY KEY,
    deleted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
