'use strict';
/**
 * `openvibe-codes doctor` for the release-build harnesses (harness/release-upgrade.js releaseStatus, plan item 272):
 * OpenCode and Codex show the version in use beside the newest stable release with a checkable linux-x64 build, and
 * name `openvibe-codes upgrade-build <id>` only when the version in use is older (or unknown). A GitHub call that
 * fails or comes too late is said as such, never read as "up to date"; no key reaches GitHub or the version probe;
 * nothing is downloaded or switched.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { check, done } = require('./helpers/boot');
const ru = require('../harness/release-upgrade');

const SECRETS = { OPENAI_API_KEY: 'sk-TEST-ONLY', GITHUB_TOKEN: 'ghp_TESTONLY', OPENVIBE_LOCKER_TOKEN: 'locker-TEST-ONLY' };
const linux = { platform: 'linux', arch: 'x64' };
const DIGEST = `sha256:${'b'.repeat(64)}`;
const rel = (repo, tag, name, extra = {}) => ({ tag_name: tag, draft: false, prerelease: false, assets: [{ name, browser_download_url: `https://github.com/${repo}/releases/download/${tag}/${name}`, digest: DIGEST, size: 10 }], ...extra });
const OPENCODE = [
    rel('sst/opencode', 'v1.0.7', 'opencode-darwin-arm64.zip'), // newer, but no Linux build yet
    rel('sst/opencode', 'v1.0.8-beta.1', 'opencode-linux-x64.tar.gz', { prerelease: true }),
    rel('sst/opencode', 'v1.0.6', 'opencode-linux-x64.tar.gz'),
    rel('sst/opencode', 'v1.0.5', 'opencode-linux-x64.tar.gz'),
];
const CODEX = [rel('openai/codex', 'rust-v0.47.0', 'codex-x86_64-unknown-linux-musl.tar.gz'), rel('openai/codex', 'rust-v0.46.0', 'codex-x86_64-unknown-linux-musl.tar.gz')];

// A runner's folder: <tools>/bin/<bin> is a program that writes its env to <dumps>/<name> and prints `say`. With
// `release`, it lives where upgrade-build puts it (tools/releases/<id>/<version>/bin) and the link points there.
function world() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ovc-reldoc-'));
    const dumps = path.join(root, 'dumps');
    fs.mkdirSync(dumps);
    const env = { OPENVIBE_CODES_HOME: path.join(root, 'ovc'), HOME: root, PATH: '/usr/bin:/bin', ...SECRETS };
    const tools = path.join(env.OPENVIBE_CODES_HOME, 'tools');
    fs.mkdirSync(path.join(tools, 'bin'), { recursive: true });
    const program = (file, name, say) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, `#!/bin/sh\nenv > "${dumps}/${name}"\necho "${say}"\n`, { mode: 0o755 });
    };
    const place = (id, bin, { release = null, say }) => {
        const link = path.join(tools, 'bin', bin);
        if (release) {
            const file = path.join(tools, 'releases', id, release, 'bin', bin);
            program(file, `${id}-${release}`, say || release);
            fs.symlinkSync(file, link);
        } else program(link, `${id}-in-place`, say);
        return link;
    };
    return { root, dumps, env, tools, place };
}
const leaked = (dumps) => fs.readdirSync(dumps).filter((f) => Object.values(SECRETS).some((v) => fs.readFileSync(path.join(dumps, f), 'utf8').includes(v)));
function fakeFetch(answers) {
    const calls = [];
    const fetch = async (url, init = {}) => {
        calls.push({ url, headers: init.headers || {} });
        const a = answers(url);
        return { ok: a.status < 300, status: a.status, json: async () => a.body };
    };
    return { fetch, calls };
}
const listing = (url) => (url.includes('/repos/sst/opencode/') ? { status: 200, body: OPENCODE } : url.includes('/repos/openai/codex/') ? { status: 200, body: CODEX } : { status: 404, body: {} });
const tree = (dir) => { const out = []; const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); out.push(p); if (e.isDirectory()) walk(p); } }; walk(dir); return out.sort(); };

(async () => {
    await check('an older release in use: the newest linux-x64 build beside it, and upgrade-build named; nothing changes', async () => {
        const w = world();
        const link = w.place('opencode', 'opencode', { release: '1.0.5' });
        const before = tree(w.tools);
        const f = fakeFetch(listing);
        const s = await ru.releaseStatus('opencode', w.env, { where: link, fetch: f.fetch, ...linux });
        assert.deepEqual(s, { id: 'opencode', in_use: '1.0.5', newest: '1.0.6', tag: 'v1.0.6', upgrade: 'openvibe-codes upgrade-build opencode', error: null });
        assert.equal(f.calls.length, 1, 'one listing, no download');
        assert.match(f.calls[0].url, /^https:\/\/api\.github\.com\/repos\/sst\/opencode\/releases\?/);
        assert.equal(Object.keys(f.calls[0].headers).some((h) => /authorization/i.test(h)), false, 'no token reaches GitHub');
        assert.deepEqual(tree(w.tools), before, 'nothing written or switched');
    });

    await check('the newest in use, or a newer one, names no upgrade (it would go back)', async () => {
        const w = world();
        const f = fakeFetch(listing);
        const same = await ru.releaseStatus('opencode', w.env, { where: w.place('opencode', 'opencode', { release: '1.0.6' }), fetch: f.fetch, ...linux });
        assert.equal(same.newest, '1.0.6');
        assert.equal(same.upgrade, null);
        const w2 = world();
        const ahead = await ru.releaseStatus('opencode', w2.env, { where: w2.place('opencode', 'opencode', { release: '1.1.0' }), fetch: f.fetch, ...linux });
        assert.equal(ahead.in_use, '1.1.0');
        assert.equal(ahead.upgrade, null);
    });

    await check('a copy upgrade-build did not make: its own --version, asked with no key', async () => {
        const w = world();
        const link = w.place('codex', 'codex', { say: 'codex-cli 0.46.0' });
        const f = fakeFetch(listing);
        const s = await ru.releaseStatus('codex', w.env, { where: link, fetch: f.fetch, ...linux });
        assert.equal(s.in_use, '0.46.0');
        assert.equal(s.newest, '0.47.0');
        assert.equal(s.upgrade, 'openvibe-codes upgrade-build codex');
        assert.deepEqual(leaked(w.dumps), [], 'the version probe saw no key');
        assert.equal(fs.readFileSync(path.join(w.dumps, 'codex-in-place'), 'utf8').includes('HOME=' + w.root + '\n'), false, 'an empty home of its own');
        const silent = world();
        const mute = await ru.releaseStatus('codex', silent.env, { where: silent.place('codex', 'codex', { say: 'no version here' }), fetch: f.fetch, ...linux });
        assert.equal(mute.in_use, null);
        assert.equal(mute.upgrade, 'openvibe-codes upgrade-build codex', 'unknown is not "the same"');
    });

    await check('GitHub refusing, failing or answering late is said, never read as up to date', async () => {
        const w = world();
        const link = w.place('opencode', 'opencode', { release: '1.0.5' });
        const refused = await ru.releaseStatus('opencode', w.env, { where: link, fetch: fakeFetch(() => ({ status: 403, body: { message: 'rate limit' } })).fetch, ...linux });
        assert.equal(refused.newest, null);
        assert.equal(refused.upgrade, null);
        assert.match(refused.error, /403/);
        const broken = await ru.releaseStatus('opencode', w.env, { where: link, fetch: async () => { throw new Error('getaddrinfo ENOTFOUND api.github.com'); }, ...linux });
        assert.equal(broken.newest, null);
        assert.match(broken.error, /ENOTFOUND/);
        const none = await ru.releaseStatus('opencode', w.env, { where: link, fetch: fakeFetch(() => ({ status: 200, body: [OPENCODE[0]] })).fetch, ...linux });
        assert.equal(none.newest, null);
        assert.match(none.error, /no stable release with a linux-x64 build/);
        // A listing that arrives after the timeout: the answer is "did not answer", and the late one changes nothing.
        let lateDone = false;
        const slow = (url, init) => new Promise((resolve) => setTimeout(() => { lateDone = true; resolve({ ok: true, status: 200, json: async () => OPENCODE }); }, 300));
        const t0 = Date.now();
        const late = await ru.releaseStatus('opencode', w.env, { where: link, fetch: slow, timeoutMs: 50, ...linux });
        assert.ok(Date.now() - t0 < 250, 'doctor does not wait for a slow GitHub');
        assert.deepEqual([late.newest, late.upgrade], [null, null]);
        assert.match(late.error, /did not answer in time/);
        await new Promise((r) => setTimeout(r, 300));
        assert.equal(lateDone, true);
        assert.deepEqual([late.newest, late.upgrade], [null, null]);
        const other = await ru.releaseStatus('opencode', w.env, { where: link, fetch: async () => { throw new Error('asked'); }, platform: 'darwin', arch: 'arm64' });
        assert.equal(other.in_use, '1.0.5');
        assert.match(other.error, /linux-x64 only/);
        assert.equal(await ru.releaseStatus('claude-code', w.env, { where: link }), null);
    });

    await check('the CLI: doctor prints it, --json carries it, --offline asks nothing', () => {
        const w = world();
        w.place('opencode', 'opencode', { release: '1.0.5' });
        const log = path.join(w.root, 'fetches.jsonl');
        // A stand-in GitHub for the CLI's own process: answers the release listings and logs every call.
        const preload = path.join(w.root, 'fake-github.js');
        fs.writeFileSync(preload, `const fs = require('fs');
const answers = ${JSON.stringify({ opencode: OPENCODE, codex: CODEX })};
globalThis.fetch = async (url, init = {}) => {
    fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ url: String(url), headers: init.headers || {} }) + '\\n');
    const body = String(url).includes('/repos/sst/opencode/') ? answers.opencode : String(url).includes('/repos/openai/codex/') ? answers.codex : null;
    if (!body) throw new Error('not here: ' + url);
    return { ok: true, status: 200, json: async () => body };
};
`);
        const cli = (...args) => spawnSync(process.execPath, ['--require', preload, path.join(__dirname, '..', 'bin', 'openvibe-codes.js'), 'doctor', ...args], { env: { ...w.env, NO_COLOR: '1' }, encoding: 'utf8', timeout: 60_000 });
        const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
        const text = cli();
        if (process.platform === 'linux' && process.arch === 'x64') {
            assert.match(text.stdout, /\n\s+version 1\.0\.5 · newest linux-x64 build 1\.0\.6: openvibe-codes upgrade-build opencode\n/, text.stdout + text.stderr);
            assert.deepEqual(calls().map((c) => c.url.split('?')[0]), ['https://api.github.com/repos/sst/opencode/releases'], 'only the installed one is asked');
            assert.equal(calls().some((c) => Object.keys(c.headers).some((h) => /authorization/i.test(h))), false);
        } else assert.match(text.stdout, /version 1\.0\.5 · newest linux-x64 build unknown \(release builds are picked for linux-x64 only/);
        assert.doesNotMatch(text.stdout, /codex\s.*version|upgrade-build codex/, 'codex is not installed here');
        const json = JSON.parse(cli('--json').stdout);
        const row = json.agents.find((a) => a.id === 'opencode');
        assert.equal(row.release.in_use, '1.0.5');
        if (process.platform === 'linux' && process.arch === 'x64') assert.equal(row.release.upgrade, 'openvibe-codes upgrade-build opencode');
        assert.equal(json.agents.find((a) => a.id === 'claude-code').release, undefined);
        fs.rmSync(log, { force: true });
        const offline = cli('--offline');
        assert.doesNotMatch(offline.stdout, /linux-x64/);
        assert.match(offline.stdout, /opencode/);
        assert.equal(JSON.parse(cli('--offline', '--json').stdout).agents.find((a) => a.id === 'opencode').release, undefined);
        assert.deepEqual(calls(), [], '--offline asks GitHub nothing');
        assert.equal(fs.readlinkSync(path.join(w.tools, 'bin', 'opencode')), path.join(w.tools, 'releases', 'opencode', '1.0.5', 'bin', 'opencode'), 'the link did not move');
    });

    await check('the CLI with side-by-side versions: OpenCode and Codex name upgrade-build only, and npm is not asked for them', () => {
        const w = world();
        // Codex from npm, side by side (harness/provision.js upgrade), with an older npm version kept on disk.
        const store = path.join(w.tools, 'versions', '@openai+codex');
        for (const v of ['0.45.0', '0.46.0']) {
            fs.mkdirSync(path.join(store, v, 'bin'), { recursive: true });
            fs.writeFileSync(path.join(store, v, 'bin', 'codex'), `#!/bin/sh\necho "codex-cli ${v}"\n`, { mode: 0o755 });
        }
        fs.symlinkSync(path.join(store, '0.46.0', 'bin', 'codex'), path.join(w.tools, 'bin', 'codex'));
        // OpenCode on an upgrade-build release, with an npm version an earlier upgrade left on disk.
        w.place('opencode', 'opencode', { release: '1.0.5' });
        fs.mkdirSync(path.join(w.tools, 'versions', 'opencode-ai', '0.9.0', 'bin'), { recursive: true });
        // A stand-in npm that would offer newer builds, and logs every call.
        const npmLog = path.join(w.root, 'npm.log');
        const npm = path.join(w.root, 'fake-npm');
        fs.writeFileSync(npm, `#!/bin/sh\necho "$*" >> "${npmLog}"\necho '{"version":"9.9.9","dist.tarball":"https://registry.npmjs.org/x/-/x-9.9.9.tgz"}'\n`, { mode: 0o755 });
        const preload = path.join(w.root, 'fake-github.js');
        fs.writeFileSync(preload, `const answers = ${JSON.stringify({ opencode: OPENCODE, codex: CODEX })};
globalThis.fetch = async (url) => {
    const body = String(url).includes('/repos/sst/opencode/') ? answers.opencode : String(url).includes('/repos/openai/codex/') ? answers.codex : null;
    if (!body) throw new Error('not here: ' + url);
    return { ok: true, status: 200, json: async () => body };
};
`);
        const cli = (...args) => spawnSync(process.execPath, ['--require', preload, path.join(__dirname, '..', 'bin', 'openvibe-codes.js'), 'doctor', ...args], { env: { ...w.env, OPENVIBE_CODES_NPM: npm, NO_COLOR: '1' }, encoding: 'utf8', timeout: 60_000 });
        const text = cli();
        const out = text.stdout + text.stderr;
        // The release line names the version in use; the npm line under it says only what is older on disk.
        assert.match(text.stdout, /\n\s+older on disk: 0\.45\.0 \(openvibe-codes doctor --prune\)\n/, out);
        assert.match(text.stdout, /\n\s+older on disk: 0\.9\.0 \(openvibe-codes doctor --prune\)\n/, out);
        assert.doesNotMatch(text.stdout, /no version linked/, out);
        assert.doesNotMatch(text.stdout, /openvibe-codes upgrade (codex|opencode)|newest 9\.9\.9/, 'npm\'s upgrade is not named beside upgrade-build');
        if (process.platform === 'linux' && process.arch === 'x64') {
            assert.match(text.stdout, /\n\s+version 0\.46\.0 · newest linux-x64 build 0\.47\.0: openvibe-codes upgrade-build codex\n/, out);
            assert.match(text.stdout, /\n\s+version 1\.0\.5 · newest linux-x64 build 1\.0\.6: openvibe-codes upgrade-build opencode\n/, out);
        }
        const asked = fs.existsSync(npmLog) ? fs.readFileSync(npmLog, 'utf8') : '';
        assert.doesNotMatch(asked, /@openai\/codex|opencode-ai/, 'npm is not asked for OpenCode or Codex');
        const json = JSON.parse(cli('--json').stdout);
        const codex = json.agents.find((a) => a.id === 'codex');
        assert.deepEqual([codex.versions.current, codex.versions.older, codex.versions.newest, codex.versions.upgrade], ['0.46.0', ['0.45.0'], null, null]);
        assert.equal(codex.release.in_use, '0.46.0');
        fs.rmSync(w.root, { recursive: true, force: true });
    });

    done();
})();
