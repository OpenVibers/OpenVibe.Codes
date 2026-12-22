'use strict';

/**
 * A test must never reach an outside service (M4-2). The fleet's balance reading used to read the REAL
 * ~/.config/deepseek/api_key (os.homedir()) and call https://api.deepseek.com/user/balance on the first
 * fleet read of any boot — test boots included — so on a workstation with a key file, a test sent the
 * owner's real key to DeepSeek. On CI there is no key file, so nothing happened and nobody noticed.
 *
 * This guard makes the failure deterministic everywhere, without touching the network or the real key:
 * HOME points at a temp dir holding a FAKE key, and the server's fetch is a spy that delegates loopback
 * only and refuses everything else without ever opening a connection. If a test-booted server tries a
 * non-loopback host (or sends the fake key anywhere), the recorded attempt fails the check.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { boot, check, done } = require('./helpers/boot');
const { readBalances } = require('../engine/balance');

const FAKE_KEY = 'sk-fake-hermetic-test-key';

function isLoopback(raw) {
    try {
        const host = new URL(String(raw)).hostname.toLowerCase();
        return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host.endsWith('.localhost');
    } catch {
        return false;
    }
}

/** A fetch that records every attempt, delegates loopback to the real fetch, and never dials out. */
function guardFetch(attempts) {
    return async (url, opts = {}) => {
        attempts.push({ url: String(url), auth: (opts.headers && opts.headers.Authorization) || null });
        if (!isLoopback(url)) {
            return { ok: false, status: 599, json: async () => ({}), text: async () => '', headers: new Headers() };
        }
        return globalThis.fetch(url, opts);
    };
}

/** A home holding a DeepSeek key file with the fake key in it. */
function fakeHome() {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codes-hermetic-home-'));
    fs.mkdirSync(path.join(home, '.config', 'deepseek'), { recursive: true });
    fs.writeFileSync(path.join(home, '.config', 'deepseek', 'api_key'), `${FAKE_KEY}\n`);
    return home;
}

/** Run fn with HOME (and optionally NODE_ENV) overridden, restoring both after. */
async function withHome(home, fn, nodeEnv = null) {
    const prevHome = process.env.HOME;
    const prevEnv = process.env.NODE_ENV;
    process.env.HOME = home;
    if (nodeEnv != null) process.env.NODE_ENV = nodeEnv;
    try {
        return await fn();
    } finally {
        if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
        if (nodeEnv != null) {
            if (prevEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevEnv;
        }
    }
}

(async () => {
    const attempts = [];
    const home = fakeHome();
    let t = null;
    try {
        // The boot itself must be hermetic before any route is hit.
        t = await boot({ fetchImpl: guardFetch(attempts) });
        const ada = t.network.addUser('ada');

        await check('a test-booted server opens no connection to a non-loopback host', async () => {
            assert.deepEqual(attempts.filter((a) => !isLoopback(a.url)).map((a) => a.url), [],
                `non-loopback attempts at boot: ${attempts.filter((a) => !isLoopback(a.url)).map((a) => a.url).join(', ')}`);
            // The fleet read that used to leak: signed in, GET /fleet refreshes from Bot (loopback
            // mock) and reads agents, which reads balances. With a (fake) key in HOME, the old code
            // sent it to api.deepseek.com; the spy records that attempt and blocks it.
            const res = await withHome(home, () => t.get('/api/v1/fleet', { as: ada }));
            assert.equal(res.status, 200, res.text.slice(0, 200));
            const outside = attempts.filter((a) => !isLoopback(a.url));
            assert.deepEqual(outside.map((a) => a.url), [],
                `test server tried a non-loopback host: ${outside.map((a) => a.url).join(', ')}`);
            assert.ok(!attempts.some((a) => String(a.auth || '').includes(FAKE_KEY)),
                'the key in HOME was sent with a fetch');
            assert.deepEqual(await t.ctx.fleet.balances(), {}, 'balances are unknown in a test, never read from the real home');
        });

        await check('readBalances with no home passed reads no key file and calls nothing in a test', async () => {
            const seen = [];
            const out = await withHome(home, () => readBalances({ fetchImpl: guardFetch(seen) }), 'test');
            assert.deepEqual(out, {}, 'no explicit home in a test means no key, hence no balance');
            assert.deepEqual(seen, [], `fetch was called: ${seen.map((a) => a.url).join(', ')}`);
        });

        await check('an explicit home and fetch still read a balance (the engine-balance path)', async () => {
            const out = await readBalances({
                home,
                fetchImpl: async (url, opts) => {
                    assert.equal(String(url), 'https://api.deepseek.com/user/balance');
                    assert.equal(opts.headers.Authorization, `Bearer ${FAKE_KEY}`);
                    return { ok: true, json: async () => ({ balance_infos: [{ total_balance: '3.50' }] }) };
                },
            });
            assert.equal(out.deepseek.usd, 3.5, 'explicitly passed home+fetch is the testable seam and stays');
        });
    } catch (e) {
        console.error(e);
        process.exitCode = 1;
    } finally {
        if (t) await t.close().catch(() => {});
        fs.rmSync(home, { recursive: true, force: true });
    }
    done();
})();
