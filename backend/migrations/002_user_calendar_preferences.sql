-- Migration 002: Persist user-selected Google Calendar IDs on users.
-- Additive and non-destructive: existing rows default to NULL, which falls back to ["primary"].

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS selected_calendar_ids JSONB
    CHECK (
        selected_calendar_ids IS NULL OR (
            jsonb_typeof(selected_calendar_ids) = 'array' AND
            jsonb_array_length(selected_calendar_ids) > 0
        )
    );
