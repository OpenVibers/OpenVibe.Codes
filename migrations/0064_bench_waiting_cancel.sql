-- phase: expand
-- A benchmark session can be cancelled as a whole (plan 276): its live tasks stop and its cells still waiting for a
-- slot never start (server/domain/bench-queue.js cancelSession). A cancelled cell keeps its row, without its prompt,
-- so a retried request with the same Idempotency-Key still answers that matrix and admits nothing again; the sweep
-- deletes it after a day like a started cell. Expand-only: one nullable column.
ALTER TABLE codes_bench_waiting ADD COLUMN IF NOT EXISTS cancelled_at bigint;
