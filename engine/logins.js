'use strict';

/**
 * What this machine has: each coding CLI, whether it is installed, whether it is signed in, and the limit windows it
 * can read.
 *
 * The plan logins are the owner's own files (the Link's worker copies the ones the owner names into the job's private
 * home, read-only, for that job only). This module reads them the way the portal's probes do:
 *
 *   installed   the CLI is on PATH
 *   signed in   its login file is there and holds a usable session (the file's content never leaves this machine)
 *   windows     the limit windows the login file itself carries (what the provider told it)
 *   credit_expiry  promotional API credit that runs out on a date (engine/credit-expiry.js): its own reading, never a
 *                  window, so nothing downstream takes an expiry for a plan reset
 *
 * Nothing else is reported: no key, no token, no account name. A probe that fails says "unknown", never a value.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { isCreditExpiry, creditExpiryOf, budgetOf } = require('./credit-expiry');

/** The CLIs and where their login lives, relative to the home folder. */
const CLIS = [
    { id: 'claude-code', bin: 'claude', login: '.claude/.credentials.json', provider: 'Anthropic', dirEnv: 'CLAUDE_CONFIG_DIR', inDir: '.credentials.json' },
    { id: 'codex', bin: 'codex', login: '.codex/auth.json', provider: 'OpenAI', dirEnv: 'CODEX_HOME', inDir: 'auth.json' },
    { id: 'opencode', bin: 'opencode', login: '.local/share/opencode/auth.json', provider: 'OpenCode' },
    { id: 'command-code', bin: 'cmd', login: '.commandcode/auth.json', provider: 'Command Code' },
    { id: 'minimax-code', bin: 'mcode', login: '.minimax/credentials.json', provider: 'MiniMax' },
];

/** The file the executable may sit in, on this PATH. */
function onPath(bin, env = process.env) {
    for (const dir of String(env.PATH || '').split(path.delimiter).filter(Boolean)) {
        try { fs.accessSync(path.join(dir, bin), fs.constants.X_OK); return path.join(dir, bin); } catch { /* the next one */ }
    }
    return null;
}

/**
 * The windows a login file carries, if it carries any.
 *
 * Only numbers, labels and reset times are read: the file may hold a token next to them, and a token is never part of
 * what is reported.
 */
function windowsOf(login) {
    if (!login || typeof login !== 'object') return [];
    const out = [];
    const push = (name, used, limit, resetsAt) => {
        if (used == null && limit == null && resetsAt == null) return;
        out.push({
            name: String(name).slice(0, 40),
            used: Number.isFinite(Number(used)) ? Number(used) : null,
            limit: Number.isFinite(Number(limit)) ? Number(limit) : null,
            resets_at: resetsAt ? String(resetsAt).slice(0, 40) : null,
        });
    };
    // The shapes the providers use: a list of windows, or one window with a reset time.
    const list = login.windows || login.rate_limits || login.limits || login.usage_windows;
    const credits = [];
    if (Array.isArray(list)) {
        for (const w of list.slice(0, 10)) {
            if (!w || typeof w !== 'object') continue;
            if (isCreditExpiry(w)) { credits.push(w); continue; }
            push(w.name || w.id || w.window || 'window', w.used ?? w.used_percent ?? w.percent_used, w.limit ?? w.total ?? w.max, w.resets_at || w.reset_at || w.resets);
        }
    }
    const single = login.window || login.plan_window;
    if (single && typeof single === 'object') {
        if (isCreditExpiry(single)) credits.push(single);
        else push(single.name || 'window', single.used, single.limit, single.resets_at || single.reset_at);
    }
    // With no plan window, the credits are the agent's whole budget: each stays a window of what it has used, with no
    // reset (Codes reads only name, used, limit and resets_at, so a spent credit dropped here would read as room).
    if (!out.length) {
        for (const b of credits.map(budgetOf).filter(Boolean)) push(b.name, b.used, b.limit, null);
        if (out.length) Object.defineProperty(out, 'credits_only', { value: true });
    }
    return out;
}

/** The credit grants with an expiry a login file carries: from the windows' lists and its own credit_grants list. */
function creditsOf(login) {
    if (!login || typeof login !== 'object') return [];
    const mixed = [login.windows, login.rate_limits, login.limits, login.usage_windows].filter(Array.isArray);
    // The one-window shape windowsOf reads too: a credit there is a credit reading, never lost between the two.
    const single = login.window || login.plan_window;
    if (single && typeof single === 'object' && !Array.isArray(single)) mixed.push([single]);
    // A window list is read item by item; credit_grants holds only grants, so each one there is a credit even with no
    // kind and a reset field beside its expiry.
    const declared = Array.isArray(login.credit_grants) ? login.credit_grants.slice(0, 10) : [];
    return [
        ...mixed.flatMap((l) => l.slice(0, 10)).map((item) => creditExpiryOf(item)),
        ...declared.map((item) => creditExpiryOf(item, { declared: true })),
    ].filter(Boolean).slice(0, 5);
}

/** Is a login file a usable session? (the file's content is never reported). */
function signedIn(login) {
    if (!login || typeof login !== 'object') return false;
    if (usable(login)) return true;
    // Claude Code 2.x keeps the plan session nested: { "claudeAiOauth": { "accessToken": …, "refreshToken": … } }
    // (2026-11-16: the same rule as OpenVibe.Link's codesSignedIn, which this one had drifted from).
    if (login.claudeAiOauth && typeof login.claudeAiOauth === 'object' && usable(login.claudeAiOauth)) return true;
    // Muse Code nests one session per provider; the plan that runs a job is Meta's.
    const meta = login.providers && login.providers.meta;
    return !!(meta && typeof meta === 'object' && usable(meta));
}

function usable(login) {
    const keys = ['access_token', 'accessToken', 'api_key', 'apiKey', 'refresh_token', 'refreshToken', 'token', 'tokens', 'account'];
    return keys.some((k) => {
        const v = login[k];
        if (v == null) return false;
        if (typeof v === 'string') return v.trim().length > 0;
        if (typeof v === 'object') return Object.keys(v).length > 0;
        return true;
    });
}

/**
 * What every CLI here is.
 *
 * @param {object} [opts]
 * @param {string} [opts.home] the home folder the logins live in (the job's private home, when there is one)
 * @param {object} [opts.env] the environment (PATH)
 * @returns {object[]} one row per CLI: { id, installed, signed_in, windows }
 */
function probe(opts = {}) {
    return rowsWithFiles(opts).map(({ file, ...row }) => row);
}

/** probe()'s rows, each with the path of its login file (kept on this machine: never reported). */
function rowsWithFiles({ home, env = process.env } = {}) {
    const h = home || os.homedir();
    return CLIS.map((c) => {
        const where = onPath(c.bin, env);
        // An actor's own home (openvibe-codes --profile) moves Claude Code's and Codex's logins there.
        const file = c.dirEnv && env[c.dirEnv] ? path.join(env[c.dirEnv], c.inDir) : path.join(h, c.login);
        let login = null;
        try { login = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { login = null; }
        const credits = creditsOf(login);
        return {
            id: c.id,
            provider: c.provider,
            installed: !!where,
            signed_in: signedIn(login),
            windows: windowsOf(login),
            ...(credits.length ? { credit_expiry: credits } : {}),
            file,
        };
    });
}

/**
 * probe(), with each plan's windows asked of its provider (engine/usage.js: Claude Code, Codex, Command Code), the way
 * the CLI's own usage screen asks; a window the provider gives replaces one of the same name from the login file.
 * OPENVIBE_CODES_USAGE=0 asks nothing (the login files' own windows only).
 */
async function probeWithUsage({ home, env = process.env, fetchImpl, now, cacheFile } = {}) {
    const rows = rowsWithFiles({ home, env });
    if (env.OPENVIBE_CODES_USAGE === '0') return rows.map(({ file, ...row }) => row);
    const usage = await require('./usage').readAll(rows, { home: home || os.homedir(), fetchImpl, now, cacheFile }).catch(() => ({}));
    return rows.map(({ file, ...row }) => {
        const u = usage[row.id];
        if (!u) return row;
        const names = new Set((u.windows || []).map((w) => w.name));
        // The provider's plan windows are a plan: a credit kept only because the file had no plan window gives way.
        const own = (u.windows || []).length && row.windows.credits_only ? [] : row.windows;
        return {
            ...row,
            windows: [...(u.windows || []), ...own.filter((w) => !names.has(w.name))],
            ...(u.plan ? { plan: u.plan } : {}),
            ...(u.credits ? { credits: u.credits } : {}),
            ...(u.error || u.note ? { usage_note: u.error || u.note } : {}),
            usage_at: new Date(u.at).toISOString(),
        };
    });
}

/** The row of one CLI, or null. */
function probeOne(id, opts = {}) {
    return probe(opts).find((r) => r.id === id) || null;
}

module.exports = { CLIS, probe, probeWithUsage, probeOne, windowsOf, creditsOf, signedIn, onPath };
