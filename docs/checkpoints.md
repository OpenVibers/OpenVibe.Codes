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
folder, on top of the commit the run started from. So does a job that ends `ok` whose work is neither published (its
branch pushed) nor carried whole by its result: a binary file (the patch only says "Binary files … differ"), a patch
cut to fit, or a text file with bytes UTF-8 cannot carry (Latin-1 `café`: git diffs it as text, but the result is JSON
text, so the patch would hold U+FFFD; the result says `patch_lossy: true`). Its bytes are kept, as a receipt or the clone held, until a later turn publishes them or finishes with a
result that can rebuild them; a finished job with a whole text patch, no change, or a pushed branch keeps nothing.

The folder must outlive the job and be its owner's alone, or recovery is off for that job. It is never in the job's
temporary folder (followed through symlinks). In a Link job (`OPENVIBE_JOB_ID`), the Link removes the job's `/tmp`, home
and working folder when it ends and the job's root is read-only, so the folder must lie inside the person's persistent
sandbox (`OPENVIBE_SANDBOX`, 0700 and theirs alone), never be the sandbox itself, and a job with no sandbox has no
recovery. The folder is owner-only before anything goes into it: it is made 0700, an existing one of this user's is
tightened to 0700, and a symlink, a file or another user's folder is refused. When any of this fails the result says so,
`recovery: { state: 'off', reason }`, with a note, and nothing claims the work is kept: the clone goes and the bounded
patch carries the work on, as without recovery. A job that names no task (`task_id`) is `off` too, since nothing could
resume its work. Left unset, nothing changes and nothing is said.

The bundle file is created by the job itself, new and 0600, before git writes a byte into it (git writes the bundle to
its standard output), so it is never readable by others, not even mid-write. A receipt is only read back from such a
store and file (otherwise `not private`). The bundle is read back and its sha256 checked before the clone is removed;
the result's `recovery` is `{ state: 'saved', receipt }` with names and hashes, never a path. Checkpoints that failed
earlier in the run are tried once more at that point (on the commit the agent started from).

If no receipt can be written or verified in a store that works, the clone itself is held in the same store, under
`held/codes-held-<task>-<run>` (0700): copied there (a Link job's `/tmp` is a file system of its own), checked against
the clone (the same commit, the same changes), and only then renamed into place, with the commit the task's work started
from in `refs/codes/held/base`. The result is `{ state: 'pending', reason, held }` (`held` is a name, never a path). If
it cannot be held either, the result is `off`, unless the attempt picked up an earlier attempt's work (a receipt it
restored, a held clone it took over): that work is still where it was found, so the result names it
(`{ state: 'pending', reason, receipt }` or `held`) and the next attempt picks it up. Nothing is pushed or sent anywhere; the folder's retention is the machine
owner's.

The next attempt of a task whose work is held is told which clone (`recovery: { state: 'held', clone }`) and works in a
copy of it, if the clone is in this machine's recovery store and of the task's repository: claimed first (one rename
into the store's `taken/` as `<name>.<id>`, so two attempts can never both take it), and removed only once this
attempt's work is published, carried whole by its result, saved as a receipt or held anew; otherwise it is put back
under its name. While it works, the attempt listens on a Unix socket `taken/<id>.sock`, set up before the claim. The
kernel closes it when the process ends, however it ends, so a claim whose socket refuses or is gone was abandoned (a
Link job killed at its ttl never puts the clone back): the next attempt takes that clone over, still whole, since
attempts work in a copy. A claim whose socket answers belongs to an attempt still at work: the next one waits for it and
takes nothing. A Unix socket works across the Link's per-job PID and network namespaces, where a process id says
nothing, and no clock decides it, so a slow attempt is never taken for a dead one. What the attempt changed is measured
from `refs/codes/held/base`, so the earlier attempts' commits are part of the work: reported in `files` and `patch`,
published with it, and saved with it, even when the attempt adds nothing of its own. Anywhere else (another machine,
recovery off here, another task or repository) the attempt waits without running an agent and carries the same name on.
The site sends `held` only for a result that names a held clone; a result that is `off`, or names neither a receipt nor
a held clone, gives the next attempt, the engine's or the owner's Continue, the bounded diff as before, never a wait for
work nothing can find. After an attempt that finished with nothing kept, its whole diff carries the work on: the owner's
Continue sends it, and so does the engine's own follow-up (a retry after the verifier rejected the goal, a wrap-up, a
restart or a switch); a diff cut to fit or `patch_lossy` is never sent. One that kept its work
(above) gives the owner's next turn the receipt or the held clone, which the job works from rather than the diff that
lacks it.

The next attempt of the same task passes the receipt back as the job's `recovery`: the site does this for every
follow-up, the engine's own and the owner's (`server/domain/run-tasks.js`), with the task's `task_id`. The last whole
diff still goes beside it, on the engine's follow-ups as on the owner's Continue, for a job runner from before W1-R01 on
another of the person's machines, which knows no `recovery`; a job that knows it never applies that diff (it would dirty
the clone the receipt needs clean). An attempt that could not restore it carries the same receipt on in its own result
(`recovery: { state: 'pending', reason, receipt }`), so the work is never replaced by an empty clone's receipt, and the
diff that came beside it as its own `patch` (it changed nothing), so one attempt that waited never leaves the next only
the bare branch. The owner's Continue reads the receipt, the held clone and the diff from the task's row as it locks it,
never from a read made before: an attempt that ended in between left the newest work. `handoffPlan()` says what it does:
`reuse` the clone if it is still there (a routine hand-off), `restore` a receipt that verifies, or `wait`.
`restoreReceipt()` puts the work into the fresh clone only when the receipt's ref and bundle file are the ones its own
task writes (a receipt relabelled to another task is refused), the clone is clean, on the receipt's base commit, and
the bundle matches its receipt and holds exactly that ref; otherwise the job stops with `recovered: { state: 'pending', reason }` and overwrites
nothing. A failed-turn repair still uses `restore(n)` in the same clone; that is a separate path.

A receipt carries the agent's commits too, not only their files. Every checkpoint takes the agent's `HEAD` as a second
parent when the chain does not already hold it, so the bundle includes the commits it made on top of the run's start,
and the receipt names the last one (`head`). The restore checks that commit sits on `base` and is in the bundle, puts the
files back, then moves the branch to `head`: the agent's commits are commits again, and what it had not committed is
uncommitted again. What the attempt changed is still measured from `base`, so those commits are part of its work.
