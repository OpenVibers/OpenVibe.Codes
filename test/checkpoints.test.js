'use strict';
/**
 * Per-turn checkpoints (harness/checkpoints.js, harness/job.js): a job's clone is pinned under
 * `refs/codes/checkpoints/<task>/<run>/<n>` before each tool batch, the turn diff splits the files the agent wrote
 * (authored) from the ones that came from elsewhere (imported), and a checkpoint can be restored. The job result
 * carries the refs and the diffs, never a push of them.
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { pathToFileURL } = require('url');
const { createCheckpoints, toolPaths, handoffPlan, restoreReceipt } = require('../harness/checkpoints');
const { createHarness } = require('../harness');
const { runJob } = require('../harness/job');
const { check, done } = require('./helpers/boot');

const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
/** sha256 of every file under a folder outside .git, by relative path. */
const hashes = (root) => {
    const out = {};
    const walk = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            if (e.name === '.git') continue;
            const p = path.join(d, e.name);
            if (e.isDirectory()) walk(p);
            else out[path.relative(root, p)] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
        }
    };
    walk(root);
    return out;
};
const TASK = 'tsk_01J8Z3Q4R5S6T7V8W9X0Y1Z2R1';
const OTHER = 'tsk_01J8Z3Q4R5S6T7V8W9X0Y1Z2R2';
const BINARY = Buffer.from(Array.from({ length: 1024 }, (_, i) => (i * 7) % 256));

(async () => {
    await check('a checkpoint is a git ref; the turn diff splits authored paths from imported ones', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codes-cp-'));
        const repo = path.join(dir, 'repo');
        fs.mkdirSync(repo);
        git(repo, ['init', '-q']);
        fs.writeFileSync(path.join(repo, 'a.js'), 'const a = 1;\n');
        git(repo, ['add', '-A']);
        git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base']);
        try {
            const cp = createCheckpoints({ cwd: repo, task: 'tsk_test', run: 'run_test' });
            const zero = cp.capture('start');
            assert.strictEqual(zero.n, 0);
            assert.strictEqual(zero.ref, 'refs/codes/checkpoints/tsk_test/run_test/0');
            assert.strictEqual(git(repo, ['rev-parse', '--verify', zero.ref]), zero.sha);
            assert.deepStrictEqual(cp.list().map((e) => e.n), [0]);

            fs.writeFileSync(path.join(repo, 'a.js'), 'const a = 2;\n');
            cp.authored(['a.js']);
            const one = cp.capture('turn 1');
            fs.writeFileSync(path.join(repo, 'b.js'), 'imported\n');
            const two = cp.capture('turn 2');

            const first = cp.diff(zero, one);
            assert.deepStrictEqual(first.files, [{ path: 'a.js', status: 'M', added: 1, removed: 1, authored: true }]);
            assert.deepStrictEqual(cp.diff(one, two).files, [{ path: 'b.js', status: 'A', added: 1, removed: 0, authored: false }]);
            assert.deepStrictEqual(cp.turns().map((t) => t.n), [1, 2]);
            assert.strictEqual(cp.turns()[1].authored, 0);
            assert.strictEqual(cp.turns()[1].imported, 1);

            // Restore the last good checkpoint: a.js back, the imported file and an untracked broken one gone.
            fs.writeFileSync(path.join(repo, 'junk.js'), 'broken\n');
            assert.deepStrictEqual(cp.restore(zero), { n: 0, ref: zero.ref, sha: zero.sha });
            assert.strictEqual(fs.readFileSync(path.join(repo, 'a.js'), 'utf8'), 'const a = 1;\n');
            assert.strictEqual(fs.existsSync(path.join(repo, 'b.js')), false);
            assert.strictEqual(fs.existsSync(path.join(repo, 'junk.js')), false);
            assert.strictEqual(cp.restore(99), null);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    await check('toolPaths reads the file a tool call names, never a command', () => {
        assert.deepStrictEqual(toolPaths({ type: 'assistant', message: { content: [
            { type: 'tool_use', input: { file_path: 'src/a.js' } },
            { type: 'tool_use', input: { path: 'src/b.js' } },
            { type: 'tool_use', input: { command: 'ls' } },
            { type: 'tool_use', input: { files: ['src/c.js', 7] } },
        ] } }), ['src/a.js', 'src/b.js', 'src/c.js']);
        assert.deepStrictEqual(toolPaths({ type: 'user', message: { content: [{ type: 'tool_result' }] } }), []);
    });

    await check('a job carries its checkpoint refs and the final turn diff; the agent\'s own file is authored', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codes-cp-job-'));
        const repo = path.join(dir, 'repo');
        const bin = path.join(dir, 'bin');
        const home = path.join(dir, 'home');
        fs.mkdirSync(repo); fs.mkdirSync(bin);
        fs.writeFileSync(path.join(repo, 'a.js'), 'const a = 1;\n');
        git(repo, ['init', '-q']);
        git(repo, ['add', '-A']);
        git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base']);

        // Codex writes a file (it prints the file_change after writing, as the real CLI does), then hits its limit.
        // Claude Code takes over and finishes: the note is the agent's own work, not an import, whichever attempt did it.
        fs.writeFileSync(path.join(bin, 'codex'), `#!${process.execPath}
'use strict';
const fs = require('fs');
const out = (o) => console.log(JSON.stringify(o));
out({ type: 'thread.started', thread_id: 'cx-cp' });
out({ type: 'turn.started' });
fs.mkdirSync('notes', { recursive: true });
fs.writeFileSync('notes/turn.txt', 'written by codex\\n');
out({ type: 'item.completed', item: { id: 'i2', type: 'file_change', changes: [{ path: 'notes/turn.txt', kind: 'add' }], status: 'completed' } });
out({ type: 'error', message: 'You have hit your usage limit.' });
out({ type: 'turn.failed', error: { message: 'You have hit your usage limit.' } });
process.exit(1);
`, { mode: 0o755 });
        fs.writeFileSync(path.join(bin, 'claude'), `#!${process.execPath}
'use strict';
const out = (o) => console.log(JSON.stringify(o));
out({ type: 'system', subtype: 'init', session_id: 'cl-cp', model: 'fake-claude' });
out({ type: 'assistant', message: { content: [{ type: 'text', text: 'finished the note' }] } });
out({ type: 'result', subtype: 'success', is_error: false, result: 'finished the note', session_id: 'cl-cp' });
`, { mode: 0o755 });

        const env = {
            ...process.env, PATH: bin, OPENVIBE_CODES_HOME: home, OPENVIBE_CODES_ALLOW_FILE_REPO: '1',
            DEEPSEEK_API_KEY: '', OPENVIBE_AI_TOKEN: '', OPENVIBE_APP_ID: '', OPENVIBE_APP_SECRET: '',
        };
        const harness = createHarness({ env });
        const lines = [];
        let doc = null;
        try {
            await runJob({
                input: JSON.stringify({ kind: 'code', repo: pathToFileURL(repo).href, prompt: 'Add the note', agent: 'codex', task_id: 'tsk_01J8Z3Q4R5S6T7V8W9X0Y1Z2T1' }),
                harness, env, emit: (line) => lines.push(JSON.parse(line)), writeResult: (d) => { doc = d; },
            });
            assert.ok(doc, 'the job wrote a result');
            // The agent hit its limit, so the job is not ok; the checkpoints of what it did are still there.
            assert.strictEqual(doc.ok, false);
            assert.deepStrictEqual(doc.agents, ['codex']);
            assert.ok(doc.checkpoints, 'the result carries its checkpoints');
            assert.match(doc.checkpoints.root, /^refs\/codes\/checkpoints\/tsk_01J8Z3Q4R5S6T7V8W9X0Y1Z2T1\/run_/);
            assert.ok(doc.checkpoints.count >= 2, `count ${doc.checkpoints.count}`);
            const note = doc.checkpoints.turns.flatMap((t) => t.files).find((f) => f.path === 'notes/turn.txt');
            assert.ok(note, JSON.stringify(doc.checkpoints.turns));
            assert.strictEqual(note.authored, true);
            assert.ok(doc.checkpoints.turn_diff.files.some((f) => f.path === 'notes/turn.txt' && f.authored === true));
            assert.ok(doc.checkpoints.turns.some((t) => t.files_total > 0));
            assert.ok(!lines.some((l) => l.t === 'note' && /Checkpoints are off/.test(l.text)), 'checkpoints did not fail');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    await check('an unfinished run leaves a verified receipt; the next worker reuses, restores or waits (W1-R01)', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codes-rcpt-'));
        const origin = path.join(dir, 'origin');
        fs.mkdirSync(origin);
        git(origin, ['init', '-q']);
        fs.writeFileSync(path.join(origin, 'a.js'), 'const a = 1;\n');
        fs.writeFileSync(path.join(origin, '.gitignore'), '.env\n');
        git(origin, ['add', '-A']);
        git(origin, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base']);
        const clone = (name) => { const p = path.join(dir, name); git(dir, ['clone', '-q', origin, p]); return p; };
        const [a, b] = [clone('a'), clone('b')];
        try {
            fs.writeFileSync(path.join(b, 'b-own.txt'), 'the other worktree\n');
            const other = hashes(b);
            const cp = createCheckpoints({ cwd: a, task: TASK, run: 'run_a' });
            cp.capture('start');
            fs.writeFileSync(path.join(a, 'a.js'), 'const a = 2;\n');
            fs.writeFileSync(path.join(a, 'new.txt'), 'untracked work\n');
            fs.writeFileSync(path.join(a, 'img.bin'), BINARY);
            fs.writeFileSync(path.join(a, '.env'), 'SECRET=never-captured\n');
            cp.capture('turn 1');
            // The outward diff names the binary file but cannot carry its bytes.
            assert.match(git(a, ['diff', cp.entries[0].sha, cp.last().sha]), /Binary files .*img\.bin differ/);

            // No durable storage: no receipt, nothing half-written.
            fs.writeFileSync(path.join(dir, 'flat'), 'x');
            assert.throws(() => cp.saveReceipt(path.join(dir, 'flat', 'store')));
            const store = path.join(dir, 'store');
            const receipt = cp.saveReceipt(store);
            assert.strictEqual(fs.statSync(store).mode & 0o777, 0o700);
            assert.strictEqual(fs.statSync(path.join(store, receipt.file)).mode & 0o777, 0o600);
            assert.deepStrictEqual(fs.readdirSync(store), [receipt.file]);
            assert.ok(!JSON.stringify(receipt).includes(dir), 'a receipt names no path');
            assert.deepStrictEqual(handoffPlan({ workspace: a, store, receipt, task: TASK }), { action: 'reuse' });

            const want = hashes(a);
            delete want['.env'];
            fs.rmSync(a, { recursive: true, force: true }); // the worker and its clone are gone
            assert.deepStrictEqual(handoffPlan({ workspace: a, store, receipt, task: TASK }), { action: 'restore' });
            assert.deepStrictEqual(handoffPlan({ workspace: a, store, receipt, task: 'tsk_other' }), { action: 'wait', reason: 'another task' });
            assert.deepStrictEqual(handoffPlan({ workspace: a, store: null, receipt: null }), { action: 'wait', reason: 'no receipt' });

            const c = clone('c');
            assert.deepStrictEqual(restoreReceipt({ cwd: c, store, receipt, task: TASK }), { state: 'restored', n: 1, sha: receipt.sha });
            assert.deepStrictEqual(hashes(c), want);
            assert.deepStrictEqual(hashes(b), other, 'the unrelated worktree is untouched');

            // The receipt belongs to its task: relabelled to another task (same base, same store) it restores nothing.
            const e = clone('e');
            const relabelled = { ...receipt, task: OTHER };
            assert.deepStrictEqual(handoffPlan({ store, receipt: relabelled, task: OTHER }), { action: 'wait', reason: 'another task' });
            assert.deepStrictEqual(restoreReceipt({ cwd: e, store, receipt: relabelled, task: OTHER }), { state: 'pending', reason: 'another task' });
            // Renamed all the way to the other task's ref and file: no such bundle; and A's bundle under B's name still
            // carries A's ref, so it does not match.
            const renamed = { ...relabelled, ref: receipt.ref.replace(TASK, OTHER), file: receipt.file.replace(TASK, OTHER) };
            assert.deepStrictEqual(restoreReceipt({ cwd: e, store, receipt: renamed, task: OTHER }), { state: 'pending', reason: 'missing' });
            fs.copyFileSync(path.join(store, receipt.file), path.join(store, renamed.file));
            assert.deepStrictEqual(restoreReceipt({ cwd: e, store, receipt: renamed, task: OTHER }), { state: 'pending', reason: 'the bundle does not match its receipt' });
            fs.rmSync(path.join(store, renamed.file));
            // Without a task to check it against, a receipt is not restored either.
            assert.deepStrictEqual(restoreReceipt({ cwd: e, store, receipt }), { state: 'pending', reason: 'no task' });
            assert.strictEqual(git(e, ['status', '--porcelain', '--untracked-files=all']), '', 'nothing came into the other task');

            // A stale receipt, or a workspace with work of its own: pending, and nothing overwritten.
            const d = clone('d');
            assert.deepStrictEqual(restoreReceipt({ cwd: d, store, receipt: { ...receipt, sha256: '0'.repeat(64) }, task: TASK }), { state: 'pending', reason: 'stale' });
            assert.strictEqual(git(d, ['status', '--porcelain']), '');
            fs.writeFileSync(path.join(d, 'a.js'), 'mine\n');
            assert.strictEqual(restoreReceipt({ cwd: d, store, receipt, task: TASK }).state, 'pending');
            assert.strictEqual(fs.readFileSync(path.join(d, 'a.js'), 'utf8'), 'mine\n');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    await check('a job saves its unfinished work as a receipt; the next attempt restores it, or waits (W1-R01)', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codes-rcpt-job-'));
        const repo = path.join(dir, 'repo');
        const bin = path.join(dir, 'bin');
        const tmp = path.join(dir, 'tmp');
        [repo, bin, tmp].forEach((p) => fs.mkdirSync(p));
        fs.writeFileSync(path.join(repo, 'a.js'), 'const a = 1;\n');
        git(repo, ['init', '-q']);
        git(repo, ['add', '-A']);
        git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base']);
        fs.writeFileSync(path.join(bin, 'codex'), `#!${process.execPath}
const fs = require('fs');
const out = (o) => console.log(JSON.stringify(o));
out({ type: 'thread.started', thread_id: 'cx-r' });
fs.writeFileSync('a.js', 'const a = 2;\\n');
fs.writeFileSync('img.bin', Buffer.from(${JSON.stringify([...BINARY])}));
out({ type: 'turn.failed', error: { message: 'You have hit your usage limit.' } });
process.exit(1);
`, { mode: 0o755 });
        fs.writeFileSync(path.join(bin, 'claude'), `#!${process.execPath}
const out = (o) => console.log(JSON.stringify(o));
out({ type: 'system', subtype: 'init', session_id: 'cl-r', model: 'fake-claude' });
out({ type: 'result', subtype: 'success', is_error: false, result: 'carried on', session_id: 'cl-r' });
`, { mode: 0o755 });
        const store = path.join(dir, 'store');
        const env = {
            ...process.env, PATH: `${bin}:${path.dirname(execFileSync('which', ['git'], { encoding: 'utf8' }).trim())}`,
            OPENVIBE_CODES_HOME: path.join(dir, 'home'), OPENVIBE_CODES_ALLOW_FILE_REPO: '1', OPENVIBE_CODES_RECOVERY_DIR: store,
            DEEPSEEK_API_KEY: '', OPENVIBE_AI_TOKEN: '', OPENVIBE_APP_ID: '', OPENVIBE_APP_SECRET: '',
        };
        const job = async (args, e = env) => {
            let doc = null;
            await runJob({ input: JSON.stringify({ kind: 'code', repo: pathToFileURL(repo).href, prompt: 'Work', task_id: TASK, ...args }),
                harness: createHarness({ env: e }), env: e, tmp, emit: () => {}, writeResult: (d) => { doc = d; } });
            return doc;
        };
        try {
            const first = await job({ agent: 'codex' });
            assert.strictEqual(first.ok, false);
            assert.strictEqual(first.recovery.state, 'saved', JSON.stringify(first.recovery));
            assert.deepStrictEqual(fs.readdirSync(tmp), [], 'the scratch clone is gone once the receipt is verified');

            // A job that names no task cannot have its work resumed: recovery is off for it, said, and nothing is
            // written under a fallback name.
            const saved = fs.readdirSync(store).sort();
            const nameless = await job({ agent: 'codex', task_id: undefined });
            assert.deepStrictEqual(nameless.recovery, { state: 'off', reason: 'the job names no task, so its work could not be resumed' });
            assert.deepStrictEqual(fs.readdirSync(store).sort(), saved, 'no receipt under a fallback name');
            assert.deepStrictEqual(fs.readdirSync(tmp), []);

            const second = await job({ agent: 'claude-code', recovery: first.recovery.receipt });
            assert.strictEqual(second.recovered.state, 'restored', JSON.stringify(second.recovered));
            assert.deepStrictEqual(second.files.map((f) => f.path).sort(), ['a.js', 'img.bin']);
            assert.strictEqual(second.ok, true);
            // Finished, but not published and with a binary file its patch cannot carry: the work is saved again, now
            // with this attempt's turn on it, rather than lost with the clone.
            assert.strictEqual(second.recovery && second.recovery.state, 'saved', 'a finished run its result cannot rebuild keeps a receipt');
            assert.notStrictEqual(second.recovery.receipt.file, first.recovery.receipt.file);

            // The owner's Continue also carries the bounded diff beside the receipt, for a job runner from before
            // W1-R01 that knows no `recovery`. This job never applies it: the receipt holds that work already, and the
            // diff would dirty the clone it is restored into.
            const textPatch = 'diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n-const a = 1;\n+const a = 2;\n';
            const beside = await job({ agent: 'claude-code', recovery: first.recovery.receipt, base_patch: textPatch });
            assert.strictEqual(beside.recovered.state, 'restored', JSON.stringify(beside.recovered));
            assert.strictEqual(beside.base_patch, undefined, 'the diff beside a receipt is not applied');
            assert.strictEqual(beside.ok, true);
            assert.deepStrictEqual(beside.files.map((f) => f.path).sort(), ['a.js', 'img.bin']);

            const stale = await job({ agent: 'claude-code', recovery: { ...first.recovery.receipt, bytes: 1 } });
            assert.deepStrictEqual(stale.recovered, { state: 'pending', reason: 'stale' });
            assert.match(stale.error, /waits/);
            // The receipt that was not picked up goes on to the next attempt as it came; no empty one replaces it.
            assert.deepStrictEqual(stale.recovery, { state: 'pending', reason: 'stale', receipt: { ...first.recovery.receipt, bytes: 1 } });

            // No durable storage: recovery is off for the job, said so, and nothing claims the work is kept.
            fs.writeFileSync(path.join(dir, 'flat'), 'x');
            const lost = await job({ agent: 'codex' }, { ...env, OPENVIBE_CODES_RECOVERY_DIR: path.join(dir, 'flat', 'store') });
            assert.deepStrictEqual(lost.recovery, { state: 'off', reason: 'the recovery folder could not be made' });
            assert.deepStrictEqual(fs.readdirSync(tmp), []);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    await check('a job whose checkpoints failed at the start still saves its work, or says it is not kept (W1-R01)', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codes-rcpt-off-'));
        const repo = path.join(dir, 'repo');
        const tmp = path.join(dir, 'tmp');
        [repo, tmp].forEach((p) => fs.mkdirSync(p));
        fs.writeFileSync(path.join(repo, 'a.js'), 'const a = 1;\n');
        git(repo, ['init', '-q']);
        git(repo, ['add', '-A']);
        git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base']);
        const tmpdir = process.env.TMPDIR;
        const putTmpBack = () => { if (tmpdir === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = tmpdir; };
        const notes = [];
        // The agent is asked for (harness.run) just before the start checkpoint; the checkpoint's temporary index then
        // cannot be written, so checkpoints are off. The agent works anyway (a binary file) and fails.
        const broken = { run(opts) {
            process.env.TMPDIR = path.join(dir, 'gone');
            return (async function* () {
                putTmpBack();
                fs.writeFileSync(path.join(opts.cwd, 'img.bin'), BINARY);
                yield { type: 'system', subtype: 'init', agent: 'claude-code', model: 'test-model' };
                yield { type: 'result', is_error: true, result: 'gave up' };
            })();
        } };
        let seen = null;
        const finisher = { run(opts) {
            return (async function* () {
                seen = fs.readFileSync(path.join(opts.cwd, 'img.bin'));
                yield { type: 'system', subtype: 'init', agent: 'claude-code', model: 'test-model' };
                yield { type: 'result', is_error: false, result: 'carried on' };
            })();
        } };
        const env = { ...process.env, OPENVIBE_CODES_ALLOW_FILE_REPO: '1', OPENVIBE_CODES_RECOVERY_DIR: path.join(dir, 'store') };
        const job = async (harness, args = {}, e = env) => {
            let doc = null;
            try {
                await runJob({ input: JSON.stringify({ kind: 'code', repo: pathToFileURL(repo).href, prompt: 'Work', task_id: TASK, ...args }),
                    harness, env: e, tmp, emit: (l) => notes.push(JSON.parse(l)), writeResult: (d) => { doc = d; } });
            } finally { putTmpBack(); }
            return doc;
        };
        try {
            const first = await job(broken);
            assert.strictEqual(first.ok, false);
            assert.ok(notes.some((l) => l.t === 'note' && /Checkpoints are off/.test(l.text)), 'the start checkpoint failed');
            assert.strictEqual(first.recovery && first.recovery.state, 'saved', JSON.stringify(first.recovery));
            assert.deepStrictEqual(fs.readdirSync(tmp), []);
            const second = await job(finisher, { recovery: first.recovery.receipt });
            assert.strictEqual(second.recovered.state, 'restored', JSON.stringify(second.recovered));
            assert.ok(seen && seen.equals(BINARY), 'the binary file came back byte for byte');
            assert.strictEqual(second.ok, true);

            // No durable storage either: recovery is off for the job, and said so.
            fs.writeFileSync(path.join(dir, 'flat'), 'x');
            const lost = await job(broken, {}, { ...env, OPENVIBE_CODES_RECOVERY_DIR: path.join(dir, 'flat', 'store') });
            assert.deepStrictEqual(lost.recovery, { state: 'off', reason: 'the recovery folder could not be made' });
            assert.deepStrictEqual(fs.readdirSync(tmp), []);
        } finally {
            putTmpBack();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    /**
     * A git that refuses to write a bundle while `marker` exists: the recovery store is there, owner-only and durable,
     * but no receipt can be written into it (a full disk, a git that fails), so the clone itself must be held.
     */
    const bundleRefuser = (bin, marker) => fs.writeFileSync(path.join(bin, 'git'), `#!${process.execPath}
const fs = require('fs');
const { spawnSync } = require('child_process');
const args = process.argv.slice(2);
if (args[0] === 'bundle' && args[1] === 'create' && fs.existsSync(${JSON.stringify(marker)})) { console.error('no room'); process.exit(1); }
const r = spawnSync(${JSON.stringify(execFileSync('which', ['git'], { encoding: 'utf8' }).trim())}, args, { stdio: 'inherit' });
process.exit(r.status === null ? 1 : r.status);
`, { mode: 0o755 });

    await check('recovery is on only in a store that outlives the job and is its owner\'s alone; anywhere else it is off (W1-R01)', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codes-rcpt-life-'));
        const repo = path.join(dir, 'repo');
        const bin = path.join(dir, 'bin');
        const tmp = path.join(dir, 'tmp');
        const box = path.join(dir, 'sandbox');
        [repo, bin, tmp, box].forEach((p) => fs.mkdirSync(p));
        fs.writeFileSync(path.join(repo, 'a.js'), 'const a = 1;\n');
        git(repo, ['init', '-q']);
        git(repo, ['add', '-A']);
        git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base']);
        fs.writeFileSync(path.join(bin, 'codex'), `#!${process.execPath}
const fs = require('fs');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'cx-l' }));
fs.writeFileSync('img.bin', Buffer.from(${JSON.stringify([...BINARY])}));
console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'You have hit your usage limit.' } }));
process.exit(1);
`, { mode: 0o755 });
        const env = {
            ...process.env, PATH: `${bin}:${path.dirname(execFileSync('which', ['git'], { encoding: 'utf8' }).trim())}`,
            OPENVIBE_CODES_HOME: path.join(dir, 'home'), OPENVIBE_CODES_ALLOW_FILE_REPO: '1',
            DEEPSEEK_API_KEY: '', OPENVIBE_AI_TOKEN: '', OPENVIBE_APP_ID: '', OPENVIBE_APP_SECRET: '',
        };
        delete env.OPENVIBE_JOB_ID;
        delete env.OPENVIBE_SANDBOX;
        const job = async (e) => {
            let doc = null;
            await runJob({ input: JSON.stringify({ kind: 'code', repo: pathToFileURL(repo).href, prompt: 'Work', task_id: TASK, agent: 'codex' }),
                harness: createHarness({ env: e }), env: e, tmp, emit: () => {}, writeResult: (d) => { doc = d; } });
            return doc;
        };
        // Everything a Link job's sandbox gives it besides its person's sandbox goes when the job ends: its TMPDIR, its
        // HOME and its working folder are one temporary folder, and its root is read-only.
        const link = { ...env, OPENVIBE_JOB_ID: 'job_life', OPENVIBE_SANDBOX: box };
        try {
            for (const [e, reason, where] of [
                [{ ...env, OPENVIBE_CODES_RECOVERY_DIR: path.join(tmp, 'store') }, 'the recovery folder is in the job\'s temporary folder, which goes when the job ends', path.join(tmp, 'store')],
                [{ ...env, OPENVIBE_JOB_ID: 'job_life', OPENVIBE_CODES_RECOVERY_DIR: path.join(dir, 'store') }, 'this job has no persistent sandbox that outlives it', path.join(dir, 'store')],
                [{ ...link, OPENVIBE_CODES_RECOVERY_DIR: path.join(dir, 'store') }, 'the recovery folder is not in the person\'s persistent sandbox', path.join(dir, 'store')],
                [{ ...link, OPENVIBE_CODES_RECOVERY_DIR: box }, 'the recovery folder is not in the person\'s persistent sandbox', null],
                [{ ...env, OPENVIBE_CODES_RECOVERY_DIR: 'store' }, 'the recovery folder is not an absolute path', null],
            ]) {
                const off = await job(e);
                assert.strictEqual(off.ok, false);
                assert.deepStrictEqual(off.recovery, { state: 'off', reason }, reason);
                assert.ok(off.log.some((l) => l.t === 'note' && l.text === `The unfinished work is not kept for the next attempt: ${reason}`), 'said, not pretended');
                if (where) assert.ok(!fs.existsSync(where), 'nothing was written where it would not outlive the job');
                assert.deepStrictEqual(fs.readdirSync(tmp), [], 'and no clone is left behind as if it were kept');
            }
            // A store reached through a link into the job's temporary folder is in it all the same.
            fs.symlinkSync(tmp, path.join(dir, 'via'));
            const via = await job({ ...env, OPENVIBE_CODES_RECOVERY_DIR: path.join(dir, 'via', 'store') });
            assert.strictEqual(via.recovery.state, 'off');
            assert.ok(!fs.existsSync(path.join(tmp, 'store')));

            // In the person's persistent sandbox, a Link job's receipt is saved there, owner-only.
            const store = path.join(box, 'codes', 'recovery');
            const kept = await job({ ...link, OPENVIBE_CODES_RECOVERY_DIR: store });
            assert.strictEqual(kept.recovery.state, 'saved', JSON.stringify(kept.recovery));
            assert.strictEqual(fs.statSync(store).mode & 0o777, 0o700);
            assert.deepStrictEqual(fs.readdirSync(store), [kept.recovery.receipt.file]);

            // Recovery left unset: nothing changes and nothing is said, as before.
            const unset = await job(env);
            assert.strictEqual(unset.recovery, undefined);
            assert.ok(!unset.log.some((l) => /not kept for the next attempt/.test(l.text || '')));
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    await check('work no receipt could be written for is held in the recovery store: the next attempt works in it or waits (W1-R01)', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codes-held-job-'));
        const repo = path.join(dir, 'repo');
        const bin = path.join(dir, 'bin');
        const gitBin = path.join(dir, 'gitbin');
        const tmp = path.join(dir, 'tmp');
        [repo, bin, gitBin, tmp].forEach((p) => fs.mkdirSync(p));
        fs.writeFileSync(path.join(repo, 'a.js'), 'const a = 1;\n');
        git(repo, ['init', '-q']);
        git(repo, ['add', '-A']);
        git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base']);
        const origin = git(repo, ['rev-parse', 'HEAD']);
        const ran = path.join(dir, 'claude-ran');
        const seen = path.join(dir, 'seen-log');
        const refuse = path.join(dir, 'refuse-bundles');
        bundleRefuser(gitBin, refuse);
        // Codex works and hits its limit; on its first turn it also commits (work that exists only in this clone).
        fs.writeFileSync(path.join(bin, 'codex'), `#!${process.execPath}
const fs = require('fs');
const { execFileSync } = require('child_process');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'cx-h' }));
if (!fs.existsSync('log.txt')) {
    fs.writeFileSync('a.js', 'const a = 2;\\n');
    execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '-qam', 'wip']);
    fs.writeFileSync('img.bin', Buffer.from(${JSON.stringify([...BINARY])}));
}
fs.appendFileSync('log.txt', 'turn\\n');
console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'You have hit your usage limit.' } }));
process.exit(1);
`, { mode: 0o755 });
        fs.writeFileSync(path.join(bin, 'claude'), `#!${process.execPath}
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(ran)}, 'ran\\n');
try { fs.copyFileSync('log.txt', ${JSON.stringify(seen)}); } catch {}
const out = (o) => console.log(JSON.stringify(o));
out({ type: 'system', subtype: 'init', session_id: 'cl-h', model: 'fake-claude' });
out({ type: 'result', subtype: 'success', is_error: false, result: 'carried on', session_id: 'cl-h' });
`, { mode: 0o755 });
        const store = path.join(dir, 'store');
        const env = {
            ...process.env, PATH: `${bin}:${path.dirname(execFileSync('which', ['git'], { encoding: 'utf8' }).trim())}`,
            OPENVIBE_CODES_HOME: path.join(dir, 'home'), OPENVIBE_CODES_ALLOW_FILE_REPO: '1', OPENVIBE_CODES_RECOVERY_DIR: store,
            DEEPSEEK_API_KEY: '', OPENVIBE_AI_TOKEN: '', OPENVIBE_APP_ID: '', OPENVIBE_APP_SECRET: '',
        };
        delete env.OPENVIBE_JOB_ID;
        const pathWas = process.env.PATH;
        const job = async (args, e = env) => {
            let doc = null;
            process.env.PATH = `${gitBin}:${pathWas}`;
            try {
                await runJob({ input: JSON.stringify({ kind: 'code', repo: pathToFileURL(repo).href, prompt: 'Work', task_id: TASK, ...args }),
                    harness: createHarness({ env: e }), env: e, tmp, emit: () => {}, writeResult: (d) => { doc = d; } });
            } finally { process.env.PATH = pathWas; }
            return doc;
        };
        const claudeRuns = () => (fs.existsSync(ran) ? fs.readFileSync(ran, 'utf8').split('\n').filter(Boolean).length : 0);
        try {
            // The receipt cannot be written: the clone is held in the recovery store (which outlives the job), private,
            // under a name the result carries. Nothing is left in the job's temporary folder, which goes with the job.
            fs.writeFileSync(refuse, '');
            const first = await job({ agent: 'codex' });
            assert.strictEqual(first.ok, false);
            const name = first.recovery.held;
            assert.ok(name && name.startsWith(`codes-held-${TASK}-`), JSON.stringify(first.recovery));
            assert.deepStrictEqual(first.recovery, { state: 'pending', reason: 'no durable receipt could be written', held: name });
            assert.deepStrictEqual(fs.readdirSync(tmp), []);
            assert.deepStrictEqual(fs.readdirSync(path.join(store, 'held')), [name]);
            assert.strictEqual(fs.statSync(path.join(store, 'held')).mode & 0o777, 0o700);
            assert.strictEqual(fs.statSync(path.join(store, 'held', name)).mode & 0o777, 0o700);
            const heldRepo = path.join(store, 'held', name, 'repo');
            assert.ok(fs.readFileSync(path.join(heldRepo, 'img.bin')).equals(BINARY));
            assert.strictEqual(git(heldRepo, ['rev-parse', 'refs/codes/held/base']), origin);

            // Not the held clone (another name, another task, no name, another repository, or a machine where recovery is
            // off): the attempt waits, runs no agent, starts nothing fresh, and carries the work's whereabouts on. The
            // held clone is untouched.
            const { OPENVIBE_CODES_RECOVERY_DIR: _set, ...noStore } = env;
            for (const [args, reason, e] of [
                [{ recovery: { state: 'held', clone: `codes-held-${TASK}-elsewhere` } }, 'the held clone is not on this machine'],
                [{ recovery: { state: 'held', clone: name }, task_id: OTHER }, 'nothing names the clone the work is held in'],
                [{ recovery: { state: 'held', clone: null } }, 'nothing names the clone the work is held in'],
                [{ recovery: { state: 'held', clone: name }, repo: pathToFileURL(path.join(dir, 'nope')).href }, 'the held clone is of another repository'],
                [{ recovery: { state: 'held', clone: name } }, 'recovery is off on this machine', noStore],
            ]) {
                const waited = await job({ agent: 'claude-code', ...args }, e);
                assert.strictEqual(waited.ok, false);
                assert.match(waited.error, /waits/);
                assert.deepStrictEqual(waited.recovered, { state: 'pending', reason }, JSON.stringify(args));
                const carried = args.task_id ? null : args.recovery.clone;
                assert.deepStrictEqual(waited.recovery, { state: 'pending', reason, ...(carried ? { held: carried } : {}) });
                assert.strictEqual(claudeRuns(), 0, 'no agent ran over a fresh clone');
                assert.deepStrictEqual(fs.readdirSync(path.join(store, 'held')), [name]);
                assert.deepStrictEqual(fs.readdirSync(tmp), []);
            }

            // The next attempt takes the held clone over and works in it; when it fails again and a receipt can be
            // written now, the work is saved on the commit the first attempt started from, and the held clone goes.
            fs.rmSync(refuse);
            const second = await job({ agent: 'codex', recovery: { state: 'held', clone: name } });
            assert.deepStrictEqual(second.recovered, { state: 'reused' });
            assert.strictEqual(second.recovery.state, 'saved', JSON.stringify(second.recovery));
            assert.strictEqual(second.recovery.receipt.base, origin, 'the receipt sits on the clone\'s start, not the agent\'s commit');
            assert.deepStrictEqual(fs.readdirSync(path.join(store, 'held')), []);
            assert.deepStrictEqual(fs.readdirSync(path.join(store, 'taken')), [], 'the claimed clone is gone once its work is saved');
            assert.deepStrictEqual(fs.readdirSync(tmp), []);

            // A fresh clone restores both attempts' work, the committed edit and the binary file included.
            const third = await job({ agent: 'claude-code', recovery: second.recovery.receipt });
            assert.strictEqual(third.recovered.state, 'restored', JSON.stringify(third.recovered));
            assert.strictEqual(third.ok, true);
            assert.deepStrictEqual(third.files.map((f) => f.path).sort(), ['a.js', 'img.bin', 'log.txt']);
            assert.strictEqual(fs.readFileSync(seen, 'utf8'), 'turn\nturn\n');
        } finally {
            process.env.PATH = pathWas;
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    await check('a held clone\'s earlier commits are part of the work: reported, published and kept with what comes after (W1-R01)', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codes-held-done-'));
        const repo = path.join(dir, 'repo');
        const bin = path.join(dir, 'bin');
        const gitBin = path.join(dir, 'gitbin');
        const tmp = path.join(dir, 'tmp');
        [repo, bin, gitBin, tmp].forEach((p) => fs.mkdirSync(p));
        fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
        git(repo, ['init', '-q']);
        git(repo, ['add', '-A']);
        git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base']);
        const refuse = path.join(dir, 'refuse-bundles');
        const addB = path.join(dir, 'add-b');
        bundleRefuser(gitBin, refuse);
        // Codex commits a.txt (its only work, committed, so nothing is left uncommitted) and hits its limit.
        fs.writeFileSync(path.join(bin, 'codex'), `#!${process.execPath}
const fs = require('fs');
const { execFileSync } = require('child_process');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'cx-d' }));
fs.writeFileSync('a.txt', 'a\\n');
execFileSync('git', ['add', 'a.txt']);
execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '-qm', 'dummy a.txt']);
console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'You have hit your usage limit.' } }));
process.exit(1);
`, { mode: 0o755 });
        // Claude finishes: with no edits of its own, or adding b.txt.
        fs.writeFileSync(path.join(bin, 'claude'), `#!${process.execPath}
const fs = require('fs');
if (fs.existsSync(${JSON.stringify(addB)})) fs.writeFileSync('b.txt', 'b\\n');
const out = (o) => console.log(JSON.stringify(o));
out({ type: 'system', subtype: 'init', session_id: 'cl-d', model: 'fake-claude' });
out({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 'cl-d' });
`, { mode: 0o755 });
        const store = path.join(dir, 'store');
        const env = {
            ...process.env, PATH: `${bin}:${path.dirname(execFileSync('which', ['git'], { encoding: 'utf8' }).trim())}`,
            OPENVIBE_CODES_HOME: path.join(dir, 'home'), OPENVIBE_CODES_ALLOW_FILE_REPO: '1', OPENVIBE_CODES_RECOVERY_DIR: store,
            DEEPSEEK_API_KEY: '', OPENVIBE_AI_TOKEN: '', OPENVIBE_APP_ID: '', OPENVIBE_APP_SECRET: '', GITHUB_TOKEN: '',
        };
        delete env.OPENVIBE_JOB_ID;
        const pathWas = process.env.PATH;
        const job = async (args) => {
            let doc = null;
            process.env.PATH = `${gitBin}:${pathWas}`;
            try {
                await runJob({ input: JSON.stringify({ kind: 'code', repo: pathToFileURL(repo).href, prompt: 'Work', task_id: TASK, ...args }),
                    harness: createHarness({ env }), env, tmp, emit: () => {}, writeResult: (d) => { doc = d; } });
            } finally { process.env.PATH = pathWas; }
            return doc;
        };
        const heldAfterFirst = async () => {
            fs.writeFileSync(refuse, '');
            const first = await job({ agent: 'codex' });
            fs.rmSync(refuse);
            assert.strictEqual(first.recovery.state, 'pending', JSON.stringify(first.recovery));
            assert.deepStrictEqual(first.files.map((f) => f.path), ['a.txt'], 'the commit is the first attempt\'s work');
            return first.recovery.held;
        };
        try {
            // Finished without edits of its own: the earlier commit is still the work, so it is reported, the patch
            // carries it and the publication is tried (here it answers that it only pushes to github.com).
            const name = await heldAfterFirst();
            const done = await job({ agent: 'claude-code', recovery: { state: 'held', clone: name }, push: { pull_request: false } });
            assert.deepStrictEqual(done.recovered, { state: 'reused' });
            assert.strictEqual(done.ok, true);
            assert.deepStrictEqual(done.files.map((f) => f.path), ['a.txt']);
            assert.match(done.patch, /\+\+\+ b\/a\.txt/);
            assert.ok(done.push, 'the publication was tried, with the earlier attempt\'s commit in it');
            assert.deepStrictEqual(done.push, { pushed: false, reason: 'push is for github.com repositories' });
            assert.deepStrictEqual(fs.readdirSync(path.join(store, 'held')), []);

            // Adding b.txt on the retry: both files are the work, the earlier commit's and the new one.
            fs.writeFileSync(addB, '');
            const again = await heldAfterFirst();
            const more = await job({ agent: 'claude-code', recovery: { state: 'held', clone: again } });
            assert.strictEqual(more.ok, true);
            assert.deepStrictEqual(more.files.map((f) => f.path).sort(), ['a.txt', 'b.txt']);
        } finally {
            process.env.PATH = pathWas;
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    await check('a held clone taken over by an attempt that fails before its agent starts is saved on the task\'s start commit (W1-R01)', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codes-held-early-'));
        const repo = path.join(dir, 'repo');
        const bin = path.join(dir, 'bin');
        const gitBin = path.join(dir, 'gitbin');
        const tmp = path.join(dir, 'tmp');
        [repo, bin, gitBin, tmp].forEach((p) => fs.mkdirSync(p));
        fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
        git(repo, ['init', '-q']);
        git(repo, ['add', '-A']);
        git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base']);
        const origin = git(repo, ['rev-parse', 'HEAD']);
        const refuse = path.join(dir, 'refuse-bundles');
        const ran = path.join(dir, 'claude-ran');
        bundleRefuser(gitBin, refuse);
        // Codex commits a.txt, leaves a plain file named .openvibe behind, and hits its limit.
        fs.writeFileSync(path.join(bin, 'codex'), `#!${process.execPath}
const fs = require('fs');
const { execFileSync } = require('child_process');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'cx-e' }));
fs.writeFileSync('a.txt', 'a\\n');
execFileSync('git', ['add', 'a.txt']);
execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '-qm', 'dummy a.txt']);
fs.writeFileSync('.openvibe', 'notes\\n');
console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'You have hit your usage limit.' } }));
process.exit(1);
`, { mode: 0o755 });
        fs.writeFileSync(path.join(bin, 'claude'), `#!${process.execPath}
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(ran)}, 'ran\\n');
const out = (o) => console.log(JSON.stringify(o));
out({ type: 'system', subtype: 'init', session_id: 'cl-e', model: 'fake-claude' });
out({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 'cl-e' });
`, { mode: 0o755 });
        const store = path.join(dir, 'store');
        const env = {
            ...process.env, PATH: `${bin}:${path.dirname(execFileSync('which', ['git'], { encoding: 'utf8' }).trim())}`,
            OPENVIBE_CODES_HOME: path.join(dir, 'home'), OPENVIBE_CODES_ALLOW_FILE_REPO: '1', OPENVIBE_CODES_RECOVERY_DIR: store,
            DEEPSEEK_API_KEY: '', OPENVIBE_AI_TOKEN: '', OPENVIBE_APP_ID: '', OPENVIBE_APP_SECRET: '', GITHUB_TOKEN: '',
        };
        delete env.OPENVIBE_JOB_ID;
        const pathWas = process.env.PATH;
        const job = async (args) => {
            let doc = null;
            process.env.PATH = `${gitBin}:${pathWas}`;
            try {
                await runJob({ input: JSON.stringify({ kind: 'code', repo: pathToFileURL(repo).href, prompt: 'Work', task_id: TASK, ...args }),
                    harness: createHarness({ env }), env, tmp, emit: () => {}, writeResult: (d) => { doc = d; } });
            } finally { process.env.PATH = pathWas; }
            return doc;
        };
        try {
            fs.writeFileSync(refuse, '');
            const first = await job({ agent: 'codex' });
            fs.rmSync(refuse);
            const name = first.recovery.held;
            assert.ok(name, JSON.stringify(first.recovery));

            // The owner carries on with a file attached: it cannot be written beside the earlier work (.openvibe is a
            // file there), so the attempt fails after taking the held clone over and before its agent starts. A receipt
            // can be written now; it must sit on where the task's work started, or no fresh clone can ever restore it.
            const early = await job({ agent: 'claude-code', recovery: { state: 'held', clone: name },
                attachments: [{ url: 'http://127.0.0.1:9/shot.png', name: 'shot.png', mime: 'image/png', size: 10 }] });
            assert.strictEqual(early.ok, false);
            assert.ok(!fs.existsSync(ran), 'no agent ran');
            assert.strictEqual(early.recovery.state, 'saved', JSON.stringify(early.recovery));
            assert.strictEqual(early.recovery.receipt.base, origin, 'the receipt sits on the task\'s start, not the earlier attempt\'s commit');

            // A fresh clone restores it, the earlier attempt's committed a.txt included.
            const next = await job({ agent: 'claude-code', recovery: early.recovery.receipt });
            assert.strictEqual(next.recovered.state, 'restored', JSON.stringify(next.recovered));
            assert.strictEqual(next.ok, true);
            assert.ok(next.files.map((f) => f.path).includes('a.txt'), JSON.stringify(next.files));
        } finally {
            process.env.PATH = pathWas;
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    /**
     * A task whose first attempt (Codex) commits a dummy a.txt and fails while no receipt can be written, so its clone
     * is held; Claude then carries on in the mode its marker files say: killed by its job, blocked until released, adding
     * a binary b.bin, or with no edits of its own.
     */
    const heldWorld = (label) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), label));
        const repo = path.join(dir, 'repo');
        const bin = path.join(dir, 'bin');
        const gitBin = path.join(dir, 'gitbin');
        const tmp = path.join(dir, 'tmp');
        [repo, bin, gitBin, tmp].forEach((p) => fs.mkdirSync(p));
        fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
        git(repo, ['init', '-q']);
        git(repo, ['add', '-A']);
        git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base']);
        const marks = { refuse: path.join(dir, 'refuse-bundles'), kill: path.join(dir, 'kill'), block: path.join(dir, 'block'), binary: path.join(dir, 'binary') };
        bundleRefuser(gitBin, marks.refuse);
        fs.writeFileSync(path.join(bin, 'codex'), `#!${process.execPath}
const fs = require('fs');
const { execFileSync } = require('child_process');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'cx-w' }));
fs.writeFileSync('a.txt', 'a\\n');
execFileSync('git', ['add', 'a.txt']);
execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '-qm', 'dummy a.txt']);
console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'You have hit your usage limit.' } }));
process.exit(1);
`, { mode: 0o755 });
        fs.writeFileSync(path.join(bin, 'claude'), `#!${process.execPath}
const fs = require('fs');
const out = (o) => console.log(JSON.stringify(o));
out({ type: 'system', subtype: 'init', session_id: 'cl-w', model: 'fake-claude' });
// The worker running this attempt ends here, as a Link job killed at its ttl does: no finally of its runs.
if (fs.existsSync(${JSON.stringify(marks.kill)})) { process.kill(process.ppid, 'SIGKILL'); process.exit(1); }
// Still at work until the test lets it go (opening the FIFO waits for its writer).
if (fs.existsSync(${JSON.stringify(marks.block)})) fs.readFileSync(fs.readFileSync(${JSON.stringify(marks.block)}, 'utf8'));
if (fs.existsSync(${JSON.stringify(marks.binary)})) fs.writeFileSync('b.bin', Buffer.from(${JSON.stringify([...BINARY])}));
out({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 'cl-w' });
`, { mode: 0o755 });
        const store = path.join(dir, 'store');
        const env = {
            ...process.env, PATH: `${bin}:${path.dirname(execFileSync('which', ['git'], { encoding: 'utf8' }).trim())}`,
            OPENVIBE_CODES_HOME: path.join(dir, 'home'), OPENVIBE_CODES_ALLOW_FILE_REPO: '1', OPENVIBE_CODES_RECOVERY_DIR: store,
            DEEPSEEK_API_KEY: '', OPENVIBE_AI_TOKEN: '', OPENVIBE_APP_ID: '', OPENVIBE_APP_SECRET: '', GITHUB_TOKEN: '',
        };
        delete env.OPENVIBE_JOB_ID;
        delete env.OPENVIBE_SANDBOX;
        const pathWas = process.env.PATH;
        const inputOf = (args) => JSON.stringify({ kind: 'code', repo: pathToFileURL(repo).href, prompt: 'Work', task_id: TASK, ...args });
        const job = async (args, emit = () => {}) => {
            let doc = null;
            process.env.PATH = `${gitBin}:${pathWas}`;
            try {
                await runJob({ input: inputOf(args), harness: createHarness({ env }), env, tmp, emit, writeResult: (d) => { doc = d; } });
            } finally { process.env.PATH = pathWas; }
            return doc;
        };
        const heldAfterFirst = async () => {
            fs.writeFileSync(marks.refuse, '');
            const first = await job({ agent: 'codex' });
            fs.rmSync(marks.refuse);
            assert.strictEqual(first.recovery.state, 'pending', JSON.stringify(first.recovery));
            assert.deepStrictEqual(first.files.map((f) => f.path), ['a.txt']);
            return first.recovery.held;
        };
        const list = (sub) => (fs.existsSync(path.join(store, sub)) ? fs.readdirSync(path.join(store, sub)).sort() : []);
        const cleanup = () => { process.env.PATH = pathWas; fs.rmSync(dir, { recursive: true, force: true }); };
        return { dir, repo, tmp, store, env, marks, gitBin, pathWas, inputOf, job, heldAfterFirst, list, cleanup };
    };

    await check('a held clone claimed by an attempt that ended unfinished is picked up; one still at work is waited for (W1-R01)', async () => {
        const w = heldWorld('codes-held-claim-');
        const claimsOf = (name) => w.list('taken').filter((e) => e.startsWith(`${name}.`) && fs.statSync(path.join(w.store, 'taken', e)).isDirectory());
        try {
            // The worker of the attempt that took the held clone over ends (killed, as a Link job at its ttl) before
            // it could put the clone back or finish: the claim is left, and nothing answers for it any more.
            const name = await w.heldAfterFirst();
            fs.writeFileSync(w.marks.kill, '');
            const input = path.join(w.dir, 'input.json');
            const envFile = path.join(w.dir, 'env.json');
            const runner = path.join(w.dir, 'runner.js');
            fs.writeFileSync(input, w.inputOf({ agent: 'claude-code', recovery: { state: 'held', clone: name } }));
            fs.writeFileSync(envFile, JSON.stringify(w.env));
            fs.writeFileSync(runner, `const fs = require('fs');
const { runJob } = require(${JSON.stringify(require.resolve('../harness/job'))});
const { createHarness } = require(${JSON.stringify(require.resolve('../harness'))});
const env = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
runJob({ input: fs.readFileSync(process.argv[2], 'utf8'), harness: createHarness({ env }), env, tmp: process.argv[4], emit: () => {}, writeResult: () => {} });
`);
            const killed = require('child_process').spawnSync(process.execPath, [runner, input, envFile, w.tmp], { cwd: w.dir, env: { ...w.env, PATH: `${w.gitBin}:${w.env.PATH}` }, stdio: 'ignore' });
            fs.rmSync(w.marks.kill);
            assert.strictEqual(killed.signal, 'SIGKILL', JSON.stringify({ status: killed.status, signal: killed.signal }));
            assert.deepStrictEqual(w.list('held'), [], 'the held clone was claimed');
            const left = w.list('taken').filter((e) => e.startsWith(name) && fs.statSync(path.join(w.store, 'taken', e)).isDirectory());
            assert.strictEqual(left.length, 1, JSON.stringify(w.list('taken')));
            assert.strictEqual(fs.readFileSync(path.join(w.store, 'taken', left[0], 'repo', 'a.txt'), 'utf8'), 'a\n', 'the work survives in the claim');
            // The Link removes the killed job's own folder.
            for (const e of fs.readdirSync(w.tmp)) fs.rmSync(path.join(w.tmp, e), { recursive: true, force: true });

            // The owner's Continue names the same held clone: it is picked up from the abandoned claim, not waited for.
            const carried = await w.job({ agent: 'claude-code', recovery: { state: 'held', clone: name } });
            assert.deepStrictEqual(carried.recovered, { state: 'reused' }, JSON.stringify(carried.recovered));
            assert.strictEqual(carried.ok, true, carried.error);
            assert.deepStrictEqual(carried.files.map((f) => f.path), ['a.txt'], 'the earlier attempt\'s commit is the work');
            assert.ok(carried.log.some((l) => /ended without putting it back/.test(l.text || '')));
            assert.deepStrictEqual([w.list('held'), w.list('taken')], [[], []]);

            // An attempt still at work in the held clone: the next one waits for it, and takes nothing from it.
            const busy = await w.heldAfterFirst();
            const fifo = path.join(w.dir, 'go');
            execFileSync('mkfifo', [fifo]);
            fs.writeFileSync(w.marks.block, fifo);
            let claimedNow;
            const claimedSaid = new Promise((resolve) => { claimedNow = resolve; });
            const working = w.job({ agent: 'claude-code', recovery: { state: 'held', clone: busy } }, (line) => {
                if (/Picked up the earlier attempt's clone/.test(JSON.parse(line).text || '')) claimedNow();
            });
            let finished = null;
            try {
                // Taken over, or the attempt ended without taking it (then the check fails here, never hangs).
                const early = await Promise.race([claimedSaid.then(() => null), working]);
                assert.strictEqual(early, null, JSON.stringify(early && { error: early.error, recovered: early.recovered }));
                const claims = claimsOf(busy);
                assert.strictEqual(claims.length, 1, JSON.stringify(w.list('taken')));
                const waited = await w.job({ agent: 'claude-code', recovery: { state: 'held', clone: busy } });
                assert.strictEqual(waited.ok, false);
                assert.match(waited.error, /waits/);
                assert.deepStrictEqual(waited.recovered, { state: 'pending', reason: 'another attempt of this task is working in the held clone' });
                assert.deepStrictEqual(waited.recovery, { state: 'pending', reason: 'another attempt of this task is working in the held clone', held: busy });
                assert.deepStrictEqual(claimsOf(busy), claims, 'the live claim is untouched');
                assert.strictEqual(fs.readFileSync(path.join(w.store, 'taken', claims[0], 'repo', 'a.txt'), 'utf8'), 'a\n');
            } finally {
                // Let it go: the write waits for the agent to open the FIFO; if it never does, a reader of the test's
                // own lets the write through once the attempt has ended, so nothing hangs.
                const released = fs.promises.writeFile(fifo, 'go').catch(() => {});
                finished = await working;
                fs.rmSync(w.marks.block);
                try { fs.closeSync(fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)); } catch { /* the agent read it */ }
                await released;
            }
            assert.strictEqual(finished.ok, true, finished.error);
            assert.deepStrictEqual(finished.files.map((f) => f.path), ['a.txt']);
            assert.deepStrictEqual([w.list('held'), w.list('taken')], [[], []]);
        } finally {
            w.cleanup();
        }
    });

    await check('a finished attempt\'s work is kept until it is published or its result can rebuild it (W1-R01)', async () => {
        const w = heldWorld('codes-held-kept-');
        try {
            // The retry adds a binary b.bin to the earlier commit's a.txt and finishes; its push fails (this is no
            // github.com repository). The patch cannot carry b.bin, so the work is saved as a receipt before the clones go.
            const name = await w.heldAfterFirst();
            fs.writeFileSync(w.marks.binary, '');
            const pushed = await w.job({ agent: 'claude-code', recovery: { state: 'held', clone: name }, push: { pull_request: false } });
            assert.strictEqual(pushed.ok, true, pushed.error);
            assert.deepStrictEqual(pushed.push, { pushed: false, reason: 'push is for github.com repositories' });
            assert.deepStrictEqual(pushed.files.map((f) => f.path).sort(), ['a.txt', 'b.bin']);
            assert.match(pushed.patch, /Binary files .*b\.bin differ/, 'the result alone cannot rebuild b.bin');
            assert.strictEqual(pushed.recovery && pushed.recovery.state, 'saved', JSON.stringify(pushed.recovery));
            assert.deepStrictEqual([w.list('held'), w.list('taken')], [[], []]);
            // Its receipt brings both files back, byte for byte, into a fresh clone.
            const fresh = path.join(w.dir, 'fresh');
            git(w.dir, ['clone', '-q', w.repo, fresh]);
            assert.strictEqual(restoreReceipt({ cwd: fresh, store: w.store, receipt: pushed.recovery.receipt, task: TASK }).state, 'restored');
            assert.ok(fs.readFileSync(path.join(fresh, 'b.bin')).equals(BINARY));
            assert.strictEqual(fs.readFileSync(path.join(fresh, 'a.txt'), 'utf8'), 'a\n');

            // No publication asked for, and no receipt can be written: the clone is held, b.bin and the commit in it.
            const again = await w.heldAfterFirst();
            fs.writeFileSync(w.marks.refuse, '');
            const unpublished = await w.job({ agent: 'claude-code', recovery: { state: 'held', clone: again } });
            fs.rmSync(w.marks.refuse);
            assert.strictEqual(unpublished.ok, true, unpublished.error);
            assert.strictEqual(unpublished.push, undefined);
            const kept = unpublished.recovery && unpublished.recovery.held;
            assert.deepStrictEqual(unpublished.recovery, { state: 'pending', reason: 'no durable receipt could be written', held: kept });
            assert.ok(kept && kept !== again, JSON.stringify(unpublished.recovery));
            assert.deepStrictEqual([w.list('held'), w.list('taken')], [[kept], []]);
            const keptRepo = path.join(w.store, 'held', kept, 'repo');
            assert.ok(fs.readFileSync(path.join(keptRepo, 'b.bin')).equals(BINARY));
            assert.match(git(keptRepo, ['log', '--format=%s']), /dummy a\.txt/);
            fs.rmSync(path.join(w.store, 'held', kept), { recursive: true, force: true });

            // A finished attempt whose whole patch carries its work (text only) keeps nothing, as before.
            fs.rmSync(w.marks.binary);
            const text = await w.heldAfterFirst();
            const plain = await w.job({ agent: 'claude-code', recovery: { state: 'held', clone: text } });
            assert.strictEqual(plain.ok, true, plain.error);
            assert.strictEqual(plain.patch_truncated, false);
            assert.strictEqual(plain.recovery, undefined);
            assert.deepStrictEqual([w.list('held'), w.list('taken')], [[], []]);
        } finally {
            w.cleanup();
        }
    });

    await check('the receipts folder and every bundle are owner-only from the outset (W1-R01)', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codes-rcpt-priv-'));
        const origin = path.join(dir, 'origin');
        const bin = path.join(dir, 'bin');
        [origin, bin].forEach((p) => fs.mkdirSync(p));
        git(origin, ['init', '-q']);
        fs.writeFileSync(path.join(origin, 'a.js'), 'const a = 1;\n');
        git(origin, ['add', '-A']);
        git(origin, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base']);
        const a = path.join(dir, 'a');
        git(dir, ['clone', '-q', origin, a]);
        const store = path.join(dir, 'store');
        const modes = path.join(dir, 'modes');
        // A git that notes the mode of every file in the store the moment `git bundle create` is done writing.
        fs.writeFileSync(path.join(bin, 'git'), `#!${process.execPath}
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const args = process.argv.slice(2);
const r = spawnSync(${JSON.stringify(execFileSync('which', ['git'], { encoding: 'utf8' }).trim())}, args, { stdio: 'inherit' });
if (args[0] === 'bundle' && args[1] === 'create') {
    for (const f of fs.readdirSync(${JSON.stringify(store)})) fs.appendFileSync(${JSON.stringify(modes)}, f + ' ' + (fs.statSync(path.join(${JSON.stringify(store)}, f)).mode & 0o777).toString(8) + '\\n');
}
process.exit(r.status === null ? 1 : r.status);
`, { mode: 0o755 });
        const pathWas = process.env.PATH;
        const umaskWas = process.umask(0o022);
        try {
            const cp = createCheckpoints({ cwd: a, task: TASK, run: 'run_p' });
            cp.capture('start');
            fs.writeFileSync(path.join(a, 'a.js'), 'const a = 2;\n');
            cp.capture('turn 1');

            // A symlink, even to this user's own folder, is not a receipts folder: nothing is written through it.
            const elsewhere = path.join(dir, 'elsewhere');
            fs.mkdirSync(elsewhere, { mode: 0o700 });
            fs.symlinkSync(elsewhere, path.join(dir, 'link'));
            assert.throws(() => cp.saveReceipt(path.join(dir, 'link')), /not a plain folder/);
            assert.deepStrictEqual(fs.readdirSync(elsewhere), []);

            // An existing folder that others can read is made this user's alone before the bundle goes in, and the
            // bundle is 0600 from its first byte: never readable by others, not even mid-write.
            fs.mkdirSync(store, { mode: 0o755 });
            fs.chmodSync(store, 0o755);
            process.env.PATH = `${bin}:${pathWas}`;
            const receipt = cp.saveReceipt(store);
            process.env.PATH = pathWas;
            assert.strictEqual(fs.statSync(store).mode & 0o777, 0o700);
            assert.strictEqual(fs.statSync(path.join(store, receipt.file)).mode & 0o777, 0o600);
            const noted = fs.readFileSync(modes, 'utf8').trim().split('\n');
            assert.ok(noted.length >= 1, 'the bundle was being written in the store');
            for (const line of noted) assert.strictEqual(line.split(' ')[1], '600', `written private: ${line}`);
            assert.deepStrictEqual(handoffPlan({ store, receipt, task: TASK }), { action: 'restore' });

            // A receipt is read back only from an owner-only store and file.
            fs.chmodSync(path.join(store, receipt.file), 0o644);
            assert.deepStrictEqual(handoffPlan({ store, receipt, task: TASK }), { action: 'wait', reason: 'not private' });
            fs.chmodSync(path.join(store, receipt.file), 0o600);
            fs.chmodSync(store, 0o750);
            assert.deepStrictEqual(handoffPlan({ store, receipt, task: TASK }), { action: 'wait', reason: 'not private' });
            fs.chmodSync(store, 0o700);
            const b = path.join(dir, 'b');
            git(dir, ['clone', '-q', origin, b]);
            assert.deepStrictEqual(restoreReceipt({ cwd: b, store, receipt, task: TASK }), { state: 'restored', n: 1, sha: receipt.sha });
        } finally {
            process.env.PATH = pathWas;
            process.umask(umaskWas);
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    /**
     * A repository and a job runner for the W1-R01 checks below: `job(harness, args, env)` runs one code job of TASK on
     * a fresh clone with a recovery store, and `agent(work, ok)` is a harness whose agent does `work(cwd)` and ends ok
     * or not.
     */
    const recoveryRig = (prefix) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
        const repo = path.join(dir, 'repo');
        const tmp = path.join(dir, 'tmp');
        const gitBin = path.join(dir, 'gitbin');
        [repo, tmp, gitBin].forEach((p) => fs.mkdirSync(p));
        fs.writeFileSync(path.join(repo, 'a.txt'), 'cafe\n');
        git(repo, ['init', '-q']);
        git(repo, ['add', '-A']);
        git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base']);
        const store = path.join(dir, 'store');
        const env = { ...process.env, OPENVIBE_CODES_ALLOW_FILE_REPO: '1', OPENVIBE_CODES_RECOVERY_DIR: store };
        delete env.OPENVIBE_JOB_ID;
        delete env.OPENVIBE_SANDBOX;
        const pathWas = process.env.PATH;
        const job = async (harness, args = {}, e = env) => {
            let doc = null;
            process.env.PATH = `${gitBin}:${pathWas}`;
            try {
                await runJob({ input: JSON.stringify({ kind: 'code', repo: pathToFileURL(repo).href, prompt: 'Work', task_id: TASK, ...args }),
                    harness, env: e, tmp, emit: () => {}, writeResult: (d) => { doc = d; } });
            } finally { process.env.PATH = pathWas; }
            return doc;
        };
        const agent = (work, ok = true) => ({ run(opts) {
            return (async function* () {
                work(opts.cwd);
                yield { type: 'system', subtype: 'init', agent: 'claude-code', model: 'test-model' };
                yield { type: 'result', is_error: !ok, result: ok ? 'done' : 'gave up' };
            })();
        } });
        return { dir, repo, tmp, gitBin, store, env, job, agent, close: () => { process.env.PATH = pathWas; fs.rmSync(dir, { recursive: true, force: true }); } };
    };

    await check('a finished job whose text file holds bytes UTF-8 cannot carry keeps them, never only a lossy patch (W1-R01)', async () => {
        const rig = recoveryRig('codes-rcpt-latin1-');
        // Latin-1 `café`: no NUL, so git diffs it as text, but byte e9 is not UTF-8 and the result is JSON text.
        const LATIN1 = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
        let seen = null;
        try {
            const first = await rig.job(rig.agent((cwd) => fs.writeFileSync(path.join(cwd, 'a.txt'), LATIN1)));
            assert.strictEqual(first.ok, true);
            assert.deepStrictEqual(first.files.map((f) => f.path), ['a.txt']);
            assert.ok(first.files[0].added !== null, 'git counts it as a text file');
            assert.strictEqual(first.patch_lossy, true, 'the patch says it lost bytes');
            assert.ok(first.patch.includes('\ufffd'), 'its text has U+FFFD where e9 was');
            // Finished but not published, and its patch cannot rebuild it: the bytes are saved, not thrown away.
            assert.strictEqual(first.recovery && first.recovery.state, 'saved', JSON.stringify(first.recovery));
            assert.deepStrictEqual(fs.readdirSync(rig.tmp), []);
            const second = await rig.job(rig.agent((cwd) => { seen = fs.readFileSync(path.join(cwd, 'a.txt')); }), { recovery: first.recovery.receipt });
            assert.strictEqual(second.recovered.state, 'restored', JSON.stringify(second.recovered));
            assert.ok(seen && seen.equals(LATIN1), `the original bytes came back: ${seen && seen.toString('hex')}`);

            // A UTF-8 text change is whole in its patch: nothing is kept, as before.
            const plain = await rig.job(rig.agent((cwd) => fs.writeFileSync(path.join(cwd, 'a.txt'), 'café\n')));
            assert.strictEqual(plain.ok, true);
            assert.strictEqual(plain.patch_lossy, undefined);
            assert.strictEqual(plain.recovery, undefined);
        } finally {
            rig.close();
        }
    });

    await check('a retry that restored a receipt and can neither save nor hold its own work hands the receipt on (W1-R01)', async () => {
        const rig = recoveryRig('codes-rcpt-keep-');
        const refuse = path.join(rig.dir, 'refuse-bundles');
        bundleRefuser(rig.gitBin, refuse);
        let seen = null;
        try {
            const first = await rig.job(rig.agent((cwd) => fs.writeFileSync(path.join(cwd, 'img.bin'), BINARY), false));
            assert.strictEqual(first.recovery && first.recovery.state, 'saved', JSON.stringify(first.recovery));
            const receipt = first.recovery.receipt;

            // The retry restores it and fails again; now no bundle can be written and no clone held (a file stands
            // where the store's held/ folder would go).
            fs.writeFileSync(refuse, '');
            fs.writeFileSync(path.join(rig.store, 'held'), '');
            const second = await rig.job(rig.agent((cwd) => fs.writeFileSync(path.join(cwd, 'b.txt'), 'more\n'), false), { recovery: receipt });
            assert.strictEqual(second.recovered.state, 'restored', JSON.stringify(second.recovered));
            assert.deepStrictEqual(second.recovery, { state: 'pending', reason: 'this attempt\'s work could not be saved; the earlier attempt\'s is still saved', receipt },
                'the earlier receipt goes on, never `off`');
            assert.ok(!second.log.some((l) => /not kept for the next attempt/.test(l.text || '')), 'nothing says the work is lost');
            assert.deepStrictEqual(fs.readdirSync(rig.tmp), []);

            // The next attempt still finds the earlier binary work, byte for byte.
            fs.rmSync(refuse);
            fs.rmSync(path.join(rig.store, 'held'));
            const third = await rig.job(rig.agent((cwd) => { seen = fs.readFileSync(path.join(cwd, 'img.bin')); }), { recovery: second.recovery.receipt });
            assert.strictEqual(third.recovered.state, 'restored', JSON.stringify(third.recovered));
            assert.ok(seen && seen.equals(BINARY));
        } finally {
            rig.close();
        }
    });

    await check('a receipt brings the agent\'s unpublished commits back as commits, not only their files (W1-R01)', async () => {
        const rig = recoveryRig('codes-rcpt-commits-');
        const origin = git(rig.repo, ['rev-parse', 'HEAD']);
        let history = null;
        let status = null;
        try {
            // The agent commits one change and leaves a binary file uncommitted, then fails.
            const first = await rig.job(rig.agent((cwd) => {
                fs.writeFileSync(path.join(cwd, 'a.txt'), 'committed\n');
                git(cwd, ['add', 'a.txt']);
                git(cwd, ['-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '-qm', 'the agent\'s own commit']);
                fs.writeFileSync(path.join(cwd, 'img.bin'), BINARY);
            }, false));
            assert.strictEqual(first.recovery && first.recovery.state, 'saved', JSON.stringify(first.recovery));
            const receipt = first.recovery.receipt;
            assert.strictEqual(receipt.base, origin, 'the receipt sits on the clone\'s start');
            assert.ok(receipt.head && receipt.head !== origin, 'and names the agent\'s last commit');

            const second = await rig.job(rig.agent((cwd) => {
                history = git(cwd, ['log', '--format=%s']).split('\n');
                status = git(cwd, ['status', '--porcelain']);
            }, false), { recovery: receipt });
            assert.strictEqual(second.recovered.state, 'restored', JSON.stringify(second.recovered));
            assert.deepStrictEqual(history, ['the agent\'s own commit', 'base'], 'the branch is on the agent\'s commit again');
            assert.strictEqual(status, '?? img.bin', 'what it had not committed is uncommitted again');
            // The work is still measured from where the task started: the commit is part of it, and kept with it.
            assert.deepStrictEqual(second.files.map((f) => f.path).sort(), ['a.txt', 'img.bin']);
            assert.strictEqual(second.recovery.state, 'saved', JSON.stringify(second.recovery));
            assert.strictEqual(second.recovery.receipt.base, origin);
            assert.strictEqual(second.recovery.receipt.head, receipt.head, 'the next receipt carries the same commit on');

            // A receipt whose commit is not in its bundle is refused, and nothing is restored.
            const bent = await rig.job(rig.agent(() => {}), { recovery: { ...second.recovery.receipt, head: 'f'.repeat(40) } });
            assert.deepStrictEqual(bent.recovered, { state: 'pending', reason: 'the bundle does not match its receipt' });
        } finally {
            rig.close();
        }
    });

    done();
})().catch((e) => { console.error(e); process.exit(1); });
