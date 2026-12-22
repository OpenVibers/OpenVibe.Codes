-- phase: expand
-- Keep the ticket's real task id during a wake. This reservation is durable across the Run call and
-- carries its eventual local task/idempotency id; only the first confirmed acceptance spends a fix.
ALTER TABLE pr_bindings ADD COLUMN wake_claim jsonb, ADD COLUMN last_control_at bigint;
CREATE UNIQUE INDEX pr_bindings_wake_task ON pr_bindings ((wake_claim->>'id')) WHERE wake_claim IS NOT NULL;
