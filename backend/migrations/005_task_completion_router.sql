-- WP3 Batch 1: Task Completion Router enhancements
-- Adds attempt_count tracking on micro_tasks and Week 1-4 post-task action /
-- written justification attribution on interception_events.

ALTER TABLE micro_tasks
    ADD COLUMN IF NOT EXISTS attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0);

ALTER TABLE interception_events
    ADD COLUMN IF NOT EXISTS shaping_week SMALLINT CHECK (shaping_week IS NULL OR shaping_week BETWEEN 1 AND 4),
    ADD COLUMN IF NOT EXISTS post_task_action VARCHAR(40),
    ADD COLUMN IF NOT EXISTS justification_text TEXT;
