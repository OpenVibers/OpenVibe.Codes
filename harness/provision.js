'use strict';
/**
 * Provisioning: a harness installs itself, each actor has a home of its own, and a login comes from Locker or Exchange
 * (2026-11-16; the owner: "shouldn't it handle installing claude code on its own per each user's individual sandbox or
 * multi machine setup or multi actors per machine … with Link", "interconnected with locker for logins", "and with
 * openvibe.exchange and openvibe.computer … make it way better").
 *
 * Where things live (never global, never root):
 *   <home>                    OPENVIBE_CODES_HOME, or ~/.openvibe-codes
 *   <home>/tools              the harnesses this runner installed (npm ones side by side in tools/versions/<package>/
 *                             <version>, uv tool); tools/bin goes first on PATH
 *   <home>/profiles/<actor>   one actor's own homes for every harness (CLAUDE_CONFIG_DIR, CODEX_HOME, XDG_*), so two
 *                             actors or two people on one machine never share a login, a history or a setting
 *   <home>/profiles/<actor>/locker-keys.json   the actor's Locker keys (0600); its public half is what a person shares
 *                             a login with in Locker
 *
 * Logins, per harness, from one of:
 *   own       the harness's own sign-in in the actor's home (`claude` then /login, `codex login`, …)
 *   locker    a Locker login item sealed to the actor's key: fetched with OPENVIBE_LOCKER_TOKEN, opened here, and put in
 *             the agent's environment for one run only; never written to disk
 *   exchange  OpenVibe.Exchange as the gateway: one Exchange key (OPENVIBE_EXCHANGE_KEY) for Claude Code, Codex and
 *             OpenCode alike, through Exchange's OpenAI- and Anthropic-compatible endpoints
 *
 *   recipes / recipeOf(id)                         how each harness installs
 *   home(env) / withTools(env) / profileEnv(env, actor)
 *   install(id, env, { spawn }) / ensure(adapter, env, opts)   an npm harness lands side by side, as an upgrade does
 *   upgrade(id, env, { to })                       a new version beside the old, proven without keys, switched in one rename
 *   versions(id, env, { latest }) / prune(env)     the version in use, npm's newest build, the older ones kept; removing
 *                                                  the older ones (and an older runner's in-place copy) no running job uses
 *   lockerKeys(env, actor) / lockerLogin(id, env, { fetch, item }) / exchangeLogin(id, env)
 *   doctor(adapters, env)                          every harness: installed, signed in, ready, and the one command that fixes it
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const EXCHANGE = 'https://api.openvibe.exchange';
const LOCKER = 'https://openvibe.locker';

// How each harness installs: every coding agent this runner knows, from one table. The CLI harnesses install the vendor's
// own package into tools/ (the version can be pinned per harness with OPENVIBE_CODES_PIN_<ID>, e.g.
// OPENVIBE_CODES_PIN_CLAUDE_CODE=2.1.325). The ACP agents (harness/acp-agents.json: Gemini CLI, Qwen Code, Kimi, Grok,
// Copilot, Cline, Kilo, Auggie, Qoder, CodeBuddy, Droid …) already launch with npx at their pinned versions; installing
// one fetches that exact package ahead, so its first run starts at once.
const recipes = {
    'claude-code': { via: 'npm', pkg: '@anthropic-ai/claude-code', bin: 'claude' },
    'claude-other': { via: 'npm', pkg: '@anthropic-ai/claude-code', bin: 'claude' },
    codex: { via: 'npm', pkg: '@openai/codex', bin: 'codex' },
    opencode: { via: 'npm', pkg: 'opencode-ai', bin: 'opencode' },
    'command-code': { via: 'npm', pkg: 'command-code', bin: 'cmd' },
    'minimax-code': { via: 'npm', pkg: '@minimax-ai/code', bin: 'mcode' },
    aider: { via: 'uv', pkg: 'aider-chat', bin: 'aider' },
    // Muse Code ships as Meta's own launcher script, with no package to install: by hand, until it has one.
};
try {
    for (const a of require('./acp-agents.json').agents) {
        const npx = a.npx || (a.distribution && a.distribution.npx);
        if (npx && npx.package && !recipes[a.id]) recipes[a.id] = { via: 'npx', pkg: npx.package, acp: true };
    }
} catch { /* the ACP list is optional here */ }
const recipeOf = (id) => recipes[id] || null;
const envKey = (id) => String(id).toUpperCase().replace(/[^A-Z0-9]+/g, '_');

const ACTOR = /^[a-z0-9][a-z0-9_.-]{0,62}$/i;

function home(env = process.env) {
    return env.OPENVIBE_CODES_HOME || path.join(env.HOME || os.homedir(), '.openvibe-codes');
}
const toolsDir = (env) => path.join(home(env), 'tools');

/** The env with this runner's installed harnesses first on PATH. */
function withTools(env = process.env) {
    const bin = path.join(toolsDir(env), 'bin');
    const parts = String(env.PATH || '').split(path.delimiter).filter(Boolean);
    return parts[0] === bin ? { ...env } : { ...env, PATH: [bin, ...parts.filter((p) => p !== bin)].join(path.delimiter) };
}

/** One actor's own homes: each harness keeps its login, history and settings apart from every other actor's. */
function profileEnv(env = process.env, actor) {
    if (!actor) return { ...env };
    if (!ACTOR.test(String(actor))) throw Object.assign(new Error('an actor name is letters, digits, dot, dash or underscore (up to 63)'), { code: 'bad_profile' });
    const dir = path.join(home(env), 'profiles', String(actor));
    const sub = (name) => { const p = path.join(dir, name); fs.mkdirSync(p, { recursive: true, mode: 0o700 }); return p; };
    return {
        ...env,
        // The runner's own folder stays where it was (its installed agents are shared); the actor gets a HOME of its own,
        // so a CLI that keeps its login under ~ (Command Code, MiniMax …) is the actor's too.
        OPENVIBE_CODES_HOME: home(env),
        HOME: sub('home'),
        OPENVIBE_CODES_PROFILE: String(actor),
        OPENVIBE_CODES_PROFILE_DIR: dir,
        CLAUDE_CONFIG_DIR: sub('claude'),
        CODEX_HOME: sub('codex'),
        XDG_CONFIG_HOME: sub('config'),
        XDG_DATA_HOME: sub('share'),
        XDG_STATE_HOME: sub('state'),
        XDG_CACHE_HOME: sub('cache'),
    };
}

/**
 * Installs a harness into this runner's tools. Returns { ok, where?, version?, error? }.
 *
 * An npm harness goes through the same side-by-side folders as an upgrade (tools/versions/<package>/<version>, then one
 * rename of tools/bin/<bin>): `npm i -g --prefix tools` over a live copy would replace files a running job may still load
 * (harness-updates.md), and `install`, `--all` and a run's auto-install are exactly what a person runs while other jobs
 * are going. So nothing is ever installed over the copy in tools/ itself; the version is the pin
 * (OPENVIBE_CODES_PIN_<ID>) or npm's latest stable release, published with a tarball and proven without keys.
 */
function install(id, env = process.env, { spawn = spawnSync, log = () => {} } = {}) {
    const r = recipeOf(id);
    if (!r) return { ok: false, error: `${id} has no install recipe: install it by hand` };
    const tools = toolsDir(env);
    fs.mkdirSync(tools, { recursive: true });
    const pin = env[`OPENVIBE_CODES_PIN_${envKey(id)}`];
    let res;
    if (r.via === 'npm') {
        const up = upgrade(id, env, { spawn, log });
        if (!up.ok) return { ok: false, error: up.error };
        return { ok: true, where: up.where, version: up.said || up.to, from: up.from, to: up.to };
    } else if (r.via === 'npx') {
        // An ACP agent: fetch its pinned package into npm's cache, where npx finds it on the first run.
        const npm = env.OPENVIBE_CODES_NPM || 'npm';
        log(`fetching ${r.pkg} ahead`);
        res = spawn(npm, ['cache', 'add', r.pkg, '--no-fund', '--no-audit', '--loglevel=error'], { env, encoding: 'utf8', timeout: 300_000 });
        if (res && !res.error && res.status === 0) return { ok: true, where: `npx ${r.pkg}`, version: r.pkg.split('@').pop() };
    } else if (r.via === 'uv') {
        const uv = env.OPENVIBE_CODES_UV || 'uv';
        log(`installing ${r.pkg}${pin ? `==${pin}` : ''} with uv into ${tools}`);
        res = spawn(uv, ['tool', 'install', pin ? `${r.pkg}==${pin}` : r.pkg], { env: { ...env, UV_TOOL_DIR: path.join(tools, 'uv'), UV_TOOL_BIN_DIR: path.join(tools, 'bin') }, encoding: 'utf8', timeout: 300_000 });
    }
    if (!res || res.error || res.status !== 0) {
        const why = res && res.error ? res.error.message : String((res && (res.stderr || res.stdout)) || '').trim().split('\n').slice(-2).join(' ');
        return { ok: false, error: `could not install ${r.pkg}: ${why || 'it failed'}` };
    }
    const bin = path.join(tools, 'bin', r.bin);
    if (!fs.existsSync(bin)) return { ok: false, error: `${r.pkg} installed, but ${bin} is not there` };
    const v = spawn(bin, ['--version'], { env: withTools(env), encoding: 'utf8', timeout: 20_000 });
    return { ok: true, where: bin, version: v && v.status === 0 ? String(v.stdout).trim().split('\n')[0] : undefined };
}

// ── Upgrades: side by side, verified, switched in one step, so a job already running keeps its own files ──
// (harness-updates.md, 2026-11-10: "never `npm i -g` a harness that has jobs running: it replaces files a running job
// may still load"; install the new version beside the old one, smoke-test that copy without any key, then move the link.)
//
// Where the versions live: tools/versions/<package>/<version>, one store per npm package, so two harness ids on one
// package and one command (claude-code and claude-other: tools/bin/claude) share it and both name the same version. A
// version folder is published whole (installed and proven in a private staging folder beside it, then renamed into
// place) and never changed afterwards. Only prune() removes one: an old version no running process is using.

const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?$/;
const VERSION_IN = /(?<![0-9A-Za-z.])(\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?)/;
const NPM_REGISTRY = 'https://registry.npmjs.org/';

/** Absolute, so links, `where` and the checks below hold whatever the current folder (OPENVIBE_CODES_HOME may be relative). */
const absTools = (env) => path.resolve(toolsDir(env));
const storeOf = (r) => String(r.pkg).replace(/\//g, '+');
const versionsDir = (r, env) => path.join(absTools(env), 'versions', storeOf(r));

/**
 * The env every package operation of an upgrade runs with: nothing of the runner's own. Only PATH and the locale come
 * through; HOME, npm's user and global config and its cache are fresh empty files and folders in `scratch`, and the
 * registry is npm's public one, so no key, login, token in an .npmrc, proxy credential or registry the runner set up is
 * read or sent.
 */
function packageEnv(env, scratch) {
    const out = {};
    for (const k of ['PATH', 'LANG', 'LC_ALL', 'SYSTEMROOT', 'PATHEXT']) if (env[k]) out[k] = env[k];
    const home = path.join(scratch, 'home');
    fs.mkdirSync(home, { recursive: true });
    const userrc = path.join(scratch, 'npmrc');
    const globalrc = path.join(scratch, 'npmrc-global');
    fs.writeFileSync(userrc, '');
    fs.writeFileSync(globalrc, '');
    return {
        ...out,
        HOME: home,
        USERPROFILE: home,
        TMPDIR: scratch,
        NPM_CONFIG_USERCONFIG: userrc,
        NPM_CONFIG_GLOBALCONFIG: globalrc,
        NPM_CONFIG_CACHE: path.join(scratch, 'cache'),
        NPM_CONFIG_REGISTRY: NPM_REGISTRY,
        NPM_CONFIG_UPDATE_NOTIFIER: 'false',
    };
}

/** The version the runner's link for a harness points at, when an upgrade made it (else null: installed in place). */
function activeVersion(id, env = process.env) {
    const r = recipeOf(id);
    if (!r || r.via !== 'npm' || !r.bin) return null;
    const binDir = path.join(absTools(env), 'bin');
    let target;
    try { target = fs.readlinkSync(path.join(binDir, r.bin)); } catch { return null; }
    const base = versionsDir(r, env) + path.sep;
    const abs = path.resolve(binDir, target);
    if (!abs.startsWith(base)) return null;
    const v = abs.slice(base.length).split(path.sep)[0];
    return VERSION_RE.test(v) ? v : null;
}

/** Runs a copy's `--version` with no key, no login and an empty home; true only when it names exactly `version`. */
function proves(bin, version, env, scratch, spawn) {
    const home = fs.mkdtempSync(path.join(scratch, 'proof-'));
    const toolsBin = path.join(absTools(env), 'bin');
    const rest = String(env.PATH || '').split(path.delimiter).filter((p) => p && path.resolve(p) !== toolsBin);
    const proofEnv = { PATH: [path.dirname(bin), ...rest].join(path.delimiter), HOME: home, LANG: env.LANG || 'C.UTF-8' };
    const v = spawn(bin, ['--version'], { env: proofEnv, cwd: home, encoding: 'utf8', timeout: 30_000 });
    const said = v && !v.error && v.status === 0 ? String(v.stdout || '').trim().split('\n')[0] : '';
    const m = said.match(VERSION_IN);
    return { ok: !!m && m[1] === version, said };
}

/**
 * Upgrades one npm harness without touching what running jobs use. The version asked for (`to`, else the pin
 * OPENVIBE_CODES_PIN_<ID>, else npm's latest) must be published with a tarball, and be exactly that version (npm's
 * latest must be a stable one); the copy is installed into a staging folder, must answer `--version` with exactly that
 * version under an env with no keys and an empty home, and is then renamed into tools/versions/<package>/<version>.
 * The published copy is proven once more, and only then tools/bin/<bin> moves to it in one rename. Every package
 * operation runs without the runner's config (packageEnv). Returns { ok, id, from, to, where, said } or
 * { ok: false, error }; a refusal leaves the link, and every published version, as they were.
 */
function upgrade(id, env = process.env, { to = null, spawn = spawnSync, log = () => {} } = {}) {
    const r = recipeOf(id);
    if (!r) return { ok: false, error: `${id} has no install recipe: upgrade it by hand` };
    if (r.via !== 'npm') return { ok: false, error: `${id} is pinned by its ${r.via === 'npx' ? 'ACP entry' : r.via} recipe: side-by-side upgrades are for npm harnesses` };
    if (to !== null && to !== undefined && (typeof to !== 'string' || !to)) return { ok: false, error: 'no version given after --to (like 2.1.325)' };
    const want = to || env[`OPENVIBE_CODES_PIN_${envKey(id)}`] || 'latest';
    if (want !== 'latest' && !VERSION_RE.test(String(want))) return { ok: false, error: `${want} is not a version (like 2.1.325)` };
    const npm = env.OPENVIBE_CODES_NPM || 'npm';
    const tools = absTools(env);
    const from = activeVersion(id, env);
    const stays = `${from || 'the current one'} stays`;
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ovc-upgrade-'));
    let staging = null;
    try {
        const pkgEnv = packageEnv(env, scratch);
        // Only a published, downloadable build of exactly the version asked for is adopted.
        const view = spawn(npm, ['view', `${r.pkg}@${want}`, 'version', 'dist.tarball', '--json'], { env: pkgEnv, cwd: scratch, encoding: 'utf8', timeout: 60_000 });
        let meta = null;
        try { meta = JSON.parse(String(view && view.stdout || '')); } catch { meta = null; }
        if (Array.isArray(meta)) meta = want === 'latest' ? null : meta.find((m) => m && m.version === want) || null;
        const version = meta && typeof meta.version === 'string' ? meta.version : '';
        if (!view || view.error || view.status !== 0 || !VERSION_RE.test(version) || !/^https:\/\//.test(String(meta['dist.tarball'] || ''))) {
            return { ok: false, error: `${r.pkg}@${want} has no published build to install; ${stays}` };
        }
        if (want === 'latest' ? version.includes('-') : version !== want) {
            return { ok: false, error: `${r.pkg}@${want} answered ${version}, not ${want === 'latest' ? 'a stable release' : want}; ${stays}` };
        }
        const store = versionsDir(r, env);
        const dir = path.join(store, version);
        const bin = path.join(dir, 'bin', r.bin);
        if (!fs.existsSync(dir)) {
            // Staged beside the store, proven there, then renamed into place whole: nobody sees a half-made version.
            fs.mkdirSync(store, { recursive: true });
            staging = fs.mkdtempSync(path.join(store, `.staging-${version}-`));
            log(`installing ${r.pkg}@${version} beside the current one, into ${dir}`);
            const res = spawn(npm, ['install', '-g', '--prefix', staging, '--no-fund', '--no-audit', '--loglevel=error', `${r.pkg}@${version}`], { env: pkgEnv, cwd: scratch, encoding: 'utf8', timeout: 300_000 });
            const staged = path.join(staging, 'bin', r.bin);
            if (!res || res.error || res.status !== 0 || !fs.existsSync(staged)) return { ok: false, error: `could not install ${r.pkg}@${version}; ${stays}` };
            if (!proves(staged, version, env, scratch, spawn).ok) return { ok: false, error: `${r.pkg}@${version} did not answer --version with ${version}; ${stays}` };
            try {
                fs.renameSync(staging, dir);
                staging = null;
            } catch (e) {
                // Another upgrade published this version first: that copy is the one, and ours goes.
                if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(e.code) || !fs.existsSync(dir)) throw e;
            }
        }
        // The published copy itself, proven before anything points at it; a bad one is refused, never changed or removed.
        const proof = proves(bin, version, env, scratch, spawn);
        if (!proof.ok) return { ok: false, error: `${r.pkg}@${version} did not answer --version with ${version}; ${stays}` };
        // The switch: one rename, so a job starting now gets the old or the new one whole, and one running keeps its files.
        const link = path.join(tools, 'bin', r.bin);
        fs.mkdirSync(path.dirname(link), { recursive: true });
        const tmpLink = `${link}.next-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
        try {
            fs.symlinkSync(bin, tmpLink);
            fs.renameSync(tmpLink, link);
        } finally { fs.rmSync(tmpLink, { force: true }); }
        log(`${id} now runs ${version}${from && from !== version ? ` (was ${from}, kept for the jobs still on it)` : ''}`);
        return { ok: true, id, from, to: version, where: link, said: proof.said };
    } finally {
        if (staging) fs.rmSync(staging, { recursive: true, force: true });
        fs.rmSync(scratch, { recursive: true, force: true });
    }
}

// ── What is on disk, what npm has, and removing the old versions no job uses any more ──

/** Orders two versions (x.y.z, a pre-release below its release). */
function compareVersions(a, b) {
    const [am, ap = ''] = String(a).split(/-(.*)/s);
    const [bm, bp = ''] = String(b).split(/-(.*)/s);
    const an = am.split('.').map(Number);
    const bn = bm.split('.').map(Number);
    for (let i = 0; i < 3; i++) if (an[i] !== bn[i]) return an[i] - bn[i];
    if (ap === bp) return 0;
    if (!ap) return 1;
    if (!bp) return -1;
    return ap < bp ? -1 : 1;
}

/** The published version folders of a store, newest first (a staging or removing folder is never one). */
function keptVersions(r, env) {
    let names = [];
    try { names = fs.readdirSync(versionsDir(r, env)); } catch { return []; }
    return names.filter((n) => VERSION_RE.test(n)).sort(compareVersions).reverse();
}

/** Where an older runner's `npm i -g --prefix tools` put a package: tools/lib/node_modules/<pkg>. */
const inPlaceDir = (r, env) => path.join(absTools(env), 'lib', 'node_modules', ...String(r.pkg).split('/'));

/**
 * A copy an older runner installed in place that the link no longer runs: { dir, version } (version null when its
 * package.json names none), or null. Only a folder whose package.json names this very package counts, and only while
 * tools/bin/<bin> points into the side-by-side versions: with no link, or a link still on the copy, it is not left over.
 */
function leftInPlace(r, env, id) {
    const dir = inPlaceDir(r, env);
    let pkg;
    try { pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); } catch { return null; }
    if (!pkg || pkg.name !== r.pkg || !activeVersion(id, env)) return null;
    return { dir, version: VERSION_RE.test(String(pkg.version)) ? pkg.version : null };
}

/** The version of a copy an older runner installed in place (tools/lib/node_modules/<pkg>), when the link runs it. */
function inPlaceVersion(r, env) {
    const dir = inPlaceDir(r, env);
    try {
        const real = fs.realpathSync(path.join(absTools(env), 'bin', r.bin));
        if (!real.startsWith(fs.realpathSync(dir) + path.sep)) return null;
        const v = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version;
        return VERSION_RE.test(String(v)) ? v : null;
    } catch { return null; }
}

/** npm's newest stable build of a package with a downloadable tarball (what an upgrade would adopt), or null. */
function newestPublished(r, env, { spawn = spawnSync } = {}) {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ovc-view-'));
    try {
        const npm = env.OPENVIBE_CODES_NPM || 'npm';
        const view = spawn(npm, ['view', `${r.pkg}@latest`, 'version', 'dist.tarball', '--json'], { env: packageEnv(env, scratch), cwd: scratch, encoding: 'utf8', timeout: 30_000 });
        if (!view || view.error || view.status !== 0) return null;
        let meta = null;
        try { meta = JSON.parse(String(view.stdout || '')); } catch { return null; }
        const v = meta && !Array.isArray(meta) && typeof meta.version === 'string' ? meta.version : '';
        return VERSION_RE.test(v) && !v.includes('-') && /^https:\/\//.test(String(meta['dist.tarball'] || '')) ? v : null;
    } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
}

/**
 * One npm harness's versions: { current, in_place, newest, older, upgrade }. `current` is what tools/bin/<bin> runs
 * (from the versions folders, or an older runner's in-place copy); `older` the other versions kept on disk, newest
 * first; `newest` npm's newest distributable build, asked only with `latest` (and only for an installed harness), with
 * no key or runner config (packageEnv). Null for a harness that is not installed with npm.
 */
function versions(id, env = process.env, { latest = false, spawn = spawnSync, cache = new Map() } = {}) {
    const r = recipeOf(id);
    if (!r || r.via !== 'npm' || !r.bin) return null;
    const active = activeVersion(id, env);
    const placed = active ? null : inPlaceVersion(r, env);
    const current = active || placed;
    const older = keptVersions(r, env).filter((v) => v !== active);
    const left = placed ? null : leftInPlace(r, env, id);
    let newest = null;
    if (latest && current) {
        if (!cache.has(r.pkg)) cache.set(r.pkg, newestPublished(r, env, { spawn }));
        newest = cache.get(r.pkg);
    }
    const behind = newest && compareVersions(newest, current) > 0;
    return { current, in_place: !!placed, newest, older, left_in_place: left ? (left.version || 'unknown version') : null, upgrade: behind ? `openvibe-codes upgrade ${id}` : null };
}

/**
 * Which versions of a store running processes use, read from /proc: a process whose program, working folder, command
 * line or mapped files lie in tools/versions/<package>/<version> uses that version. One started through the link
 * (tools/bin/<bin>, as a job's agent is) runs whichever version the link named when it began, which cannot be told
 * afterwards, so it counts as using them all, as does one named just <bin> whose PATH lists tools/bin (a Node CLI that
 * set its process title, which hides which copy it runs). `placed` lists the processes with a path inside `inPlace` (an older
 * runner's in-place copy). Null where there is no /proc to read.
 */
function versionsInUse(r, env, { procRoot = '/proc', inPlace = null } = {}) {
    let pids;
    try { pids = fs.readdirSync(procRoot).filter((n) => /^\d+$/.test(n)); } catch { return null; }
    const stores = [versionsDir(r, env)];
    try { stores.push(fs.realpathSync(stores[0])); } catch { /* not there yet */ }
    const binDir = path.join(absTools(env), 'bin');
    const links = new Set([path.join(binDir, r.bin)]);
    try { links.add(path.join(fs.realpathSync(binDir), r.bin)); } catch { /* not there yet */ }
    const binDirs = new Set([...links].map((l) => path.dirname(l)));
    const placedDirs = [];
    if (inPlace) {
        placedDirs.push(inPlace);
        try { placedDirs.push(fs.realpathSync(inPlace)); } catch { /* gone */ }
    }
    const used = new Map();
    const viaLink = [];
    const placed = [];
    const read = (fn) => { try { return fn(); } catch { return null; } };
    for (const pid of pids) {
        const dir = path.join(procRoot, pid);
        const paths = [read(() => fs.readlinkSync(path.join(dir, 'exe'))), read(() => fs.readlinkSync(path.join(dir, 'cwd')))];
        const argv = String(read(() => fs.readFileSync(path.join(dir, 'cmdline'), 'utf8')) || '').split('\0');
        for (const arg of argv) paths.push(arg);
        // A Node CLI that sets process.title (Claude Code names itself "claude") leaves neither its path in cmdline nor
        // its files in exe or maps: only the bare command name. One whose PATH lists this runner's tools/bin (or whose
        // env cannot be read) may run any copy, so it counts as started through the link.
        if (argv[0] === r.bin && !viaLink.includes(pid)) {
            const envOf = read(() => fs.readFileSync(path.join(dir, 'environ'), 'utf8'));
            const at = read(() => fs.readlinkSync(path.join(dir, 'cwd'))) || '/';
            const onPath = envOf === null || envOf.split('\0').some((kv) => kv.startsWith('PATH=')
                && kv.slice(5).split(path.delimiter).some((p) => p && binDirs.has(path.resolve(at, p))));
            if (onPath) viaLink.push(pid);
        }
        for (const line of String(read(() => fs.readFileSync(path.join(dir, 'maps'), 'utf8')) || '').split('\n')) {
            const at = line.indexOf('/');
            if (at >= 0) paths.push(line.slice(at).replace(/ \(deleted\)$/, ''));
        }
        for (const p of paths) {
            if (!p || !path.isAbsolute(p)) continue;
            if (links.has(p)) { if (!viaLink.includes(pid)) viaLink.push(pid); continue; }
            if (placedDirs.some((d) => p === d || p.startsWith(d + path.sep)) && !placed.includes(pid)) placed.push(pid);
            for (const store of stores) {
                if (!p.startsWith(store + path.sep)) continue;
                const v = p.slice(store.length + 1).split(path.sep)[0];
                if (VERSION_RE.test(v)) used.set(v, [...new Set([...(used.get(v) || []), pid])]);
            }
        }
    }
    return { used, viaLink, placed };
}

/**
 * Removes the older versions of each npm harness (or of `ids`) that no running process uses. The version the link
 * points at always stays, and so does every version while a process started through the link is still running.
 * A version leaves in one rename out of the store before it is deleted; if the link was switched back to it meanwhile,
 * it is put back. An older runner's in-place copy the link has moved off goes the same way (pruneInPlace).
 * Returns { ok, agents: [{ id, removed, kept: [{ version, why }], in_place? }] }, or { ok: false, error }
 * where running processes cannot be seen (then nothing is removed).
 */
function prune(env = process.env, { ids = null, procRoot = '/proc', log = () => {} } = {}) {
    const seen = new Set();
    const agents = [];
    for (const id of ids || Object.keys(recipes)) {
        const r = recipeOf(id);
        if (!r || r.via !== 'npm' || !r.bin || seen.has(storeOf(r))) continue;
        seen.add(storeOf(r));
        const active = activeVersion(id, env);
        const old = keptVersions(r, env).filter((v) => v !== active);
        const left = leftInPlace(r, env, id);
        if (!old.length && !left) continue;
        const inUse = versionsInUse(r, env, { procRoot, inPlace: left && left.dir });
        if (!inUse) return { ok: false, error: 'the running jobs cannot be seen here (no /proc): nothing was removed' };
        const row = { id, removed: [], kept: [] };
        for (const v of old) {
            if (inUse.viaLink.length) { row.kept.push({ version: v, why: `a job started through ${r.bin} is still running (pid ${inUse.viaLink.join(', ')}): try again when it ends` }); continue; }
            if (inUse.used.has(v)) { row.kept.push({ version: v, why: `a job is using it (pid ${inUse.used.get(v).join(', ')})` }); continue; }
            const dir = path.join(versionsDir(r, env), v);
            const away = path.join(versionsDir(r, env), `.removing-${v}-${crypto.randomBytes(6).toString('hex')}`);
            try { fs.renameSync(dir, away); } catch (e) { row.kept.push({ version: v, why: `could not remove it (${e.code || 'error'})` }); continue; }
            if (activeVersion(id, env) === v) {
                fs.renameSync(away, dir);
                row.kept.push({ version: v, why: 'it was switched back to while being removed' });
                continue;
            }
            fs.rmSync(away, { recursive: true, force: true });
            log(`removed ${id} ${v}`);
            row.removed.push(v);
        }
        if (left) row.in_place = pruneInPlace(r, env, id, left, inUse, log);
        agents.push(row);
    }
    return { ok: true, agents };
}

/**
 * Removes an older runner's in-place copy once the link has moved off it, no other command in tools/bin runs from it
 * and no running process uses it (nor one started through the link, which may have begun on it). It leaves in one
 * rename and is deleted only if the link still runs a side-by-side version; otherwise it is put back.
 * Returns { version, removed, why? }.
 */
function pruneInPlace(r, env, id, left, inUse, log) {
    const out = { version: left.version, removed: false };
    const binDir = path.join(absTools(env), 'bin');
    let real;
    try { real = fs.realpathSync(left.dir); } catch { return { ...out, why: 'it could not be read' }; }
    const store = (() => { try { return fs.realpathSync(versionsDir(r, env)) + path.sep; } catch { return null; } })();
    const runsStore = () => { try { return !!store && fs.realpathSync(path.join(binDir, r.bin)).startsWith(store); } catch { return false; } };
    if (!runsStore()) return { ...out, why: `tools/bin/${r.bin} does not run a version beside it` };
    let names = [];
    try { names = fs.readdirSync(binDir); } catch { return { ...out, why: 'tools/bin could not be read' }; }
    for (const n of names) {
        let to;
        try { to = fs.realpathSync(path.join(binDir, n)); } catch (e) {
            if (e.code === 'ENOENT') continue; // a link to nothing runs nothing
            return { ...out, why: `tools/bin/${n} could not be read` };
        }
        if (to === real || to.startsWith(real + path.sep)) return { ...out, why: `tools/bin/${n} still runs it` };
    }
    if (inUse.viaLink.length) return { ...out, why: `a job started through ${r.bin} is still running (pid ${inUse.viaLink.join(', ')}): try again when it ends` };
    if (inUse.placed.length) return { ...out, why: `a job is using it (pid ${inUse.placed.join(', ')})` };
    const away = path.join(path.dirname(left.dir), `.removing-${path.basename(left.dir)}-${crypto.randomBytes(6).toString('hex')}`);
    try { fs.renameSync(left.dir, away); } catch (e) {
        if (e.code === 'ENOENT') return { ...out, why: 'it was already gone' };
        return { ...out, why: `could not remove it (${e.code || 'error'})` };
    }
    if (!runsStore()) {
        let back = true;
        try { fs.renameSync(away, left.dir); } catch { back = false; }
        return { ...out, why: `tools/bin/${r.bin} moved while it was being removed${back ? '' : `, so it was left at ${away}`}` };
    }
    fs.rmSync(away, { recursive: true, force: true });
    if (String(r.pkg).includes('/')) { try { fs.rmdirSync(path.dirname(left.dir)); } catch { /* the scope folder holds others */ } }
    log(`removed ${id} ${left.version || ''} (installed in place)`);
    return { ...out, removed: true };
}

/** Installs the harness a run needs when it is missing and installing is allowed (OPENVIBE_CODES_AUTOINSTALL, default on). */
function ensure(adapter, env, opts = {}) {
    if (!adapter || adapter.kind !== 'cli' || !recipeOf(adapter.id)) return { ok: true, skipped: true };
    const where = onPath(adapter.bin, env);
    if (where) return { ok: true, where };
    if (env.OPENVIBE_CODES_AUTOINSTALL === '0') return { ok: false, error: `\`${adapter.bin}\` is not on PATH and installing is off (OPENVIBE_CODES_AUTOINSTALL=0): openvibe-codes install ${adapter.id}` };
    return install(adapter.id, env, opts);
}

function onPath(bin, env) {
    for (const dir of String(env.PATH || '').split(path.delimiter).filter(Boolean)) {
        try { fs.accessSync(path.join(dir, bin), fs.constants.X_OK); return path.join(dir, bin); } catch { /* the next one */ }
    }
    return null;
}

// ── Locker: the actor's keys, and a login sealed to them ──

/** The actor's Locker keys: created once (private half 0600 in its profile); returns the public half to share with. */
async function lockerKeys(env, actor) {
    const locker = require('openvibe-sdk/locker');
    const dir = profileEnv(env, actor || env.OPENVIBE_CODES_PROFILE || 'default').OPENVIBE_CODES_PROFILE_DIR;
    const file = path.join(dir, 'locker-keys.json');
    let stored = null;
    try { stored = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { stored = null; }
    if (!stored) {
        const person = await locker.generatePersonKeys();
        stored = { private: await locker.exportPrivateKeys(person), public: await locker.exportPersonKeys(person) };
        fs.writeFileSync(file, JSON.stringify(stored), { mode: 0o600 });
    }
    return { file, public: stored.public, person: await locker.importPersonKeys({ ...stored.private, ecdh: stored.private.ecdh, signing: stored.private.signing }) };
}

// What a login's value becomes in the agent's environment.
const LOGIN_ENV = {
    'claude-code': (v) => (/^sk-ant-oat/.test(v) ? { CLAUDE_CODE_OAUTH_TOKEN: v } : { ANTHROPIC_API_KEY: v }),
    'claude-other': (v) => ({ ANTHROPIC_AUTH_TOKEN: v }),
    codex: (v) => ({ OPENAI_API_KEY: v }),
    opencode: (v) => ({ OPENAI_API_KEY: v }),
    aider: (v) => (/^sk-ant-/.test(v) ? { ANTHROPIC_API_KEY: v } : { OPENAI_API_KEY: v }),
};

/**
 * The actor's login for one harness from Locker, as env for one run: the item (OPENVIBE_CODES_LOGIN_<ID>=locker:<item
 * id>, or `item`) is fetched with OPENVIBE_LOCKER_TOKEN and opened with the actor's own key. Never written to disk.
 */
async function lockerLogin(id, env, { fetch: fetchImpl = globalThis.fetch, item = null } = {}) {
    const ref = String(item || env[`OPENVIBE_CODES_LOGIN_${envKey(id)}`] || '').replace(/^locker:/, '');
    if (!ref) return null;
    if (!/^[A-Za-z0-9_-]{4,80}$/.test(ref)) throw Object.assign(new Error('a Locker item id is letters, digits, dash or underscore'), { code: 'bad_item' });
    if (!env.OPENVIBE_LOCKER_TOKEN) throw Object.assign(new Error('set OPENVIBE_LOCKER_TOKEN (the actor\'s Locker token) to read its logins'), { code: 'no_locker_token' });
    const base = String(env.OPENVIBE_LOCKER_URL || LOCKER).replace(/\/+$/, '');
    const res = await fetchImpl(`${base}/api/v1/logins/${encodeURIComponent(ref)}/content`, { headers: { Authorization: `Bearer ${env.OPENVIBE_LOCKER_TOKEN}`, Accept: 'application/octet-stream' } });
    if (!res.ok) throw Object.assign(new Error(`Locker did not give the login (${res.status}): share it with this actor's key (openvibe-codes setup prints it)`), { code: 'locker_refused' });
    const envelope = new Uint8Array(await res.arrayBuffer());
    const keys = await lockerKeys(env, env.OPENVIBE_CODES_PROFILE);
    const bytes = await require('openvibe-sdk/locker').open(envelope, { person: keys.person });
    const text = Buffer.from(bytes).toString('utf8').trim();
    let value = text;
    try { const j = JSON.parse(text); value = String(j.token || j.key || j.value || j.password || '').trim(); } catch { /* a bare value */ }
    if (!value) throw Object.assign(new Error('the Locker login is empty'), { code: 'locker_empty' });
    const map = LOGIN_ENV[id];
    return map ? map(value) : null;
}

/** Exchange as every harness's gateway: one Exchange key, its OpenAI- and Anthropic-compatible endpoints. */
function exchangeLogin(id, env) {
    const key = env.OPENVIBE_EXCHANGE_KEY;
    if (!key) return null;
    const base = String(env.OPENVIBE_EXCHANGE_URL || EXCHANGE).replace(/\/+$/, '');
    if (id === 'claude-other' || id === 'claude-code') return { ANTHROPIC_BASE_URL: base, ANTHROPIC_AUTH_TOKEN: key };
    if (id === 'codex' || id === 'opencode' || id === 'aider') return { OPENAI_BASE_URL: `${base}/v1`, OPENAI_API_KEY: key };
    return null;
}

/** Every harness here: installed, its login, ready, and the one command that fixes what is missing. */
function doctor(adapters, env, { logins = [] } = {}) {
    const signed = new Map(logins.map((l) => [l.id, l]));
    return Object.values(adapters).filter((a) => a && a.kind === 'cli').map((a) => {
        const where = onPath(a.bin, env);
        const r = recipeOf(a.id);
        const login = signed.get(a.id);
        const viaLocker = !!env[`OPENVIBE_CODES_LOGIN_${envKey(a.id)}`];
        const viaExchange = !!exchangeLogin(a.id, env);
        const signedIn = !!(login && login.signed_in) || viaLocker || viaExchange;
        const fix = !where ? (r ? `openvibe-codes install ${a.id}` : `install ${a.name} by hand`)
            : !signedIn ? `${a.bin} (then sign in), or a Locker login: openvibe-codes setup --login locker${a.id === 'claude-code' || a.id === 'codex' ? ', or OPENVIBE_EXCHANGE_KEY for Exchange' : ''}` : null;
        return { id: a.id, name: a.name, installed: !!where, where, login: viaLocker ? 'locker' : viaExchange ? 'exchange' : signedIn ? 'own' : null, ready: !!where && signedIn, fix };
    });
}

// Each agent's own sign-in, run inside the actor's homes (`openvibe-codes login <agent> --profile <actor>`).
// Codex signs in with a device code (12-10, Codex's walk: "The sign-in ended without signing in" on a Link machine).
// Plain `codex login` waits for the browser to come back to localhost:1455 on the machine itself, which a person
// approving from their own computer never reaches; --device-auth prints a link and a one-time code to type there, and
// the machine waits for the approval on its own.
const LOGIN_ARGS = { 'claude-code': ['auth', 'login'], codex: ['login', '--device-auth'], opencode: ['auth', 'login'], 'command-code': ['login'] };

module.exports = { LOGIN_ARGS, recipes, recipeOf, home, withTools, profileEnv, install, ensure, upgrade, activeVersion, packageEnv, versions, prune, compareVersions, lockerKeys, lockerLogin, exchangeLogin, doctor, LOGIN_ENV };
