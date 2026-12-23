'use strict';
/**
 * Aider (uv) installs side by side (plan 272, harness-updates.md: never install a harness over the copy running jobs
 * load). `openvibe-codes install aider`, and a run's auto-install, put each version in tools/versions/aider-chat/<version>,
 * check it with no keys, then move tools/bin/aider in one rename; the copy a job started on stays as it was.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { check, done } = require('./helpers/boot');
const provision = require('../harness/provision');
const { adaptersFor } = require('../harness');

const SECRETS = { OPENAI_API_KEY: 'sk-test-openai', ANTHROPIC_API_KEY: 'sk-ant-test', OPENVIBE_LOCKER_TOKEN: 'locker-test', OPENVIBE_CODES_LOGIN_AIDER: 'locker:itm_test1', GITHUB_TOKEN: 'ghp_test' };

// A stand-in uv. `pip compile -` names the version in <dir>/latest; `tool install aider-chat==V` writes
// $UV_TOOL_DIR/aider-chat/bin/aider (it prints "aider V", or <dir>/wrong) and links it from $UV_TOOL_BIN_DIR.
// <dir>/fail makes the install fail, <dir>/slow makes it take a second; every call (and every `aider --version`) logs its env.
function world() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ovc-uv-'));
    const fake = path.join(root, 'fake');
    fs.mkdirSync(fake);
    const uv = path.join(fake, 'uv');
    fs.writeFileSync(uv, `#!/bin/sh
d="${fake}"
{ echo "CALL $*"; env; echo END; } >> "$d/calls"
if [ "$1" = "pip" ]; then cat > /dev/null; [ -f "$d/latest" ] || { echo "no index" >&2; exit 2; }; echo "aider-chat==$(cat "$d/latest")"; exit 0; fi
[ -f "$d/fail" ] && { echo "build failed" >&2; exit 1; }
[ -f "$d/slow" ] && sleep 1
v="\${3#aider-chat==}"; said="aider $v"; [ -f "$d/wrong" ] && said="$(cat "$d/wrong")"
mkdir -p "$UV_TOOL_DIR/aider-chat/bin" "$UV_TOOL_BIN_DIR"
printf '#!/bin/sh\\n{ echo "CALL aider $*"; env; echo END; } >> "%s/calls"\\necho "%s"\\n' "$d" "$said" > "$UV_TOOL_DIR/aider-chat/bin/aider"
chmod +x "$UV_TOOL_DIR/aider-chat/bin/aider"
ln -sf "$UV_TOOL_DIR/aider-chat/bin/aider" "$UV_TOOL_BIN_DIR/aider"
`, { mode: 0o755 });
    const env = provision.withTools({ OPENVIBE_CODES_HOME: root, HOME: root, PATH: '/usr/bin:/bin', OPENVIBE_CODES_UV: uv, ...SECRETS });
    const calls = () => { try { return fs.readFileSync(path.join(fake, 'calls'), 'utf8').split('END\n').filter(Boolean); } catch { return []; } };
    const set = (name, value) => (value == null ? fs.rmSync(path.join(fake, name), { force: true }) : fs.writeFileSync(path.join(fake, name), value));
    const link = path.join(root, 'tools', 'bin', 'aider');
    const runs = () => spawnSync(link, ['--version'], { encoding: 'utf8' }).stdout.trim();
    return { root, env, calls, set, link, runs, store: path.join(root, 'tools', 'versions', 'aider-chat'), done: () => fs.rmSync(root, { recursive: true, force: true }) };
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
        assert.deepEqual([r.where, r.version, r.to], [w.link, '0.86.1', '0.86.1']);
        assert.equal(w.runs(), 'aider 0.86.1', 'a new job starts on the new version');
        assert.equal(fs.realpathSync(w.link), path.join(w.store, '0.86.1', 'tools', 'aider-chat', 'bin', 'aider'));
        assert.equal(fs.readFileSync(old, 'utf8'), before, 'the copy a running job loads is unchanged');
        assert.equal(spawnSync(old, [], { encoding: 'utf8' }).stdout.trim(), 'aider 0.80.0', 'and still runs');
        const installs = w.calls().filter((c) => c.startsWith('CALL tool install'));
        assert.equal(installs.length, 1);
        assert.match(installs[0], /^CALL tool install aider-chat==0\.86\.1$/m, 'the exact version, never "latest" over the live copy');
        assert.match(installs[0], new RegExp(`^UV_TOOL_DIR=${path.join(w.store, '0.86.1', 'tools')}$`, 'm'));
        assert.ok(!installs[0].includes(path.join(w.root, 'tools', 'uv')), 'uv is never pointed at the in-place copy');
        w.done();
    });

    await check('a kept version is never installed over; a new one goes beside it; a pin switches back without installing', () => {
        const w = world();
        w.set('latest', '0.86.1');
        assert.equal(provision.install('aider', w.env).ok, true);
        const live = path.join(w.store, '0.86.1', 'tools', 'aider-chat', 'bin', 'aider');
        const st = fs.statSync(live);
        const again = provision.install('aider', w.env);
        assert.equal(again.ok, true, JSON.stringify(again));
        assert.equal(w.calls().filter((c) => c.startsWith('CALL tool install')).length, 1, 'installing again installs nothing');
        assert.deepEqual([fs.statSync(live).ino, fs.statSync(live).mtimeMs], [st.ino, st.mtimeMs], 'the live version\'s files are the same files');
        w.set('latest', '0.87.0');
        const up = provision.install('aider', w.env);
        assert.deepEqual([up.ok, up.from, up.to], [true, '0.86.1', '0.87.0']);
        assert.equal(w.runs(), 'aider 0.87.0');
        assert.equal(spawnSync(live, [], { encoding: 'utf8' }).stdout.trim(), 'aider 0.86.1', 'the version a job started on still runs');
        const back = provision.install('aider', { ...w.env, OPENVIBE_CODES_PIN_AIDER: '0.86.1' });
        assert.deepEqual([back.ok, back.from, back.to], [true, '0.87.0', '0.86.1']);
        assert.equal(w.runs(), 'aider 0.86.1');
        assert.equal(w.calls().filter((c) => c.startsWith('CALL tool install')).length, 2, 'switching back reinstalls nothing');
        assert.deepEqual(fs.readdirSync(path.dirname(w.link)), ['aider'], 'no half-made link is left');
        w.done();
    });

    await check('a refused install changes nothing: the link stays and no broken folder is kept', () => {
        const w = world();
        w.set('latest', '0.86.1');
        assert.equal(provision.install('aider', w.env).ok, true);
        const kept = () => fs.readdirSync(w.store).sort();
        w.set('latest', '0.88.0'); w.set('fail', '1');
        assert.match(provision.install('aider', w.env).error, /could not install aider-chat: build failed/);
        w.set('fail', null); w.set('wrong', 'aider 0.85.0');
        assert.match(provision.install('aider', w.env).error, /did not answer --version with 0\.88\.0 \(it said aider 0\.85\.0\)/);
        w.set('wrong', 'aider 0.88.01');
        assert.match(provision.install('aider', w.env).error, /did not answer --version/, 'a longer version is not this one');
        w.set('wrong', null); w.set('latest', null);
        assert.match(provision.install('aider', w.env).error, /could not find the newest aider-chat: no index/, 'no answer from the index is not "install anything"');
        const n = w.calls().length;
        assert.match(provision.install('aider', { ...w.env, OPENVIBE_CODES_PIN_AIDER: '1.0; rm -rf /' }).error, /is not a version/);
        assert.match(provision.install('aider', { ...w.env, OPENVIBE_CODES_PIN_AIDER: '../../x' }).error, /is not a version/);
        assert.equal(w.calls().length, n, 'a bad pin runs nothing');
        assert.deepEqual(kept(), ['0.86.1'], 'only the good version is kept, and no claim is left');
        assert.equal(w.runs(), 'aider 0.86.1', 'the link never moved');
        w.done();
    });

    await check('no uv call and no version check sees a key, a Locker token or a login', () => {
        const w = world();
        w.set('latest', '0.86.1');
        assert.equal(provision.install('aider', w.env).ok, true);
        const all = w.calls();
        assert.ok(all.some((c) => c.startsWith('CALL pip')) && all.some((c) => c.startsWith('CALL tool')) && all.some((c) => c.startsWith('CALL aider --version')), all.map((c) => c.split('\n')[0]).join(' | '));
        for (const c of all) for (const [k, v] of Object.entries(SECRETS)) assert.ok(!c.includes(k) && !c.includes(v), `${c.split('\n')[0]} saw ${k}`);
        const checkCall = all.find((c) => c.startsWith('CALL aider --version'));
        assert.ok(!checkCall.includes(`HOME=${w.root}\n`), 'the check runs in a home of its own');
        w.done();
    });

    await check('two installs at once: one installs, the other waits its turn or says so; a dead installer\'s claim is taken over', async () => {
        const w = world();
        w.set('latest', '0.86.1'); w.set('slow', '1');
        const one = () => new Promise((resolve) => {
            const p = spawn(process.execPath, ['-e', `process.stdout.write(JSON.stringify(require(${JSON.stringify(path.resolve(__dirname, '../harness/provision'))}).install('aider', JSON.parse(process.env.W))))`], { env: { ...process.env, W: JSON.stringify(w.env) } });
            let out = ''; p.stdout.on('data', (d) => { out += d; }); p.on('close', () => resolve(JSON.parse(out)));
        });
        const both = await Promise.all([one(), one()]);
        assert.ok(both.some((r) => r.ok), JSON.stringify(both));
        for (const r of both) if (!r.ok) assert.match(r.error, /aider-chat 0\.86\.1 is being installed now \(process \d+\): try again when it ends/);
        assert.equal(w.calls().filter((c) => c.startsWith('CALL tool install')).length, 1, 'never two installs into one folder');
        assert.equal(w.runs(), 'aider 0.86.1');
        // A claim from an installer that died (its pid is gone), over a folder it left half made.
        w.set('slow', null); w.set('latest', '0.87.0');
        const gone = spawnSync('sh', ['-c', 'echo $$']).stdout.toString().trim();
        fs.writeFileSync(path.join(w.store, '.0.87.0.installing'), gone);
        fs.mkdirSync(path.join(w.store, '0.87.0', 'bin'), { recursive: true });
        fs.writeFileSync(path.join(w.store, '0.87.0', 'bin', 'aider'), 'half');
        const r = provision.install('aider', w.env);
        assert.equal(r.ok, true, JSON.stringify(r));
        assert.equal(w.runs(), 'aider 0.87.0');
        // A claim a live installer holds: refused, and nothing moves.
        w.set('latest', '0.88.0');
        const busy = spawn('sleep', ['30']);
        fs.writeFileSync(path.join(w.store, '.0.88.0.installing'), String(busy.pid));
        assert.match(provision.install('aider', w.env).error, new RegExp(`being installed now \\(process ${busy.pid}\\)`));
        busy.kill();
        assert.equal(w.runs(), 'aider 0.87.0');
        w.done();
    });

    await check('a run auto-installs a missing Aider side by side, and `install --json` says which version it moved to', () => {
        const w = world();
        w.set('latest', '0.86.1');
        const env = { ...w.env, PATH: `${path.join(w.root, 'tools', 'bin')}:/usr/bin:/bin` };
        const r = provision.ensure(adaptersFor(env).aider, env);
        assert.deepEqual([r.ok, r.where, r.to], [true, w.link, '0.86.1'], JSON.stringify(r));
        assert.ok(fs.existsSync(path.join(w.store, '0.86.1', '.ready')));
        w.set('latest', '0.87.0');
        const cli = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'openvibe-codes.js'), 'install', 'aider', '--json'], { env: { ...env, OPENVIBE_CODES_PROFILE: '' }, encoding: 'utf8' });
        assert.equal(cli.status, 0, cli.stdout + cli.stderr);
        const line = JSON.parse(cli.stdout.trim().split('\n').pop());
        assert.deepEqual([line.id, line.ok, line.from, line.to], ['aider', true, '0.86.1', '0.87.0']);
        w.done();
    });
    done();
})();
