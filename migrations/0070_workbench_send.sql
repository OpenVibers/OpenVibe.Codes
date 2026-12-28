-- phase: expand
-- The Workbench's way out to our agents (server/domain/workbench-send.js): who asked for a note to be sent and who let it
-- go, which words of it were let go (a revision), which helper holds it now, and the job and pull request it became.
-- Expand-only: new columns with a default or empty, one new table.
ALTER TABLE workbench_notes ADD COLUMN IF NOT EXISTS asked_by      text COLLATE "C";
ALTER TABLE workbench_notes ADD COLUMN IF NOT EXISTS asked_at      bigint;
ALTER TABLE workbench_notes ADD COLUMN IF NOT EXISTS approved_by   text COLLATE "C";
ALTER TABLE workbench_notes ADD COLUMN IF NOT EXISTS approved_rev  integer;
ALTER TABLE workbench_notes ADD COLUMN IF NOT EXISTS approved_at   bigint;   -- what was said later was not read by whoever let it go
ALTER TABLE workbench_notes ADD COLUMN IF NOT EXISTS runs          integer NOT NULL DEFAULT 0;
ALTER TABLE workbench_notes ADD COLUMN IF NOT EXISTS claim         text COLLATE "C";
ALTER TABLE workbench_notes ADD COLUMN IF NOT EXISTS claim_until   bigint;
ALTER TABLE workbench_notes ADD COLUMN IF NOT EXISTS claim_pictures jsonb;  -- the files that went with that claim: { picture id: Media id }
ALTER TABLE workbench_notes ADD COLUMN IF NOT EXISTS job           text COLLATE "C";
ALTER TABLE workbench_notes ADD COLUMN IF NOT EXISTS pull_request  text COLLATE "C";
ALTER TABLE workbench_notes ADD COLUMN IF NOT EXISTS answered_at   bigint;   -- the last answer of the agents: comments after it are the reply
CREATE INDEX IF NOT EXISTS workbench_notes_to_send ON workbench_notes (asked_at) WHERE status IN ('sent', 'working');

-- Who on our staff sends without waiting for the owner. Only the owner writes here; nobody is in it to begin with.
CREATE TABLE IF NOT EXISTS workbench_direct (
    subject text COLLATE "C" PRIMARY KEY,
    set_by  text COLLATE "C" NOT NULL,
    set_at  bigint NOT NULL
);
