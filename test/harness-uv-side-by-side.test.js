'use strict';
/**
 * Aider (uv) installs side by side (plan 272, harness-updates.md: never install a harness over the copy running jobs
 * load). `openvibe-codes install aider`, a run's auto-install and `openvibe-codes upgrade aider` keep the rules npm
 * upgrades keep (harness-upgrade.test.js): exactly the version asked for (the pin, else the newest stable release),
 * built and proven where nobody looks, published whole into tools/versions/aider-chat/<version> and never changed or
 * removed afterwards, proven again, and only then tools/bin/aider moves in one rename; no uv call reads the runner's
 * keys, home, config or index. A uv build is never renamed (uv writes its absolute path into every script): it is
 * published as a link to the folder it was built in.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { check, done } = require('./helpers/boot');
const provision = require('../harness/provision');
const { adaptersFor } = require('../harness');

const SECRETS = {
    OPENAI_API_KEY: 'sk-test-openai', ANTHROPIC_API_KEY: 'sk-ant-test', OPENVIBE_LOCKER_TOKEN: 'locker-test',
    OPENVIBE_CODES_LOGIN_AIDER: 'locker:itm_test1', GITHUB_TOKEN: 'ghp_test',
    // An index with a credential in its address: its name says nothing secret, so only "nothing of the runner's" stops it.
    UV_INDEX_URL: 'https://runner:pw-test@pypi.private.test/simple',
};

// A stand-in uv. `pip compile -` names the version in <fake>/latest; `tool install aider-chat==V` writes
// $UV_TOOL_DIR/aider-chat/version and $UV_TOOL_DIR/aider-chat/bin/aider, which reads that file by its absolute path, as
// uv's scripts name their virtualenv (so a renamed build breaks), and links it from $UV_TOOL_BIN_DIR. It says
// "aider V" (or what <fake>/wrong holds); <fake>/fail makes the install fail. Every call, and every `aider --version`,
// logs its env and folder.
function world() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ovc-uv-'));
    const fake = path.join(root, 'fake');
    fs.mkdirSync(fake);
    const uv = path.join(fake, 'uv');
    fs.writeFileSync(uv, `#!/bin/sh
d="${fake}"
{ echo "CALL $*"; env; echo "CWD_IS=$(pwd)"; echo END; } >> "$d/calls"
if [ "$1" = "pip" ]; then cat > /dev/null; [ -f "$d/latest" ] || { echo "no index" >&2; exit 2; }; echo "aider-chat==$(cat "$d/latest")"; exit 0; fi
[ -f "$d/fail" ] && { echo "build failed" >&2; exit 1; }
v="\${3#aider-chat==}"; said="aider $v"; [ -f "$d/wrong" ] && said="$(cat "$d/wrong")"
mkdir -p "$UV_TOOL_DIR/aider-chat/bin" "$UV_TOOL_BIN_DIR"
echo "$said" > "$UV_TOOL_DIR/aider-chat/version"
printf '#!/bin/sh\\n{ echo "CALL aider $*"; env; echo END; } >> "%s/calls"\\ncat "%s"\\n' "$d" "$UV_TOOL_DIR/aider-chat/version" > "$UV_TOOL_DIR/aider-chat/bin/aider"
chmod +x "$UV_TOOL_DIR/aider-chat/bin/aider"
ln -sf "$UV_TOOL_DIR/aider-chat/bin/aider" "$UV_TOOL_BIN_DIR/aider"
`, { mode: 0o755 });
    const env = provision.withTools({ OPENVIBE_CODES_HOME: root, HOME: root, PATH: '/usr/bin:/bin', OPENVIBE_CODES_UV: uv, ...SECRETS });
    const calls = () => { try { return fs.readFileSync(path.join(fake, 'calls'), 'utf8').split('END\n').filter(Boolean); } catch { return []; } };
    const installs = () => calls().filter((c) => c.startsWith('CALL tool install'));
    const set = (name, value) => (value == null ? fs.rmSync(path.join(fake, name), { force: true }) : fs.writeFileSync(path.join(fake, name), value));
    const link = path.join(root, 'tools', 'bin', 'aider');
    const runs = () => spawnSync(link, ['--version'], { encoding: 'utf8' }).stdout.trim();
    const store = path.join(root, 'tools', 'versions', 'aider-chat');
    const published = () => fs.readdirSync(store).filter((f) => !f.startsWith('.')).sort();
    const builds = () => fs.readdirSync(store).filter((f) => f.startsWith('.')).sort();
    return { root, env, calls, installs, set, link, runs, store, published, builds, done: () => fs.rmSync(root, { recursive: true, force: true }) };
}

(async () => {
    await check('an install over an older in-place copy goes side by side; the old copy is not touched and still runs', () => {
        const w = world();
        // What a runner before this change left: uv's own copy in tools/uv, linked from tools/bin.
        const old = path.join(w.root, 'tools', 'uv', 'aider-chat', 'bin', 'aider');
        fs.mkdirSync(path.dirname(old), { recursive: true });
        fs.mkdirSync(path.dirname(w.link), { recursive: true });
        fs.writeFileSync(old, '#!/bin/sh\necho "aider 0.80.0"\n', { mode: 0o755 });
        fs.symlinkSync(old, w.link);
        const before = fs.readFileSync(old, 'utf8');
        w.set('latest', '0.86.1');
        const r = provision.install('aider', w.env);
        assert.equal(r.ok, true, JSON.stringify(r));
        assert.deepEqual([r.where, r.version, r.from, r.to], [w.link, '0.86.1', null, '0.86.1']);
        assert.equal(w.runs(), 'aider 0.86.1', 'a new job starts on the new version');
        assert.equal(fs.readlinkSync(w.link), path.join('..', 'versions', 'aider-chat', '0.86.1', 'bin', 'aider'), 'a relative link, as npm upgrades make');
        assert.equal(provision.activeVersion('aider', w.env), '0.86.1');
        assert.equal(fs.readFileSync(old, 'utf8'), before, 'the copy a running job loads is unchanged');
        assert.equal(spawnSync(old, [], { encoding: 'utf8' }).stdout.trim(), 'aider 0.80.0', 'and still runs');
        assert.equal(w.installs().length, 1);
        const [install] = w.installs();
        assert.match(install, /^CALL tool install aider-chat==0\.86\.1$/m, 'the exact version, never "latest" over the live copy');
        const toolDir = install.match(/^UV_TOOL_DIR=(.*)$/m)[1];
        assert.equal(path.dirname(toolDir), path.join(w.store, w.builds()[0]), 'built in a folder of its own beside the store');
        assert.equal(fs.realpathSync(path.join(w.store, '0.86.1')), path.join(w.store, w.builds()[0]), 'published as a link to the folder it was built in, never renamed');
        assert.ok(!install.includes(path.join(w.root, 'tools', 'uv')), 'uv is never pointed at the in-place copy');
        w.done();
    });

    await check('a kept version is never installed over; a new one goes beside it; a pin switches back without installing', () => {
        const w = world();
        w.set('latest', '0.86.1');
        assert.equal(provision.install('aider', w.env).ok, true);
        const live = fs.realpathSync(path.join(w.store, '0.86.1', 'bin', 'aider'));
        const st = fs.statSync(live);
        const again = provision.install('aider', w.env);
        assert.equal(again.ok, true, JSON.stringify(again));
        assert.equal(w.installs().length, 1, 'installing again installs nothing');
        assert.deepEqual([fs.statSync(live).ino, fs.statSync(live).mtimeMs], [st.ino, st.mtimeMs], 'the live version\'s files are the same files');
        w.set('latest', '0.87.0');
        const up = provision.install('aider', w.env);
        assert.deepEqual([up.ok, up.from, up.to], [true, '0.86.1', '0.87.0']);
        assert.equal(w.runs(), 'aider 0.87.0');
        assert.equal(spawnSync(live, [], { encoding: 'utf8' }).stdout.trim(), 'aider 0.86.1', 'the version a job started on still runs');
        const back = provision.install('aider', { ...w.env, OPENVIBE_CODES_PIN_AIDER: '0.86.1' });
        assert.deepEqual([back.ok, back.from, back.to], [true, '0.87.0', '0.86.1']);
        assert.equal(w.runs(), 'aider 0.86.1');
        assert.equal(w.installs().length, 2, 'switching back reinstalls nothing');
        assert.deepEqual(fs.readdirSync(path.dirname(w.link)), ['aider'], 'no half-made link is left');
        w.done();
    });

    await check('`upgrade aider` goes the same way: --to a version, a pin, or the newest stable release', () => {
        const w = world();
        w.set('latest', '0.86.1');
        const first = provision.upgrade('aider', w.env, { to: '0.85.0' });
        assert.deepEqual([first.ok, first.id, first.from, first.to, first.where], [true, 'aider', null, '0.85.0', w.link], JSON.stringify(first));
        const next = provision.upgrade('aider', w.env);
        assert.deepEqual([next.ok, next.from, next.to], [true, '0.85.0', '0.86.1']);
        assert.match(provision.upgrade('aider', w.env, { to: '' }).error, /no version given after --to/);
        const cli = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'openvibe-codes.js'), 'upgrade', 'aider', '--to', '0.85.0', '--json'], { env: { ...w.env, OPENVIBE_CODES_PROFILE: '' }, encoding: 'utf8' });
        assert.equal(cli.status, 0, cli.stdout + cli.stderr);
        const line = JSON.parse(cli.stdout.trim().split('\n').pop());
        assert.deepEqual([line.id, line.ok, line.from, line.to], ['aider', true, '0.86.1', '0.85.0']);
        assert.equal(w.runs(), 'aider 0.85.0');
        w.done();
    });

    await check('a refused install changes nothing: the link stays and nothing broken is published or kept', () => {
        const w = world();
        w.set('latest', '0.86.1');
        assert.equal(provision.install('aider', w.env).ok, true);
        const builds = w.builds();
        w.set('latest', '0.88.0'); w.set('fail', '1');
        assert.match(provision.install('aider', w.env).error, /could not install aider-chat: build failed; 0\.86\.1 stays/);
        w.set('fail', null); w.set('wrong', 'aider 0.85.0');
        assert.match(provision.install('aider', w.env).error, /did not answer --version with 0\.88\.0 \(it said aider 0\.85\.0\); 0\.86\.1 stays/);
        w.set('wrong', 'aider 0.88.01');
        assert.match(provision.install('aider', w.env).error, /did not answer --version/, 'a longer version is not this one');
        w.set('wrong', 'aider 0.85.0 (0.88.0 is out)');
        assert.match(provision.install('aider', w.env).error, /did not answer --version/, 'naming the version somewhere is not answering with it');
        w.set('wrong', null); w.set('latest', '0.89.0rc1');
        assert.match(provision.install('aider', w.env).error, /0\.89\.0rc1, not a stable release/, 'the newest is a stable release');
        w.set('latest', null);
        assert.match(provision.install('aider', w.env).error, /could not find the newest aider-chat: no index/, 'no answer from the index is not "install anything"');
        const n = w.calls().length;
        assert.match(provision.install('aider', { ...w.env, OPENVIBE_CODES_PIN_AIDER: '1.0; rm -rf /' }).error, /is not a version/);
        assert.match(provision.install('aider', { ...w.env, OPENVIBE_CODES_PIN_AIDER: '../../x' }).error, /is not a version/);
        assert.equal(w.calls().length, n, 'a bad pin runs nothing');
        assert.deepEqual(w.published(), ['0.86.1'], 'only the good version is published');
        assert.deepEqual(w.builds(), builds, 'and no refused build is left');
        assert.equal(w.runs(), 'aider 0.86.1', 'the link never moved');
        w.done();
    });

    await check('no uv call and no version check sees a key, a login, the runner\'s home, config or index', () => {
        const w = world();
        w.set('latest', '0.86.1');
        assert.equal(provision.install('aider', w.env).ok, true);
        const all = w.calls();
        assert.ok(all.some((c) => c.startsWith('CALL pip')) && all.some((c) => c.startsWith('CALL tool')) && all.some((c) => c.startsWith('CALL aider --version')), all.map((c) => c.split('\n')[0]).join(' | '));
        for (const c of all) {
            for (const [k, v] of Object.entries(SECRETS)) assert.ok(!c.includes(`${k}=`) && !c.includes(v), `${c.split('\n')[0]} saw ${k}`);
            assert.doesNotMatch(c, new RegExp(`^HOME=${w.root}$`, 'm'), `${c.split('\n')[0]} ran in the runner's home`);
            assert.doesNotMatch(c, /^OPENVIBE_CODES_HOME=/m);
        }
        for (const c of all.filter((x) => x.startsWith('CALL pip') || x.startsWith('CALL tool'))) {
            assert.match(c, /^UV_NO_CONFIG=1$/m, 'uv reads no config file');
            assert.match(c, /^UV_DEFAULT_INDEX=https:\/\/pypi\.org\/simple$/m, 'and asks PyPI');
            assert.doesNotMatch(c, new RegExp(`^CWD_IS=${w.root}`, 'm'), 'from a folder of its own, not one with a uv.toml of the runner\'s');
        }
        w.done();
    });

    await check('a relative OPENVIBE_CODES_HOME still gives an absolute `where` and a link that resolves', () => {
        const w = world();
        w.set('latest', '0.86.1');
        const r = provision.install('aider', { ...w.env, OPENVIBE_CODES_HOME: path.relative(process.cwd(), w.root) });
        assert.equal(r.ok, true, JSON.stringify(r));
        assert.equal(r.where, w.link);
        assert.equal(w.runs(), 'aider 0.86.1');
        w.done();
    });

    await check('two installs of one version: the first published is the one, the other\'s build goes; a bad published copy is refused, never removed', () => {
        const w = world();
        w.set('latest', '0.86.1');
        // While this install's uv runs, another one installs and publishes the same version.
        let inner = null;
        const spawn = (cmd, args, opts) => {
            if (args[0] === 'tool' && !inner) inner = provision.install('aider', w.env);
            return spawnSync(cmd, args, opts);
        };
        const outer = provision.install('aider', w.env, { spawn });
        assert.equal(inner.ok, true, JSON.stringify(inner));
        assert.equal(outer.ok, true, JSON.stringify(outer));
        assert.equal(w.installs().length, 2);
        const dirs = w.installs().map((c) => c.match(/^UV_TOOL_DIR=(.*)$/m)[1]);
        assert.notEqual(dirs[0], dirs[1], 'never two installs into one folder');
        assert.deepEqual(w.published(), ['0.86.1']);
        assert.equal(w.builds().length, 1, 'the second build is removed');
        assert.equal(fs.realpathSync(path.join(w.store, '0.86.1')), path.dirname(dirs[0]), 'the first published stays');
        assert.equal(w.runs(), 'aider 0.86.1');
        // A published copy that no longer answers: refused, and left as it is for whoever runs it.
        w.set('latest', '0.87.0');
        assert.equal(provision.install('aider', w.env).ok, true);
        const bad = path.join(w.store, '0.86.1');
        fs.writeFileSync(path.join(fs.realpathSync(bad), 'tools', 'aider-chat', 'version'), 'aider 0.0.1\n');
        const r = provision.install('aider', { ...w.env, OPENVIBE_CODES_PIN_AIDER: '0.86.1' });
        assert.match(r.error, /aider-chat 0\.86\.1 did not answer --version with 0\.86\.1 \(it said aider 0\.0\.1\); 0\.87\.0 stays/);
        assert.ok(fs.existsSync(path.join(bad, 'bin', 'aider')), 'a published version is never removed');
        assert.equal(w.installs().length, 3, 'nor installed over');
        assert.equal(w.runs(), 'aider 0.87.0');
        w.done();
    });

    await check('a run auto-installs a missing Aider side by side, and `install --json` says which version it moved to', () => {
        const w = world();
        w.set('latest', '0.86.1');
        const env = { ...w.env, PATH: `${path.join(w.root, 'tools', 'bin')}:/usr/bin:/bin` };
        const r = provision.ensure(adaptersFor(env).aider, env);
        assert.deepEqual([r.ok, r.where, r.to], [true, w.link, '0.86.1'], JSON.stringify(r));
        assert.ok(fs.lstatSync(path.join(w.store, '0.86.1')).isSymbolicLink());
        w.set('latest', '0.87.0');
        const cli = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'openvibe-codes.js'), 'install', 'aider', '--json'], { env: { ...env, OPENVIBE_CODES_PROFILE: '' }, encoding: 'utf8' });
        assert.equal(cli.status, 0, cli.stdout + cli.stderr);
        const line = JSON.parse(cli.stdout.trim().split('\n').pop());
        assert.deepEqual([line.id, line.ok, line.from, line.to], ['aider', true, '0.86.1', '0.87.0']);
        w.done();
    });

    await check('doctor --prune (npm versions only) leaves every kept Aider version and its build alone', () => {
        const w = world();
        w.set('latest', '0.86.1');
        assert.equal(provision.install('aider', w.env).ok, true);
        w.set('latest', '0.87.0');
        assert.equal(provision.install('aider', w.env).ok, true);
        const builds = w.builds();
        // An empty /proc: no running process, so an npm version nobody links would go. A published Aider version is a
        // link to the folder it was built in, and prune's rename-and-delete would leave that folder behind: it is not prune's.
        const procRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ovc-proc-'));
        const r = provision.prune(w.env, { procRoot });
        fs.rmSync(procRoot, { recursive: true, force: true });
        assert.equal(r.ok, true, JSON.stringify(r));
        assert.ok(!r.agents.some((a) => a.id === 'aider'), JSON.stringify(r));
        assert.deepEqual(w.published(), ['0.86.1', '0.87.0']);
        assert.deepEqual(w.builds(), builds);
        assert.equal(w.runs(), 'aider 0.87.0');
        assert.equal(provision.versions('aider', w.env), null, 'doctor lists npm versions only');
        w.done();
    });
    done();
})();
