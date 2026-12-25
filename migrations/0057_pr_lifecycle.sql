-- phase: expand
-- AW-07: one lifecycle row per pull request, so a terminal state wins and a PR keeps one binding whatever order or
-- concurrency its updates arrive in (server/domain/pr-bindings.js). Every bind, merge, close, stop, re-open and wake
-- claim of a PR first locks this row (INSERT … ON CONFLICT DO UPDATE), even before the PR has any binding.
--   ended_reason: GitHub merged or closed the PR, kept even when no ticket was bound to it yet (a task's result can be
--                 recorded after its PR ended); merged replaces closed, never the other way round. Once set, the PR
--                 binds nothing and its bindings end with this reason.
--   binding_id:   the PR's one binding; a result recorded again, late or concurrently returns it instead of adding one.
-- Nothing here holds a secret.
CREATE TABLE IF NOT EXISTS pr_lifecycle (
    repo          text COLLATE "C" NOT NULL,                  -- owner/name, lowercased
    pr_number     integer NOT NULL CHECK (pr_number > 0),
    binding_id    text COLLATE "C",                            -- prb_… the PR's one binding
    ended_reason  text COLLATE "C" CHECK (ended_reason IN ('merged', 'closed')),
    ended_at      bigint,
    PRIMARY KEY (repo, pr_number)
);

-- The PRs bound before this table: the newest binding is the PR's one (as maybeBind already answered), and a merge or
-- close their bindings recorded is kept (merged first).
INSERT INTO pr_lifecycle (repo, pr_number, binding_id, ended_reason, ended_at)
SELECT b.repo, b.pr_number,
       (SELECT n.id FROM pr_bindings n WHERE n.repo = b.repo AND n.pr_number = b.pr_number ORDER BY n.created_at DESC, n.id DESC LIMIT 1),
       CASE WHEN bool_or(b.ended_reason = 'merged') THEN 'merged' WHEN bool_or(b.ended_reason = 'closed') THEN 'closed' END,
       CASE WHEN bool_or(b.ended_reason IN ('merged', 'closed')) THEN max(b.updated_at) END
FROM pr_bindings b
GROUP BY b.repo, b.pr_number
ON CONFLICT (repo, pr_number) DO NOTHING;
