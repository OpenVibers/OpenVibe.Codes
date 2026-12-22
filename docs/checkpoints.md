# Per-turn checkpoints

A coding job clones the repository into a scratch directory and an agent works there. `harness/checkpoints.js` pins
that worktree to a git commit before each tool batch and keeps it under a ref:

```
refs/codes/checkpoints/<task>/<run>/<n>
```

The refs are the run's own history. They are never pushed and never become a branch, and the clone (and so the refs)
is removed when the job ends. What survives is the job result: the refs, each turn's diff, and the final turn diff
against the clone as the agent found it.

## How a checkpoint is written

A checkpoint uses a temporary index (`GIT_INDEX_FILE`) so it never touches the run's own index:

```
read-tree HEAD  →  add -A  →  write-tree  →  commit-tree -p <previous checkpoint>  →  update-ref
```

`.gitignore` and `.git/info/exclude` still apply, so `node_modules`, build output and the owner's `.openvibe/` files
stay out. `n = 0` is the clone as the agent found it; the job takes one more at the end (`final`) for the last turn.

## The turn diff

`checkpoints.turns[]` has one row per checkpoint after the start:

```json
{
  "n": 2, "ref": "refs/codes/checkpoints/tsk_…/run_…/2", "label": "turn 1",
  "from": 1, "to": 2, "files_total": 3, "authored": 2, "imported": 1, "truncated": false,
  "files": [
    { "path": "src/user.js", "status": "M", "added": 4, "removed": 3, "authored": true },
    { "path": "package-lock.json", "status": "M", "added": 120, "removed": 2, "authored": false }
  ]
}
```

A file is **authored** when a tool call named it during the run (Claude Code's tool vocabulary, whatever harness ran)
and **imported** otherwise: a patch applied from an earlier conversation, a dependency install, a formatter, a
subagent's work. `status` is git's letter (`A`, `M`, `D`, `R`); `checkpoints.turn_diff` is the whole run against
`n = 0`. A result carries at most 20 turns and 20 files a turn (`files_total` says how many there really were).

## Restoring

`createCheckpoints(...).restore(n)` puts the worktree back to a checkpoint: `read-tree --reset -u` of its tree, then
`git clean -fdq` for the untracked files a broken turn left (ignored files stay). The last checkpoint is the last good
state before the current turn. This is the operation a **failed repair** uses: the repair loop (After-Loops AL2, the
same builder resumed with findings) restores the last good turn before it retries, rather than asking the model to
re-read and re-edit from a broken tree. Routine hand-offs do **not** restore: when an agent runs out of its plan
mid-work, the next agent keeps that work (the hand-off note tells it what was done).

The module is tested in `test/checkpoints.test.js`; a job's integration (refs written, the agent's own file marked
authored, the failed run still carrying its diffs) runs in the same file against a real local clone.

## Recovery receipts (off by default)

The clone and its refs go when a job ends, so an unfinished job's work would otherwise survive only as the bounded
`patch` text, which cuts long diffs and cannot carry binary bytes. With `OPENVIBE_CODES_RECOVERY_DIR` set on the
machine, a code job that ends without `ok` takes one more checkpoint (`handoff`) and writes it as a git bundle into that
folder, on top of the commit the run started from. The folder is owner-only before anything goes into it: it is made
0700, an existing one of this user's is tightened to 0700, and a symlink, a file or another user's folder is refused.
The bundle file is created by the job itself, new and 0600, before git writes a byte into it (git writes the bundle to
its standard output), so it is never readable by others, not even mid-write. A receipt is only read back from such a
store and file (otherwise `not private`). The bundle is read back and its sha256
checked before the clone is removed; the result's `recovery` is `{ state: 'saved', receipt }` with names and hashes,
never a path. If no receipt can be written or verified, `recovery` is `{ state: 'pending', held }` and the clone (only it)
stays on the machine instead of being removed, held in the job's temporary folder (0700) under the name `held`
(`codes-held-<task>-<run>`, a name, never a path). Checkpoints that failed earlier in the run are tried once more at that
point (on the commit the agent started from), so a checkpoint failure never removes the only copy of the work. A job
that names no task (`task_id`) saves no receipt, since none could be resumed: its recovery is `pending` and the clone
stays. Nothing is pushed or sent anywhere; the folder's retention is the machine owner's.

The next attempt of a task whose work is held is told which clone (`recovery: { state: 'held', clone }`) and works in
it (taken over whole, if it is on that machine and of the task's repository), or waits without running an agent and
carries the same name on. The site never starts a fresh attempt while the work is held: a result that is `saved` or
`pending` without a receipt it can pass on always sends this. With recovery off, or after an attempt that finished,
nothing changes: the follow-up carries the bounded diff as before. A taken-over clone that fails again is saved as a
receipt on the commit its first attempt started from, or held again.

The next attempt of the same task passes the receipt back as the job's `recovery`: the site does this for every
follow-up, the engine's own and the owner's (`server/domain/run-tasks.js`), with the task's `task_id`, and sends the
receipt instead of the bounded diff. An attempt that could not restore it carries the same receipt on in its own result
(`recovery: { state: 'pending', reason, receipt }`), so the work is never replaced by an empty clone's receipt. `handoffPlan()` says what it does:
`reuse` the clone if it is still there (a routine hand-off), `restore` a receipt that verifies, or `wait`.
`restoreReceipt()` puts the work into the fresh clone only when the receipt's ref and bundle file are the ones its own
task writes (a receipt relabelled to another task is refused), the clone is clean, on the receipt's base commit, and
the bundle matches its receipt and holds exactly that ref; otherwise the job stops with `recovered: { state: 'pending', reason }` and overwrites
nothing. A failed-turn repair still uses `restore(n)` in the same clone; that is a separate path.
