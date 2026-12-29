'use strict';
/**
 * Provisioning: a harness installs itself, each actor has a home of its own, and a login comes from Locker or Exchange
 * (2026-11-16; the owner: "shouldn't it handle installing claude code on its own per each user's individual sandbox or
 * multi machine setup or multi actors per machine … with Link", "interconnected with locker for logins", "and with
 * openvibe.exchange and openvibe.computer … make it way better").
 *
 * Where things live (never global, never root):
 *   <home>                    OPENVIBE_CODES_HOME, or ~/.openvibe-codes
 *   <home>/tools              the harnesses this runner installed (npm and uv ones side by side, uv tool for older
 *                             in-place copies); tools/bin goes first on PATH
 *   <home>/tools/versions/<package>/<version>   a harness kept side by side (every npm install or upgrade, every Aider
 *                             install), one folder per version; tools/bin/<bin> links to the one in use and moves in one
 *                             rename, so a running job keeps the files it started on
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
 *   install(id, env, { spawn }) / ensure(adapter, env, opts)   an npm or uv harness lands side by side, as an upgrade does
 *   upgrade(id, env, { to })                       a new version beside the old, proven without keys, switched in one rename
 *                                                  (npm and uv harnesses; every Aider install goes this way)
 *   versions(id, env, { latest }) / prune(env)     the version in use, npm's newest build, the older ones kept; removing
 *                                                  the older ones (and an older runner's in-place copy) no running job uses
 *   startOn(cmd, env)                              the version a job's agent starts on, recorded for prune, and its own path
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
        // Side by side, whether an upgrade already made this harness's link (tools/bin/<bin> → tools/versions/…, which npm
        // will not write over: EEXIST) or not: the pin, else npm's latest.
        const up = upgrade(id, env, { to: pin || null, spawn, log });
        if (!up.ok) return { ok: false, error: up.error };
        return { ok: true, where: up.where, version: up.said || up.to, from: up.from, to: up.to };
    } else if (r.via === 'npx') {
        // An ACP agent: fetch its pinned package into npm's cache, where npx finds it on the first run.
        const npm = env.OPENVIBE_CODES_NPM || 'npm';
        log(`fetching ${r.pkg} ahead`);
        res = spawn(npm, ['cache', 'add', r.pkg, '--no-fund', '--no-audit', '--loglevel=error'], { env, encoding: 'utf8', timeout: 300_000 });
        if (res && !res.error && res.status === 0) return { ok: true, where: `npx ${r.pkg}`, version: r.pkg.split('@').pop() };
    } else if (r.via === 'uv') {
        return installUv(id, r, env, pin, { spawn, log });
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
    if (!r || (r.via !== 'npm' && r.via !== 'uv') || !r.bin) return null;
    const binDir = path.join(absTools(env), 'bin');
    let target;
    try { target = fs.readlinkSync(path.join(binDir, r.bin)); } catch { return null; }
    const base = versionsDir(r, env) + path.sep;
    const abs = path.resolve(binDir, target);
    if (!abs.startsWith(base)) return null;
    const v = abs.slice(base.length).split(path.sep)[0];
    return (r.via === 'uv' ? PEP440 : VERSION_RE).test(v) ? v : null;
}

/** Runs a copy's `--version` with no key, no login and an empty home; true only when it names exactly `version`. */
function proves(bin, version, env, scratch, spawn, pattern = VERSION_IN) {
    const home = fs.mkdtempSync(path.join(scratch, 'proof-'));
    const toolsBin = path.join(absTools(env), 'bin');
    const rest = String(env.PATH || '').split(path.delimiter).filter((p) => p && path.resolve(p) !== toolsBin);
    const proofEnv = { PATH: [path.dirname(bin), ...rest].join(path.delimiter), HOME: home, LANG: env.LANG || 'C.UTF-8' };
    const v = spawn(bin, ['--version'], { env: proofEnv, cwd: home, encoding: 'utf8', timeout: 30_000 });
    const said = v && !v.error && v.status === 0 ? String(v.stdout || '').trim().split('\n')[0] : '';
    const m = said.match(pattern);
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
    if (r.via !== 'npm' && r.via !== 'uv') return { ok: false, error: `${id} is pinned by its ${r.via === 'npx' ? 'ACP entry' : r.via} recipe: side-by-side upgrades are for npm and uv harnesses` };
    if (to !== null && to !== undefined && (typeof to !== 'string' || !to)) return { ok: false, error: 'no version given after --to (like 2.1.325)' };
    if (r.via === 'uv') {
        const u = installUv(id, r, env, to || env[`OPENVIBE_CODES_PIN_${envKey(id)}`] || null, { spawn, log });
        return u.ok ? { ...u, id } : u;
    }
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
        const point = (target) => {
            const tmpLink = `${link}.next-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
            try {
                fs.symlinkSync(target, tmpLink);
                fs.renameSync(tmpLink, link);
            } finally { fs.rmSync(tmpLink, { force: true }); }
        };
        let before = null;
        try { before = fs.readlinkSync(link); } catch { /* no link yet */ }
        // Relative, as npm's own links are: the same folder seen at another path (a Link job sees the person's
        // sandbox at /sandbox, the host at its own path; a moved home) still leads to the version.
        point(path.relative(path.dirname(link), bin));
        // prune() renames an old version out of the store and then looks at the link; this side moves the link and then
        // looks at the version. Whichever goes second sees the other, so a version prune took away while it was being
        // proven here is never left linked: the link goes back to what it named, and nothing else changes.
        if (!fs.existsSync(bin)) {
            if (before !== null) point(before); else fs.rmSync(link, { force: true });
            return { ok: false, error: `${r.pkg}@${version} was removed (doctor --prune) while it was being switched to; ${stays}: run the upgrade again` };
        }
        log(`${id} now runs ${version}${from && from !== version ? ` (was ${from}, kept for the jobs still on it)` : ''}`);
        return { ok: true, id, from, to: version, where: link, said: proof.said };
    } finally {
        if (staging) fs.rmSync(staging, { recursive: true, force: true });
        fs.rmSync(scratch, { recursive: true, force: true });
    }
}

// ── uv harnesses (Aider): every install side by side, one folder per version ──
// `uv tool install` over the live copy replaces the files a running job still loads (harness-updates.md), so every Aider
// install (`openvibe-codes install aider`, a run's auto-install, `openvibe-codes upgrade aider`) goes beside it, by the
// rules npm upgrades keep above: exactly the version asked for (the pin, else the newest stable release uv resolves),
// installed and proven where nobody looks, then published whole into tools/versions/<package>/<version> and never
// changed or removed afterwards, the published copy proven again, and only then tools/bin/<bin> moved in one rename.
// One difference: uv writes the absolute path of its virtualenv into every script it installs, so a uv build cannot be
// renamed into place. It is built in tools/versions/<package>/.build-<version>-<random>, a folder that never moves, and
// published by creating tools/versions/<package>/<version> as a link to it, in one step that fails when another install
// published that version first (that copy is the one, and ours goes). An older in-place copy (tools/uv) is left alone
// for the jobs that run from it.
const PEP440 = /^\d+(?:\.\d+)*(?:(?:a|b|rc)\d+)?(?:\.post\d+)?(?:\.dev\d+)?$/i;
const PEP440_IN = /(?<![0-9A-Za-z.])(\d+(?:\.\d+)*(?:(?:a|b|rc)\d+)?(?:\.post\d+)?(?:\.dev\d+)?)/i;
const PRERELEASE = /(?:a|b|rc|\.dev)\d+/i;
const PYPI = 'https://pypi.org/simple';

/**
 * The env every uv operation runs with: nothing of the runner's own (as packageEnv for npm). Only PATH and the locale
 * come through; HOME, TMPDIR and uv's cache are fresh folders in `scratch`, uv reads no config file, and the index is
 * PyPI's, so no key, login, index credential or proxy the runner set up is read or sent. A Python uv downloads goes
 * into the build (`python`), which outlives the scratch folder.
 */
function uvEnv(env, scratch, python) {
    const out = {};
    for (const k of ['PATH', 'LANG', 'LC_ALL', 'SYSTEMROOT', 'PATHEXT']) if (env[k]) out[k] = env[k];
    const home = path.join(scratch, 'home');
    fs.mkdirSync(home, { recursive: true });
    return {
        ...out,
        HOME: home,
        USERPROFILE: home,
        TMPDIR: scratch,
        UV_NO_CONFIG: '1',
        UV_CACHE_DIR: path.join(scratch, 'uv-cache'),
        UV_DEFAULT_INDEX: PYPI,
        UV_LINK_MODE: 'copy',
        ...(python ? { UV_PYTHON_INSTALL_DIR: python } : {}),
    };
}

/** The exact version to install: the pin (or `--to`), or the newest stable release uv resolves from PyPI. */
function uvVersion(r, env, pin, scratch, spawn) {
    if (pin) return PEP440.test(pin) ? { version: pin } : { error: `${String(pin).slice(0, 40)} is not a version of ${r.pkg} (like 0.86.1)` };
    const uv = env.OPENVIBE_CODES_UV || 'uv';
    const res = spawn(uv, ['pip', 'compile', '-', '--no-deps', '--no-header', '--no-annotate'], { env: uvEnv(env, scratch), cwd: scratch, input: `${r.pkg}\n`, encoding: 'utf8', timeout: 120_000 });
    if (!res || res.error || res.status !== 0) {
        const why = res && res.error ? res.error.message : String((res && res.stderr) || '').trim().split('\n').slice(-1)[0];
        return { error: `could not find the newest ${r.pkg}: ${why || 'uv failed'}` };
    }
    const name = r.pkg.toLowerCase().replace(/[-_.]+/g, '[-_.]');
    const m = String(res.stdout || '').match(new RegExp(`^${name}==(\\S+)\\s*$`, 'im'));
    if (!m || !PEP440.test(m[1])) return { error: `could not find the newest ${r.pkg}: uv named no version` };
    if (PRERELEASE.test(m[1])) return { error: `the newest ${r.pkg} uv found is ${m[1]}, not a stable release` };
    return { version: m[1] };
}

/** Installs one uv harness side by side (see above). Returns { ok, where, version, from, to, said } or { ok: false, error }. */
function installUv(id, r, env, pin, { spawn = spawnSync, log = () => {} } = {}) {
    const tools = absTools(env);
    const binDir = path.join(tools, 'bin');
    const link = path.join(binDir, r.bin);
    const from = activeVersion(id, env);
    const stays = `${from || 'the current one'} stays`;
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ovc-uv-'));
    let build = null;
    try {
        const want = uvVersion(r, env, pin, scratch, spawn);
        if (want.error) return { ok: false, error: `${want.error}; ${stays}` };
        const { version } = want;
        const store = versionsDir(r, env);
        const dir = path.join(store, version);
        const bin = path.join(dir, 'bin', r.bin);
        fs.mkdirSync(store, { recursive: true });
        let published = false;
        try { fs.lstatSync(dir); published = true; } catch { /* not yet */ }
        if (published) log(`${r.pkg} ${version} is already kept: switching to it`);
        else {
            build = fs.mkdtempSync(path.join(store, `.build-${version}-`));
            const uv = env.OPENVIBE_CODES_UV || 'uv';
            log(`installing ${r.pkg}==${version} with uv beside the current one, into ${dir}`);
            const res = spawn(uv, ['tool', 'install', `${r.pkg}==${version}`], {
                env: { ...uvEnv(env, scratch, path.join(build, 'python')), UV_TOOL_DIR: path.join(build, 'tools'), UV_TOOL_BIN_DIR: path.join(build, 'bin') },
                cwd: scratch, encoding: 'utf8', timeout: 300_000,
            });
            if (!res || res.error || res.status !== 0) {
                const why = res && res.error ? res.error.message : String((res && (res.stderr || res.stdout)) || '').trim().split('\n').slice(-2).join(' ');
                return { ok: false, error: `could not install ${r.pkg}: ${why || 'it failed'}; ${stays}` };
            }
            const built = path.join(build, 'bin', r.bin);
            if (!fs.existsSync(built)) return { ok: false, error: `${r.pkg} installed, but ${r.bin} is not in it; ${stays}` };
            const p = proves(built, version, env, scratch, spawn, PEP440_IN);
            if (!p.ok) return { ok: false, error: `${r.pkg} ${version} did not answer --version with ${version}${p.said ? ` (it said ${p.said.slice(0, 60)})` : ''}; ${stays}` };
            try {
                fs.symlinkSync(path.basename(build), dir);
                build = null;
            } catch (e) {
                // Another install published this version first: that copy is the one, and ours goes.
                if (e.code !== 'EEXIST') throw e;
            }
        }
        // The published copy itself, proven before anything points at it; a bad one is refused, never changed or removed.
        const proof = proves(bin, version, env, scratch, spawn, PEP440_IN);
        if (!proof.ok) return { ok: false, error: `${r.pkg} ${version} did not answer --version with ${version}${proof.said ? ` (it said ${proof.said.slice(0, 60)})` : ''}; ${stays}` };
        fs.mkdirSync(binDir, { recursive: true });
        const tmpLink = `${link}.next-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
        try {
            // Relative, as npm upgrades' links are.
            fs.symlinkSync(path.relative(binDir, bin), tmpLink);
            fs.renameSync(tmpLink, link);
        } finally { fs.rmSync(tmpLink, { force: true }); }
        log(`${r.bin} now runs ${version}${from && from !== version ? ` (was ${from}, kept for the jobs still on it)` : ''}`);
        return { ok: true, where: link, version, from, to: version, said: proof.said };
    } finally {
        if (build) fs.rmSync(build, { recursive: true, force: true });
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
 * afterwards, so it counts as using them all. `placed` lists the processes with a path inside `inPlace` (an older
 * runner's in-place copy, tools/lib/node_modules/<pkg>). `held`, `stale` and `unreadable` are the versions jobs recorded
 * they started on (heldVersions). Null where there is no /proc to read.
 *
 * A path is the process's own: a Link job sees the person's sandbox at /sandbox, so its agent runs as
 * /sandbox/…/tools/bin/<bin>, not by the host path doctor sees. So a path counts by the layout this runner makes
 * (…/tools/bin/<bin>, …/tools/versions/<package>/<version>/…, …/tools/lib/node_modules/<pkg>/…) wherever it is mounted;
 * one more kept version is the cost of a match that turns out to be another home's.
 *
 * A process whose details cannot be read (EACCES and the like) might be running any version, so it is `unknown` and
 * prune removes nothing while it runs. Except where /proc itself (status and file owners, readable by everyone) says
 * why they are closed: the process is another user's, holds capabilities the caller lacks, or is not dumpable. A job's
 * agent is none of those (an exec of node or of the agent resets them), so such a process is judged by its command line,
 * which /proc always shows; one whose command line cannot be read either is unknown.
 *
 * A process with no memory of its own runs nothing: a zombie its parent has not reaped yet (state Z or X in its stat,
 * readable by everyone), or one exiting (no program, no mapped files, every detail it has left readable). /proc makes
 * such a process's environment root's, so it is not read; it holds no version.
 *
 * A program that renames itself (Claude Code sets process.title = "claude") overwrites its command line: the link it
 * started through is gone from it, its program is node and its folder the job's. So a process whose command line names
 * no program and that runs with this runner's tools/bin on its PATH (as every job's agent does) counts as started
 * through the link too; so does one that took the harness's own name with …/tools/bin elsewhere on its PATH (a Link
 * job's /sandbox). Another tool's tools/bin folder (an Android SDK's) does not make every renamed process a job.
 */
function versionsInUse(r, env, { procRoot = '/proc', inPlace = null } = {}) {
    let pids;
    try { pids = fs.readdirSync(procRoot).filter((n) => /^\d+$/.test(n)); } catch { return null; }
    const stores = [versionsDir(r, env)];
    try { stores.push(fs.realpathSync(stores[0])); } catch { /* not there yet */ }
    const binDir = path.join(absTools(env), 'bin');
    const links = new Set([path.join(binDir, r.bin)]);
    try { links.add(path.join(fs.realpathSync(binDir), r.bin)); } catch { /* not there yet */ }
    const linkTail = path.sep + path.join('tools', 'bin', r.bin);
    const binDirs = new Set([binDir]);
    try { binDirs.add(fs.realpathSync(binDir)); } catch { /* not there yet */ }
    const binTail = path.sep + path.join('tools', 'bin');
    const storeMark = path.sep + path.join('tools', 'versions', storeOf(r)) + path.sep;
    const placedDirs = [];
    if (inPlace) {
        placedDirs.push(inPlace);
        try { placedDirs.push(fs.realpathSync(inPlace)); } catch { /* gone */ }
    }
    const placeMark = path.sep + path.join('tools', 'lib', 'node_modules', ...String(r.pkg).split('/'));
    const inCopy = (p) => placedDirs.some((d) => p === d || p.startsWith(d + path.sep)) || p.endsWith(placeMark) || p.includes(placeMark + path.sep);
    const used = new Map();
    const viaLink = [];
    const placed = [];
    const unknown = [];
    const gone = (e) => e && (e.code === 'ENOENT' || e.code === 'ESRCH');
    const uid = typeof process.getuid === 'function' ? process.getuid() : null;
    const ownCaps = capsOf(read(() => fs.readFileSync(path.join(procRoot, 'self', 'status'), 'utf8')));
    for (const pid of pids) {
        const dir = path.join(procRoot, pid);
        if (/^[ZX]$/.test(String(stateOf(procRoot, pid)))) continue;
        const failed = [];
        // A detail that cannot be read is noted (never taken as "uses nothing"); one that is gone with its process is not.
        const take = (fn) => { try { return fn(); } catch (e) { if (!gone(e)) failed.push(e.code || 'error'); return null; } };
        const exe = take(() => fs.readlinkSync(path.join(dir, 'exe')));
        const cwd = take(() => fs.readlinkSync(path.join(dir, 'cwd')));
        const cmdline = take(() => fs.readFileSync(path.join(dir, 'cmdline'), 'utf8'));
        const maps = take(() => fs.readFileSync(path.join(dir, 'maps'), 'utf8'));
        if (failed.length && !fs.existsSync(dir)) continue;
        if (!failed.length && exe === null && maps === '') continue; // exiting: its memory is gone
        if (failed.length && (cmdline === null || !closedForAReason(dir, uid, ownCaps))) {
            unknown.push({ pid, why: [...new Set(failed)].join(', ') });
            continue;
        }
        const paths = [exe, cwd];
        const args = String(cmdline || '').split('\0');
        for (const arg of args) {
            paths.push(arg);
            // ./claude started from tools/bin, or a script named from its own folder.
            if (arg && !path.isAbsolute(arg) && cwd && arg.includes(path.sep)) paths.push(path.resolve(cwd, arg));
        }
        for (const line of String(maps || '').split('\n')) {
            const at = line.indexOf('/');
            if (at >= 0) paths.push(line.slice(at).replace(/ \(deleted\)$/, ''));
        }
        let told = false;
        for (const p of paths) {
            if (!p || !path.isAbsolute(p)) continue;
            if (links.has(p) || p.endsWith(linkTail)) { told = true; if (!viaLink.includes(pid)) viaLink.push(pid); continue; }
            if (inPlace && inCopy(p) && !placed.includes(pid)) placed.push(pid);
            const versionsAt = [];
            for (const store of stores) if (p.startsWith(store + path.sep)) versionsAt.push(p.slice(store.length + 1));
            const mark = p.lastIndexOf(storeMark);
            if (mark >= 0) versionsAt.push(p.slice(mark + storeMark.length));
            for (const rest of versionsAt) {
                const v = rest.split(path.sep)[0];
                if (VERSION_RE.test(v)) { told = true; used.set(v, [...new Set([...(used.get(v) || []), pid])]); }
            }
        }
        // Renamed: judged by its PATH. A process closed for a reason above is no job's agent, so it is not looked into.
        if (told || failed.length || namesProgram(args, exe)) continue;
        let environ = null;
        try { environ = fs.readFileSync(path.join(dir, 'environ'), 'utf8'); } catch (e) {
            if (!gone(e)) unknown.push({ pid, why: e.code || 'error' });
            continue;
        }
        const named = path.basename(String(args[0] || '')) === r.bin;
        if (pathOf(environ).some((d) => binDirs.has(d) || (named && d.endsWith(binTail)))) viaLink.push(pid);
    }
    return { used, viaLink, placed, unknown, ...heldVersions(stores[0], procRoot) };
}

function read(fn) { try { return fn(); } catch { return null; } }

/**
 * Whether a command line still says what it runs: an absolute path in it, or a first word its program's name starts
 * with (-bash for bash, python3 for python3.12).
 */
function namesProgram(args, exe) {
    if (args.some((a) => a && path.isAbsolute(a))) return true;
    const first = path.basename(String(args[0] || '')).replace(/^-/, '');
    return !!first && !!exe && path.basename(String(exe).replace(/ \(deleted\)$/, '')).startsWith(first);
}

/** The absolute folders on PATH in a /proc environ text, resolved. */
function pathOf(environ) {
    const entry = String(environ || '').split('\0').find((e) => e.startsWith('PATH='));
    return entry ? entry.slice(5).split(path.delimiter).filter((d) => d && path.isAbsolute(d)).map((d) => path.resolve(d)) : [];
}

/** The permitted capabilities in a /proc status text, as a BigInt (null when not there). */
function capsOf(status) {
    const m = /^CapPrm:\s*([0-9a-f]+)$/m.exec(String(status || ''));
    return m ? BigInt(`0x${m[1]}`) : null;
}

/**
 * Whether /proc says why a process's details are closed to the caller, in a way no job of this runner can be: it runs
 * as another user, it is not dumpable (its /proc files belong to someone other than the process), or it holds
 * capabilities the caller lacks. False whenever that cannot be told.
 */
function closedForAReason(dir, uid, ownCaps) {
    const status = read(() => fs.readFileSync(path.join(dir, 'status'), 'utf8'));
    const ids = /^Uid:\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*$/m.exec(String(status || ''));
    if (!ids || uid === null) return false;
    if (ids.slice(1).some((x) => Number(x) !== uid)) return true;
    const owner = read(() => fs.statSync(path.join(dir, 'maps')).uid);
    if (owner !== null && owner !== uid) return true;
    const caps = capsOf(status);
    return caps !== null && ownCaps !== null && (caps & ~ownCaps) !== 0n;
}

// ── A job records the version its agent started on, so prune can tell it apart from the ones nobody runs ──

const HOLD_NAME = /^\d+-[0-9a-f]{12}\.json$/;

/** A process's state letter from <procRoot>/<pid>/stat (Z for a zombie), or null when it cannot be read. */
function stateOf(procRoot, pid) {
    let stat;
    try { stat = fs.readFileSync(path.join(procRoot, String(pid), 'stat'), 'utf8'); } catch { return null; }
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0] || null;
}

/** A process's start time from <procRoot>/<pid>/stat: '' once it has ended, null when it cannot be read. */
function procStart(procRoot, pid) {
    let stat;
    try { stat = fs.readFileSync(path.join(procRoot, String(pid), 'stat'), 'utf8'); } catch (e) { return e.code === 'ENOENT' || e.code === 'ESRCH' ? '' : null; }
    const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    return /^\d+$/.test(String(start)) ? start : null;
}

/**
 * The versions held by a job still running, from tools/versions/<package>/.held: { held: Map version → pids, stale:
 * files of jobs that have ended, unreadable }. A hold names its job's pid and start time; a pid that is gone, or now
 * belongs to a process started later, held nothing. Anything that cannot be read makes `unreadable` true.
 */
function heldVersions(store, procRoot) {
    const dir = path.join(store, '.held');
    const out = { held: new Map(), stale: [], unreadable: false };
    let names;
    try { names = fs.readdirSync(dir); } catch (e) { out.unreadable = e.code !== 'ENOENT'; return out; }
    for (const n of names.filter((x) => HOLD_NAME.test(x))) {
        // A hold that cannot be read (one left empty by a crash) still names its job's pid: once that job has ended it
        // held nothing and is cleared, as a readable one is; while that pid runs it keeps every version.
        const unusable = () => { if (procStart(procRoot, n.split('-')[0]) === '') out.stale.push(path.join(dir, n)); else out.unreadable = true; };
        let h;
        try { h = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')); } catch (e) { if (e.code !== 'ENOENT') unusable(); continue; }
        if (!h || !VERSION_RE.test(String(h.version)) || !Number.isInteger(h.pid) || h.pid <= 0) { unusable(); continue; }
        const now = procStart(procRoot, h.pid);
        if (now === '' || (now && h.start && now !== h.start)) { out.stale.push(path.join(dir, n)); continue; }
        out.held.set(h.version, [...(out.held.get(h.version) || []), String(h.pid)]);
    }
    return out;
}

/**
 * What a job starts its agent with. When `cmd` is found on PATH as tools/bin/<bin>, a link into
 * tools/versions/<package>/<version>/bin/<bin>, the job first records that version in a hold file naming its own pid
 * (tools/versions/<package>/.held/<pid>-<random>.json), then starts the agent from that version's own path rather than
 * through the link: an upgrade switching the link meanwhile changes nothing for it, and prune sees which version it
 * runs. A version pruned between reading the link and writing the hold is read again. Returns { cmd, version,
 * release() }; anything else, or a hold that cannot be written, starts `cmd` as given (prune then keeps every version).
 */
function startOn(cmd, env = process.env, { procRoot = '/proc' } = {}) {
    const asIs = { cmd, version: null, release() {} };
    const s = String(cmd || '');
    if (!s || process.platform === 'win32') return asIs;
    let found = null;
    if (s.includes('/')) found = path.isAbsolute(s) ? s : null;
    else {
        for (const dir of String(env.PATH || '').split(path.delimiter).filter(Boolean)) {
            const p = path.resolve(dir, s);
            try { fs.accessSync(p, fs.constants.X_OK); found = p; break; } catch { /* the next one */ }
        }
    }
    if (!found || path.basename(path.dirname(found)) !== 'bin') return asIs;
    const root = path.join(path.dirname(path.dirname(found)), 'versions') + path.sep;
    for (let tries = 0; tries < 3; tries++) {
        let target;
        try {
            if (!fs.lstatSync(found).isSymbolicLink()) return asIs;
            target = path.resolve(path.dirname(found), fs.readlinkSync(found));
        } catch { return asIs; }
        if (!target.startsWith(root)) return asIs;
        const [pkg, version, binDir, ...rest] = target.slice(root.length).split(path.sep);
        if (!pkg || pkg.startsWith('.') || !VERSION_RE.test(String(version)) || binDir !== 'bin' || rest.length !== 1) return asIs;
        const held = path.join(root, pkg, '.held');
        const name = `${process.pid}-${crypto.randomBytes(6).toString('hex')}.json`;
        const file = path.join(held, name);
        const tmpFile = path.join(held, `.${name}`);
        try {
            fs.mkdirSync(held, { recursive: true });
            fs.writeFileSync(tmpFile, JSON.stringify({ version, pid: process.pid, start: procStart(procRoot, process.pid) || null }));
            fs.renameSync(tmpFile, file);
        } catch {
            try { fs.rmSync(tmpFile, { force: true }); } catch { /* never written */ }
            return asIs;
        }
        const release = () => { try { fs.rmSync(file, { force: true }); } catch { /* prune drops it once this job ends */ } };
        if (fs.existsSync(target)) return { cmd: target, version, release };
        release();
    }
    return asIs;
}

/**
 * Removes the older versions of each npm harness (or of `ids`) that no running process uses. The version the link
 * points at always stays, and so does every version while a process started through the link, or one that cannot be
 * looked into, is still running. A job that recorded the version its agent started on (startOn) keeps only that one,
 * so the rest go while it runs; a record that cannot be read keeps them all, and one made while a version is being
 * removed puts that version back.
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
        // A hold of an ended job counts for nothing whether or not it can be cleared (a .held this user cannot write).
        for (const f of inUse.stale) { try { fs.rmSync(f, { force: true }); } catch { /* cleared by a later prune */ } }
        const row = { id, removed: [], kept: [] };
        const unknown = inUse.unknown.length ? `a running process cannot be looked into (${inUse.unknown.map((u) => `pid ${u.pid}: ${u.why}`).join('; ')}), so it may be using it: try again when it ends` : null;
        for (const v of old) {
            if (unknown) { row.kept.push({ version: v, why: unknown }); continue; }
            if (inUse.viaLink.length) { row.kept.push({ version: v, why: `a job started through ${r.bin} is still running (pid ${inUse.viaLink.join(', ')}): try again when it ends` }); continue; }
            if (inUse.unreadable) { row.kept.push({ version: v, why: 'the versions running jobs started on could not be read: try again' }); continue; }
            if (inUse.held.has(v)) { row.kept.push({ version: v, why: `a job started on it is still running (pid ${inUse.held.get(v).join(', ')})` }); continue; }
            if (inUse.used.has(v)) { row.kept.push({ version: v, why: `a job is using it (pid ${inUse.used.get(v).join(', ')})` }); continue; }
            const dir = path.join(versionsDir(r, env), v);
            const away = path.join(versionsDir(r, env), `.removing-${v}-${crypto.randomBytes(6).toString('hex')}`);
            try { fs.renameSync(dir, away); } catch (e) { row.kept.push({ version: v, why: `could not remove it (${e.code || 'error'})` }); continue; }
            if (activeVersion(id, env) === v) {
                fs.renameSync(away, dir);
                row.kept.push({ version: v, why: 'it was switched back to while being removed' });
                continue;
            }
            // A job that read the link just before the switch may have recorded this version meanwhile: it stays.
            const late = heldVersions(versionsDir(r, env), procRoot);
            if (late.unreadable || late.held.has(v)) {
                fs.renameSync(away, dir);
                row.kept.push({ version: v, why: late.unreadable ? 'the versions running jobs started on could not be read: try again' : `a job started on it while it was being removed (pid ${late.held.get(v).join(', ')})` });
                continue;
            }
            fs.rmSync(away, { recursive: true, force: true });
            log(`removed ${id} ${v}`);
            row.removed.push(v);
        }
        if (left) row.in_place = pruneInPlace(r, env, id, left, inUse, log, unknown);
        agents.push(row);
    }
    return { ok: true, agents };
}

/**
 * Removes an older runner's in-place copy once the link has moved off it, no other command in tools/bin runs from it
 * and no running process uses it (nor one started through the link, which may have begun on it, nor one that cannot be
 * looked into). It leaves in one
 * rename and is deleted only if the link still runs a side-by-side version; otherwise it is put back.
 * Returns { version, removed, why? }.
 */
function pruneInPlace(r, env, id, left, inUse, log, unknown) {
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
    if (unknown) return { ...out, why: unknown };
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

module.exports = { LOGIN_ARGS, recipes, recipeOf, home, withTools, profileEnv, install, ensure, upgrade, activeVersion, packageEnv, versions, prune, startOn, compareVersions, lockerKeys, lockerLogin, exchangeLogin, doctor, LOGIN_ENV };
