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

            // A job that names no task cannot have its receipt resumed: no receipt, and the clone stays.
            const saved = fs.readdirSync(store).sort();
            const nameless = await job({ agent: 'codex', task_id: undefined });
            assert.deepStrictEqual(nameless.recovery, { state: 'pending', reason: 'the job names no task, so no receipt could be resumed' });
            assert.deepStrictEqual(fs.readdirSync(store).sort(), saved, 'no receipt under a fallback name');
            const [namelessClone] = fs.readdirSync(tmp);
            assert.ok(fs.readFileSync(path.join(tmp, namelessClone, 'repo', 'img.bin')).equals(BINARY));
            fs.rmSync(path.join(tmp, namelessClone), { recursive: true, force: true });

            const second = await job({ agent: 'claude-code', recovery: first.recovery.receipt });
            assert.strictEqual(second.recovered.state, 'restored', JSON.stringify(second.recovered));
            assert.deepStrictEqual(second.files.map((f) => f.path).sort(), ['a.js', 'img.bin']);
            assert.strictEqual(second.ok, true);
            assert.strictEqual(second.recovery, undefined, 'a finished run needs no receipt');

            const stale = await job({ agent: 'claude-code', recovery: { ...first.recovery.receipt, bytes: 1 } });
            assert.deepStrictEqual(stale.recovered, { state: 'pending', reason: 'stale' });
            assert.match(stale.error, /waits/);
            // The receipt that was not picked up goes on to the next attempt as it came; no empty one replaces it.
            assert.deepStrictEqual(stale.recovery, { state: 'pending', reason: 'stale', receipt: { ...first.recovery.receipt, bytes: 1 } });

            // No durable storage: pending, and the clone with the work stays on this machine, held under its task's name.
            fs.writeFileSync(path.join(dir, 'flat'), 'x');
            const lost = await job({ agent: 'codex' }, { ...env, OPENVIBE_CODES_RECOVERY_DIR: path.join(dir, 'flat', 'store') });
            const [kept] = fs.readdirSync(tmp);
            assert.deepStrictEqual(lost.recovery, { state: 'pending', reason: 'no durable receipt could be written', held: kept });
            assert.ok(kept.startsWith(`codes-held-${TASK}-`), kept);
            assert.deepStrictEqual(fs.readdirSync(path.join(tmp, kept)), ['repo']);
            assert.ok(fs.readFileSync(path.join(tmp, kept, 'repo', 'img.bin')).equals(BINARY));
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    await check('a job whose checkpoints failed at the start still saves its work, or keeps the clone (W1-R01)', async () => {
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

            // No durable storage either: pending, and the clone with the work stays.
            fs.writeFileSync(path.join(dir, 'flat'), 'x');
            const lost = await job(broken, {}, { ...env, OPENVIBE_CODES_RECOVERY_DIR: path.join(dir, 'flat', 'store') });
            const [kept] = fs.readdirSync(tmp);
            assert.ok(kept, 'the clone is kept');
            assert.deepStrictEqual(lost.recovery, { state: 'pending', reason: 'no durable receipt could be written', held: kept });
            assert.ok(fs.readFileSync(path.join(tmp, kept, 'repo', 'img.bin')).equals(BINARY));
        } finally {
            putTmpBack();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    await check('work no receipt could be written for is held: the next attempt works in that clone or waits, never starts over (W1-R01)', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codes-held-job-'));
        const repo = path.join(dir, 'repo');
        const bin = path.join(dir, 'bin');
        const tmp = path.join(dir, 'tmp');
        [repo, bin, tmp].forEach((p) => fs.mkdirSync(p));
        fs.writeFileSync(path.join(repo, 'a.js'), 'const a = 1;\n');
        git(repo, ['init', '-q']);
        git(repo, ['add', '-A']);
        git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base']);
        const origin = git(repo, ['rev-parse', 'HEAD']);
        const ran = path.join(dir, 'claude-ran');
        const seen = path.join(dir, 'seen-log');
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
        fs.writeFileSync(path.join(dir, 'flat'), 'x');
        const env = {
            ...process.env, PATH: `${bin}:${path.dirname(execFileSync('which', ['git'], { encoding: 'utf8' }).trim())}`,
            OPENVIBE_CODES_HOME: path.join(dir, 'home'), OPENVIBE_CODES_ALLOW_FILE_REPO: '1', OPENVIBE_CODES_RECOVERY_DIR: path.join(dir, 'flat', 'store'),
            DEEPSEEK_API_KEY: '', OPENVIBE_AI_TOKEN: '', OPENVIBE_APP_ID: '', OPENVIBE_APP_SECRET: '',
        };
        const job = async (args, e = env) => {
            let doc = null;
            await runJob({ input: JSON.stringify({ kind: 'code', repo: pathToFileURL(repo).href, prompt: 'Work', task_id: TASK, ...args }),
                harness: createHarness({ env: e }), env: e, tmp, emit: () => {}, writeResult: (d) => { doc = d; } });
            return doc;
        };
        const claudeRuns = () => (fs.existsSync(ran) ? fs.readFileSync(ran, 'utf8').split('\n').filter(Boolean).length : 0);
        try {
            // The receipt cannot be written: the clone is held, private, under a name the result carries.
            const first = await job({ agent: 'codex' });
            assert.strictEqual(first.ok, false);
            const name = first.recovery.held;
            assert.ok(name && name.startsWith(`codes-held-${TASK}-`), JSON.stringify(first.recovery));
            assert.deepStrictEqual(fs.readdirSync(tmp), [name]);
            assert.strictEqual(fs.statSync(path.join(tmp, name)).mode & 0o777, 0o700);

            // Not the held clone (another machine, another name, another task, or no name): the attempt waits, runs no
            // agent, starts nothing fresh, and carries the work's whereabouts on. The held clone is untouched.
            for (const [args, reason] of [
                [{ recovery: { state: 'held', clone: `codes-held-${TASK}-elsewhere` } }, 'the held clone is not on this machine'],
                [{ recovery: { state: 'held', clone: name }, task_id: OTHER }, 'nothing names the clone the work is held in'],
                [{ recovery: { state: 'held', clone: null } }, 'nothing names the clone the work is held in'],
                [{ recovery: { state: 'held', clone: name }, repo: pathToFileURL(path.join(dir, 'nope')).href }, 'the held clone is of another repository'],
            ]) {
                const waited = await job({ agent: 'claude-code', ...args });
                assert.strictEqual(waited.ok, false);
                assert.match(waited.error, /waits/);
                assert.deepStrictEqual(waited.recovered, { state: 'pending', reason }, JSON.stringify(args));
                const carried = args.task_id ? null : args.recovery.clone;
                assert.deepStrictEqual(waited.recovery, { state: 'pending', reason, ...(carried ? { held: carried } : {}) });
                assert.strictEqual(claudeRuns(), 0, 'no agent ran over a fresh clone');
                assert.deepStrictEqual(fs.readdirSync(tmp), [name]);
            }

            // On its machine the next attempt takes the held clone over and works in it; when it fails again with a
            // store that works now, the work is saved as a receipt on the commit the first attempt started from.
            const second = await job({ agent: 'codex', recovery: { state: 'held', clone: name } }, { ...env, OPENVIBE_CODES_RECOVERY_DIR: path.join(dir, 'store') });
            assert.deepStrictEqual(second.recovered, { state: 'reused' });
            assert.strictEqual(second.recovery.state, 'saved', JSON.stringify(second.recovery));
            assert.strictEqual(second.recovery.receipt.base, origin, 'the receipt sits on the clone\'s start, not the agent\'s commit');
            assert.deepStrictEqual(fs.readdirSync(tmp), [], 'the held clone was taken over, and is gone once saved');

            // A fresh clone restores both attempts' work, the committed edit and the binary file included.
            const third = await job({ agent: 'claude-code', recovery: second.recovery.receipt }, { ...env, OPENVIBE_CODES_RECOVERY_DIR: path.join(dir, 'store') });
            assert.strictEqual(third.recovered.state, 'restored', JSON.stringify(third.recovered));
            assert.strictEqual(third.ok, true);
            assert.deepStrictEqual(third.files.map((f) => f.path).sort(), ['a.js', 'img.bin', 'log.txt']);
            assert.strictEqual(fs.readFileSync(seen, 'utf8'), 'turn\nturn\n');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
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

    done();
})().catch((e) => { console.error(e); process.exit(1); });
