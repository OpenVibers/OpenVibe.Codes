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

// A /proc of one process, with the given program, folder and command line.
function fakeProc(root, { exe, cwd, cmdline }) {
    const dir = path.join(root, 'proc', '4242');
    fs.mkdirSync(dir, { recursive: true });
    if (exe) fs.symlinkSync(exe, path.join(dir, 'exe'));
    if (cwd) fs.symlinkSync(cwd, path.join(dir, 'cwd'));
    fs.writeFileSync(path.join(dir, 'cmdline'), `${(cmdline || []).join('\0')}\0`);
    fs.writeFileSync(path.join(dir, 'maps'), '7f00-7f01 r-xp 00000000 fd:01 1 /usr/lib/libc.so.6\n');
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

    await check('the CLI: a link upgrade-build moved to a release build shows that build, not "no version linked"', () => {
        const root = tmp();
        const env = provision.withTools({ OPENVIBE_CODES_HOME: root, HOME: root, PATH: '/usr/bin:/bin', ...SECRETS });
        const tools = path.join(root, 'tools');
        fs.mkdirSync(path.join(tools, 'versions', 'opencode-ai', '1.0.3'), { recursive: true });
        const build = path.join(tools, 'releases', 'opencode', '1.0.6', 'bin', 'opencode');
        fs.mkdirSync(path.dirname(build), { recursive: true });
        fs.writeFileSync(build, '#!/bin/sh\necho 1.0.6\n', { mode: 0o755 });
        fs.mkdirSync(path.join(tools, 'bin'), { recursive: true });
        fs.symlinkSync(build, path.join(tools, 'bin', 'opencode'));
        const text = spawnSync(process.execPath, [CLI, 'doctor', '--offline'], { env, encoding: 'utf8', timeout: 60_000 });
        assert.match(text.stdout, /version 1\.0\.6 \(release build\) · older on disk: 1\.0\.3 \(openvibe-codes doctor --prune\)/);
        assert.doesNotMatch(text.stdout, /no version linked/);
        fs.rmSync(root, { recursive: true, force: true });
    });
    done();
})();
