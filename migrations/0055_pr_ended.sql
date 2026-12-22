-- phase: expand
-- AW-07: a pull request GitHub merged or closed, kept even when no ticket was bound to it yet. A task's result can be
-- recorded after its PR already ended (Run reports late, or the PR is merged within seconds); the ticket must then not
-- bind an active binding to it (server/domain/pr-bindings.js maybeBind). Written by every closed github.pr.updated;
-- merged replaces closed, never the other way round. Nothing here holds a secret.
CREATE TABLE IF NOT EXISTS pr_ended (
    repo        text COLLATE "C" NOT NULL,                  -- owner/name, lowercased
    pr_number   integer NOT NULL CHECK (pr_number > 0),
    reason      text COLLATE "C" NOT NULL,                  -- merged|closed
    ended_at    bigint NOT NULL,
    PRIMARY KEY (repo, pr_number)
);
