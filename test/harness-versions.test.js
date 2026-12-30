'use strict';
/**
 * `openvibe-codes doctor` shows each npm harness's version, npm's newest distributable build and the older versions kept
 * side by side, and `doctor --prune` removes the older ones once no running process uses them (plan item 272, after
 * upgrade() and side-by-side install). The version the link runs always stays; so does a version a job runs from, and
 * every old version while a job started through the link is still running; where running jobs cannot be seen, nothing
 * is removed.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { check, done } = require('./helpers/boot');
const provision = require('../harness/provision');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ovc-vers-'));

// A stand-in npm: `view <pkg>@<v>` answers <root>/latest for latest (2.0.0 when absent); `install -g --prefix <dir>
// <pkg>@<v>` writes <dir>/bin/claude, which prints its version. Every call writes its arguments and env to <dumps>/npm-<n>.
function fakeNpm(root) {
    const dumps = path.join(root, 'dumps');
    fs.mkdirSync(dumps);
    const npm = path.join(root, 'fake-npm');
    fs.writeFileSync(npm, `#!/bin/sh
{ echo "ARGS: $*"; env; } > "${dumps}/npm-$$"
latest=2.0.0; [ -f "${root}/latest" ] && latest="$(cat "${root}/latest")"
if [ "$1" = "view" ]; then
  ver="\${2##*@}"; [ "$ver" = "latest" ] && ver="$latest"
  echo "{\\"version\\":\\"$ver\\",\\"dist.tarball\\":\\"https://registry.npmjs.org/@anthropic-ai/claude-code/-/claude-code-$ver.tgz\\"}"
  exit 0
fi
prefix=""; spec=""
while [ $# -gt 0 ]; do [ "$1" = "--prefix" ] && { prefix="$2"; shift; }; spec="$1"; shift; done
ver="\${spec##*@}"; case "$ver" in *.*.*) ;; *) ver="$latest";; esac
mkdir -p "$prefix/bin"
printf '#!/bin/sh\\necho "%s (Claude Code)"\\n' "$ver" > "$prefix/bin/claude"
chmod +x "$prefix/bin/claude"
`, { mode: 0o755 });
    return { npm, dumps };
}

const SECRETS = { ANTHROPIC_API_KEY: 'sk-ant-TEST-ONLY', OPENVIBE_LOCKER_TOKEN: 'locker-TEST-ONLY' };
const views = (dumps) => fs.readdirSync(dumps).map((f) => fs.readFileSync(path.join(dumps, f), 'utf8')).filter((t) => /^ARGS: view /.test(t));
const CLI = path.join(__dirname, '..', 'bin', 'openvibe-codes.js');

function setup() {
    const root = tmp();
    const { npm, dumps } = fakeNpm(root);
    const env = provision.withTools({ OPENVIBE_CODES_HOME: root, HOME: root, PATH: '/usr/bin:/bin', OPENVIBE_CODES_NPM: npm, ...SECRETS });
    for (const v of ['1.0.0', '1.10.0', '1.9.0']) assert.equal(provision.upgrade('claude-code', env, { to: v }).ok, true, v);
    const store = path.join(root, 'tools', 'versions', '@anthropic-ai+claude-code');
    return { root, dumps, env, store, link: path.join(root, 'tools', 'bin', 'claude') };
}

// A /proc of one process, with the given program, folder, command line and (when given) environment.
function fakeProc(root, { exe, cwd, cmdline, environ }) {
    const dir = path.join(root, 'proc', '4242');
    fs.mkdirSync(dir, { recursive: true });
    if (exe) fs.symlinkSync(exe, path.join(dir, 'exe'));
    if (cwd) fs.symlinkSync(cwd, path.join(dir, 'cwd'));
    fs.writeFileSync(path.join(dir, 'cmdline'), `${(cmdline || []).join('\0')}\0`);
    fs.writeFileSync(path.join(dir, 'maps'), '7f00-7f01 r-xp 00000000 fd:01 1 /usr/lib/libc.so.6\n');
    if (environ) fs.writeFileSync(path.join(dir, 'environ'), `${Object.entries(environ).map(([k, v]) => `${k}=${v}`).join('\0')}\0`);
    return path.join(root, 'proc');
}

(async () => {
    await check('doctor\'s versions: the one the link runs, npm\'s newest build, and the older ones on disk, newest first', () => {
        const { root, dumps, env } = setup();
        fs.writeFileSync(path.join(root, 'latest'), '2.0.0');
        const before = views(dumps).length;
        const local = provision.versions('claude-code', env);
        assert.deepEqual(local, { current: '1.9.0', in_place: false, newest: null, older: ['1.10.0', '1.0.0'], left_in_place: null, upgrade: null });
        assert.equal(views(dumps).length, before, 'without latest, npm is not asked');
        const cache = new Map();
        const full = provision.versions('claude-code', env, { latest: true, cache });
        assert.deepEqual([full.newest, full.upgrade], ['2.0.0', 'openvibe-codes upgrade claude-code']);
        assert.equal(provision.versions('claude-other', env, { latest: true, cache }).newest, '2.0.0', 'one package, asked once');
        assert.equal(views(dumps).length, before + 1);
        for (const call of views(dumps).slice(before)) for (const secret of Object.values(SECRETS)) assert.ok(!call.includes(secret), 'npm view never sees a key');
        fs.writeFileSync(path.join(root, 'latest'), '1.9.0');
        assert.equal(provision.versions('claude-code', env, { latest: true }).upgrade, null, 'up to date: nothing to run');
        assert.equal(provision.versions('aider', env), null, 'not an npm harness');
        assert.equal(provision.versions('codex', env, { latest: true }).current, null, 'not installed');
        fs.rmSync(root, { recursive: true, force: true });
    });

    await check('prune keeps the version a running job uses and the linked one, and removes the rest', async () => {
        const { root, env, store, link } = setup();
        // A real process whose working folder is inside 1.10.0, as a job running from that copy has.
        const job = spawn('sleep', ['30'], { cwd: path.join(store, '1.10.0'), stdio: 'ignore' });
        try {
            const r = provision.prune(env);
            assert.equal(r.ok, true, JSON.stringify(r));
            const row = r.agents.find((a) => a.id === 'claude-code');
            assert.deepEqual(row.removed, ['1.0.0']);
            assert.deepEqual(row.kept.map((k) => k.version), ['1.10.0']);
            assert.match(row.kept[0].why, new RegExp(`a job is using it \\(pid ${job.pid}\\)`));
            assert.ok(!fs.existsSync(path.join(store, '1.0.0')), '1.0.0 is gone');
            assert.equal(spawnSync(link, ['--version'], { encoding: 'utf8' }).stdout.trim(), '1.9.0 (Claude Code)', 'the linked one still runs');
            assert.deepEqual(fs.readdirSync(store).sort(), ['1.10.0', '1.9.0'], 'no removing folder is left behind');
        } finally {
            job.kill('SIGKILL');
            await new Promise((resolve) => job.once('exit', resolve));
        }
        const after = provision.prune(env);
        assert.deepEqual(after.agents.find((a) => a.id === 'claude-code').removed, ['1.10.0'], 'once the job ends, it goes');
        assert.deepEqual(provision.versions('claude-code', env).older, []);
        fs.rmSync(root, { recursive: true, force: true });
    });

    await check('a job started through the link keeps every old version; no /proc removes nothing', () => {
        const { root, env, store, link } = setup();
        const viaLink = provision.prune(env, { procRoot: fakeProc(root, { exe: '/usr/bin/node', cwd: '/srv', cmdline: ['node', link, '-p', 'fix it'] }) });
        const row = viaLink.agents.find((a) => a.id === 'claude-code');
        assert.deepEqual([row.removed, row.kept.map((k) => k.version)], [[], ['1.10.0', '1.0.0']]);
        assert.match(row.kept[0].why, /started through claude is still running \(pid 4242\): try again when it ends/);
        fs.rmSync(path.join(root, 'proc'), { recursive: true });
        const byProgram = provision.prune(env, { procRoot: fakeProc(root, { exe: path.join(store, '1.0.0', 'bin', 'claude'), cwd: '/srv' }) });
        assert.deepEqual(byProgram.agents[0].removed, ['1.10.0'], 'a program inside a version keeps that one only');
        const none = provision.prune(env, { procRoot: path.join(root, 'no-proc') });
        assert.deepEqual([none.ok, none.error], [false, 'the running jobs cannot be seen here (no /proc): nothing was removed']);
        assert.ok(fs.existsSync(path.join(store, '1.0.0')), 'nothing was removed');
        fs.rmSync(root, { recursive: true, force: true });
    });

    await check('a process that cannot be looked into keeps every old version, unless /proc says why it is closed', () => {
        const { root, env, store } = setup();
        const uid = process.getuid();
        const proc = (opts, { closed = [], status = null } = {}) => {
            fs.rmSync(path.join(root, 'proc'), { recursive: true, force: true });
            const at = fakeProc(root, opts);
            if (status) fs.writeFileSync(path.join(at, '4242', 'status'), status);
            for (const f of closed) fs.chmodSync(path.join(at, '4242', f), 0o000);
            for (const f of closed) assert.throws(() => fs.readFileSync(path.join(at, '4242', f)), { code: 'EACCES' }, `${f} must be closed to this test`);
            return at;
        };
        const kept = (r) => { const row = r.agents.find((a) => a.id === 'claude-code'); return [r.ok, row.removed, row.kept.map((k) => k.version)]; };
        // The runner's own process whose mapped files cannot be read (EACCES): it may be running 1.0.0 from them.
        const mine = provision.prune(env, { procRoot: proc({ exe: '/usr/bin/node', cwd: '/srv', cmdline: ['node'] }, { closed: ['maps'], status: `Uid:\t${uid}\t${uid}\t${uid}\t${uid}\n` }) });
        assert.deepEqual(kept(mine), [true, [], ['1.10.0', '1.0.0']]);
        assert.match(mine.agents[0].kept[1].why, /cannot be looked into \(pid 4242: EACCES\), so it may be using it: try again when it ends/);
        // No status to say whose it is: the same.
        assert.deepEqual(kept(provision.prune(env, { procRoot: proc({ exe: '/usr/bin/node', cwd: '/srv', cmdline: ['node'] }, { closed: ['maps'] }) })), [true, [], ['1.10.0', '1.0.0']]);
        // Another user's process (its details closed, its command line open): judged by its command line.
        const other = `Uid:\t${uid + 1}\t${uid + 1}\t${uid + 1}\t${uid + 1}\n`;
        assert.deepEqual(kept(provision.prune(env, { procRoot: proc({ exe: '/usr/bin/node', cwd: '/srv', cmdline: ['node', '/sandbox/codes/tools/bin/claude'] }, { closed: ['maps'], status: other }) })),
            [true, [], ['1.10.0', '1.0.0']], 'its command line runs the agent through the link');
        assert.deepEqual(kept(provision.prune(env, { procRoot: proc({ exe: '/usr/bin/node', cwd: '/srv', cmdline: ['node'] }, { closed: ['maps', 'cmdline'], status: other }) })),
            [true, [], ['1.10.0', '1.0.0']], 'and one whose command line is closed too may be running anything');
        assert.deepEqual(fs.readdirSync(store).sort(), ['1.0.0', '1.10.0', '1.9.0'], 'nothing was removed');
        const unrelated = provision.prune(env, { procRoot: proc({ exe: '/usr/bin/node', cwd: '/srv', cmdline: ['/usr/bin/ssh-agent'] }, { closed: ['maps'], status: other }) });
        assert.deepEqual(kept(unrelated), [true, ['1.10.0', '1.0.0'], []], 'another user\'s unrelated process does not hold the versions');
        fs.rmSync(root, { recursive: true, force: true });
    });

    await check('a job that sees the runner\'s folder at another path (a Link job\'s /sandbox) still counts', () => {
        const { root, env, store } = setup();
        const at = (opts) => { fs.rmSync(path.join(root, 'proc'), { recursive: true, force: true }); return fakeProc(root, opts); };
        const viaLink = provision.prune(env, { procRoot: at({ exe: '/usr/bin/node', cwd: '/sandbox/work', cmdline: ['node', '/sandbox/codes/tools/bin/claude', '-p', 'fix it'] }) });
        assert.deepEqual([viaLink.agents[0].removed, viaLink.agents[0].kept.map((k) => k.version)], [[], ['1.10.0', '1.0.0']]);
        assert.match(viaLink.agents[0].kept[0].why, /started through claude is still running \(pid 4242\)/);
        const relative = provision.prune(env, { procRoot: at({ exe: '/usr/bin/node', cwd: '/sandbox/codes/tools/bin', cmdline: ['node', './claude'] }) });
        assert.deepEqual(relative.agents[0].removed, [], 'started as ./claude from tools/bin');
        const fromCopy = provision.prune(env, { procRoot: at({ exe: '/sandbox/codes/tools/versions/@anthropic-ai+claude-code/1.0.0/bin/claude', cwd: '/sandbox/work' }) });
        assert.deepEqual([fromCopy.agents[0].removed, fromCopy.agents[0].kept.map((k) => k.version)], [['1.10.0'], ['1.0.0']], 'a program in the sandbox\'s 1.0.0 keeps 1.0.0');
        assert.deepEqual(fs.readdirSync(store).sort(), ['1.0.0', '1.9.0']);
        fs.rmSync(root, { recursive: true, force: true });
    });

    await check('a job that renamed itself (Claude Code sets process.title) keeps the version it started on', async () => {
        const { root, env, store, link } = setup();
        const row = (r) => r.agents.find((a) => a.id === 'claude-code');
        const stop = async (child) => { child.kill('SIGKILL'); await new Promise((resolve) => child.once('exit', resolve)); };
        // The real /proc entries of this test's own processes only, so nothing else running on the machine decides.
        const only = (...pids) => {
            const at = path.join(root, `proc-${pids.join('-')}`);
            fs.mkdirSync(at, { recursive: true });
            fs.symlinkSync('/proc/self', path.join(at, 'self'));
            for (const pid of pids) fs.symlinkSync(`/proc/${pid}`, path.join(at, String(pid)));
            return at;
        };
        assert.equal(provision.upgrade('claude-code', env, { to: '1.0.0' }).ok, true);
        // 1.0.0 as Claude Code's cli.js behaves: node, then process.title = "claude", which overwrites /proc/<pid>/cmdline.
        fs.writeFileSync(path.join(store, '1.0.0', 'bin', 'claude'), `#!${process.execPath}\n`
            + 'if (process.argv[2] === \'--version\') { console.log(\'1.0.0 (Claude Code)\'); process.exit(0); }\n'
            + 'process.title = \'claude\';\nprocess.stdout.write(\'ready\\n\');\nsetInterval(() => {}, 1000);\n', { mode: 0o755 });
        // As the adapter starts it: `claude` found on PATH, tools/bin first, in the job's own folder.
        const job = spawn('claude', ['-p', 'fix it'], { env, cwd: root, stdio: ['ignore', 'pipe', 'ignore'] });
        try {
            await new Promise((resolve, reject) => { job.stdout.once('data', resolve); job.once('error', reject); });
            const shown = fs.readFileSync(`/proc/${job.pid}/cmdline`, 'utf8');
            assert.ok(!shown.includes(link) && !shown.includes(store), `the job no longer shows the link or the copy it runs: ${JSON.stringify(shown)}`);
            assert.equal(provision.upgrade('claude-code', env, { to: '1.9.0' }).ok, true);
            const r = row(provision.prune(env, { procRoot: only(job.pid) }));
            assert.deepEqual([r.removed, r.kept.map((k) => k.version)], [[], ['1.10.0', '1.0.0']]);
            assert.match(r.kept[1].why, new RegExp(`started through claude is still running \\(pid ${job.pid}\\)`));
            assert.ok(fs.existsSync(path.join(store, '1.0.0', 'bin', 'claude')), 'the copy the job runs is still there');
        } finally { await stop(job); }
        // A process that names its program, with tools/bin on its PATH too (a login shell, -sleep here), is no job.
        const shell = spawn('sleep', ['30'], { argv0: '-sleep', env, cwd: root, stdio: 'ignore' });
        try {
            assert.equal(fs.readFileSync(`/proc/${shell.pid}/cmdline`, 'utf8').split('\0')[0], '-sleep');
            assert.deepEqual(row(provision.prune(env, { procRoot: only(job.pid, shell.pid) })).removed, ['1.10.0', '1.0.0'], 'once the job ends, the older versions go');
        } finally { await stop(shell); }
        assert.deepEqual(fs.readdirSync(store), ['1.9.0']);
        fs.rmSync(root, { recursive: true, force: true });
    });

    await check('a renamed process: a runner\'s tools/bin on its PATH (at /sandbox too) keeps the versions, an unreadable environment too', () => {
        const { root, env, store } = setup();
        const at = (opts, closed = false) => {
            fs.rmSync(path.join(root, 'proc'), { recursive: true, force: true });
            const procRoot = fakeProc(root, opts);
            if (closed) {
                fs.chmodSync(path.join(procRoot, '4242', 'environ'), 0o000);
                assert.throws(() => fs.readFileSync(path.join(procRoot, '4242', 'environ')), { code: 'EACCES' }, 'environ must be closed to this test');
            }
            return procRoot;
        };
        const renamed = { exe: '/usr/bin/node', cwd: '/sandbox/work', cmdline: ['claude', '', ''] };
        const sandboxed = provision.prune(env, { procRoot: at({ ...renamed, environ: { HOME: '/sandbox', PATH: '/sandbox/codes/tools/bin:/usr/bin' } }) });
        assert.deepEqual([sandboxed.agents[0].removed, sandboxed.agents[0].kept.map((k) => k.version)], [[], ['1.10.0', '1.0.0']]);
        assert.match(sandboxed.agents[0].kept[0].why, /started through claude is still running \(pid 4242\)/);
        const unreadable = provision.prune(env, { procRoot: at({ ...renamed, environ: { PATH: '/usr/bin' } }, true) });
        assert.match(unreadable.agents[0].kept[0].why, /cannot be looked into \(pid 4242: EACCES\)/);
        assert.deepEqual(fs.readdirSync(store).sort(), ['1.0.0', '1.10.0', '1.9.0'], 'nothing was removed');
        // npm renames itself too; another tool's tools/bin on its PATH (an Android SDK's) does not make it a job.
        const npmTitle = provision.prune(env, { procRoot: at({ exe: '/usr/bin/node', cwd: '/srv', cmdline: ['npm'], environ: { PATH: '/opt/android/sdk/tools/bin:/usr/bin' } }) });
        assert.deepEqual(npmTitle.agents[0].removed, ['1.10.0', '1.0.0'], 'a renamed process without this runner\'s tools/bin on its PATH is no job');
        fs.rmSync(root, { recursive: true, force: true });
    });

    await check('a process with no memory left (a zombie not yet reaped, or one exiting) runs nothing: prune goes on', async () => {
        const { root, env, store } = setup();
        const row = (r) => r.agents.find((a) => a.id === 'claude-code');
        // A real zombie: the parent forks a child that exits at once, waits for it with WNOWAIT (which returns only once
        // the child is a zombie, and leaves it unreaped), says its pid and becomes sleep, which never reaps it. The end
        // of the pipe alone is not enough: a child closes its files while it exits, before the kernel makes it a zombie.
        const parent = spawn('python3', ['-I', '-c', [
            'import os',
            'p = os.fork()',
            'if p == 0: os._exit(0)',
            'os.waitid(os.P_PID, p, os.WEXITED | os.WNOWAIT)',
            'print(p, flush=True)',
            'os.dup2(os.open(os.devnull, os.O_WRONLY), 1)',
            "os.execvp('sleep', ['sleep', '30'])",
        ].join('\n')], { stdio: ['ignore', 'pipe', 'ignore'] });
        let said = '';
        parent.stdout.on('data', (d) => { said += d; });
        await new Promise((resolve) => parent.stdout.once('end', resolve));
        const zombie = said.trim();
        try {
            // The pipe ends when `true` closes its files, a step before the kernel marks it a zombie: until then it reads
            // R (memory already gone). So read again, a turn of the event loop at a time and no timer, until it is Z.
            const stateOf = (s) => s.slice(s.lastIndexOf(')') + 2)[0];
            let stat = fs.readFileSync(`/proc/${zombie}/stat`, 'utf8');
            for (let turn = 0; stateOf(stat) !== 'Z' && turn < 10000; turn++) {
                await new Promise((resolve) => setImmediate(resolve));
                stat = fs.readFileSync(`/proc/${zombie}/stat`, 'utf8');
            }
            assert.equal(stat.slice(stat.lastIndexOf(')') + 2)[0], 'Z', `the test needs a zombie: ${stat}`);
            assert.throws(() => fs.readFileSync(`/proc/${zombie}/environ`), { code: 'EACCES' }, '/proc gives a zombie\'s environ to root');
            // The real /proc entry of the zombie only, so nothing else running on the machine decides.
            const at = path.join(root, 'proc-zombie');
            fs.mkdirSync(at);
            fs.symlinkSync('/proc/self', path.join(at, 'self'));
            fs.symlinkSync(`/proc/${zombie}`, path.join(at, zombie));
            const r = row(provision.prune(env, { procRoot: at }));
            assert.deepEqual([r.removed, r.kept], [['1.10.0', '1.0.0'], []], JSON.stringify(r));
        } finally {
            parent.kill('SIGKILL');
            await new Promise((resolve) => (parent.exitCode !== null || parent.signalCode ? resolve() : parent.once('exit', resolve)));
        }
        assert.deepEqual(fs.readdirSync(store), ['1.9.0']);
        fs.rmSync(root, { recursive: true, force: true });

        // One exiting, before it is a zombie: its program and mapped files are gone and its environ is root's.
        const exiting = (maps) => {
            const s = setup();
            const dir = path.join(s.root, 'proc', '4242');
            fs.mkdirSync(dir, { recursive: true });
            fs.symlinkSync('/srv', path.join(dir, 'cwd'));
            fs.writeFileSync(path.join(dir, 'cmdline'), '');
            fs.writeFileSync(path.join(dir, 'maps'), maps);
            fs.writeFileSync(path.join(dir, 'stat'), '4242 (claude) R 1 4242 4242 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 100');
            fs.writeFileSync(path.join(dir, 'environ'), '', { mode: 0o000 });
            assert.throws(() => fs.readFileSync(path.join(dir, 'environ')), { code: 'EACCES' }, 'environ must be closed to this test');
            const r = row(provision.prune(s.env, { procRoot: path.join(s.root, 'proc') }));
            fs.rmSync(s.root, { recursive: true, force: true });
            return r;
        };
        const gone = exiting('');
        assert.deepEqual([gone.removed, gone.kept], [['1.10.0', '1.0.0'], []], JSON.stringify(gone));
        // The same process with its memory still there (mapped files, a hidden environment) is one prune cannot look into.
        const hidden = exiting('7f00-7f01 r-xp 00000000 fd:01 1 /usr/lib/libc.so.6\n');
        assert.deepEqual([hidden.removed, hidden.kept.map((k) => k.version)], [[], ['1.10.0', '1.0.0']], JSON.stringify(hidden));
        assert.match(hidden.kept[0].why, /cannot be looked into \(pid 4242: EACCES\)/);
    });

    await check('the CLI: doctor shows the versions and the next step, and doctor --prune removes and says so', () => {
        const { root, dumps, env, store } = setup();
        fs.writeFileSync(path.join(root, 'latest'), '2.0.0');
        const text = spawnSync(process.execPath, [CLI, 'doctor'], { env, encoding: 'utf8', timeout: 60_000 });
        assert.match(text.stdout, /version 1\.9\.0 · newest 2\.0\.0: openvibe-codes upgrade claude-code · older on disk: 1\.10\.0, 1\.0\.0 \(openvibe-codes doctor --prune\)/);
        const before = views(dumps).length;
        const offline = spawnSync(process.execPath, [CLI, 'doctor', '--offline', '--json'], { env, encoding: 'utf8', timeout: 60_000 });
        assert.equal(offline.status, 0, offline.stderr);
        const doc = JSON.parse(offline.stdout);
        assert.deepEqual(doc.agents.find((a) => a.id === 'claude-code').versions.older, ['1.10.0', '1.0.0']);
        assert.equal(doc.pruned, undefined, 'nothing is removed unless asked');
        assert.equal(views(dumps).length, before, '--offline asks npm nothing');
        const pruned = spawnSync(process.execPath, [CLI, 'doctor', '--prune', '--offline'], { env, encoding: 'utf8', timeout: 60_000 });
        assert.match(pruned.stdout, /removed claude-code 1\.10\.0\nremoved claude-code 1\.0\.0/);
        assert.deepEqual(fs.readdirSync(store), ['1.9.0']);
        const again = spawnSync(process.execPath, [CLI, 'doctor', '--prune', '--offline'], { env, encoding: 'utf8', timeout: 60_000 });
        assert.match(again.stdout, /no older versions to remove/);
        fs.rmSync(root, { recursive: true, force: true });
    });
    await check('doctor --prune --options: the older versions go and every agent\'s options are still checked, in one run', () => {
        const { root, env, store } = setup();
        // The stand-in claude answers its version to everything, so its help lists no option at all: --options reads that
        // as a help it could not read, never a pass, and doctor exits 1; the prune it was asked for still happens.
        const json = spawnSync(process.execPath, [CLI, 'doctor', '--prune', '--options', '--offline', '--json'], { env, encoding: 'utf8', timeout: 60_000 });
        const doc = JSON.parse(json.stdout);
        assert.deepEqual(doc.pruned.agents.find((a) => a.id === 'claude-code').removed, ['1.10.0', '1.0.0']);
        const row = doc.options.find((r) => r.id === 'claude-code');
        assert.deepEqual([row.ok, row.version], [null, '1.9.0 (Claude Code)'], 'the linked 1.9.0 was asked, and an unreadable help is not a pass');
        assert.equal(json.status, 1, 'an agent whose options could not be checked still fails doctor');
        assert.deepEqual(fs.readdirSync(store), ['1.9.0']);
        const text = spawnSync(process.execPath, [CLI, 'doctor', '--prune', '--options', '--offline'], { env, encoding: 'utf8', timeout: 60_000 });
        assert.match(text.stdout, /no older versions to remove\noptions Codes starts each agent with:\n/);
        assert.match(text.stdout, /\? claude-code\s+.*not checked: `claude --help` could not be read/);
        assert.equal(text.status, 1);
        fs.rmSync(root, { recursive: true, force: true });
    });
    await check('an upgrade back to a kept version while prune removes it never leaves the link on a missing folder', () => {
        const { root, env, store, link } = setup();
        // `upgrade claude-code --to 1.0.0` (going back) and `doctor --prune` at once: prune saw 1.9.0 linked, so 1.0.0
        // is old to it, and it takes 1.0.0 away while the upgrade is proving that copy, before the link moves.
        const emptyProc = path.join(root, 'empty-proc');
        fs.mkdirSync(emptyProc);
        let pruned = null;
        const spawnDuringProof = (cmd, args, opts) => {
            const res = spawnSync(cmd, args, opts);
            if (!pruned && args[0] === '--version' && String(cmd).startsWith(path.join(store, '1.0.0') + path.sep)) pruned = provision.prune(env, { procRoot: emptyProc });
            return res;
        };
        const up = provision.upgrade('claude-code', env, { to: '1.0.0', spawn: spawnDuringProof });
        assert.ok(pruned && pruned.agents[0].removed.includes('1.0.0'), 'prune removed 1.0.0 in the middle of the upgrade');
        const runs = spawnSync(link, ['--version'], { encoding: 'utf8' });
        assert.equal(runs.status, 0, `tools/bin/claude points at ${fs.readlinkSync(link)}, which is not there (upgrade said ${JSON.stringify(up)})`);
        if (up.ok) assert.equal(runs.stdout.trim(), '1.0.0 (Claude Code)');
        else {
            assert.equal(runs.stdout.trim(), '1.9.0 (Claude Code)', 'a refused upgrade leaves the link where it was');
            assert.match(up.error, /1\.9\.0 stays/);
        }
        fs.rmSync(root, { recursive: true, force: true });
    });
    await check('OpenCode and Codex: doctor names their newest linux-x64 release, not npm\'s, and still lists their older npm versions', () => {
        const { root, dumps, env } = setup();
        // Codex installed side by side by an older install/upgrade: 0.46.0 linked, 0.45.0 kept beside it.
        const codexStore = path.join(root, 'tools', 'versions', '@openai+codex');
        for (const v of ['0.45.0', '0.46.0']) {
            fs.mkdirSync(path.join(codexStore, v, 'bin'), { recursive: true });
            fs.writeFileSync(path.join(codexStore, v, 'bin', 'codex'), `#!/bin/sh\necho "codex-cli ${v}"\n`, { mode: 0o755 });
        }
        fs.symlinkSync(path.join(codexStore, '0.46.0', 'bin', 'codex'), path.join(root, 'tools', 'bin', 'codex'));
        // A stand-in GitHub for the CLI's own process (doctor asks it for OpenCode and Codex's releases).
        const preload = path.join(root, 'fake-github.js');
        const asset = (tag) => ({ name: 'codex-x86_64-unknown-linux-musl.tar.gz', browser_download_url: `https://github.com/openai/codex/releases/download/${tag}/codex-x86_64-unknown-linux-musl.tar.gz`, digest: `sha256:${'b'.repeat(64)}`, size: 10 });
        const listing = [{ tag_name: 'rust-v0.47.0', draft: false, prerelease: false, assets: [asset('rust-v0.47.0')] }];
        fs.writeFileSync(preload, `globalThis.fetch = async (url) => {
    if (!String(url).includes('/repos/openai/codex/')) throw new Error('not here: ' + url);
    return { ok: true, status: 200, json: async () => ${JSON.stringify(listing)} };
};\n`);
        const cli = (...args) => spawnSync(process.execPath, ['--require', preload, CLI, 'doctor', ...args], { env: { ...env, NO_COLOR: '1' }, encoding: 'utf8', timeout: 60_000 });
        const text = cli();
        const codexViews = () => views(dumps).filter((t) => /^ARGS: view @openai\/codex@/.test(t));
        assert.deepEqual(codexViews(), [], 'npm is not asked for Codex: its newest is the linux-x64 release');
        assert.doesNotMatch(text.stdout, /openvibe-codes upgrade codex/, 'no npm upgrade named for Codex');
        assert.equal((text.stdout.match(/version 0\.46\.0/g) || []).length, 1, `one version line for Codex\n${text.stdout}`);
        if (process.platform === 'linux' && process.arch === 'x64') {
            assert.match(text.stdout, /version 0\.46\.0 · newest linux-x64 build 0\.47\.0: openvibe-codes upgrade-build codex\n/, text.stdout);
        }
        assert.match(text.stdout, /\n\s+older on disk: 0\.45\.0 \(openvibe-codes doctor --prune\)\n/, text.stdout);
        assert.match(text.stdout, /version 1\.9\.0 · newest 2\.0\.0: openvibe-codes upgrade claude-code/, 'claude-code keeps npm\'s newest');
        const doc = JSON.parse(cli('--json').stdout);
        const row = doc.agents.find((a) => a.id === 'codex');
        assert.deepEqual([row.versions.current, row.versions.newest, row.versions.upgrade, row.versions.older], ['0.46.0', null, null, ['0.45.0']]);
        assert.equal(row.release.in_use, '0.46.0');
        const offline = cli('--offline');
        assert.match(offline.stdout, /version 0\.46\.0 · older on disk: 0\.45\.0/, 'offline, the npm folders still say which version runs');
        assert.doesNotMatch(offline.stdout, /linux-x64/);
        assert.deepEqual(codexViews(), [], 'npm never asked for Codex');
        fs.rmSync(root, { recursive: true, force: true });
    });
    done();
})();
