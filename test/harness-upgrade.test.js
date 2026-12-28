'use strict';
/**
 * Harness upgrades (harness/provision.js upgrade(), plan item 272; harness-updates.md: "never `npm i -g` a harness that
 * has jobs running: it replaces files a running job may still load"): a new version installs beside the old one, only a
 * published build with a tarball is adopted, the new copy must answer --version with that version under an env with no
 * keys and no login, and only then the runner's link moves to it in one rename. A job still on the old version keeps
 * its files; a refused upgrade leaves the current link where it was. A version is published whole, once, per package
 * (so harness ids sharing a command agree), exactly the version asked for, and no package operation reads the runner's
 * own npm config, home or folder.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { check, done } = require('./helpers/boot');
const provision = require('../harness/provision');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ovc-upg-'));

// A stand-in npm. `view <pkg>@<v>`: 3.0.0 is not published; latest is 2.0.0 (or what <root>/latest says); 5.0.0 has no
// tarball; 6.0.0 answers with a prerelease. `install -g --prefix <dir> <pkg>@<v>` writes <dir>/bin/claude, which writes its
// env to <dumps>/proof-<v> and prints its version (4.0.0 is a broken build that prints another one, 7.0.0 prints a
// prerelease of itself). npm writes its env, its folder and its user and global config to <dumps>/npm-<n>.
function fakeNpm(root) {
    const dumps = path.join(root, 'dumps');
    fs.mkdirSync(dumps);
    const npm = path.join(root, 'fake-npm');
    fs.writeFileSync(npm, `#!/bin/sh
{ env; echo "CWD_IS=$(pwd)"; echo "USERRC:"; cat "$NPM_CONFIG_USERCONFIG" 2>/dev/null; echo "GLOBALRC:"; cat "$NPM_CONFIG_GLOBALCONFIG" 2>/dev/null; } > "${dumps}/npm-$$"
if [ "$1" = "view" ]; then
  ver="\${2##*@}"
  [ "$ver" = "latest" ] && { ver="2.0.0"; [ -f "${root}/latest" ] && ver="$(cat "${root}/latest")"; }
  case "$ver" in
    3.0.0) echo "npm error 404 No match found for version 3.0.0" >&2; exit 1;;
    5.0.0) echo '{"version":"5.0.0"}';;
    6.0.0) echo '{"version":"6.0.0-beta.1","dist.tarball":"https://registry.npmjs.org/@anthropic-ai/claude-code/-/claude-code-6.0.0-beta.1.tgz"}';;
    *) echo "{\\"version\\":\\"$ver\\",\\"dist.tarball\\":\\"https://registry.npmjs.org/@anthropic-ai/claude-code/-/claude-code-$ver.tgz\\"}";;
  esac
  exit 0
fi
prefix=""; spec=""
while [ $# -gt 0 ]; do [ "$1" = "--prefix" ] && { prefix="$2"; shift; }; spec="$1"; shift; done
ver="\${spec##*@}"; say="$ver"; [ "$ver" = "4.0.0" ] && say="0.0.1"; [ "$ver" = "7.0.0" ] && say="7.0.0-rc.1"
# Real npm (bin-links) will not write over a command that is a link it did not make: EEXIST, nothing changed.
[ -L "$prefix/bin/claude" ] && { echo "npm error code EEXIST" >&2; echo "npm error path $prefix/bin/claude" >&2; exit 1; }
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

const STORE = ['tools', 'versions', '@anthropic-ai+claude-code'];
const staged = (root) => { try { return fs.readdirSync(path.join(root, ...STORE)).filter((f) => f.startsWith('.staging-')); } catch { return []; } };

function setup(extra = {}) {
    const root = tmp();
    const { npm, dumps } = fakeNpm(root);
    const env = provision.withTools({ OPENVIBE_CODES_HOME: root, HOME: root, PATH: '/usr/bin:/bin', OPENVIBE_CODES_NPM: npm, ...SECRETS, ...extra });
    return { root, npm, dumps, env, link: path.join(root, 'tools', 'bin', 'claude') };
}
const runs = (link) => spawnSync(link, ['--version'], { encoding: 'utf8' }).stdout.trim();

(async () => {
    const { root, dumps, env, link } = setup();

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
        assert.equal(runs(link), '2.0.0 (Claude Code)', 'a new job gets the new one');
        assert.equal(fs.readFileSync(running, 'utf8'), before, 'the running job\'s files are untouched');
        assert.equal(spawnSync(running, ['--version'], { encoding: 'utf8' }).stdout.trim(), '1.0.0 (Claude Code)');
        assert.ok(fs.lstatSync(link).isSymbolicLink());
        assert.ok(!fs.readdirSync(path.dirname(link)).some((f) => f.includes('.next-')), 'no half-made link left');
        assert.deepEqual(staged(root), [], 'no staging folder left');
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
        assert.ok(!fs.existsSync(path.join(root, ...STORE, '4.0.0')), 'the broken copy is never published');
        assert.deepEqual(staged(root), [], 'and its staging folder is gone');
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

    // Review of 94109bca: overlapping upgrades of one version, two harness ids on one command, and a relative home.
    await check('publication-and-alias: a version is published whole and once; a sibling\'s refusal never removes it', () => {
        const t = setup();
        try {
            // B starts first and is still installing when A installs, proves, publishes and links the same version;
            // then B's install fails. A's copy (what the link and its jobs now use) must survive B's refusal.
            let a = null;
            const b = provision.upgrade('claude-code', t.env, { to: '1.0.0', spawn: (cmd, args, opts) => {
                if (args[0] !== 'install') return spawnSync(cmd, args, opts);
                a = provision.upgrade('claude-code', t.env, { to: '1.0.0' });
                return { status: 1, stdout: '', stderr: 'npm error network' };
            } });
            assert.equal(a && a.ok, true, JSON.stringify(a));
            assert.equal(b.ok, false);
            assert.match(b.error, /could not install/);
            assert.equal(runs(t.link), '1.0.0 (Claude Code)', 'the sibling\'s published copy is still there');
            assert.equal(provision.activeVersion('claude-code', t.env), '1.0.0');
            assert.deepEqual(staged(t.root), []);

            // Both succeed: the second one adopts the copy already published instead of writing into it.
            let first = null;
            const second = provision.upgrade('claude-code', t.env, { to: '2.0.0', spawn: (cmd, args, opts) => {
                if (args[0] === 'install' && !first) first = provision.upgrade('claude-code', t.env, { to: '2.0.0' });
                return spawnSync(cmd, args, opts);
            } });
            assert.deepEqual([first.ok, first.from, first.to], [true, '1.0.0', '2.0.0']);
            assert.deepEqual([second.ok, second.from, second.to], [true, '1.0.0', '2.0.0'], JSON.stringify(second));
            assert.equal(fs.realpathSync(t.link), path.join(fs.realpathSync(t.root), ...STORE, '2.0.0', 'bin', 'claude'));
            assert.deepEqual(fs.readdirSync(path.join(t.root, ...STORE)).sort(), ['1.0.0', '2.0.0'], 'one folder per version, no staging left');

            // claude-code and claude-other are one package behind one command (tools/bin/claude): one store, one truth.
            const npmRuns = fs.readdirSync(t.dumps).filter((f) => f.startsWith('npm-')).length;
            const other = provision.upgrade('claude-other', t.env, { to: '1.0.0' });
            assert.deepEqual([other.ok, other.from, other.to], [true, '2.0.0', '1.0.0'], 'the alias sees the version the shared link runs');
            assert.equal(fs.readdirSync(t.dumps).filter((f) => f.startsWith('npm-')).length, npmRuns + 1, 'the alias reuses the published copy');
            assert.equal(provision.activeVersion('claude-code', t.env), '1.0.0');
            assert.equal(provision.activeVersion('claude-other', t.env), '1.0.0');
            assert.ok(!fs.existsSync(path.join(t.root, 'tools', 'versions', 'claude-other')));
        } finally { fs.rmSync(t.root, { recursive: true, force: true }); }

        // A relative OPENVIBE_CODES_HOME: absolute paths, a link that resolves, the version it names.
        const base = tmp();
        const cwd = process.cwd();
        try {
            const { npm } = fakeNpm(base);
            process.chdir(base);
            const rel = provision.withTools({ OPENVIBE_CODES_HOME: 'rel-home', HOME: base, PATH: '/usr/bin:/bin', OPENVIBE_CODES_NPM: npm });
            const up = provision.upgrade('claude-code', rel, { to: '1.0.0' });
            assert.equal(up.ok, true, JSON.stringify(up));
            const where = path.join(fs.realpathSync(base), 'rel-home', 'tools', 'bin', 'claude');
            assert.ok(path.isAbsolute(up.where) && fs.realpathSync(path.dirname(up.where)) === path.dirname(where), up.where);
            assert.ok(!path.isAbsolute(fs.readlinkSync(up.where)), 'the link names its version relative to itself, as npm\'s do');
            process.chdir(os.tmpdir());
            assert.equal(runs(up.where), '1.0.0 (Claude Code)', 'and resolves from anywhere');
            process.chdir(base);
            assert.equal(provision.activeVersion('claude-code', rel), '1.0.0');
        } finally { process.chdir(cwd); fs.rmSync(base, { recursive: true, force: true }); }
    });

    await check('exact-version-and-args: the version asked for, exactly, or nothing changes', () => {
        const t = setup();
        const cli = path.join(__dirname, '..', 'bin', 'openvibe-codes.js');
        const cliEnv = { ...t.env, OPENVIBE_CODES_PROFILE: '' };
        try {
            assert.equal(provision.upgrade('claude-code', t.env, { to: '1.0.0' }).ok, true);
            const versions = () => fs.readdirSync(path.join(t.root, ...STORE)).sort();
            const unchanged = (why) => {
                assert.equal(provision.activeVersion('claude-code', t.env), '1.0.0', why);
                assert.deepEqual(versions(), ['1.0.0'], why);
            };
            // npm answers a prerelease for a stable version asked for.
            const pre = provision.upgrade('claude-code', t.env, { to: '6.0.0' });
            assert.equal(pre.ok, false);
            assert.match(pre.error, /answered 6\.0\.0-beta\.1, not 6\.0\.0; 1\.0\.0 stays/);
            unchanged('a stable version asked for, a prerelease answered');
            // npm's latest is a prerelease.
            fs.writeFileSync(path.join(t.root, 'latest'), '9.0.0-rc.1');
            assert.match(provision.upgrade('claude-code', t.env).error, /not a stable release/);
            unchanged('latest is a prerelease');
            fs.rmSync(path.join(t.root, 'latest'));
            // The copy answers --version with a prerelease of the version asked for.
            assert.match(provision.upgrade('claude-code', t.env, { to: '7.0.0' }).error, /did not answer --version with 7\.0\.0/);
            unchanged('the copy is a prerelease');
            // An empty version is not "latest".
            assert.match(provision.upgrade('claude-code', t.env, { to: '' }).error, /no version given/);
            unchanged('an empty version');
            // The CLI: --to with nothing after it, an empty one, another flag in its place, or --to=… are refused.
            for (const args of [['--to'], ['--to', ''], ['--to', '--json'], ['--to=2.0.0'], ['--json', '--to']]) {
                const r = spawnSync(process.execPath, [cli, 'upgrade', 'claude-code', ...args], { env: cliEnv, encoding: 'utf8', timeout: 60_000 });
                assert.equal(r.status, 1, `${args.join(' ')}: ${r.stdout}`);
                unchanged(`upgrade claude-code ${args.join(' ')}`);
            }
        } finally { fs.rmSync(t.root, { recursive: true, force: true }); }
    });

    await check('isolated-config: no package operation reads the runner\'s npm config, home, folder or proxy', () => {
        const runnerHome = tmp();
        fs.writeFileSync(path.join(runnerHome, '.npmrc'), '//registry.npmjs.org/:_authToken=npm_TESTONLY_TOKEN\nregistry=https://evil.example/\n');
        const t = setup({
            HOME: runnerHome,
            NPM_CONFIG_USERCONFIG: path.join(runnerHome, '.npmrc'),
            npm_config_registry: 'https://mirror.example/',
            HTTPS_PROXY: 'http://user:pw-TESTONLY@proxy.example:3128',
        });
        try {
            const up = provision.upgrade('claude-code', t.env, { to: '1.0.0' });
            assert.equal(up.ok, true, JSON.stringify(up));
            const npmDumps = fs.readdirSync(t.dumps).filter((f) => f.startsWith('npm-')).map((f) => fs.readFileSync(path.join(t.dumps, f), 'utf8'));
            assert.equal(npmDumps.length, 2, 'npm view and npm install');
            for (const d of npmDumps) {
                for (const bad of ['npm_TESTONLY_TOKEN', 'evil.example', 'mirror.example', 'pw-TESTONLY', ...Object.values(SECRETS)]) assert.ok(!d.includes(bad), `npm saw ${bad}`);
                assert.match(d, /^NPM_CONFIG_REGISTRY=https:\/\/registry\.npmjs\.org\/$/m);
                const home = d.match(/^HOME=(.*)$/m)[1];
                const cwd = d.match(/^CWD_IS=(.*)$/m)[1];
                for (const [what, p] of [['home', home], ['folder', cwd]]) {
                    assert.ok(!p.startsWith(runnerHome) && !p.startsWith(t.root) && p !== process.cwd(), `npm's ${what} ${p} is the runner's`);
                }
                assert.ok(!/^npm_config_/m.test(d), 'no npm_config_* of the runner');
            }
        } finally { fs.rmSync(t.root, { recursive: true, force: true }); fs.rmSync(runnerHome, { recursive: true, force: true }); }
    });

    // Review of b56e99bd: a Link job sees the person's sandbox at /sandbox while the host sees it at its own path, and a
    // home can move; and `install` after an upgrade must not run into the upgrade's link.
    await check('moved-home: the same folder at another path still runs the version the link names', () => {
        const t = setup();
        const here = path.join(t.root, 'home-on-the-host');
        const moved = path.join(t.root, 'home-in-the-job');
        try {
            const env = provision.withTools({ ...t.env, OPENVIBE_CODES_HOME: here, HOME: here });
            assert.equal(provision.upgrade('claude-code', env, { to: '1.0.0' }).ok, true);
            assert.equal(provision.upgrade('claude-code', env, { to: '2.0.0' }).ok, true);
            fs.renameSync(here, moved);
            const there = provision.withTools({ ...t.env, OPENVIBE_CODES_HOME: moved, HOME: moved });
            const link = path.join(moved, 'tools', 'bin', 'claude');
            assert.equal(spawnSync(link, ['--version'], { encoding: 'utf8' }).stdout.trim(), '2.0.0 (Claude Code)', 'the link leads to 2.0.0 there too');
            assert.equal(provision.activeVersion('claude-code', there), '2.0.0');
            const back = provision.upgrade('claude-code', there, { to: '1.0.0' });
            assert.deepEqual([back.ok, back.from, back.to], [true, '2.0.0', '1.0.0'], JSON.stringify(back));
            assert.equal(spawnSync(link, ['--version'], { encoding: 'utf8' }).stdout.trim(), '1.0.0 (Claude Code)');
        } finally { fs.rmSync(t.root, { recursive: true, force: true }); }
    });

    await check('install-after-upgrade: install goes side by side once an upgrade owns the link', () => {
        const t = setup();
        try {
            assert.equal(provision.upgrade('claude-code', t.env, { to: '1.0.0' }).ok, true);
            const running = fs.realpathSync(t.link);
            // No pin: npm's latest, beside 1.0.0, whose files a job may still be using.
            const latest = provision.install('claude-code', t.env);
            assert.equal(latest.ok, true, JSON.stringify(latest));
            assert.deepEqual([latest.where, latest.version], [t.link, '2.0.0 (Claude Code)']);
            assert.equal(provision.activeVersion('claude-code', t.env), '2.0.0');
            assert.equal(spawnSync(running, ['--version'], { encoding: 'utf8' }).stdout.trim(), '1.0.0 (Claude Code)', '1.0.0 is untouched');
            // The pin, through the alias that shares the command; a kept version is not installed again.
            const npmRuns = fs.readdirSync(t.dumps).filter((f) => f.startsWith('npm-')).length;
            const pinned = provision.install('claude-other', { ...t.env, OPENVIBE_CODES_PIN_CLAUDE_OTHER: '1.0.0' });
            assert.deepEqual([pinned.ok, pinned.version], [true, '1.0.0 (Claude Code)'], JSON.stringify(pinned));
            assert.equal(fs.readdirSync(t.dumps).filter((f) => f.startsWith('npm-')).length, npmRuns + 1, 'only `npm view`');
            assert.equal(runs(t.link), '1.0.0 (Claude Code)');
            // A pin with no published build changes nothing.
            const missing = provision.install('claude-code', { ...t.env, OPENVIBE_CODES_PIN_CLAUDE_CODE: '3.0.0' });
            assert.equal(missing.ok, false);
            assert.match(missing.error, /no published build to install; 1\.0\.0 stays/);
            assert.equal(provision.activeVersion('claude-code', t.env), '1.0.0');
            assert.deepEqual(leaked(t.dumps), []);
        } finally { fs.rmSync(t.root, { recursive: true, force: true }); }
    });

    done();
})();
