'use strict';
/**
 * Release-build upgrades (harness/release-upgrade.js, plan item 272; harness-updates.md: "OpenCode's updater may offer a
 * version with no Linux build yet ('Version X is not available for linux-x64'): pass the newest tag that has linux-x64
 * assets"): for OpenCode and Codex's standalone build, only a stable release whose linux-x64 build is published with a
 * sha256 digest is adopted; the download must match it; the unpacked copy must answer --version with exactly that
 * version under an env with no keys; it goes beside the old one, and the link moves in one rename, so a running job
 * keeps its files. No GitHub call carries a token, and a refusal changes nothing.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { check, done } = require('./helpers/boot');
const ru = require('../harness/release-upgrade');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ovc-rel-'));
const SECRETS = { OPENAI_API_KEY: 'sk-TEST-ONLY', GITHUB_TOKEN: 'ghp_TESTONLY', OPENVIBE_LOCKER_TOKEN: 'locker-TEST-ONLY', OPENVIBE_EXCHANGE_KEY: 'ovx_TEST_ONLY' };

// A build archive: <inner> is a script that writes its env to <dumps>/proof-<version> and prints `say`.
function build(root, dumps, inner, version, say = version) {
    const dir = fs.mkdtempSync(path.join(root, 'build-'));
    fs.writeFileSync(path.join(dir, inner), `#!/bin/sh\nenv > "${dumps}/proof-${version}"\necho "${say}"\n`, { mode: 0o755 });
    const out = path.join(root, `${inner}-${version}-${crypto.randomBytes(3).toString('hex')}.tar.gz`);
    const r = spawnSync('tar', ['-czf', out, '-C', dir, inner]);
    assert.equal(r.status, 0, String(r.stderr));
    return fs.readFileSync(out);
}

const sha = (b) => `sha256:${crypto.createHash('sha256').update(b).digest('hex')}`;
const DL = 'https://github.com/sst/opencode/releases/download';
const asset = (tag, name, bytes, extra = {}) => ({ name, browser_download_url: `${DL}/${tag}/${name}`, digest: sha(bytes), size: bytes.length, ...extra });

function world() {
    const root = tmp();
    const dumps = path.join(root, 'dumps');
    fs.mkdirSync(dumps);
    const env = { OPENVIBE_CODES_HOME: path.join(root, 'ovc'), HOME: root, PATH: '/usr/bin:/bin', ...SECRETS };
    const files = new Map();
    const calls = [];
    let releases = [];
    const fetch = async (url, init = {}) => {
        calls.push({ url, headers: init.headers || {} });
        const json = (status, body) => ({ ok: status < 300, status, json: async () => body, arrayBuffer: async () => new ArrayBuffer(0) });
        if (url.startsWith('https://api.github.com/repos/')) {
            const tag = /\/releases\/tags\/([^?]+)$/.exec(url);
            if (tag) { const rel = releases.find((r) => r.tag_name === decodeURIComponent(tag[1])); return rel ? json(200, rel) : json(404, {}); }
            return json(200, releases);
        }
        const bytes = files.get(url);
        if (!bytes) return json(404, {});
        return { ok: true, status: 200, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) };
    };
    const release = (tag, opts = {}) => {
        const v = tag.replace(/^(rust-)?v/, '');
        const bytes = build(root, dumps, opts.inner || 'opencode', v, opts.say || v);
        const name = opts.name || 'opencode-linux-x64.tar.gz';
        const a = asset(tag, name, bytes, opts.asset);
        if (opts.url) a.browser_download_url = opts.url;
        files.set(a.browser_download_url, opts.serve || bytes);
        return { tag_name: tag, draft: !!opts.draft, prerelease: !!opts.prerelease, assets: [a, ...(opts.more || [])] };
    };
    return { root, dumps, env, fetch, calls, files, release, set: (r) => { releases = r; }, link: path.join(env.OPENVIBE_CODES_HOME, 'tools', 'bin', 'opencode') };
}
const linux = { platform: 'linux', arch: 'x64' };
const runs = (link) => spawnSync(link, ['--version'], { encoding: 'utf8' }).stdout.trim();
const leaked = (dumps) => fs.readdirSync(dumps).filter((f) => Object.values(SECRETS).some((v) => fs.readFileSync(path.join(dumps, f), 'utf8').includes(v)));

(async () => {
    await check('the pick skips a newer release with no linux-x64 build, prereleases, drafts and builds with no digest', () => {
        const w = world();
        const noDigest = w.release('v1.0.9');
        noDigest.assets[0].digest = null;
        const rels = [
            { tag_name: 'v1.1.0', assets: [{ name: 'opencode-darwin-arm64.zip', browser_download_url: `${DL}/v1.1.0/opencode-darwin-arm64.zip`, digest: 'sha256:' + 'a'.repeat(64) }] },
            { ...w.release('v1.0.8-beta.1'), prerelease: true },
            { ...w.release('v1.0.7'), draft: true },
            noDigest,
            w.release('v1.0.5', { name: 'opencode-linux-x64-baseline.tar.gz' }),
            w.release('v1.0.4'),
            w.release('v1.0.2'),
        ];
        const pick = ru.pickRelease('opencode', rels);
        assert.equal(pick.ok, true, JSON.stringify(pick));
        assert.equal(pick.version, '1.0.4');
        assert.equal(pick.asset.name, 'opencode-linux-x64.tar.gz');
        const why = Object.fromEntries(pick.skipped.map((s) => [s.tag, s.why]));
        assert.equal(why['v1.1.0'], 'no linux-x64 build');
        assert.equal(why['v1.0.8-beta.1'], 'a prerelease');
        assert.equal(why['v1.0.7'], 'a draft');
        assert.equal(why['v1.0.9'], 'its build has no sha256 digest');
        // Asked for exactly the release with no Linux build: refused, with the reason.
        const asked = ru.pickRelease('opencode', rels, { to: '1.1.0' });
        assert.equal(asked.ok, false);
        assert.match(asked.error, /1\.1\.0: no linux-x64 build/);
        // A build from somewhere other than the vendor's release folder is never adopted.
        const elsewhere = ru.pickRelease('opencode', [w.release('v2.0.0', { url: 'https://example.com/opencode-linux-x64.tar.gz' })]);
        assert.equal(elsewhere.ok, false);
        assert.match(elsewhere.skipped[0].why, /not in the release folder/);
    });

    await check('an upgrade installs beside, proves the copy with no keys, moves the link; a running job keeps its files', async () => {
        const w = world();
        w.set([w.release('v1.0.4')]);
        const first = await ru.upgradeBuild('opencode', w.env, { fetch: w.fetch, ...linux });
        assert.equal(first.ok, true, JSON.stringify(first));
        assert.deepEqual([first.from, first.to, first.where], [null, '1.0.4', w.link]);
        assert.equal(ru.activeRelease('opencode', w.env), '1.0.4');
        const running = fs.realpathSync(w.link);
        const before = fs.readFileSync(running, 'utf8');

        w.set([{ tag_name: 'v1.1.0', assets: [] }, w.release('v1.0.5')]);
        const second = await ru.upgradeBuild('opencode', w.env, { fetch: w.fetch, ...linux });
        assert.equal(second.ok, true, JSON.stringify(second));
        assert.deepEqual([second.from, second.to], ['1.0.4', '1.0.5'], 'the newest release with a Linux build, not 1.1.0');
        assert.equal(runs(w.link), '1.0.5');
        assert.equal(fs.readFileSync(running, 'utf8'), before, "the running job's file is untouched");
        assert.equal(spawnSync(running, [], { encoding: 'utf8' }).stdout.trim(), '1.0.4');
        assert.ok(fs.lstatSync(w.link).isSymbolicLink());
        // No key reached the build, and no GitHub call carried one.
        assert.ok(fs.existsSync(path.join(w.dumps, 'proof-1.0.5')), 'the copy was run');
        assert.deepEqual(leaked(w.dumps), []);
        for (const c of w.calls) {
            assert.equal(Object.keys(c.headers).some((h) => /authorization/i.test(h)), false, c.url);
            assert.equal(JSON.stringify(c).includes(SECRETS.GITHUB_TOKEN), false);
        }
        // --check says what it would do, and changes nothing.
        w.set([w.release('v1.0.6')]);
        const look = await ru.upgradeBuild('opencode', w.env, { fetch: w.fetch, check: true, ...linux });
        assert.deepEqual([look.ok, look.checked, look.to, look.from], [true, true, '1.0.6', '1.0.5']);
        assert.equal(runs(w.link), '1.0.5');
        assert.equal(fs.existsSync(path.join(w.env.OPENVIBE_CODES_HOME, 'tools', 'releases', 'opencode', '1.0.6')), false);
    });

    await check('a build that does not match its digest, prints another version, or is missing is refused; the link stays', async () => {
        const w = world();
        w.set([w.release('v1.0.4')]);
        assert.equal((await ru.upgradeBuild('opencode', w.env, { fetch: w.fetch, ...linux })).ok, true);
        const store = path.join(w.env.OPENVIBE_CODES_HOME, 'tools', 'releases', 'opencode');

        w.set([w.release('v1.0.5', { serve: build(w.root, w.dumps, 'opencode', '1.0.5', '1.0.5 tampered') })]);
        const tampered = await ru.upgradeBuild('opencode', w.env, { fetch: w.fetch, ...linux });
        assert.equal(tampered.ok, false);
        assert.match(tampered.error, /does not match its sha256 digest; 1\.0\.4 stays/);

        w.set([w.release('v1.0.6', { say: '0.0.1' })]);
        const liar = await ru.upgradeBuild('opencode', w.env, { fetch: w.fetch, ...linux });
        assert.equal(liar.ok, false);
        assert.match(liar.error, /did not answer --version with 1\.0\.6/);

        w.set([w.release('v1.0.7', { inner: 'something-else' })]);
        const wrong = await ru.upgradeBuild('opencode', w.env, { fetch: w.fetch, ...linux });
        assert.equal(wrong.ok, false);
        assert.match(wrong.error, /did not unpack to opencode/);

        const absent = await ru.upgradeBuild('opencode', w.env, { fetch: w.fetch, to: '9.9.9', ...linux });
        assert.equal(absent.ok, false);
        assert.match(absent.error, /9\.9\.9 is not a release/);

        assert.equal(runs(w.link), '1.0.4');
        assert.deepEqual(fs.readdirSync(store), ['1.0.4'], 'no refused version and no staging folder is left');
    });

    await check("Codex's standalone build: the rust-v tag and its static musl build, asked for by version", async () => {
        const w = world();
        const cx = (tag, opts = {}) => {
            const r = w.release(tag, { inner: 'codex-x86_64-unknown-linux-musl', name: 'codex-x86_64-unknown-linux-musl.tar.gz', url: `https://github.com/openai/codex/releases/download/${tag}/codex-x86_64-unknown-linux-musl.tar.gz`, ...opts });
            return r;
        };
        w.set([cx('rust-v0.78.0'), cx('rust-v0.77.0')]);
        const r = await ru.upgradeBuild('codex', w.env, { fetch: w.fetch, to: '0.77.0', ...linux });
        assert.equal(r.ok, true, JSON.stringify(r));
        assert.equal(r.to, '0.77.0');
        const link = path.join(w.env.OPENVIBE_CODES_HOME, 'tools', 'bin', 'codex');
        assert.equal(runs(link), '0.77.0');
        assert.ok(w.calls.some((c) => c.url === 'https://api.github.com/repos/openai/codex/releases/tags/rust-v0.77.0'));
        assert.deepEqual(leaked(w.dumps), []);
    });

    await check('other agents, other machines and bad versions are refused before anything is fetched', async () => {
        const w = world();
        assert.match((await ru.upgradeBuild('claude-code', w.env, { fetch: w.fetch, ...linux })).error, /only opencode and codex/);
        assert.match((await ru.upgradeBuild('opencode', w.env, { fetch: w.fetch, platform: 'darwin', arch: 'arm64' })).error, /linux-x64 only, and this is darwin-arm64/);
        assert.match((await ru.upgradeBuild('opencode', w.env, { fetch: w.fetch, to: '../1', ...linux })).error, /is not a version/);
        assert.equal(w.calls.length, 0);
    });

    await check('the CLI refuses an unknown option or an empty --to, and changes nothing', () => {
        const w = world();
        const cli = (...args) => spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'openvibe-codes.js'), 'upgrade-build', ...args], { env: { ...w.env, NO_COLOR: '1' }, encoding: 'utf8' });
        const none = cli();
        assert.equal(none.status, 1);
        assert.match(none.stdout, /which agents\?/);
        const typo = cli('opencode', '--too', '1.0.0');
        assert.equal(typo.status, 1);
        assert.match(typo.stdout, /does not know --too/);
        const empty = cli('opencode', '--to');
        assert.equal(empty.status, 1);
        assert.match(empty.stdout, /--to needs a version/);
        assert.equal(fs.existsSync(path.join(w.env.OPENVIBE_CODES_HOME, 'tools', 'releases')), false);
    });

    done();
})();
