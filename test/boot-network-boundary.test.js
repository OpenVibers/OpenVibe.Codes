'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { test } = require('node:test');

const guard = require.resolve('./helpers/hermetic-server');

test('test preloader isolates the home and fails even a caught non-loopback connect, without dialing it', () => {
    const ambient = fs.mkdtempSync(path.join(os.tmpdir(), 'codes-ambient-fixture-'));
    try {
        const decoy = path.join(ambient, '.config', 'deepseek', 'api_key');
        fs.mkdirSync(path.dirname(decoy), { recursive: true });
        fs.writeFileSync(decoy, 'synthetic, never sent');
        const child = spawnSync(process.execPath, ['-e', `
            const assert = require('node:assert/strict');
            const fs = require('node:fs');
            const net = require('node:net');
            const dns = require('node:dns');
            const os = require('node:os');
            const p = require('node:path');
            const ambient = os.homedir();
            // A double guard: even a broken boundary cannot let this synthetic probe touch DNS or the network.
            let dialed = false;
            net.Socket.prototype.connect = () => { dialed = true; throw Error('unexpected transport call'); };
            dns.lookup = () => { dialed = true; throw Error('unexpected DNS call'); };
            dns.promises.lookup = dns.lookup;
            globalThis.fetch = () => { dialed = true; throw Error('unexpected fetch dispatch'); };
            process.env.HTTP_PROXY = 'http://127.0.0.1:9999';
            process.env.NODE_USE_ENV_PROXY = '1';
            require(${JSON.stringify(guard)});
            assert.equal(process.env.NODE_ENV, 'test');
            assert.equal(process.env.HTTP_PROXY, undefined);
            assert.equal(process.env.NODE_USE_ENV_PROXY, undefined);
            assert.notEqual(os.homedir(), ambient);
            assert.ok(!fs.existsSync(p.join(os.homedir(), '.config', 'deepseek', 'api_key')));
            const socket = net.connect({ host: 'codes-guard.invalid', port: 443 });
            socket.once('error', async (e) => {
                assert.equal(e.code, 'ERR_CODES_TEST_EGRESS');
                const dnsErr = await new Promise(resolve => dns.lookup('codes-guard.invalid', resolve));
                assert.equal(dnsErr.code, 'ERR_CODES_TEST_EGRESS');
                await assert.rejects(dns.promises.lookup('codes-guard.invalid'), { code: 'ERR_CODES_TEST_EGRESS' });
                await assert.rejects(fetch('https://codes-guard.invalid/example'), { code: 'ERR_CODES_TEST_EGRESS' });
                assert.equal(dialed, false);
                process.stdout.write('refused without dialing', () => process.exit(0));
            });
        `], { cwd: __dirname, env: { ...process.env, HOME: ambient, USERPROFILE: ambient }, encoding: 'utf8', timeout: 5000 });
        assert.ifError(child.error);
        assert.equal(child.signal, null);
        assert.equal(child.status, 1, child.stderr); // Deliberately tries to exit 0 after handling the error.
        assert.match(child.stdout, /refused without dialing/);
        assert.match(child.stderr, /refused before dial: codes-guard\.invalid/);
        assert.doesNotMatch(child.stderr, /synthetic, never sent/);
    } finally { fs.rmSync(ambient, { recursive: true, force: true }); }
});

// Run as `node test/<file>` from a folder holding a workstation .env: the guard must be in place before Codes' own
// modules load, so config never reads that .env. The probe stops the file once server/config.js has loaded.
for (const file of ['security-secrets.test.js', 'harness-exchange.test.js']) {
    test(`${file} installs isolation before Codes' modules and never loads a workstation .env`, () => {
        const ambient = fs.mkdtempSync(path.join(os.tmpdir(), 'codes-dotenv-fixture-'));
        const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codes-dotenv-probe-'));
        try {
            fs.writeFileSync(path.join(ambient, '.env'), 'CODES_DOTENV_PROBE=from-workstation-env\n');
            const probe = path.join(probeDir, 'probe.js');
            fs.writeFileSync(probe, `
                const Module = require('node:module');
                const path = require('node:path');
                const root = ${JSON.stringify(path.join(__dirname, '..'))} + path.sep;
                const config = root + path.join('server', 'config.js');
                const guard = ${JSON.stringify(guard)};
                const load = Module._load;
                let first = null;
                Module._load = function (request, parent, isMain) {
                    let file = null;
                    try { file = Module._resolveFilename(request, parent, isMain); } catch {}
                    const own = file && file.startsWith(root) && !file.startsWith(root + 'test' + path.sep) && !file.includes(path.sep + 'node_modules' + path.sep);
                    if (own && !first) first = { file: path.relative(root, file), guarded: !!require.cache[guard], nodeEnv: process.env.NODE_ENV || null };
                    const out = load.apply(this, arguments);
                    if (file === config) {
                        process.stdout.write(JSON.stringify({ first, dotenv: process.env.CODES_DOTENV_PROBE || null }), () => process.exit(0));
                        Module._load = load;
                    }
                    return out;
                };
            `);
            const env = { ...process.env, HOME: ambient, USERPROFILE: ambient };
            delete env.NODE_ENV;
            delete env.CODES_DOTENV_PROBE;
            const child = spawnSync(process.execPath, ['--require', probe, path.join(__dirname, file)], { cwd: ambient, env, encoding: 'utf8', timeout: 30000 });
            assert.ifError(child.error);
            assert.equal(child.status, 0, child.stderr);
            const seen = JSON.parse(child.stdout);
            assert.ok(seen.first, 'the file loads a Codes module');
            assert.equal(seen.first.guarded, true, `${seen.first.file} loaded before the guard`);
            assert.equal(seen.first.nodeEnv, 'test');
            assert.equal(seen.dotenv, null, 'the workstation .env was loaded');
        } finally {
            fs.rmSync(ambient, { recursive: true, force: true });
            fs.rmSync(probeDir, { recursive: true, force: true });
        }
    });
}

test('test defaults are inert; production and explicit fixture service origins are unchanged', () => {
    const { load } = require('../server/config');
    const t = load({ NODE_ENV: 'test' });
    const urls = c => [
        c.baseUrl, c.networkUrl, c.networkInternalUrl, c.reportInternalUrl, c.git.internalUrl, c.git.publicUrl,
        c.live.url, c.ai.url, c.ai.internalUrl, c.exchange.url, c.bench.url, c.bench.renderOrigin, c.media.url,
        c.bot.internalUrl, c.actor.internalUrl, c.run.url,
    ];
    assert.deepEqual([...new Set(urls(t))], ['http://127.0.0.1:9']);
    assert.deepEqual(urls(load({ NODE_ENV: 'production' })), [
        'https://openvibe.codes', 'https://openvibe.network', 'http://127.0.0.1:4000', 'http://127.0.0.1:5080',
        'http://127.0.0.1:5270', 'https://git.openvibe.codes', 'https://openvibe.live', 'https://ai.openvibe.services',
        'http://127.0.0.1:4700', 'https://api.openvibe.exchange', 'https://openvibe.compare',
        'https://bench-render.openvibe.services', 'https://openvibe.media', 'http://127.0.0.1:4630',
        'http://127.0.0.1:4950', 'http://127.0.0.1:4920',
    ]);
    assert.equal(load({ NODE_ENV: 'test', CODES_LIVE_URL: 'http://127.0.0.1:1234/' }).live.url, 'http://127.0.0.1:1234');
});

test('a signed-in agent view uses its explicit loopback fixture and ordinary HTTP still works', async () => {
    const { boot } = require('./helpers/boot');
    const seen = [];
    const live = http.createServer((req, res) => {
        seen.push(req.url);
        res.setHeader('Content-Type', 'application/json');
        res.end('{"streams":[]}');
    }).listen(0, '127.0.0.1');
    await once(live, 'listening');
    let t;
    try {
        const port = live.address().port;
        t = await boot({ env: { CODES_LIVE_URL: `http://localhost:${port}` } });
        const viewer = t.network.addUser('fixture');
        const r = await t.get('/api/v1/me/agent-view', { as: viewer });
        assert.equal(r.status, 200, r.text);
        assert.deepEqual(r.json(), { agent: null });
        assert.deepEqual(seen, ['/api/streams/agent/mine']);
        assert.equal(process.env.NODE_ENV, 'test');
    } finally {
        if (t) await t.close();
        live.closeAllConnections();
        await new Promise(resolve => live.close(resolve));
    }
});
