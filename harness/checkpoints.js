'use strict';

/**
 * Per-turn checkpoints in a job's clone: before each model turn (really before each tool batch, which is the closest
 * boundary the stream shows) the working tree is written to a git commit and pinned under
 * `refs/codes/checkpoints/<task>/<run>/<n>`. Nothing is committed to a branch and nothing is pushed: the refs are the
 * run's own history, and the job's clone is thrown away after it.
 *
 *   const cp = createCheckpoints({ cwd, task, run });
 *   cp.capture('start');                    // n = 0, the clone as the agent found it
 *   cp.authored(['src/user.js']);           // paths this turn's tools wrote
 *   cp.capture('turn');                     // n = 1, after the turn
 *   cp.diff(0, 1);                          // { files: [{ path, status, added, removed, authored }], … }
 *   cp.restore(0);                          // put the worktree back to the last good turn (the repair path)
 *
 * The diff marks a path **authored** when a tool call named it in the turn and **imported** otherwise (a patch applied,
 * a dependency install, a formatter or a subagent): the first is the agent's work, the second is something that came
 * from elsewhere, and a review should be told them apart.
 *
 * A checkpoint is built with a temporary index (`GIT_INDEX_FILE`) so it never touches the run's own index:
 * `read-tree HEAD` → `add -A` → `write-tree` → `commit-tree` with the previous checkpoint as parent → `update-ref`.
 * `.gitignore` and `.git/info/exclude` still apply, so build output, node_modules and the owner's `.openvibe/` files
 * stay out.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

/** A cap on a run's refs and on a diff's rows, so a very long turn cannot flood the result. */
const MAX_TURNS = 200;
const MAX_FILES = 100;

/** git in the worktree, no prompt and no credential helper; a failure names the command and the last line. */
function git(cwd, args, env = {}) {
    try {
        return execFileSync('git', args, {
            cwd, encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024,
            env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo', ...env },
            stdio: ['ignore', 'pipe', 'pipe'],
        });
    } catch (error) {
        const said = String(error.stderr || error.message || '').trim().split('\n').slice(-2).join(' ');
        const err = new Error(`checkpoint: git ${args[0]} failed: ${said}`);
        err.code = 'checkpoint.git';
        throw err;
    }
}

/** Whether commit `a` is `b` or one of its ancestors (git merge-base --is-ancestor); false when git cannot say. */
function isAncestor(cwd, a, b) {
    try {
        execFileSync('git', ['merge-base', '--is-ancestor', a, b], {
            cwd, timeout: 30_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo' }, stdio: ['ignore', 'ignore', 'ignore'],
        });
        return true;
    } catch { return false; }
}

/** git with its standard output written into an open file (a bundle written to `-`), so the caller owns the file. */
function gitInto(cwd, args, fd) {
    try {
        execFileSync('git', args, {
            cwd, timeout: 120_000,
            env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo' },
            stdio: ['ignore', fd, 'pipe'],
        });
    } catch (error) {
        const said = String(error.stderr || error.message || '').trim().split('\n').slice(-2).join(' ');
        const err = new Error(`checkpoint: git ${args[0]} failed: ${said}`);
        err.code = 'checkpoint.git';
        throw err;
    }
}

const ownUid = () => (typeof process.getuid === 'function' ? process.getuid() : null);

/**
 * Whether a receipts folder (or a bundle in it) is this user's alone: a real folder or file, not a symlink, owned by
 * this user, with no group or other bits. A receipt is read only from such a store.
 */
function isPrivate(target, kind) {
    let st;
    try { st = fs.lstatSync(target); } catch { return false; }
    if (st.isSymbolicLink() || !(kind === 'dir' ? st.isDirectory() : st.isFile())) return false;
    const uid = ownUid();
    if (uid !== null && st.uid !== uid) return false;
    return (st.mode & 0o077) === 0;
}

/**
 * The receipts folder, owner-only before anything goes into it: created 0700, and an existing one that is this user's
 * own is tightened to 0700. A symlink, a file or another user's folder is refused: no receipt is written there.
 */
function privateStore(store) {
    fs.mkdirSync(store, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(store);
    const refuse = (why) => { throw Object.assign(new Error(`checkpoint: the receipts folder ${why}`), { code: 'checkpoint.receipt' }); };
    if (st.isSymbolicLink() || !st.isDirectory()) refuse('is not a plain folder');
    const uid = ownUid();
    if (uid !== null && st.uid !== uid) refuse('belongs to another user');
    if (st.mode & 0o077) fs.chmodSync(store, 0o700);
    if (!isPrivate(store, 'dir')) refuse('could not be made private');
    return store;
}

/** A ref path component that git accepts and that a person can read back (a task id is already safe). */
function safeName(value) {
    return String(value == null ? '' : value).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'run';
}

/** The file paths a harness event wrote, from its tool calls (Claude Code's names are the shared vocabulary). */
function toolPaths(event) {
    const out = [];
    if (!event || event.type !== 'assistant') return out;
    for (const c of (event.message && event.message.content) || []) {
        if (!c || c.type !== 'tool_use') continue;
        const i = c.input && typeof c.input === 'object' ? c.input : {};
        for (const key of ['file_path', 'path', 'notebook_path']) if (typeof i[key] === 'string' && i[key]) out.push(i[key]);
        // A patch helper names its files in a list; an edit may carry a list of edits for one path.
        if (Array.isArray(i.files)) out.push(...i.files.filter((f) => typeof f === 'string'));
    }
    return out;
}

/**
 * The checkpoints of one run.
 *
 * @param {object} opts
 * @param {string} opts.cwd the clone
 * @param {string} [opts.task] the task id (the ref's first component)
 * @param {string} [opts.run] the run id (the ref's second component)
 * @param {number} [opts.maxTurns] the most refs one run writes
 * @param {number} [opts.maxFiles] the most rows one diff carries
 * @param {() => number} [opts.now]
 * @param {string} [opts.base] the commit the run started from (default: HEAD at the first capture). A job that only
 *   starts checkpoints late, after the agent may have committed, names it so a receipt still sits on the clone's start.
 */
function createCheckpoints({ cwd, task = 'task', run = 'run', maxTurns = MAX_TURNS, maxFiles = MAX_FILES, now = Date.now, base: startBase = null } = {}) {
    const root = `refs/codes/checkpoints/${safeName(task)}/${safeName(run)}`;
    const entries = [];
    const pending = new Set();
    // Every path a tool has named in this run: a diff marks a file authored if the agent touched it, however many
    // turns the write and the event that reports it fall apart by (a CLI prints the call before or after it runs).
    const named = new Set();
    // The commit the first checkpoint sits on: a receipt's bundle carries only what the run added on top of it.
    let base = startBase || null;

    const head = () => git(cwd, ['rev-parse', 'HEAD']).trim();

    /**
     * Capture the worktree now as checkpoint `n`. The parent is the previous checkpoint (or HEAD for the first), so the
     * chain is inspectable with `git log`. The paths tools wrote since the previous capture are this checkpoint's
     * authored set.
     *
     * @param {string} [label] what the capture marks (start, turn, final)
     * @returns {object|null} the entry, or null once the cap is reached
     */
    function capture(label = 'turn') {
        if (entries.length >= maxTurns) return null;
        const n = entries.length;
        const index = path.join(os.tmpdir(), `codes-index-${process.pid}-${Date.now()}-${n}`);
        const env = { GIT_INDEX_FILE: index };
        try {
            git(cwd, ['read-tree', 'HEAD'], env);
            git(cwd, ['add', '-A'], env);
            const tree = git(cwd, ['write-tree'], env).trim();
            const tip = head();
            if (!entries.length && !base) base = tip;
            const parent = entries.length ? entries[entries.length - 1].sha : base;
            // W1-R01: the commits the agent made on top of the run's start are part of its work. The checkpoint takes
            // the agent's HEAD as a second parent (unless the chain already holds it), so a receipt's bundle carries
            // that history too, and restoring it puts the branch back on the agent's last commit.
            const own = tip !== base && !isAncestor(cwd, tip, parent);
            const sha = git(cwd, [
                '-c', 'user.name=OpenVibe.Codes', '-c', 'user.email=codes@openvibe.codes',
                'commit-tree', tree, '-p', parent, ...(own ? ['-p', tip] : []), '-m', `codes checkpoint ${n} ${label}`,
            ]).trim();
            const ref = `${root}/${n}`;
            git(cwd, ['update-ref', ref, sha]);
            const entry = { n, ref, sha, tree, head: tip, label, at: new Date(now()).toISOString(), authored: [...pending] };
            pending.clear();
            entries.push(entry);
            return entry;
        } finally {
            try { fs.rmSync(index, { force: true }); } catch { /* the temp index is best effort */ }
        }
    }

    /** The paths the current turn's tools wrote: a per-turn snapshot, and the run's cumulative authored set. */
    function authored(paths) {
        for (const p of paths || []) if (p) { pending.add(String(p)); named.add(String(p)); }
    }

    /** Resolve a checkpoint by number, ref or sha. */
    function entryOf(which) {
        if (which && typeof which === 'object') return which;
        return entries.find((e) => e.n === Number(which) || e.ref === which || e.sha === which) || null;
    }

    /**
     * The diff one turn made, with its paths split by provenance.
     *
     * @param {number|string|object} from checkpoint n / ref / sha
     * @param {number|string|object} to checkpoint n / ref / sha
     * @returns {{from: number|null, to: number|null, files: object[], files_total: number, authored: number, imported: number}}
     */
    function diff(from, to) {
        const a = entryOf(from);
        const b = entryOf(to);
        const empty = { from: a ? a.n : null, to: b ? b.n : null, files: [], files_total: 0, authored: 0, imported: 0 };
        if (!a || !b) return empty;
        const status = git(cwd, ['diff', '--name-status', '--find-renames', a.sha, b.sha]).trim();
        if (!status) return empty;
        const stats = new Map();
        for (const row of git(cwd, ['diff', '--numstat', a.sha, b.sha]).trim().split('\n').filter(Boolean)) {
            const [added, removed, p] = row.split('\t');
            if (p == null) continue;
            // A rename's numstat path is `old => new` (or `{old => new}` for a shared prefix): keep the newest path.
            const file = p.includes(' => ') ? p.replace(/^.* => /, '').replace(/[{}]/g, '').trim() : p;
            stats.set(file, { added: Number(added) || 0, removed: Number(removed) || 0 });
        }
        const authoredSet = named;
        const files = [];
        for (const line of status.split('\n')) {
            const parts = line.split('\t');
            const code = String(parts[0] || '').charAt(0);
            const file = code === 'R' || code === 'C' ? parts[2] : parts[1];
            if (!file) continue;
            const nums = stats.get(file) || { added: 0, removed: 0 };
            files.push({ path: file, status: code, added: nums.added, removed: nums.removed, authored: authoredSet.has(file) || (code === 'R' && authoredSet.has(parts[1])) });
        }
        const authored = files.filter((f) => f.authored).length;
        return { from: a.n, to: b.n, files: files.slice(0, maxFiles), files_total: files.length, authored, imported: files.length - authored };
    }

    /**
     * Put the worktree back to a checkpoint: index and tracked files from its tree, then the untracked files a broken
     * turn left are cleaned (ignored files, including `.openvibe/`, stay).
     *
     * @param {number|string|object} which checkpoint n / ref / sha
     * @returns {{n: number, ref: string, sha: string}|null}
     */
    function restore(which) {
        const entry = entryOf(which);
        if (!entry) return null;
        git(cwd, ['read-tree', '--reset', '-u', entry.sha]);
        try { git(cwd, ['clean', '-fdq']); } catch { /* a clean failure leaves the restored tree as is */ }
        return { n: entry.n, ref: entry.ref, sha: entry.sha };
    }

    /** The refs written, oldest first, without the paths (a result carries the diffs separately). */
    function list() {
        return entries.map((e) => ({ n: e.n, ref: e.ref, sha: e.sha, label: e.label, at: e.at }));
    }

    /** The last checkpoint (the last good state before the current turn). */
    function last() {
        return entries[entries.length - 1] || null;
    }

    /** Every turn's diff from the previous checkpoint, one row per ref after the first. */
    function turns() {
        const out = [];
        for (let i = 1; i < entries.length; i++) {
            const d = diff(entries[i - 1], entries[i]);
            out.push({ n: entries[i].n, ref: entries[i].ref, sha: entries[i].sha, label: entries[i].label, at: entries[i].at, ...d });
        }
        return out;
    }

    /**
     * A recovery receipt (W1-R01): the latest checkpoint as a git bundle in a private store (0700 folder, 0600 file),
     * read back and verified before anyone may throw the clone away. The bundle holds the run's whole tree on top of
     * `base`, so tracked, untracked and binary work all come back byte for byte; ignored and excluded files (.env,
     * node_modules, the owner's .openvibe/) stay out as they do in every checkpoint. A failure throws: no receipt.
     *
     * @param {string} store the receipts folder
     * @returns {object} the receipt (names and hashes, never a path)
     */
    function saveReceipt(store) {
        const entry = last();
        if (!store || !entry) throw Object.assign(new Error('checkpoint: no receipt store or no checkpoint'), { code: 'checkpoint.receipt' });
        privateStore(store);
        const file = `${safeName(task)}.${safeName(run)}.${entry.n}.bundle`;
        const full = path.join(store, file);
        const part = `${full}.part`;
        try {
            // The file is made here, 0600 and new (never an existing file or a link), before a byte goes into it; git
            // writes the bundle to it as its standard output, so the work is never readable by others, not even
            // mid-write.
            fs.rmSync(part, { force: true });
            const fd = fs.openSync(part, 'wx', 0o600);
            try {
                fs.fchmodSync(fd, 0o600);
                gitInto(cwd, ['bundle', 'create', '-q', '-', entry.ref, `^${base}`], fd);
            } finally {
                fs.closeSync(fd);
            }
            git(cwd, ['bundle', 'verify', '-q', part]);
            fs.renameSync(part, full);
        } finally {
            fs.rmSync(part, { force: true });
        }
        const bytes = fs.readFileSync(full);
        // `head`: the agent's own last commit, when it made any on top of `base` (they are in the bundle, as the
        // checkpoint's second parent); the restore puts the branch back on it.
        const own = entry.head && entry.head !== base && isAncestor(cwd, base, entry.head) && isAncestor(cwd, entry.head, entry.sha) ? { head: entry.head } : {};
        const receipt = { version: 1, task: String(task), run: String(run), n: entry.n, ref: entry.ref, sha: entry.sha, tree: entry.tree, base, ...own, file, bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
        const checked = verifyReceipt(store, receipt);
        if (!checked.ok) throw Object.assign(new Error(`checkpoint: the receipt did not verify: ${checked.reason}`), { code: 'checkpoint.receipt' });
        return receipt;
    }

    return { root, capture, authored, diff, restore, list, last, turns, entries, safeName, saveReceipt };
}

const HEX = /^[0-9a-f]{40,64}$/;

/**
 * Whether a receipt's ref and bundle file are the ones its task's own run wrote. Both names are derived from the task,
 * so a receipt relabelled to another task names a file and a ref that are not the bundle's (the sha256 binds the file,
 * and the restore reads the bundle's own heads), and it is refused rather than restored into the other task.
 */
function ownedBy(receipt, task) {
    const r = receipt || {};
    if (!task || r.task !== task || !Number.isInteger(r.n) || r.n < 0 || typeof r.run !== 'string' || !r.run) return false;
    const name = safeName(task);
    return r.ref === `refs/codes/checkpoints/${name}/${safeName(r.run)}/${r.n}` && r.file === `${name}.${safeName(r.run)}.${r.n}.bundle`;
}

/** Whether a receipt's bundle is still the one it names: the file in the store, its size and its sha256. */
function verifyReceipt(store, receipt) {
    const r = receipt && typeof receipt === 'object' ? receipt : {};
    if (r.version !== 1 || !HEX.test(String(r.sha)) || !HEX.test(String(r.tree)) || !HEX.test(String(r.base)) || (r.head !== undefined && !HEX.test(String(r.head)))
        || !/^[A-Za-z0-9._-]{1,300}\.bundle$/.test(String(r.file)) || !String(r.ref).startsWith('refs/codes/checkpoints/')) return { ok: false, reason: 'malformed' };
    if (!store) return { ok: false, reason: 'no store' };
    // Only an owner-only store and file are trusted: anything another user could have written is not restored.
    if (!isPrivate(store, 'dir')) return { ok: false, reason: 'not private' };
    let there = true;
    try { fs.lstatSync(path.join(store, r.file)); } catch { there = false; }
    if (there && !isPrivate(path.join(store, r.file), 'file')) return { ok: false, reason: 'not private' };
    let bytes;
    try { bytes = fs.readFileSync(path.join(store, r.file)); } catch { return { ok: false, reason: 'missing' }; }
    if (bytes.length !== r.bytes || crypto.createHash('sha256').update(bytes).digest('hex') !== r.sha256) return { ok: false, reason: 'stale' };
    return { ok: true };
}

/**
 * What the next worker on the same task does: `reuse` the clone that is still there (a routine hand-off keeps the work
 * in place), `restore` a verified receipt into a fresh clone, or `wait` because nothing proves the work recoverable.
 */
function handoffPlan({ workspace = null, store = null, receipt = null, task = null } = {}) {
    if (workspace && fs.existsSync(path.join(workspace, '.git'))) return { action: 'reuse' };
    if (!receipt) return { action: 'wait', reason: 'no receipt' };
    // A receipt is only ever restored into the task that wrote it: without a task there is nothing to check it against.
    if (!task) return { action: 'wait', reason: 'no task' };
    if (!ownedBy(receipt, task)) return { action: 'wait', reason: 'another task' };
    const checked = verifyReceipt(store, receipt);
    return checked.ok ? { action: 'restore' } : { action: 'wait', reason: checked.reason };
}

/**
 * Put a receipt's work into a fresh clone of the same task. It never overwrites: a clone with changes of its own, on
 * another commit than the receipt's base, or a bundle that is stale or does not match its receipt leaves the workspace
 * as it was and answers `pending`.
 */
function restoreReceipt({ cwd, store, receipt, task }) {
    const plan = handoffPlan({ store, receipt, task });
    if (plan.action !== 'restore') return { state: 'pending', reason: plan.reason };
    try {
        if (git(cwd, ['status', '--porcelain', '--untracked-files=all']).trim()) return { state: 'pending', reason: 'the workspace has changes of its own' };
        if (git(cwd, ['rev-parse', 'HEAD']).trim() !== receipt.base) return { state: 'pending', reason: 'the workspace is on another commit' };
        const bundle = path.join(store, receipt.file);
        git(cwd, ['bundle', 'verify', '-q', bundle]);
        // The bundle carries exactly the task's own checkpoint ref, at the receipt's commit: nothing else comes in.
        const heads = git(cwd, ['bundle', 'list-heads', bundle]).trim().split('\n').filter(Boolean);
        if (heads.length !== 1 || heads[0] !== `${receipt.sha} ${receipt.ref}`) return { state: 'pending', reason: 'the bundle does not match its receipt' };
        git(cwd, ['fetch', '-q', '--no-tags', bundle, `+${receipt.ref}:${receipt.ref}`]);
        if (git(cwd, ['rev-parse', receipt.ref]).trim() !== receipt.sha || git(cwd, ['rev-parse', `${receipt.sha}^{tree}`]).trim() !== receipt.tree) {
            return { state: 'pending', reason: 'the bundle does not match its receipt' };
        }
        // The agent's own commits come back as commits: its last one must sit on the receipt's base and be in the
        // bundle (an ancestor of the checkpoint), or nothing is restored.
        if (receipt.head !== undefined && !(isAncestor(cwd, receipt.base, receipt.head) && isAncestor(cwd, receipt.head, receipt.sha))) {
            return { state: 'pending', reason: 'the bundle does not match its receipt' };
        }
        git(cwd, ['read-tree', '--reset', '-u', receipt.sha]);
        // The branch moves to the agent's last commit (the index and the files stay the checkpoint's), and the index
        // then matches that commit: what the agent had not committed is uncommitted again.
        if (receipt.head !== undefined) git(cwd, ['reset', '-q', '--soft', receipt.head]);
        git(cwd, ['reset', '-q']);
        return { state: 'restored', n: receipt.n, sha: receipt.sha };
    } catch {
        return { state: 'pending', reason: 'the bundle could not be applied' };
    }
}

module.exports = { createCheckpoints, toolPaths, safeName, verifyReceipt, handoffPlan, restoreReceipt, privateStore, MAX_TURNS, MAX_FILES };
