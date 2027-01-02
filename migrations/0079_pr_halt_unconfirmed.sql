-- phase: expand
-- A follow-up whose binding ended (a person's stop, a merge, a close) is cancelled at Run; when Run does not confirm
-- that cancel, halt_unconfirmed_at keeps that the PR still has a worker to stop (server/domain/pr-bindings.js
-- haltEnded), so the settlement sweep cancels it again even when no GitHub delivery is left to retry. The sweep only
-- cancels; it never sends a wake. Cleared once every such follow-up is stopped. Expand-only: one nullable column;
-- rows written before it keep NULL. Nothing here holds a secret.
ALTER TABLE pr_lifecycle ADD COLUMN IF NOT EXISTS halt_unconfirmed_at bigint;
CREATE INDEX IF NOT EXISTS pr_lifecycle_halt_unconfirmed_idx ON pr_lifecycle (halt_unconfirmed_at) WHERE halt_unconfirmed_at IS NOT NULL;
