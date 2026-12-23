-- WP3 Batch 4: VS Code Workspace Handoff
-- Adds optional user workspace destination preference and honest, deduplicated
-- workspace launch attempt & outcome telemetry.

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS preferred_workspace_uri TEXT;

CREATE TABLE IF NOT EXISTS workspace_launch_events (
    event_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    launch_id VARCHAR(100) NOT NULL CHECK (BTRIM(launch_id) <> ''),
    task_id UUID REFERENCES micro_tasks(task_id) ON DELETE SET NULL,
    session_id VARCHAR(100),
    shaping_week SMALLINT NOT NULL CHECK (shaping_week BETWEEN 1 AND 4),
    target_feed VARCHAR(100),
    workspace_uri TEXT NOT NULL CHECK (BTRIM(workspace_uri) <> ''),
    launch_source VARCHAR(40) NOT NULL DEFAULT 'post_task_overlay',
    launch_outcome VARCHAR(40) NOT NULL CHECK (
        launch_outcome IN (
            'initiated',
            'apparently_opened',
            'outcome_unknown',
            'failed',
            'returned_to_browser'
        )
    ),
    failure_reason VARCHAR(120),
    initiated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    resolved_at TIMESTAMPTZ,
    returned_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_workspace_launch_user_launch_id UNIQUE (user_id, launch_id)
);

CREATE INDEX IF NOT EXISTS idx_workspace_launch_user_initiated
    ON workspace_launch_events (user_id, initiated_at DESC);
