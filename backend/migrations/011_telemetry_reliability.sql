-- Migration 011: Telemetry reliability & idempotency keys (CRIT-02)
-- Strictly additive: preserves all existing participant telemetry rows (legacy rows remain NULL).

ALTER TABLE telemetry_sessions
    ADD COLUMN IF NOT EXISTS client_session_id VARCHAR(120);

CREATE UNIQUE INDEX IF NOT EXISTS idx_telemetry_sessions_user_client_session
    ON telemetry_sessions (user_id, client_session_id)
    WHERE client_session_id IS NOT NULL;

ALTER TABLE interception_events
    ADD COLUMN IF NOT EXISTS client_event_id VARCHAR(120);

CREATE UNIQUE INDEX IF NOT EXISTS idx_interception_events_user_client_event
    ON interception_events (user_id, client_event_id)
    WHERE client_event_id IS NOT NULL;
