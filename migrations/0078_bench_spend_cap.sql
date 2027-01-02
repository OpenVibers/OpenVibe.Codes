-- phase: expand
-- A benchmark matrix may carry a spending cap (plan 280): Bench sends max_usd with the start, each cell keeps it in
-- actor_ref.bench.max_usd, and once what the matrix's tasks report spending reaches it, its cells not yet started are
-- cancelled (server/domain/bench-queue.js capSpent). capped_at marks a cell cancelled by the cap, not by the person, so
-- the answer can say so and a resent start answers that matrix instead of admitting a new one. Expand-only: one
-- nullable column; rows written before it (and every matrix without a cap) keep NULL and are never capped.
ALTER TABLE codes_bench_waiting ADD COLUMN IF NOT EXISTS capped_at bigint;
