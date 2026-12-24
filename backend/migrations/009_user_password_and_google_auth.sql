-- Migration 009: Add nullable password_hash and google_sub columns to users for
-- email/password authentication and verified Google Sign-In account linking.
-- Existing user IDs, relationships, and rows are preserved non-destructively.

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS password_hash TEXT,
    ADD COLUMN IF NOT EXISTS google_sub VARCHAR(255);

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub_unique
    ON users (google_sub)
    WHERE google_sub IS NOT NULL;
