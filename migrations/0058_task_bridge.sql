-- phase: expand
-- The task bridge (plan new 268, OpenVibe_Agent_Systems_Plan_2026-12-13.md "An MCP task bridge the dot pulls from"):
-- durable tasks a person queues for their own worker harness, which claims at most 6 at a time on a lease, reads a
-- body only while its claim is live, renews the lease with progress, and submits a result bound to the exact revision
-- it claimed: completed, unverified or blocked, with run evidence. Only the sha256 of a claim is kept, never the claim.
-- Expand-only: two new tables.
CREATE TABLE IF NOT EXISTS codes_bridge_tasks (
    id text COLLATE "C" PRIMARY KEY,
    subject text COLLATE "C" NOT NULL,
    kind text COLLATE "C" NOT NULL CHECK (kind ~ '^[a-z][a-z0-9-]{0,31}$'),
    role text NOT NULL CHECK (char_length(role) BETWEEN 1 AND 80),
    instruction text NOT NULL CHECK (char_length(instruction) BETWEEN 1 AND 8000),
    allowed_paths jsonb NOT NULL DEFAULT '[]'::jsonb,
    idempotency_key text COLLATE "C" CHECK (idempotency_key IS NULL OR char_length(idempotency_key) BETWEEN 1 AND 100),
    state text COLLATE "C" NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'claimed', 'completed', 'unverified', 'blocked')),
    revision integer NOT NULL DEFAULT 0,
    claim_hash text COLLATE "C",
    lease_expires_at bigint,
    progress text CHECK (progress IS NULL OR char_length(progress) <= 400),
    result jsonb,
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS codes_bridge_tasks_idem ON codes_bridge_tasks (subject, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS codes_bridge_tasks_subject ON codes_bridge_tasks (subject, state, created_at);

-- One row per worker request: a retry with the same request_id answers what the first one did.
CREATE TABLE IF NOT EXISTS codes_bridge_requests (
    subject text COLLATE "C" NOT NULL,
    request_id text COLLATE "C" NOT NULL CHECK (char_length(request_id) BETWEEN 1 AND 100),
    op text COLLATE "C" NOT NULL,
    response jsonb NOT NULL,
    created_at bigint NOT NULL,
    PRIMARY KEY (subject, request_id)
);
