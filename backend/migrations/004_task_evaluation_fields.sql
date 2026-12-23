-- Migration 004: Additive schema updates for flexible micro-task answer evaluation.
-- Preserves all existing tasks and completion history; new columns default to NULL.

ALTER TABLE micro_tasks
    ADD COLUMN IF NOT EXISTS accepted_answers JSONB CHECK (
        accepted_answers IS NULL OR jsonb_typeof(accepted_answers) = 'array'
    ),
    ADD COLUMN IF NOT EXISTS evaluation_criteria TEXT;
