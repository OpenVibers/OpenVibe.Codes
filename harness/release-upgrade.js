'use strict';
/**
 * Upgrades for the harnesses that ship their own builds and updater: OpenCode and Codex's standalone build (plan item
 * 272; harness-updates.md, 2026-11-10: "OpenCode's updater may offer a version with no Linux build yet ('Version X is
 * not available for linux-x64'): list the releases and pass the newest tag that has linux-x64 assets").
 *
 * Instead of running the vendor's updater over the live copy, the runner:
 *   1. lists the vendor's GitHub releases and picks the newest stable one whose linux-x64 build is published with a
 *      sha256 digest (or exactly the version asked for, which must have one too); a newer release with no Linux build
 *      is skipped, never adopted;
 *   2. downloads that build from the vendor's own release folder and checks the digest;
 *   3. unpacks it into a private staging folder beside tools/releases/<id>/<version> and runs its `--version` with no
 *      keys, no login and an empty home; it must name exactly that version;
 *   4. renames the folder into place and moves tools/bin/<bin> to it in one rename. A job already running keeps the
 *      files it started on (the old version stays on disk).
 * No key or token is sent or kept: the GitHub calls carry no Authorization, and every program runs with a bare env.
 * Nothing runs by itself: only `openvibe-codes upgrade-build <agent>` does this.
 *
 *   SOURCES / pickRelease(id, releases, { to }) / activeRelease(id, env) / upgradeBuild(id, env, opts)
 *   releaseStatus(id, env, { where }): the version in use beside the newest linux-x64 release, for `openvibe-codes doctor`
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { compareVersions } = require('openvibe-sdk/core');
const { home } = require('./provision');

const PLATFORM = 'linux-x64';
const MAX_BYTES = 512 * 1024 * 1024;
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?$/;
const VERSION_IN = /(?<![0-9A-Za-z.])(\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?)/;

// Where each harness's builds come from, and which file is its linux-x64 build. OpenCode moved from sst/ to anomalyco/
// (GitHub redirects the old name); its Linux build is opencode-linux-x64 (not the -baseline or -musl variants). Codex's
// standalone build is the static musl one, the same one its own installer uses.
const SOURCES = {
    opencode: {
        repos: ['sst/opencode', 'anomalyco/opencode'],
        bin: 'opencode',
        tag: (v) => `v${v}`,
        version: (tag) => String(tag).replace(/^v/, ''),
        asset: /^opencode-linux-x64\.(tar\.gz|zip)$/,
        inside: () => 'opencode',
    },
    codex: {
        repos: ['openai/codex'],
        bin: 'codex',
        tag: (v) => `rust-v${v}`,
        version: (tag) => String(tag).replace(/^rust-v/, ''),
        asset: /^codex-x86_64-unknown-linux-musl\.tar\.gz$/,
        inside: () => 'codex-x86_64-unknown-linux-musl',
    },
};

const fromRepo = (src, url) => src.repos.some((r) => String(url).startsWith(`https://github.com/${r}/releases/download/`));
const sha256Of = (asset) => { const m = /^sha256:([0-9a-f]{64})$/.exec(String(asset && asset.digest || '')); return m ? m[1] : null; };

/** Why a release is not one to adopt, or null when its linux-x64 build is there and checkable. */
function whyNot(src, rel, to) {
    if (!rel || rel.draft) return 'a draft';
    const version = src.version(rel.tag_name);
    if (!VERSION_RE.test(version)) return 'not a version';
    if (to ? version !== to : (rel.prerelease || version.includes('-'))) return to ? 'not the one asked for' : 'a prerelease';
    const asset = (rel.assets || []).find((a) => src.asset.test(String(a.name)));
    if (!asset) return `no ${PLATFORM} build`;
    if (!fromRepo(src, asset.browser_download_url)) return 'its build is not in the release folder';
    if (!sha256Of(asset)) return 'its build has no sha256 digest';
    return null;
}

/**
 * The release to adopt from a list of GitHub releases: the newest stable one with a checkable linux-x64 build, or
 * exactly `to`. Returns { ok, version, tag, asset: { name, url, sha256, size } } or { ok: false, error, skipped }.
 */
function pickRelease(id, releases, { to = null } = {}) {
    const src = SOURCES[id];
    if (!src) return { ok: false, error: `${id} has no release builds here: only ${Object.keys(SOURCES).join(' and ')}` };
    const skipped = [];
    const good = [];
    for (const rel of Array.isArray(releases) ? releases : []) {
        const why = whyNot(src, rel, to);
        if (why) { if (rel && rel.tag_name) skipped.push({ tag: String(rel.tag_name), why }); continue; }
        good.push(rel);
    }
    good.sort((a, b) => compareVersions(src.version(b.tag_name), src.version(a.tag_name)));
    const rel = good[0];
    if (!rel) {
        const asked = to && skipped.find((s) => src.version(s.tag) === to);
        return { ok: false, skipped, error: asked ? `${id} ${to}: ${asked.why}` : to ? `${id} ${to} is not a release` : `${id} has no stable release with a ${PLATFORM} build` };
    }
    const asset = rel.assets.find((a) => src.asset.test(String(a.name)));
    return { ok: true, version: src.version(rel.tag_name), tag: rel.tag_name, asset: { name: asset.name, url: asset.browser_download_url, sha256: sha256Of(asset), size: asset.size }, skipped };
}

const toolsDir = (env) => path.resolve(home(env), 'tools');
const storeDir = (id, env) => path.join(toolsDir(env), 'releases', id);

/** The version tools/bin/<bin> points at when this upgrade made it, else null. */
function activeRelease(id, env = process.env) {
    const src = SOURCES[id];
    if (!src) return null;
    const binDir = path.join(toolsDir(env), 'bin');
    let target;
    try { target = fs.readlinkSync(path.join(binDir, src.bin)); } catch { return null; }
    const base = storeDir(id, env) + path.sep;
    const abs = path.resolve(binDir, target);
    if (!abs.startsWith(base)) return null;
    const v = abs.slice(base.length).split(path.sep)[0];
    return VERSION_RE.test(v) ? v : null;
}

/** A bare env: PATH (without the runner's tools) and the locale, and a fresh empty home. No key or login gets through. */
function bareEnv(env, dir) {
    const toolsBin = path.join(toolsDir(env), 'bin');
    const PATH = String(env.PATH || '/usr/bin:/bin').split(path.delimiter).filter((p) => p && path.resolve(p) !== toolsBin).join(path.delimiter);
    return { PATH, HOME: dir, TMPDIR: dir, LANG: env.LANG || 'C.UTF-8' };
}

async function listReleases(src, to, fetchImpl) {
    const base = `https://api.github.com/repos/${src.repos[0]}/releases`;
    const url = to ? `${base}/tags/${encodeURIComponent(src.tag(to))}` : `${base}?per_page=30`;
    // No Authorization header, ever: a GITHUB_TOKEN on the runner stays where it is.
    const res = await fetchImpl(url, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'openvibe-codes' } });
    if (to && res.status === 404) return [];
    if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${src.repos[0]}'s releases`);
    const body = await res.json();
    return to ? [body] : body;
}

/**
 * Upgrades OpenCode or Codex to a release build without touching what running jobs use. `check: true` only says
 * which release would be adopted. Returns { ok, id, from, to, where, said } or { ok: false, error }; a refusal leaves
 * the link and every kept version as they were.
 */
async function upgradeBuild(id, env = process.env, { to = null, check = false, fetch: fetchImpl = globalThis.fetch, spawn = spawnSync, platform = process.platform, arch = process.arch, log = () => {} } = {}) {
    const src = SOURCES[id];
    if (!src) return { ok: false, error: `${id} has no release builds here: only ${Object.keys(SOURCES).join(' and ')}` };
    if (`${platform}-${arch}` !== PLATFORM) return { ok: false, error: `release builds are picked for ${PLATFORM} only, and this is ${platform}-${arch}` };
    if (to !== null && to !== undefined && !VERSION_RE.test(String(to))) return { ok: false, error: `${to} is not a version (like 1.0.150)` };
    const from = activeRelease(id, env);
    const stays = `${from || 'the current one'} stays`;
    let releases;
    try { releases = await listReleases(src, to, fetchImpl); } catch (e) { return { ok: false, error: `${e.message}; ${stays}` }; }
    const pick = pickRelease(id, releases, { to });
    if (!pick.ok) return { ok: false, error: `${pick.error}; ${stays}`, skipped: pick.skipped };
    for (const s of pick.skipped.filter((x) => x.why === `no ${PLATFORM} build`)) log(`skipped ${s.tag}: no ${PLATFORM} build yet`);
    if (check) return { ok: true, id, from, to: pick.version, tag: pick.tag, asset: pick.asset.name, checked: true };

    const store = storeDir(id, env);
    const dir = path.join(store, pick.version);
    const bin = path.join(dir, 'bin', src.bin);
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ovc-build-'));
    let staging = null;
    const proves = (file) => {
        const empty = fs.mkdtempSync(path.join(scratch, 'proof-'));
        const v = spawn(file, ['--version'], { env: bareEnv(env, empty), cwd: empty, encoding: 'utf8', timeout: 30_000 });
        const said = v && !v.error && v.status === 0 ? String(v.stdout || '').trim().split('\n')[0] : '';
        const m = said.match(VERSION_IN);
        return { ok: !!m && m[1] === pick.version, said };
    };
    try {
        if (!fs.existsSync(dir)) {
            log(`downloading ${pick.asset.name} (${pick.tag})`);
            const res = await fetchImpl(pick.asset.url, { headers: { 'User-Agent': 'openvibe-codes' } });
            if (!res.ok) return { ok: false, error: `could not download ${pick.asset.name} (${res.status}); ${stays}` };
            const bytes = Buffer.from(await res.arrayBuffer());
            if (bytes.length > MAX_BYTES) return { ok: false, error: `${pick.asset.name} is larger than ${MAX_BYTES} bytes; ${stays}` };
            if (crypto.createHash('sha256').update(bytes).digest('hex') !== pick.asset.sha256) return { ok: false, error: `${pick.asset.name} does not match its sha256 digest; ${stays}` };
            const archive = path.join(scratch, pick.asset.name);
            fs.writeFileSync(archive, bytes);
            fs.mkdirSync(store, { recursive: true });
            staging = fs.mkdtempSync(path.join(store, `.staging-${pick.version}-`));
            const unpacked = path.join(staging, 'unpacked');
            fs.mkdirSync(unpacked);
            const empty = fs.mkdtempSync(path.join(scratch, 'unpack-'));
            const zip = pick.asset.name.endsWith('.zip');
            const x = zip
                ? spawn('unzip', ['-q', archive, '-d', unpacked], { env: bareEnv(env, empty), cwd: empty, encoding: 'utf8', timeout: 120_000 })
                : spawn('tar', ['-xzf', archive, '-C', unpacked, '--no-same-owner', '--no-same-permissions'], { env: bareEnv(env, empty), cwd: empty, encoding: 'utf8', timeout: 120_000 });
            const inner = path.join(unpacked, src.inside(pick.version));
            let st = null;
            try { st = fs.lstatSync(inner); } catch { st = null; }
            if (!x || x.error || x.status !== 0 || !st || !st.isFile()) return { ok: false, error: `${pick.asset.name} did not unpack to ${src.inside(pick.version)}; ${stays}` };
            fs.mkdirSync(path.join(staging, 'bin'));
            fs.renameSync(inner, path.join(staging, 'bin', src.bin));
            fs.chmodSync(path.join(staging, 'bin', src.bin), 0o755);
            fs.rmSync(unpacked, { recursive: true, force: true });
            if (!proves(path.join(staging, 'bin', src.bin)).ok) return { ok: false, error: `${id} ${pick.version} did not answer --version with ${pick.version}; ${stays}` };
            try {
                fs.renameSync(staging, dir);
                staging = null;
            } catch (e) {
                // Another upgrade published this version first: that copy is the one, and ours goes.
                if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(e.code) || !fs.existsSync(dir)) throw e;
            }
        }
        const proof = proves(bin);
        if (!proof.ok) return { ok: false, error: `${id} ${pick.version} did not answer --version with ${pick.version}; ${stays}` };
        // The switch: one rename, so a job starting now gets the old or the new one whole, and one running keeps its files.
        const link = path.join(toolsDir(env), 'bin', src.bin);
        fs.mkdirSync(path.dirname(link), { recursive: true });
        const tmpLink = `${link}.next-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
        try {
            fs.symlinkSync(bin, tmpLink);
            fs.renameSync(tmpLink, link);
        } finally { fs.rmSync(tmpLink, { force: true }); }
        log(`${id} now runs ${pick.version}${from && from !== pick.version ? ` (was ${from}, kept for the jobs still on it)` : ''}`);
        return { ok: true, id, from, to: pick.version, tag: pick.tag, where: link, said: proof.said };
    } finally {
        if (staging) fs.rmSync(staging, { recursive: true, force: true });
        fs.rmSync(scratch, { recursive: true, force: true });
    }
}

/** The version a program here says it is, asked with a bare env (no key, no login, an empty home), or null. */
function versionIn(file, env, spawn) {
    if (!file) return null;
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'ovc-ver-'));
    try {
        const v = spawn(file, ['--version'], { env: bareEnv(env, empty), cwd: empty, encoding: 'utf8', timeout: 5_000 });
        const m = v && !v.error && v.status === 0 ? String(v.stdout || '').trim().split('\n')[0].match(VERSION_IN) : null;
        return m ? m[1] : null;
    } finally { fs.rmSync(empty, { recursive: true, force: true }); }
}

/**
 * For `openvibe-codes doctor`: the version in use (the release the link points at, else what `where --version` says)
 * beside the newest stable release with a checkable linux-x64 build, the same pick `upgrade-build` makes. `upgrade` is
 * the command to run only when the version in use is older or unknown, never for a newer one (that would go back).
 * A GitHub call that fails, is refused or takes longer than `timeoutMs` gives `newest: null` and the reason in `error`:
 * it is never read as "up to date". Read-only: nothing is downloaded, written or switched.
 */
async function releaseStatus(id, env = process.env, { where = null, fetch: fetchImpl = globalThis.fetch, spawn = spawnSync, platform = process.platform, arch = process.arch, timeoutMs = 10_000 } = {}) {
    const src = SOURCES[id];
    if (!src) return null;
    const inUse = activeRelease(id, env) || versionIn(where, env, spawn);
    const status = { id, in_use: inUse, newest: null, tag: null, upgrade: null, error: null };
    if (`${platform}-${arch}` !== PLATFORM) return { ...status, error: `release builds are picked for ${PLATFORM} only, and this is ${platform}-${arch}` };
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('GitHub did not answer in time')), timeoutMs); });
    let releases;
    try {
        const signal = AbortSignal.timeout(timeoutMs);
        releases = await Promise.race([listReleases(src, null, (url, init) => fetchImpl(url, { ...init, signal })), late]);
    } catch (e) {
        return { ...status, error: e && e.name === 'TimeoutError' ? 'GitHub did not answer in time' : String((e && e.message) || e) };
    } finally { clearTimeout(timer); }
    const pick = pickRelease(id, releases);
    if (!pick.ok) return { ...status, error: pick.error };
    const behind = !inUse || compareVersions(inUse, pick.version) < 0;
    return { ...status, newest: pick.version, tag: pick.tag, upgrade: behind ? `openvibe-codes upgrade-build ${id}` : null };
}

module.exports = { SOURCES, PLATFORM, pickRelease, activeRelease, upgradeBuild, releaseStatus };
