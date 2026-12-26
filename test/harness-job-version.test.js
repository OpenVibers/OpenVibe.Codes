'use strict';
/**
 * A job records the exact version its agent started on (plan item 272, after doctor --prune): the agent starts from
 * tools/versions/<package>/<version> itself, not through the tools/bin link, behind a hold file naming the job. So
 * `doctor --prune` removes the versions nobody runs while other jobs are still running, and keeps the ones they started
 * on. A hold of a job that has ended counts for nothing; one that cannot be read keeps every version.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { check, done } = require('./helpers/boot');
const provision = require('../harness/provision');
const { startProcess } = require('../harness/process');

const STORE = path.join('tools', 'versions', '@anthropic-ai+claude-code');

// A stand-in npm, as in harness-versions.test.js: `view` answers the version asked, `install` writes bin/claude, which
// answers --version and otherwise runs for 30 s, as an agent at work does.
function setup() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ovc-jobver-'));
    const npm = path.join(root, 'fake-npm');
    fs.writeFileSync(npm, `#!/bin/sh
if [ "$1" = "view" ]; then
  ver="\${2##*@}"
  echo "{\\"version\\":\\"$ver\\",\\"dist.tarball\\":\\"https://registry.npmjs.org/@anthropic-ai/claude-code/-/claude-code-$ver.tgz\\"}"
  exit 0
fi
prefix=""; spec=""
while [ $# -gt 0 ]; do [ "$1" = "--prefix" ] && { prefix="$2"; shift; }; spec="$1"; shift; done
ver="\${spec##*@}"
mkdir -p "$prefix/bin"
printf '#!/bin/sh\\n[ "$1" = "--version" ] && { echo "%s (Claude Code)"; exit 0; }\\nsleep 30\\n' "$ver" > "$prefix/bin/claude"
chmod +x "$prefix/bin/claude"
`, { mode: 0o755 });
    const env = provision.withTools({ OPENVIBE_CODES_HOME: root, HOME: root, PATH: '/usr/bin:/bin', OPENVIBE_CODES_NPM: npm });
    const up = (v) => assert.equal(provision.upgrade('claude-code', env, { to: v }).ok, true, v);
    for (const v of ['1.0.0', '1.10.0', '1.9.0']) up(v);
    const store = path.join(root, STORE);
    const row = () => provision.prune(env).agents.find((a) => a.id === 'claude-code');
    const holds = () => { try { return fs.readdirSync(path.join(store, '.held')).filter((n) => !n.startsWith('.')); } catch { return []; } };
    return { root, env, up, store, row, holds };
}

(async () => {
    await check('while a job runs, prune removes the versions nobody runs and keeps the one the job started on', async () => {
        const { root, env, up, store, row, holds } = setup();
        const job = startProcess({ cmd: 'claude', args: ['-p', 'fix it'], cwd: root, env, graceMs: 200 });
        try {
            assert.ok(job.child && job.child.pid, 'the agent started');
            const cmdline = fs.readFileSync(`/proc/${job.child.pid}/cmdline`, 'utf8').split('\0');
            assert.ok(cmdline.includes(path.join(store, '1.9.0', 'bin', 'claude')), `it runs from its version's own path: ${cmdline}`);
            assert.equal(holds().length, 1);
            const hold = JSON.parse(fs.readFileSync(path.join(store, '.held', holds()[0]), 'utf8'));
            assert.deepEqual([hold.version, hold.pid], ['1.9.0', process.pid], 'the job recorded the version it started on');
            up('2.0.0');
            const r = row();
            assert.deepEqual(r.removed, ['1.10.0', '1.0.0'], JSON.stringify(r));
            assert.deepEqual(r.kept.map((k) => k.version), ['1.9.0']);
            assert.match(r.kept[0].why, new RegExp(`a job started on it is still running \\(pid ${process.pid}\\)`));
            assert.ok(fs.existsSync(path.join(store, '1.9.0', 'bin', 'claude')), 'the running job keeps its files');
        } finally {
            job.cancel();
            await job.done;
        }
        assert.deepEqual(holds(), [], 'its hold goes when its tree has stopped');
        assert.deepEqual(row().removed, ['1.9.0'], 'once the job ends, its version goes');
        assert.deepEqual(fs.readdirSync(store).filter((n) => !n.startsWith('.')), ['2.0.0']);
        fs.rmSync(root, { recursive: true, force: true });
    });

    await check('a job that read the link just before an upgrade keeps that version, even if it records it mid-prune', () => {
        const { root, env, up, row } = setup();
        const on = provision.startOn('claude', env);
        assert.equal(on.version, '1.9.0');
        up('2.0.0');
        assert.deepEqual(row().kept.map((k) => k.version), ['1.9.0'], 'held before the agent even spawned');
        on.release();
        // A job recording 1.10.0 between prune's check and its delete: prune sees it after the rename, and puts it back.
        up('1.10.0');
        up('2.0.0');
        const rename = fs.renameSync;
        let late = null;
        fs.renameSync = function (from, to) {
            rename.call(fs, from, to);
            if (!late && /\.removing-1\.10\.0-/.test(String(to))) {
                fs.mkdirSync(path.join(root, STORE, '.held'), { recursive: true });
                late = path.join(root, STORE, '.held', `${process.pid}-0123456789ab.json`);
                fs.writeFileSync(late, JSON.stringify({ version: '1.10.0', pid: process.pid, start: null }));
            }
        };
        let r;
        try { r = row(); } finally { fs.renameSync = rename; }
        assert.ok(late, 'the late hold was written');
        assert.deepEqual(r.kept.map((k) => [k.version, k.why]), [['1.10.0', `a job started on it while it was being removed (pid ${process.pid})`]]);
        assert.ok(fs.existsSync(path.join(root, STORE, '1.10.0', 'bin', 'claude')), 'put back whole');
        fs.rmSync(root, { recursive: true, force: true });
    });

    await check('a hold of an ended job counts for nothing; one that cannot be read keeps every version', async () => {
        const { root, env, up, store, row, holds } = setup();
        up('2.0.0');
        const held = path.join(store, '.held');
        fs.mkdirSync(held);
        const ended = await new Promise((resolve) => { const c = require('node:child_process').spawn('true'); c.once('exit', () => resolve(c.pid)); });
        fs.writeFileSync(path.join(held, `${ended}-aaaaaaaaaaaa.json`), JSON.stringify({ version: '1.9.0', pid: ended, start: null }));
        fs.writeFileSync(path.join(held, `${process.pid}-bbbbbbbbbbbb.json`), JSON.stringify({ version: '1.10.0', pid: process.pid, start: '1' }));
        fs.writeFileSync(path.join(held, `${process.pid}-cccccccccccc.json`), '{"version":');
        const rename = fs.renameSync;
        const moved = [];
        fs.renameSync = function (from, to) { if (/\.removing-/.test(String(to))) moved.push(to); return rename.call(fs, from, to); };
        let kept;
        try { kept = row(); } finally { fs.renameSync = rename; }
        assert.deepEqual([kept.removed, moved], [[], []], 'not one version is even moved');
        assert.ok(kept.kept.every((k) => k.why === 'the versions running jobs started on could not be read: try again'), JSON.stringify(kept));
        fs.rmSync(path.join(held, `${process.pid}-cccccccccccc.json`));
        assert.deepEqual(row().removed, ['1.10.0', '1.9.0', '1.0.0'], 'a pid that is gone, or reused by a later process, held nothing');
        assert.deepEqual(holds(), [], 'and those holds are cleared');
        // A hold that cannot be written: the agent starts through the link, as before, and prune keeps every version.
        up('2.1.0');
        fs.rmSync(held, { recursive: true });
        fs.writeFileSync(held, '');
        const on = provision.startOn('claude', env);
        assert.deepEqual([on.cmd, on.version], ['claude', null]);
        assert.deepEqual(row().removed, [], 'a .held that is not a folder keeps them all');
        fs.rmSync(root, { recursive: true, force: true });
    });

    await check('an unreadable hold of an ended job is cleared, and one that cannot be cleared does not stop prune', async () => {
        const { root, up, store, row, holds } = setup();
        up('2.0.0');
        const held = path.join(store, '.held');
        fs.mkdirSync(held);
        const ended = await new Promise((resolve) => { const c = require('node:child_process').spawn('true'); c.once('exit', () => resolve(c.pid)); });
        // A crash after the rename can leave a hold empty: its name still says whose it was.
        fs.writeFileSync(path.join(held, `${ended}-dddddddddddd.json`), '');
        const r = row();
        assert.deepEqual(r.removed, ['1.10.0', '1.9.0', '1.0.0'], JSON.stringify(r));
        assert.deepEqual(holds(), [], 'the ended job\'s empty hold is cleared');
        // A stale hold in a .held this user cannot write: it still counts for nothing, and prune goes on.
        up('2.1.0');
        fs.writeFileSync(path.join(held, `${ended}-eeeeeeeeeeee.json`), JSON.stringify({ version: '2.0.0', pid: ended, start: '1' }));
        fs.chmodSync(held, 0o555);
        let locked;
        try {
            let writable = true;
            try { fs.writeFileSync(path.join(held, '.probe'), ''); fs.rmSync(path.join(held, '.probe')); } catch { writable = false; }
            locked = writable ? null : provision.prune(provision.withTools({ OPENVIBE_CODES_HOME: root, HOME: root, PATH: '/usr/bin:/bin' }));
        } finally { fs.chmodSync(held, 0o755); }
        if (locked) {
            assert.equal(locked.ok, true, JSON.stringify(locked));
            assert.deepEqual(locked.agents.find((a) => a.id === 'claude-code').removed, ['2.0.0']);
        }
        fs.rmSync(root, { recursive: true, force: true });
    });

    await check('a hold does not outweigh a process prune cannot look into: every old version stays', () => {
        const { root, env, up, store } = setup();
        const on = provision.startOn('claude', env);
        assert.equal(on.version, '1.9.0');
        up('2.0.0');
        // A /proc with this job (its real start time, so its hold counts) and one process whose mapped files are closed.
        const proc = path.join(root, 'proc');
        const uid = process.getuid();
        const fake = (pid, { exe, cmdline, closed = false }) => {
            const dir = path.join(proc, String(pid));
            fs.mkdirSync(dir, { recursive: true });
            fs.symlinkSync(exe, path.join(dir, 'exe'));
            fs.symlinkSync('/srv', path.join(dir, 'cwd'));
            fs.writeFileSync(path.join(dir, 'cmdline'), `${cmdline.join('\0')}\0`);
            fs.writeFileSync(path.join(dir, 'maps'), '');
            fs.writeFileSync(path.join(dir, 'status'), `Uid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
            fs.copyFileSync(`/proc/${process.pid}/stat`, path.join(dir, 'stat'));
            if (closed) fs.chmodSync(path.join(dir, 'maps'), 0o000);
            return dir;
        };
        fake(process.pid, { exe: process.execPath, cmdline: ['node', 'job'] });
        const closed = fake(4242, { exe: '/usr/bin/node', cmdline: ['node'], closed: true });
        assert.throws(() => fs.readFileSync(path.join(closed, 'maps')), { code: 'EACCES' }, 'maps must be closed to this test');
        try {
            const r = provision.prune(env, { procRoot: proc }).agents.find((a) => a.id === 'claude-code');
            assert.deepEqual([r.removed, r.kept.map((k) => k.version)], [[], ['1.10.0', '1.9.0', '1.0.0']], JSON.stringify(r));
            assert.ok(r.kept.every((k) => /cannot be looked into \(pid 4242: EACCES\)/.test(k.why)), JSON.stringify(r));
            assert.deepEqual(fs.readdirSync(store).filter((n) => !n.startsWith('.')).sort(), ['1.0.0', '1.10.0', '1.9.0', '2.0.0']);
            // Once that process is gone, the hold keeps only its own version.
            fs.chmodSync(path.join(closed, 'maps'), 0o644);
            fs.rmSync(closed, { recursive: true });
            const after = provision.prune(env, { procRoot: proc }).agents.find((a) => a.id === 'claude-code');
            assert.deepEqual([after.removed, after.kept.map((k) => k.version)], [['1.10.0', '1.0.0'], ['1.9.0']], JSON.stringify(after));
        } finally {
            on.release();
            try { fs.chmodSync(path.join(closed, 'maps'), 0o644); } catch { /* already removed */ }
        }
        fs.rmSync(root, { recursive: true, force: true });
    });

    await check('an ACP agent run from its link starts the same way: from its version, held while it runs', async () => {
        const { acpAgent } = require('../harness/adapters/acp');
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ovc-jobver-'));
        const store = path.join(root, 'tools', 'versions', 'goose');
        const bin = path.join(store, '4.0.0', 'bin', 'goose');
        const said = path.join(root, 'said');
        fs.mkdirSync(path.dirname(bin), { recursive: true });
        fs.writeFileSync(bin, `#!/bin/sh\n{ echo "$0"; ls "${path.join(store, '.held')}"; } > "${said}"\nexec "${process.execPath}" "${path.join(__dirname, 'fixtures', 'acp-mock-agent.js')}"\n`, { mode: 0o755 });
        fs.mkdirSync(path.join(root, 'tools', 'bin'));
        fs.symlinkSync(bin, path.join(root, 'tools', 'bin', 'goose'));
        const work = path.join(root, 'work');
        fs.mkdirSync(work);
        fs.writeFileSync(path.join(work, 'note.txt'), 'hello\n');
        const agent = acpAgent({ id: 'goose', name: 'Goose', cmd: path.join(root, 'tools', 'bin', 'goose'), env: { MOCK_ACP_LOG: path.join(root, 'log') } });
        const events = [];
        for await (const e of agent.start({ prompt: 'do it', cwd: work, permission: 'edit' }, { env: {} })) events.push(e);
        assert.equal(events.find((e) => e.type === 'result').is_error, false);
        const [ran, hold] = fs.readFileSync(said, 'utf8').trim().split('\n');
        assert.equal(ran, bin, 'started from its version, not through the link');
        assert.match(String(hold), new RegExp(`^${process.pid}-[0-9a-f]{12}\\.json$`), 'held while it ran');
        assert.deepEqual(fs.readdirSync(path.join(store, '.held')), [], 'let go when it closed');
        fs.rmSync(root, { recursive: true, force: true });
    });

    await check('anything not a side-by-side harness link starts as given', () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ovc-jobver-'));
        assert.deepEqual([provision.startOn('sh', { PATH: '/usr/bin:/bin' }).cmd, provision.startOn('sh', { PATH: '/usr/bin:/bin' }).version], ['sh', null]);
        assert.equal(provision.startOn('./claude', { PATH: root }).cmd, './claude');
        assert.equal(provision.startOn('missing-agent', { PATH: root }).cmd, 'missing-agent');
        fs.rmSync(root, { recursive: true, force: true });
    });
    done();
})();
