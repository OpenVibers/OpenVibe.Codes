'use strict';
/**
 * Harness upgrades (harness/provision.js upgrade(), plan item 272; harness-updates.md: "never `npm i -g` a harness that
 * has jobs running: it replaces files a running job may still load"): a new version installs beside the old one, only a
 * published build with a tarball is adopted, the new copy must answer --version with that version under an env with no
 * keys and no login, and only then the runner's link moves to it in one rename. A job still on the old version keeps
 * its files; a refused upgrade leaves the current link where it was.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { check, done } = require('./helpers/boot');
const provision = require('../harness/provision');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ovc-upg-'));

// A stand-in npm. `view <pkg>@<v>`: 3.0.0 is not published; latest is 2.0.0; 5.0.0 has no tarball. `install -g --prefix
// <dir> <pkg>@<v>` writes <dir>/bin/claude, which writes its env to <dumps>/proof-<v> and prints its version (4.0.0 is a
// broken build that prints another one). npm writes its own env to <dumps>/npm-<n>.
function fakeNpm(root) {
    const dumps = path.join(root, 'dumps');
    fs.mkdirSync(dumps);
    const npm = path.join(root, 'fake-npm');
    fs.writeFileSync(npm, `#!/bin/sh
env > "${dumps}/npm-$$"
if [ "$1" = "view" ]; then
  ver="\${2##*@}"
  case "$ver" in
    3.0.0) echo "npm error 404 No match found for version 3.0.0" >&2; exit 1;;
    latest) echo '{"version":"2.0.0","dist.tarball":"https://registry.npmjs.org/@anthropic-ai/claude-code/-/claude-code-2.0.0.tgz"}';;
    5.0.0) echo '{"version":"5.0.0"}';;
    *) echo "{\\"version\\":\\"$ver\\",\\"dist.tarball\\":\\"https://registry.npmjs.org/@anthropic-ai/claude-code/-/claude-code-$ver.tgz\\"}";;
  esac
  exit 0
fi
prefix=""; spec=""
while [ $# -gt 0 ]; do [ "$1" = "--prefix" ] && { prefix="$2"; shift; }; spec="$1"; shift; done
ver="\${spec##*@}"; say="$ver"; [ "$ver" = "4.0.0" ] && say="0.0.1"
mkdir -p "$prefix/bin"
printf '#!/bin/sh\\nenv > "${dumps}/proof-%s"\\necho "%s (Claude Code)"\\n' "$ver" "$say" > "$prefix/bin/claude"
chmod +x "$prefix/bin/claude"
`, { mode: 0o755 });
    return { npm, dumps };
}

const SECRETS = { ANTHROPIC_API_KEY: 'sk-ant-TEST-ONLY', OPENVIBE_LOCKER_TOKEN: 'locker-TEST-ONLY', OPENVIBE_CODES_LOGIN_CLAUDE_CODE: 'locker:itm_TESTONLY', OPENVIBE_EXCHANGE_KEY: 'ovx_TEST_ONLY' };
const leaked = (dumps) => fs.readdirSync(dumps).filter((f) => {
    const text = fs.readFileSync(path.join(dumps, f), 'utf8');
    return Object.values(SECRETS).some((v) => text.includes(v));
});

(async () => {
    const root = tmp();
    const { npm, dumps } = fakeNpm(root);
    const env = provision.withTools({ OPENVIBE_CODES_HOME: root, HOME: root, PATH: '/usr/bin:/bin', OPENVIBE_CODES_NPM: npm, ...SECRETS });
    const link = path.join(root, 'tools', 'bin', 'claude');

    await check('an upgrade installs beside, proves the copy, and moves the link; a running job keeps its files', () => {
        const first = provision.upgrade('claude-code', env, { to: '1.0.0' });
        assert.equal(first.ok, true, JSON.stringify(first));
        assert.deepEqual([first.from, first.to, first.where], [null, '1.0.0', link]);
        assert.equal(provision.activeVersion('claude-code', env), '1.0.0');
        // A job started on 1.0.0 holds the real file behind the link.
        const running = fs.realpathSync(link);
        const before = fs.readFileSync(running, 'utf8');

        const next = provision.upgrade('claude-code', env);
        assert.equal(next.ok, true, JSON.stringify(next));
        assert.deepEqual([next.from, next.to], ['1.0.0', '2.0.0'], 'no version named: npm\'s latest');
        assert.equal(provision.activeVersion('claude-code', env), '2.0.0');
        assert.equal(spawnSync(link, ['--version'], { encoding: 'utf8' }).stdout.trim(), '2.0.0 (Claude Code)', 'a new job gets the new one');
        assert.equal(fs.readFileSync(running, 'utf8'), before, 'the running job\'s files are untouched');
        assert.equal(spawnSync(running, ['--version'], { encoding: 'utf8' }).stdout.trim(), '1.0.0 (Claude Code)');
        assert.ok(fs.lstatSync(link).isSymbolicLink());
        assert.ok(!fs.readdirSync(path.dirname(link)).some((f) => f.includes('.next-')), 'no half-made link left');
    });

    await check('the proof and the install never see a key or a login', () => {
        assert.ok(fs.existsSync(path.join(dumps, 'proof-2.0.0')), 'the new copy was run');
        assert.deepEqual(leaked(dumps), []);
        const proof = fs.readFileSync(path.join(dumps, 'proof-2.0.0'), 'utf8');
        assert.doesNotMatch(proof, new RegExp(`HOME=${root}\\n`), 'the proof runs in an empty home, not the runner\'s');
        assert.doesNotMatch(proof, /OPENVIBE_CODES_HOME=/);
    });

    await check('only a published build is adopted; a broken or unknown one leaves the current link', () => {
        const missing = provision.upgrade('claude-code', env, { to: '3.0.0' });
        assert.equal(missing.ok, false);
        assert.match(missing.error, /no published build/);
        const noTarball = provision.upgrade('claude-code', env, { to: '5.0.0' });
        assert.match(noTarball.error, /no published build/);
        const broken = provision.upgrade('claude-code', env, { to: '4.0.0' });
        assert.equal(broken.ok, false);
        assert.match(broken.error, /did not answer --version with 4\.0\.0; 2\.0\.0 stays/);
        assert.ok(!fs.existsSync(path.join(root, 'tools', 'versions', 'claude-code', '4.0.0')), 'the broken copy is removed');
        assert.match(provision.upgrade('claude-code', env, { to: 'latest; rm -rf /' }).error, /not a version/);
        assert.equal(provision.activeVersion('claude-code', env), '2.0.0', 'still on the version that worked');
    });

    await check('going back to a kept version switches without installing again', () => {
        const npmRuns = fs.readdirSync(dumps).filter((f) => f.startsWith('npm-')).length;
        const back = provision.upgrade('claude-code', env, { to: '1.0.0' });
        assert.deepEqual([back.ok, back.from, back.to], [true, '2.0.0', '1.0.0']);
        assert.equal(fs.readdirSync(dumps).filter((f) => f.startsWith('npm-')).length, npmRuns + 1, 'only `npm view`, no install');
    });

    await check('agents without an npm package say how they upgrade instead', () => {
        assert.match(provision.upgrade('gemini-cli', env).error, /pinned by its ACP entry/);
        assert.match(provision.upgrade('no-such-agent', env).error, /no install recipe/);
    });

    await check('the CLI: openvibe-codes upgrade <agent> --to <version>', () => {
        const cli = path.join(__dirname, '..', 'bin', 'openvibe-codes.js');
        const r = spawnSync(process.execPath, [cli, 'upgrade', 'claude-code', '--to', '2.0.0', '--json'], { env: { ...env, OPENVIBE_CODES_PROFILE: '' }, encoding: 'utf8', timeout: 60_000 });
        assert.equal(r.status, 0, r.stderr || r.stdout);
        const row = JSON.parse(r.stdout.trim().split('\n').pop());
        assert.deepEqual([row.id, row.ok, row.from, row.to], ['claude-code', true, '1.0.0', '2.0.0']);
        const bad = spawnSync(process.execPath, [cli, 'upgrade', 'claude-code', '--to', '3.0.0'], { env: { ...env, OPENVIBE_CODES_PROFILE: '' }, encoding: 'utf8', timeout: 60_000 });
        assert.equal(bad.status, 1);
        assert.match(bad.stdout, /✗ claude-code .*no published build/);
        assert.deepEqual(leaked(dumps), []);
    });

    fs.rmSync(root, { recursive: true, force: true });
    done();
})();
