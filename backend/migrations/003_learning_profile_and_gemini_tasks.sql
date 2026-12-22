-- Migration 003: Additive schema updates for WP2 E (Gemini micro-task generation)
-- and WP2 F (user onboarding & learning goal configuration).
-- Non-destructive: preserves all existing tables and user rows.

-- 1. User onboarding, learning profile, and task-generation status metadata
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS display_name VARCHAR(120),
    ADD COLUMN IF NOT EXISTS target_domain VARCHAR(100),
    ADD COLUMN IF NOT EXISTS skill_level VARCHAR(20) CHECK (
        skill_level IS NULL OR skill_level IN ('beginner', 'intermediate', 'advanced')
    ),
    ADD COLUMN IF NOT EXISTS learning_objective TEXT,
    ADD COLUMN IF NOT EXISTS preferred_task_types JSONB CHECK (
        preferred_task_types IS NULL OR jsonb_typeof(preferred_task_types) = 'array'
    ),
    ADD COLUMN IF NOT EXISTS preferred_task_duration_sec INTEGER CHECK (
        preferred_task_duration_sec IS NULL OR preferred_task_duration_sec BETWEEN 15 AND 60
    ),
    ADD COLUMN IF NOT EXISTS wake_up_time VARCHAR(5) NOT NULL DEFAULT '08:00',
    ADD COLUMN IF NOT EXISTS timezone VARCHAR(64) NOT NULL DEFAULT 'Asia/Kuala_Lumpur',
    ADD COLUMN IF NOT EXISTS onboarding_completed BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS last_task_generation_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS last_task_generation_error TEXT;

-- 2. Additional Gemini micro-task metadata (difficulty, shaping week, explanation, reflection, source)
ALTER TABLE micro_tasks
    ADD COLUMN IF NOT EXISTS learning_objective TEXT,
    ADD COLUMN IF NOT EXISTS difficulty VARCHAR(20) CHECK (
        difficulty IS NULL OR difficulty IN ('easy', 'medium', 'hard')
    ),
    ADD COLUMN IF NOT EXISTS shaping_week SMALLINT CHECK (
        shaping_week IS NULL OR shaping_week BETWEEN 1 AND 4
    ),
    ADD COLUMN IF NOT EXISTS explanation TEXT,
    ADD COLUMN IF NOT EXISTS reflection_prompt TEXT,
    ADD COLUMN IF NOT EXISTS source VARCHAR(20) NOT NULL DEFAULT 'gemini' CHECK (
        source IN ('gemini', 'seed', 'manual')
    );

-- Expand allowed task_type values additively to support programming logic exercises.
ALTER TABLE micro_tasks DROP CONSTRAINT IF EXISTS micro_tasks_task_type_check;
ALTER TABLE micro_tasks
    ADD CONSTRAINT micro_tasks_task_type_check CHECK (
        task_type IN (
            'multiple_choice',
            'concept_recall',
            'code_reading',
            'output_prediction',
            'fill_in_blank',
            'bug_fix',
            'logic_exercise'
        )
    );

CREATE INDEX IF NOT EXISTS idx_micro_tasks_user_created ON micro_tasks (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_micro_tasks_user_week ON micro_tasks (user_id, shaping_week);
