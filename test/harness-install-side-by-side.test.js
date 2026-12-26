'use strict';
/**
 * Install and auto-install go through the side-by-side folders (plan item 272, next slice after upgrade()): `openvibe-codes
 * install`, `--all` and a run's auto-install (ensure) put an npm harness in tools/versions/<package>/<version> and move
 * tools/bin/<bin> in one rename, exactly as an upgrade does. They never run `npm i -g --prefix tools` over the copy in
 * tools/ itself, so a fresh install cannot overwrite files a running job is using, an older in-place copy included.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { check, done } = require('./helpers/boot');
const provision = require('../harness/provision');
const { adaptersFor } = require('../harness');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ovc-inst-'));

// A stand-in npm. `view <pkg>@<v>`: latest is what <root>/latest says (2.0.0 when absent); 9.0.0 is not published.
// `install -g --prefix <dir> <pkg>[@<v>]` writes <dir>/bin/claude, which prints its version. Every call writes its
// arguments and env to <dumps>/npm-<n>, and the copy writes its env to <dumps>/proof-<v>.
function fakeNpm(root) {
    const dumps = path.join(root, 'dumps');
    fs.mkdirSync(dumps);
    const npm = path.join(root, 'fake-npm');
    fs.writeFileSync(npm, `#!/bin/sh
{ echo "ARGS: $*"; env; } > "${dumps}/npm-$$"
latest=2.0.0; [ -f "${root}/latest" ] && latest="$(cat "${root}/latest")"
if [ "$1" = "view" ]; then
  ver="\${2##*@}"; [ "$ver" = "latest" ] && ver="$latest"
  [ "$ver" = "9.0.0" ] && { echo "npm error 404 No match found for version 9.0.0" >&2; exit 1; }
  echo "{\\"version\\":\\"$ver\\",\\"dist.tarball\\":\\"https://registry.npmjs.org/@anthropic-ai/claude-code/-/claude-code-$ver.tgz\\"}"
  exit 0
fi
prefix=""; spec=""
while [ $# -gt 0 ]; do [ "$1" = "--prefix" ] && { prefix="$2"; shift; }; spec="$1"; shift; done
ver="\${spec##*@}"; case "$ver" in *.*.*) ;; *) ver="$latest";; esac
mkdir -p "$prefix/bin"
printf '#!/bin/sh\\nenv > "${dumps}/proof-%s"\\necho "%s (Claude Code)"\\n' "$ver" "$ver" > "$prefix/bin/claude"
chmod +x "$prefix/bin/claude"
`, { mode: 0o755 });
    return { npm, dumps };
}

const SECRETS = { ANTHROPIC_API_KEY: 'sk-ant-TEST-ONLY', OPENVIBE_LOCKER_TOKEN: 'locker-TEST-ONLY', OPENVIBE_CODES_LOGIN_CLAUDE_CODE: 'locker:itm_TESTONLY' };
const npmCalls = (dumps) => fs.readdirSync(dumps).filter((f) => f.startsWith('npm-')).map((f) => fs.readFileSync(path.join(dumps, f), 'utf8'));
const installs = (dumps) => npmCalls(dumps).filter((t) => /^ARGS: install /.test(t));
const runs = (bin) => spawnSync(bin, ['--version'], { encoding: 'utf8' }).stdout.trim();
const VERSIONS = ['tools', 'versions', '@anthropic-ai+claude-code'];

function setup(extra = {}) {
    const root = tmp();
    const { npm, dumps } = fakeNpm(root);
    const env = provision.withTools({ OPENVIBE_CODES_HOME: root, HOME: root, PATH: '/usr/bin:/bin', OPENVIBE_CODES_NPM: npm, ...SECRETS, ...extra });
    return { root, dumps, env, tools: path.join(root, 'tools'), link: path.join(root, 'tools', 'bin', 'claude') };
}

(async () => {
    const { root, dumps, env, tools, link } = setup();
    // A copy installed in place by an older runner (npm i -g --prefix tools), and a job running from it.
    const legacy = path.join(tools, 'lib', 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(legacy, '#!/bin/sh\necho "1.0.0 (Claude Code)"\n', { mode: 0o755 });
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(path.relative(path.dirname(link), legacy), link);
    const legacyBody = fs.readFileSync(legacy, 'utf8');

    await check('install puts the new copy beside the in-place one and moves the link; the running job keeps its file', () => {
        const r = provision.install('claude-code', env);
        assert.equal(r.ok, true, JSON.stringify(r));
        assert.equal(r.where, link);
        assert.equal(r.to, '2.0.0', 'no pin: npm\'s latest stable release');
        assert.equal(r.version, '2.0.0 (Claude Code)');
        assert.ok(fs.realpathSync(link).startsWith(fs.realpathSync(path.join(root, ...VERSIONS, '2.0.0')) + path.sep), 'the link points into the versions folder');
        assert.equal(provision.activeVersion('claude-code', env), '2.0.0');
        assert.equal(fs.readFileSync(legacy, 'utf8'), legacyBody, 'the in-place copy is untouched');
        assert.equal(runs(legacy), '1.0.0 (Claude Code)', 'and still runs for the job on it');
        for (const call of installs(dumps)) assert.ok(!call.includes(`--prefix ${tools} `), `never installed over tools/ itself: ${call.split('\n')[0]}`);
    });

    await check('installing again over a live version leaves that version\'s files as they were', () => {
        const running = fs.realpathSync(link);
        const before = fs.readFileSync(running, 'utf8');
        fs.writeFileSync(path.join(root, 'latest'), '3.0.0');
        const r = provision.install('claude-code', env);
        assert.deepEqual([r.ok, r.from, r.to], [true, '2.0.0', '3.0.0'], JSON.stringify(r));
        assert.equal(runs(link), '3.0.0 (Claude Code)', 'a new job gets the new one');
        assert.equal(fs.readFileSync(running, 'utf8'), before, 'the 2.0.0 job\'s files are untouched');
        assert.equal(runs(running), '2.0.0 (Claude Code)');
    });

    await check('a pinned install switches to a kept version without installing again; an unpublished pin changes nothing', () => {
        const before = installs(dumps).length;
        const pinned = provision.install('claude-code', { ...env, OPENVIBE_CODES_PIN_CLAUDE_CODE: '2.0.0' });
        assert.deepEqual([pinned.ok, pinned.from, pinned.to], [true, '3.0.0', '2.0.0'], JSON.stringify(pinned));
        assert.equal(installs(dumps).length, before, 'kept: nothing installed');
        const missing = provision.install('claude-code', { ...env, OPENVIBE_CODES_PIN_CLAUDE_CODE: '9.0.0' });
        assert.equal(missing.ok, false);
        assert.match(missing.error, /no published build.*2\.0\.0 stays/);
        assert.equal(provision.activeVersion('claude-code', env), '2.0.0');
    });

    await check('a run\'s auto-install (ensure) of a missing agent lands side by side too', () => {
        const fresh = setup();
        const r = provision.ensure(adaptersFor(fresh.env)['claude-code'], fresh.env);
        assert.equal(r.ok, true, JSON.stringify(r));
        assert.equal(r.where, fresh.link);
        assert.equal(provision.activeVersion('claude-code', fresh.env), '2.0.0');
        assert.ok(!fs.existsSync(path.join(fresh.tools, 'lib')), 'nothing installed in place');
        assert.equal(provision.ensure(adaptersFor(fresh.env)['claude-code'], fresh.env).where, fresh.link, 'there now: nothing more to do');
        assert.equal(installs(fresh.dumps).length, 1);
        fs.rmSync(fresh.root, { recursive: true, force: true });
    });

    await check('the CLI\'s install says where the agent went', () => {
        const fresh = setup();
        const cli = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'openvibe-codes.js'), 'install', 'claude-code', '--json'], { env: fresh.env, encoding: 'utf8', timeout: 60_000 });
        assert.equal(cli.status, 0, cli.stderr || cli.stdout);
        const line = JSON.parse(cli.stdout.trim().split('\n').pop());
        assert.deepEqual([line.id, line.ok, line.to, line.where], ['claude-code', true, '2.0.0', fresh.link]);
        assert.equal(provision.activeVersion('claude-code', fresh.env), '2.0.0');
        fs.rmSync(fresh.root, { recursive: true, force: true });
    });

    await check('no npm call and no proof ever sees a key, a Locker token or a login', () => {
        for (const f of fs.readdirSync(dumps)) {
            const text = fs.readFileSync(path.join(dumps, f), 'utf8');
            for (const v of Object.values(SECRETS)) assert.ok(!text.includes(v), `${f} saw a secret`);
        }
    });

    fs.rmSync(root, { recursive: true, force: true });
    done();
})();
