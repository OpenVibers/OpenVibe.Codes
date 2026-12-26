'use strict';
/**
 * `doctor --prune` also removes the copy an older runner installed in place (`npm i -g --prefix tools`, so
 * tools/lib/node_modules/<pkg>) once the link has moved off it to a side-by-side version and nothing uses it any more
 * (plan item 272). It stays while the link still runs it, while another command in tools/bin runs from it, while a job
 * runs from it or a job started through the link is running, and where running jobs cannot be seen; if the link moves
 * while it is being removed, it is put back.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { check, done } = require('./helpers/boot');
const provision = require('../harness/provision');

const CLI = path.join(__dirname, '..', 'bin', 'openvibe-codes.js');

// A stand-in npm: `view` answers the version asked for (2.0.0 for latest); `install -g --prefix <dir> <pkg>@<v>`
// writes <dir>/bin/claude, which prints its version.
function fakeNpm(root) {
    const npm = path.join(root, 'fake-npm');
    fs.writeFileSync(npm, `#!/bin/sh
if [ "$1" = "view" ]; then
  ver="\${2##*@}"; [ "$ver" = "latest" ] && ver=2.0.0
  echo "{\\"version\\":\\"$ver\\",\\"dist.tarball\\":\\"https://registry.npmjs.org/@anthropic-ai/claude-code/-/claude-code-$ver.tgz\\"}"
  exit 0
fi
prefix=""; spec=""
while [ $# -gt 0 ]; do [ "$1" = "--prefix" ] && { prefix="$2"; shift; }; spec="$1"; shift; done
ver="\${spec##*@}"
mkdir -p "$prefix/bin"
printf '#!/bin/sh\\necho "%s (Claude Code)"\\n' "$ver" > "$prefix/bin/claude"
chmod +x "$prefix/bin/claude"
`, { mode: 0o755 });
    return npm;
}

// What an older runner's `npm i -g --prefix tools @anthropic-ai/claude-code` left: the package in
// tools/lib/node_modules and tools/bin/claude linked into it.
function setup({ version = '0.9.0', name = '@anthropic-ai/claude-code' } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ovc-inplace-'));
    const env = provision.withTools({ OPENVIBE_CODES_HOME: root, HOME: root, PATH: '/usr/bin:/bin', OPENVIBE_CODES_NPM: fakeNpm(root) });
    const tools = path.join(root, 'tools');
    const copy = path.join(tools, 'lib', 'node_modules', '@anthropic-ai', 'claude-code');
    fs.mkdirSync(copy, { recursive: true });
    fs.writeFileSync(path.join(copy, 'package.json'), JSON.stringify({ name, ...(version ? { version } : {}) }));
    fs.writeFileSync(path.join(copy, 'cli.js'), `#!/bin/sh\necho "${version || '0.0.1'} (Claude Code)"\n`, { mode: 0o755 });
    fs.mkdirSync(path.join(tools, 'bin'), { recursive: true });
    const link = path.join(tools, 'bin', 'claude');
    fs.symlinkSync('../lib/node_modules/@anthropic-ai/claude-code/cli.js', link);
    return { root, env, tools, copy, link, store: path.join(tools, 'versions', '@anthropic-ai+claude-code') };
}
const upgraded = (s) => assert.equal(provision.upgrade('claude-code', s.env, { to: '2.0.0' }).ok, true);
const row = (r) => r.agents.find((a) => a.id === 'claude-code');
const runs = (bin) => spawnSync(bin, ['--version'], { encoding: 'utf8' }).stdout.trim();

// A /proc of one process, with the given program, folder and command line.
function fakeProc(root, { exe = '/usr/bin/node', cwd = '/srv', cmdline = [] }) {
    const dir = path.join(root, 'proc', '4242');
    fs.rmSync(path.join(root, 'proc'), { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    fs.symlinkSync(exe, path.join(dir, 'exe'));
    fs.symlinkSync(cwd, path.join(dir, 'cwd'));
    fs.writeFileSync(path.join(dir, 'cmdline'), `${cmdline.join('\0')}\0`);
    fs.writeFileSync(path.join(dir, 'maps'), '');
    return path.join(root, 'proc');
}

(async () => {
    await check('the copy the link still runs stays; once the link moves, a job inside it keeps it, and then it goes', async () => {
        const s = setup();
        assert.deepEqual(provision.versions('claude-code', s.env), { current: '0.9.0', in_place: true, newest: null, older: [], left_in_place: null, upgrade: null });
        const before = provision.prune(s.env);
        assert.equal(before.ok, true);
        assert.equal(row(before), undefined, 'nothing to prune while the link runs the in-place copy');
        assert.equal(runs(s.link), '0.9.0 (Claude Code)');

        upgraded(s);
        assert.equal(provision.versions('claude-code', s.env).left_in_place, '0.9.0', 'doctor names it as left over');
        // A real process whose working folder is inside the in-place copy, as a job started on it before the upgrade has.
        const job = spawn('sleep', ['30'], { cwd: s.copy, stdio: 'ignore' });
        try {
            const kept = row(provision.prune(s.env));
            assert.deepEqual(kept.in_place, { version: '0.9.0', removed: false, why: `a job is using it (pid ${job.pid})` });
            assert.equal(runs(path.join(s.copy, 'cli.js')), '0.9.0 (Claude Code)', 'the job\'s copy is untouched');
        } finally {
            job.kill('SIGKILL');
            await new Promise((resolve) => job.once('exit', resolve));
        }
        const gone = row(provision.prune(s.env));
        assert.deepEqual(gone.in_place, { version: '0.9.0', removed: true });
        assert.ok(!fs.existsSync(path.join(s.tools, 'lib', 'node_modules', '@anthropic-ai')), 'the copy and its empty scope folder are gone');
        assert.deepEqual(fs.readdirSync(path.join(s.tools, 'lib', 'node_modules')), [], 'no removing folder is left');
        assert.equal(runs(s.link), '2.0.0 (Claude Code)', 'the link still runs the side-by-side version');
        assert.equal(provision.versions('claude-code', s.env).left_in_place, null);
        assert.equal(row(provision.prune(s.env)), undefined, 'a second prune has nothing left');
        fs.rmSync(s.root, { recursive: true, force: true });
    });

    await check('it stays for a job started through the link, another command run from it, a broken link, no /proc, or another package', () => {
        const s = setup();
        upgraded(s);
        const viaLink = row(provision.prune(s.env, { procRoot: fakeProc(s.root, { cmdline: ['node', s.link, '-p', 'fix it'] }) }));
        assert.equal(viaLink.in_place.removed, false);
        assert.match(viaLink.in_place.why, /started through claude is still running \(pid 4242\): try again when it ends/);
        const byProgram = row(provision.prune(s.env, { procRoot: fakeProc(s.root, { exe: path.join(s.copy, 'cli.js') }) }));
        assert.equal(byProgram.in_place.why, 'a job is using it (pid 4242)');
        const none = provision.prune(s.env, { procRoot: path.join(s.root, 'no-proc') });
        assert.deepEqual([none.ok, none.error], [false, 'the running jobs cannot be seen here (no /proc): nothing was removed']);

        fs.symlinkSync('../lib/node_modules/@anthropic-ai/claude-code/cli.js', path.join(s.tools, 'bin', 'claude-helper'));
        assert.equal(row(provision.prune(s.env, { procRoot: fakeProc(s.root, {}) })).in_place.why, 'tools/bin/claude-helper still runs it');
        fs.rmSync(path.join(s.tools, 'bin', 'claude-helper'));

        fs.renameSync(path.join(s.store, '2.0.0'), path.join(s.root, 'moved-2.0.0'));
        assert.equal(row(provision.prune(s.env, { procRoot: fakeProc(s.root, {}) })).in_place.why, 'tools/bin/claude does not run a version beside it', 'a link whose version is missing is no proof it moved');
        fs.renameSync(path.join(s.root, 'moved-2.0.0'), path.join(s.store, '2.0.0'));
        assert.equal(runs(path.join(s.copy, 'cli.js')), '0.9.0 (Claude Code)', 'after all of that the copy is still whole');

        fs.rmSync(s.link);
        assert.equal(row(provision.prune(s.env, { procRoot: fakeProc(s.root, {}) })).in_place, undefined, 'no link: not known to have moved, left alone');
        assert.ok(fs.existsSync(s.copy));
        fs.rmSync(s.root, { recursive: true, force: true });

        const other = setup({ name: 'not-claude' });
        upgraded(other);
        assert.equal(provision.versions('claude-code', other.env).left_in_place, null);
        assert.equal(row(provision.prune(other.env, { procRoot: fakeProc(other.root, {}) })), undefined, 'a folder of another package is not ours');
        assert.ok(fs.existsSync(other.copy));
        fs.rmSync(other.root, { recursive: true, force: true });
    });

    await check('it stays for a process prune cannot look into, and for a job that sees it at another path (/sandbox)', () => {
        const s = setup();
        upgraded(s);
        const uid = process.getuid();
        const at = fakeProc(s.root, {});
        fs.writeFileSync(path.join(at, '4242', 'status'), `Uid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
        fs.chmodSync(path.join(at, '4242', 'maps'), 0o000);
        assert.throws(() => fs.readFileSync(path.join(at, '4242', 'maps')), { code: 'EACCES' }, 'maps must be closed to this test');
        let closed;
        try { closed = row(provision.prune(s.env, { procRoot: at })); } finally { fs.chmodSync(path.join(at, '4242', 'maps'), 0o644); }
        assert.equal(closed.in_place.removed, false);
        assert.match(closed.in_place.why, /cannot be looked into \(pid 4242: EACCES\), so it may be using it: try again when it ends/);
        // A Link job sees the runner's folder at /sandbox: its program is the copy, by that path.
        const sandboxed = row(provision.prune(s.env, { procRoot: fakeProc(s.root, { exe: '/sandbox/codes/tools/lib/node_modules/@anthropic-ai/claude-code/cli.js', cwd: '/sandbox/work' }) }));
        assert.deepEqual(sandboxed.in_place, { version: '0.9.0', removed: false, why: 'a job is using it (pid 4242)' });
        const relative = row(provision.prune(s.env, { procRoot: fakeProc(s.root, { cwd: '/sandbox/codes/tools/lib/node_modules/@anthropic-ai', cmdline: ['node', './claude-code/cli.js'] }) }));
        assert.equal(relative.in_place.why, 'a job is using it (pid 4242)', 'named from its own folder');
        assert.equal(runs(path.join(s.copy, 'cli.js')), '0.9.0 (Claude Code)', 'the copy is whole');
        assert.deepEqual(row(provision.prune(s.env, { procRoot: fakeProc(s.root, {}) })).in_place, { version: '0.9.0', removed: true });
        fs.rmSync(s.root, { recursive: true, force: true });
    });

    await check('the link moved while it was being removed: the copy is put back; two prunes at once remove it once', async () => {
        const s = setup();
        upgraded(s);
        const rename = fs.renameSync;
        fs.renameSync = (from, to) => {
            rename(from, to);
            // Right after the copy leaves, someone points the link back at a program outside the versions.
            if (from === s.copy) { fs.rmSync(s.link); fs.symlinkSync('/bin/true', s.link); }
        };
        let r;
        try { r = row(provision.prune(s.env, { procRoot: fakeProc(s.root, {}) })); } finally { fs.renameSync = rename; }
        assert.deepEqual(r.in_place, { version: '0.9.0', removed: false, why: 'tools/bin/claude moved while it was being removed' });
        assert.equal(runs(path.join(s.copy, 'cli.js')), '0.9.0 (Claude Code)', 'the copy is back where it was');
        fs.rmSync(path.join(s.root, 'proc'), { recursive: true, force: true });

        upgraded(s);
        const script = `const p = require(${JSON.stringify(require.resolve('../harness/provision'))});
            process.stdout.write(JSON.stringify(p.prune(JSON.parse(process.argv[1]), { ids: ['claude-code'] })));`;
        const one = () => new Promise((resolve) => {
            const c = spawn(process.execPath, ['-e', script, JSON.stringify(s.env)], { stdio: ['ignore', 'pipe', 'inherit'] });
            let out = '';
            c.stdout.on('data', (d) => { out += d; });
            c.on('exit', (code) => resolve({ code, out }));
        });
        const both = await Promise.all([one(), one()]);
        for (const b of both) assert.equal(b.code, 0, b.out);
        const rows = both.map((b) => JSON.parse(b.out)).map((x) => x.agents.find((a) => a.id === 'claude-code'));
        assert.equal(rows.filter((x) => x && x.in_place && x.in_place.removed).length, 1, JSON.stringify(rows));
        assert.ok(!fs.existsSync(s.copy));
        assert.equal(runs(s.link), '2.0.0 (Claude Code)');
        fs.rmSync(s.root, { recursive: true, force: true });
    });

    await check('the CLI: doctor names the copy left in place, and doctor --prune removes it and says so', () => {
        const s = setup({ version: null });
        upgraded(s);
        const text = spawnSync(process.execPath, [CLI, 'doctor', '--offline'], { env: s.env, encoding: 'utf8', timeout: 60_000 });
        assert.match(text.stdout, /version 2\.0\.0 · older on disk: unknown version \(installed in place\) \(openvibe-codes doctor --prune\)/);
        assert.ok(fs.existsSync(s.copy), 'doctor alone removes nothing');
        const pruned = spawnSync(process.execPath, [CLI, 'doctor', '--prune', '--offline'], { env: s.env, encoding: 'utf8', timeout: 60_000 });
        assert.match(pruned.stdout, /removed claude-code unknown version \(installed in place\)/);
        assert.ok(!fs.existsSync(s.copy));
        const again = spawnSync(process.execPath, [CLI, 'doctor', '--prune', '--offline'], { env: s.env, encoding: 'utf8', timeout: 60_000 });
        assert.match(again.stdout, /no older versions to remove/);
        fs.rmSync(s.root, { recursive: true, force: true });
    });
    done();
})();
