-- phase: expand
-- The harnesses a person connected to their task bridge (plan new 268, server/domain/bridge-harnesses.js): what each
-- Hermes or OpenClaw instance said it supports when it connected to /mcp/tasks, the MCP version its request actually
-- used, whether the same run can resume (unsupported unless it says so), and whether it runs the owner's schedule.
-- At most one harness per person owns the schedule; the unique index holds that even if two connect at once.
-- Expand-only: one new table.
CREATE TABLE IF NOT EXISTS codes_bridge_harnesses (
    subject text COLLATE "C" NOT NULL,
    instance text COLLATE "C" NOT NULL CHECK (instance ~ '^[A-Za-z0-9._-]{1,64}$'),
    kind text COLLATE "C" NOT NULL CHECK (kind IN ('hermes', 'openclaw', 'other')),
    name text CHECK (name IS NULL OR char_length(name) <= 80),
    version text CHECK (version IS NULL OR char_length(version) <= 40),
    transport text COLLATE "C" NOT NULL,
    protocol_version text COLLATE "C",
    resume text COLLATE "C" NOT NULL CHECK (resume IN ('same_run', 'unsupported')),
    cancel boolean NOT NULL,
    subagents boolean NOT NULL,
    scheduler text COLLATE "C" NOT NULL CHECK (scheduler IN ('codes', 'self')),
    owns_schedule boolean NOT NULL DEFAULT false,
    first_seen_at bigint NOT NULL,
    last_seen_at bigint NOT NULL,
    PRIMARY KEY (subject, instance),
    CHECK (NOT owns_schedule OR scheduler = 'self')
);
CREATE UNIQUE INDEX IF NOT EXISTS codes_bridge_harnesses_schedule ON codes_bridge_harnesses (subject) WHERE owns_schedule;
