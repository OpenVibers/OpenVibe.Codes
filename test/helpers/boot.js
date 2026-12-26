'use strict';
require('./hermetic-server');
// The docs tests fetch one page per contract (hundreds); the per-address limit would answer 429 part-way.
process.env.CODES_RATE_LIMIT_PER_MIN = process.env.CODES_RATE_LIMIT_PER_MIN || '100000';
// For the same reason the per-actor limits (server/http/actor-limits.js) count nobody unless a test
// asks for them: boot({ actorLimits: true, limitsNow }) (test/actor-limits.test.js).
/**
 * Boots Codes on a temp database with mocks of Network, Events and Media, captures every log line
 * (the app's logger AND console), and returns a small HTTP client. Every test file gets its own.
 *
 *   const t = await boot();
 *   t.get(path, { as: user, form, json, headers, method })
 *   t.signIn(user) → cookie header value (codes_at = a Network user token, as after /auth/callback)
 *   t.logs(), t.dbDump()
 */
const http = require('http');
const { startNetwork, startBot } = require('./mocks');

const captured = [];
for (const m of ['log', 'info', 'warn', 'error']) {
    const orig = console[m].bind(console);
    console[m] = (...a) => { captured.push(a.map(String).join(' ')); if (process.env.VERBOSE) orig(...a); };
}

async function boot(opts = {}) {
    const network = await startNetwork(opts.network || {});
    // OpenVibe.Bot's machines (Codes C9c): a conductor's chosen machine is pinned on Run by the device id Bot names, and
    // the fleet is read from the same answer. A test adds machines with t.bot.addMachine({ id: 'dev_…', node_id, … }).
    const bot = await startBot();
    const env = {
        // This is an asserted *rendered* canonical URL, never a test socket destination.
        PORT: '0', BASE_URL: 'https://openvibe.codes', TRUST_PROXY: '1',
        OV_NETWORK_URL: network.url, OV_NETWORK_INTERNAL_URL: network.url,
        OV_OAUTH_CLIENT_ID: 'codes', OV_OAUTH_CLIENT_SECRET: 'codes-secret', COOKIE_SECURE: 'false',
        CODES_BOT_INTERNAL_URL: bot.url,
        ...(typeof opts.env === 'function' ? opts.env(network) : (opts.env || {})),
        NODE_ENV: 'test',
    };
    const configLib = require('../../server/config');
    const { createApp } = require('../../server/app');
    const log = { log: (...a) => captured.push(a.map(String).join(' ')), warn: (...a) => captured.push(a.map(String).join(' ')), error: (...a) => captured.push(a.map(String).join(' ')), info: (...a) => captured.push(a.map(String).join(' ')) };

    const config = configLib.load(env);
    const { createStore } = require('../../server/db');
    // One database per boot (PGlite, or CODES_TEST_STORE=pg: the containers), dropped when the boot closes.
    const testdb = await require('./db').testDb();
    const built = await createApp({ config, env, store: createStore(testdb.db), log, limitsNow: opts.limitsNow, actorLimits: opts.actorLimits === true, ...(opts.run ? { run: opts.run } : {}), ...(opts.benchAttemptEnded ? { benchAttemptEnded: opts.benchAttemptEnded } : {}), ...(opts.accountSend ? { accountSend: opts.accountSend } : {}), ...(opts.connections ? { connections: opts.connections } : {}), ...(opts.notify ? { notify: opts.notify } : {}), ...(opts.balance ? { balance: opts.balance } : {}), ...(opts.goalVerifier ? { goalVerifier: opts.goalVerifier } : {}), ...(opts.forge ? { forge: opts.forge } : {}), ...(opts.github ? { github: opts.github } : {}), ...(opts.fetchCustom ? { fetchCustom: opts.fetchCustom } : {}), ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}), ...(opts.matchRecorder ? { matchRecorder: opts.matchRecorder } : {}), ...(opts.races ? { races: opts.races } : {}), ...(opts.random ? { random: opts.random } : {}) });
    await built.ctx.keys.ensure();
    const server = await new Promise((resolve) => { const s = http.createServer(built.app); s.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;

    const signIn = (user) => `codes_at=${network.userToken(user)}`;

    async function get(p, o = {}) {
        const headers = { ...(o.headers || {}) };
        if (o.as) headers.cookie = [signIn(o.as), headers.cookie].filter(Boolean).join('; ');
        if (o.cookie) headers.cookie = o.cookie;
        if (o.bearer) headers.authorization = `Bearer ${o.bearer}`;
        let body = o.body;
        if (o.json !== undefined) { body = JSON.stringify(o.json); headers['content-type'] = 'application/json'; }
        if (o.form) {
            // A repeated field (the import's per-note ticks) is an array in the test, and repeated keys on the wire.
            const params = new URLSearchParams();
            for (const [key, value] of Object.entries(o.form)) {
                for (const one of Array.isArray(value) ? value : [value]) params.append(key, String(one));
            }
            body = params.toString();
            headers['content-type'] = 'application/x-www-form-urlencoded';
        }
        const res = await fetch(base + p, { method: o.method || (body ? 'POST' : 'GET'), headers, body, redirect: 'manual' });
        const buf = Buffer.from(await res.arrayBuffer());
        const text = buf.toString('utf8');
        return { status: res.status, headers: res.headers, text, buffer: buf, json() { return JSON.parse(text); } };
    }

    /** Every value in every table of Codes' database, as one string. */
    async function dbDump() {
        const db = built.ctx.store.db;
        const tables = (await db.prepare("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema()").all()).map((r) => r.name);
        return (await Promise.all(tables.map(async (tname) => JSON.stringify(await db.prepare(`SELECT * FROM "${tname}"`).all())))).join('\n');
    }

    const t = {
        base, network, config, env, log, ctx: built.ctx, get, signIn, dbDump,
        logs: () => captured.join('\n'),
        bot,
        async close() {
            await new Promise((r) => server.close(r));
            built.ctx.keys.client.stop();
            await testdb.close();
            await Promise.all([network.close(), bot.close()]);
        },
    };
    return t;
}

let failures = 0;
async function check(name, fn) {
    try { await fn(); process.stdout.write(`  ✓ ${name}\n`); } catch (e) { failures++; process.stdout.write(`  ✗ ${name}\n      ${(e.stack || String(e)).split('\n').slice(0, 8).join('\n      ')}\n`); }
}
function done() { process.stdout.write(failures ? `\n${failures} failed\n` : '\nall passed\n'); process.exit(failures ? 1 : 0); }

module.exports = { boot, check, done };
