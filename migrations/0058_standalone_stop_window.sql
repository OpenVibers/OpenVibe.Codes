-- phase: expand
-- Bound an unconfirmed standalone Stop across Codes restarts; an accepted Stop keeps its exact job id separately.
ALTER TABLE run_tasks ADD COLUMN IF NOT EXISTS stop_reply_deadline_ms bigint;
