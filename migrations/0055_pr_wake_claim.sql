-- phase: expand
-- Keep the ticket's real task id during a wake. This reservation is durable across the Run call and
-- carries its eventual local task/idempotency id; only the first confirmed acceptance spends a fix.
ALTER TABLE pr_bindings ADD COLUMN wake_claim jsonb, ADD COLUMN last_control_at bigint;
CREATE UNIQUE INDEX pr_bindings_wake_task ON pr_bindings ((wake_claim->>'id')) WHERE wake_claim IS NOT NULL;

-- A delivery may resume a missing reservation, but may not repeat a settled one. No input or credentials.
CREATE TABLE pr_wake_deliveries (
  binding_id text COLLATE "C" NOT NULL REFERENCES pr_bindings(id) ON DELETE CASCADE,
  event_id text COLLATE "C" NOT NULL,
  wake_id text COLLATE "C" NOT NULL,
  settled boolean NOT NULL DEFAULT false,
  PRIMARY KEY (binding_id, event_id)
);
CREATE INDEX pr_wake_deliveries_wake ON pr_wake_deliveries (wake_id);
