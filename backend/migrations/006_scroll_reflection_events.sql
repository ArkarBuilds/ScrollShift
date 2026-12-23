-- WP3 Batch 3: Scroll Reflection Monitor
-- Persists continuous target-feed reflection prompts and user responses with
-- idempotent (user_id, reflection_id) deduplication across offline retries.

CREATE TABLE IF NOT EXISTS scroll_reflection_events (
    event_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    reflection_id VARCHAR(100) NOT NULL CHECK (BTRIM(reflection_id) <> ''),
    shaping_week SMALLINT NOT NULL CHECK (shaping_week BETWEEN 1 AND 4),
    target_feed VARCHAR(100) NOT NULL CHECK (BTRIM(target_feed) <> ''),
    continuous_duration_ms INTEGER NOT NULL CHECK (continuous_duration_ms >= 0),
    require_task_pivot BOOLEAN NOT NULL DEFAULT FALSE,
    response_choice VARCHAR(40) CHECK (
        response_choice IS NULL OR
        response_choice IN ('intentional_browsing', 'task_pivot')
    ),
    triggered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    responded_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_scroll_reflection_user_reflection_id UNIQUE (user_id, reflection_id)
);

CREATE INDEX IF NOT EXISTS idx_scroll_reflection_user_triggered
    ON scroll_reflection_events (user_id, triggered_at DESC);
