'use strict';
/**
 * Analytics P1 collector wiring (server/analytics.js, plan-analytics-1219 module 1):
 * - with ANALYTICS_INGEST_URL + ANALYTICS_VISITOR_KEY configured, a finished request becomes one bounded
 *   event posted to Network's ingest with Codes' service token scoped network.analytics.ingest; the
 *   visitor is a daily-rotating salted hash, no account is named, and no raw address enters the batch;
 * - unset ingest URL: off (null), nothing mounted or sent;
 * - half-configured or drill mode: off with one warning, never a boot failure.
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const express = require('express');
const configLib = require('../server/config');
const { boot } = require('./helpers/boot');
const { createAnalyticsCollector, SITE, INGEST_SCOPE } = require('../server/analytics');

const INGEST = 'https://network.test/api/v1/analytics/ingest';
const VISITOR_KEY = Buffer.alloc(32, 23).toString('base64url');
const silent = { warn() {}, log() {}, error() {} };
const baseEnv = {
    NODE_ENV: 'test',
    BASE_URL: 'https://openvibe.codes',
    OV_NETWORK_INTERNAL_URL: 'http://network.test',
    OV_OAUTH_CLIENT_ID: 'codes',
    OV_OAUTH_CLIENT_SECRET: 'codes-secret',
};
const configFor = (over = {}) => configLib.load({ ...baseEnv, ...over });

function fakeFetch(calls) {
    return async (url, init = {}) => {
        const u = String(url);
        if (u.includes('/oauth/token')) {
            calls.tokens.push({ url: u, body: String(init.body || '') });
            return new Response(JSON.stringify({ access_token: 'svc-token-1', expires_in: 300 }), {
                status: 200, headers: { 'content-type': 'application/json' },
            });
        }
        calls.ingest.push({
            url: u,
            auth: new Headers(init.headers).get('authorization'),
            body: JSON.parse(String(init.body || '{}')),
        });
        return new Response(null, { status: 202 });
    };
}

(async () => {
    // Unset: off, nothing mounted or sent.
    assert.strictEqual(createAnalyticsCollector({ config: configFor(), env: {}, fetchImpl: fakeFetch({ tokens: [], ingest: [] }), log: silent }), null,
        'no ingest URL: no collector');

    // Half-configured: off with a warning, never a throw.
    const warnings = [];
    const logged = { warn: (m) => warnings.push(String(m)), log() {}, error() {} };
    assert.strictEqual(createAnalyticsCollector({ config: configFor(), env: { ANALYTICS_INGEST_URL: INGEST }, fetchImpl: fakeFetch({ tokens: [], ingest: [] }), log: logged }), null,
        'ingest without a visitor key: no collector');
    assert.match(warnings.join('\n'), /ANALYTICS_VISITOR_KEY/, 'the missing visitor key is warned');
    warnings.length = 0;
    assert.strictEqual(createAnalyticsCollector({
        config: configFor({ OV_OAUTH_CLIENT_SECRET: '' }),
        env: { ANALYTICS_INGEST_URL: INGEST, ANALYTICS_VISITOR_KEY: VISITOR_KEY },
        fetchImpl: fakeFetch({ tokens: [], ingest: [] }), log: logged,
    }), null, 'ingest without a service token: no collector');
    assert.match(warnings.join('\n'), /OAuth client secret/, 'the missing client secret is warned');
    warnings.length = 0;
    assert.strictEqual(createAnalyticsCollector({
        config: configFor({ CODES_DRILL: '1' }),
        env: { ANALYTICS_INGEST_URL: INGEST, ANALYTICS_VISITOR_KEY: VISITOR_KEY },
        fetchImpl: fakeFetch({ tokens: [], ingest: [] }), log: logged,
    }), null, 'restore drill: no outbound collector');

    // Configured: one request becomes one ingest event, token scoped, visitor hashed, no account, no raw IP.
    const calls = { tokens: [], ingest: [] };
    const collector = createAnalyticsCollector({
        config: configFor(),
        env: { ANALYTICS_INGEST_URL: INGEST + '/', ANALYTICS_VISITOR_KEY: VISITOR_KEY },
        fetchImpl: fakeFetch(calls), log: silent,
    });
    assert.ok(collector && typeof collector === 'function', 'configured env: collector middleware built');
    const app = express();
    app.use(collector);
    app.get('/harnesses/:slug', (_req, res) => res.json({ ok: true }));
    const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/harnesses/codex`);
        assert.strictEqual(res.status, 200);
        await res.text();
        await collector.flush();
        await collector.stop();
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
    assert.strictEqual(calls.tokens.length, 1, 'one service token fetched');
    assert.ok(calls.tokens[0].body.includes(INGEST_SCOPE), `token scoped to ingest: ${calls.tokens[0].body}`);
    assert.strictEqual(calls.ingest.length, 1, 'one ingest batch');
    assert.strictEqual(calls.ingest[0].url, INGEST, 'trailing slash trimmed');
    assert.strictEqual(calls.ingest[0].auth, 'Bearer svc-token-1', 'service token presented');
    const events = calls.ingest[0].body.events;
    assert.strictEqual(events.length, 1, 'one event in the batch');
    const e = events[0];
    assert.strictEqual(e.site, SITE);
    assert.strictEqual(e.site, 'openvibe.codes');
    assert.strictEqual(e.route, '/harnesses/:slug', 'route template, not the requested slug');
    assert.strictEqual(e.method, 'GET');
    assert.strictEqual(e.status, 200);
    assert.match(e.visitor, /^[0-9a-f]{64}$/, 'visitor is a salted hash');
    assert.strictEqual(e.account, null, 'no account named by the collector alone');
    assert.ok(!JSON.stringify(calls.ingest[0].body).includes('127.0.0.1'), 'no raw address in the batch');
    assert.deepStrictEqual([collector.stats().captured, collector.stats().delivered], [1, 1], 'stats count the captured and delivered event');

    // Wired into the real app: env turns it on, requests reach the ingest, and the lifecycle stops it.
    const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
    assert.match(read('server/index.js'), /if \(ctx\.analytics\) return ctx\.analytics\.stop\(\)/, 'lifecycle close stops the collector');
    const received = [];
    const ingest = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            received.push(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
            res.statusCode = 202;
            res.end();
        });
    });
    await new Promise((resolve) => ingest.listen(0, '127.0.0.1', resolve));
    const t = await boot({
        env: {
            ANALYTICS_INGEST_URL: `http://127.0.0.1:${ingest.address().port}/api/v1/analytics/ingest`,
            ANALYTICS_VISITOR_KEY: VISITOR_KEY,
        },
    });
    try {
        assert.ok(typeof t.ctx.analytics === 'function', 'createApp mounts the collector when env is configured');
        assert.strictEqual((await t.get('/')).status, 200);
        await t.ctx.analytics.flush();
        await t.ctx.analytics.stop();
    } finally {
        await t.close();
        await new Promise((resolve) => ingest.close(resolve));
    }
    const allEvents = received.flatMap((body) => body.events || []);
    assert.ok(allEvents.length >= 1, 'a booted request reaches the ingest endpoint');
    const bootEvent = allEvents.find((e) => e.route === '/' && e.site === 'openvibe.codes');
    assert.ok(bootEvent, `root event captured: ${JSON.stringify(allEvents.slice(0, 3))}`);
    assert.strictEqual(bootEvent.account, null, 'boot event names no account');

    console.log('analytics-collect: env-gated Codes collector posts one hashed event with its ingest token; unset, half-configured and drills stay off');
})().catch((e) => { console.error(e); process.exit(1); });
