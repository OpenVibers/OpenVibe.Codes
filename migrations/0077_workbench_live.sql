-- phase: expand
-- The Workbench's switches that only the owner sets (server/domain/workbench-live.js). 'live': who may link a tab to an
-- agent: 'off' (no row: off), 'owner', 'staff'. The links themselves live in the process only. Expand-only: a new table.
CREATE TABLE IF NOT EXISTS workbench_settings (
    name   text COLLATE "C" PRIMARY KEY,
    value  text COLLATE "C" NOT NULL,
    set_by text COLLATE "C" NOT NULL,
    set_at bigint NOT NULL
);
