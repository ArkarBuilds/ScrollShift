-- Migration 008: Track the timestamp when a user's 4-week shaping progression started.
-- Existing users are safely backfilled from created_at so their progression timeline
-- is preserved rather than reset.

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS progression_started_at TIMESTAMPTZ;

UPDATE users
SET progression_started_at = created_at
WHERE progression_started_at IS NULL;

ALTER TABLE users
    ALTER COLUMN progression_started_at SET DEFAULT NOW(),
    ALTER COLUMN progression_started_at SET NOT NULL;
