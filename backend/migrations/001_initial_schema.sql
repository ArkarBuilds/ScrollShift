-- Migration 001: Initial relational schema for the Unified Two-Layer Digital Self-Control System.
-- Creates the six core entities required by WP2 Section B:
--   1. users
--   2. oauth_credentials
--   3. calendar_blocks
--   4. micro_tasks
--   5. interception_events
--   6. telemetry_sessions

-- 1. users
CREATE TABLE users (
    user_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email VARCHAR(255) NOT NULL UNIQUE CHECK (BTRIM(email) <> ''),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    stamina_baseline_sec INTEGER NOT NULL DEFAULT 0 CHECK (stamina_baseline_sec >= 0),
    current_shaping_week SMALLINT NOT NULL DEFAULT 1 CHECK (current_shaping_week BETWEEN 1 AND 4)
);

-- Enforce case-insensitive email uniqueness so User@Example.com and user@example.com cannot collide.
CREATE UNIQUE INDEX idx_users_email_lower ON users (LOWER(email));

-- 2. oauth_credentials
-- Stores encrypted OAuth 2.0 access/refresh token payloads only (AES-256 encryption handled in WP2 C).
CREATE TABLE oauth_credentials (
    auth_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL UNIQUE REFERENCES users(user_id) ON DELETE CASCADE,
    encrypted_access_token TEXT NOT NULL CHECK (BTRIM(encrypted_access_token) <> ''),
    encrypted_refresh_token TEXT NOT NULL CHECK (BTRIM(encrypted_refresh_token) <> ''),
    token_expiry TIMESTAMPTZ NOT NULL,
    scope TEXT NOT NULL CHECK (BTRIM(scope) <> ''),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_oauth_credentials_token_expiry ON oauth_credentials (token_expiry);

-- 3. calendar_blocks
CREATE TABLE calendar_blocks (
    event_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    start_time TIMESTAMPTZ NOT NULL,
    end_time TIMESTAMPTZ NOT NULL,
    slot_type VARCHAR(20) NOT NULL CHECK (slot_type IN ('Allocated', 'Unallocated')),
    buffer_applied BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_calendar_blocks_valid_interval CHECK (end_time > start_time)
);

CREATE INDEX idx_calendar_blocks_user_time ON calendar_blocks (user_id, start_time, end_time);
CREATE INDEX idx_calendar_blocks_user_slot_type ON calendar_blocks (user_id, slot_type);

-- 4. micro_tasks
-- Preserves WP2 schema fields (prompt_text, est_duration_sec) and includes WP1 extension fields
-- (task_type, options JSONB, target_workspace_uri, status, synced_at) mapped by src/utils/task-mapper.js.
CREATE TABLE micro_tasks (
    task_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    target_domain VARCHAR(100) NOT NULL CHECK (BTRIM(target_domain) <> ''),
    skill_tier VARCHAR(50) NOT NULL CHECK (BTRIM(skill_tier) <> ''),
    task_type VARCHAR(50) NOT NULL DEFAULT 'multiple_choice' CHECK (
        task_type IN (
            'multiple_choice',
            'concept_recall',
            'code_reading',
            'output_prediction',
            'fill_in_blank',
            'bug_fix'
        )
    ),
    prompt_text TEXT NOT NULL CHECK (BTRIM(prompt_text) <> ''),
    code_snippet TEXT,
    options JSONB CHECK (options IS NULL OR jsonb_typeof(options) = 'array'),
    expected_answer TEXT NOT NULL CHECK (BTRIM(expected_answer) <> ''),
    est_duration_sec INTEGER NOT NULL CHECK (est_duration_sec BETWEEN 15 AND 60),
    target_workspace_uri TEXT NOT NULL DEFAULT 'vscode://',
    status VARCHAR(20) NOT NULL DEFAULT 'available' CHECK (
        status IN ('available', 'consumed', 'completed', 'dismissed')
    ),
    synced_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_micro_tasks_user_status ON micro_tasks (user_id, status);
CREATE INDEX idx_micro_tasks_user_domain_tier ON micro_tasks (user_id, target_domain, skill_tier);
CREATE INDEX idx_micro_tasks_task_type ON micro_tasks (task_type);

-- 5. interception_events
-- ON DELETE SET NULL on task_id preserves historical telemetry even if an old micro-task is pruned,
-- and also supports hard-blocked events where no micro-task was presented.
CREATE TABLE interception_events (
    event_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    task_id UUID REFERENCES micro_tasks(task_id) ON DELETE SET NULL,
    target_url TEXT NOT NULL CHECK (BTRIM(target_url) <> ''),
    trigger_timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    interaction_status VARCHAR(20) NOT NULL CHECK (
        interaction_status IN (
            'pending',
            'completed',
            'dismissed',
            'skipped',
            'bypassed',
            'hard_blocked'
        )
    ),
    response_latency_ms INTEGER CHECK (response_latency_ms IS NULL OR response_latency_ms >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_interception_events_user_trigger ON interception_events (user_id, trigger_timestamp DESC);
CREATE INDEX idx_interception_events_task_id ON interception_events (task_id);
CREATE INDEX idx_interception_events_status ON interception_events (interaction_status);

-- 6. telemetry_sessions
-- Stores aggregated focus durations (T1, T2, T3) and Workspace Launch Rate flag (wlr_flag).
CREATE TABLE telemetry_sessions (
    session_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    start_timestamp TIMESTAMPTZ NOT NULL,
    end_timestamp TIMESTAMPTZ,
    t1_distraction_min NUMERIC(10, 2) NOT NULL DEFAULT 0 CHECK (t1_distraction_min >= 0),
    t2_educational_min NUMERIC(10, 2) NOT NULL DEFAULT 0 CHECK (t2_educational_min >= 0),
    t3_workspace_min NUMERIC(10, 2) NOT NULL DEFAULT 0 CHECK (t3_workspace_min >= 0),
    wlr_flag BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_telemetry_sessions_valid_interval CHECK (
        end_timestamp IS NULL OR end_timestamp >= start_timestamp
    )
);

CREATE INDEX idx_telemetry_sessions_user_start ON telemetry_sessions (user_id, start_timestamp DESC);
CREATE INDEX idx_telemetry_sessions_user_wlr ON telemetry_sessions (user_id, wlr_flag);
