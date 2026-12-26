'use strict';
/**
 * Request analytics wiring (openvibe-sdk/analytics forService; the collector itself is tested in the SDK):
 * Codes mounts it before its routes with its router prefixes, so an /api/v1 request is counted as its
 * template under Codes' site; a drill mounts nothing; the stop step stops it last.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');
const { createLifecycle } = require('../server/index');

const VISITOR_KEY = Buffer.alloc(32, 23).toString('base64url');

(async () => {
    const received = [];
    const ingest = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => { received.push(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); res.statusCode = 202; res.end(); });
    });
    await new Promise((resolve) => ingest.listen(0, '127.0.0.1', resolve));
    const env = { ANALYTICS_INGEST_URL: `http://127.0.0.1:${ingest.address().port}/api/v1/analytics/ingest`, ANALYTICS_VISITOR_KEY: VISITOR_KEY };

    await check('a request under a mounted router reaches the ingest as its template', async () => {
        const t = await boot({ env });
        try {
            assert.strictEqual(typeof t.ctx.analytics, 'function', 'the collector is mounted');
            await t.get('/api/v1/attachments/att_secret123');
            await t.ctx.analytics.flush();
        } finally {
            await t.close();
        }
        const events = received.flatMap((body) => body.events || []);
        const event = events.find((e) => e.method === 'GET' && String(e.route).includes('attachments'));
        assert.ok(event, `attachments event sent: ${JSON.stringify(events.map((e) => e.route))}`);
        assert.strictEqual(event.route, '/api/v1/attachments/:id');
        assert.strictEqual(event.site, 'openvibe.codes');
        assert.strictEqual(event.account, null, 'no account is named');
        assert.ok(!JSON.stringify(events).includes('att_secret123'), 'the id itself is never sent');
    });

    await check('a restore drill mounts nothing', async () => {
        const t = await boot({ env: { ...env, CODES_DRILL: '1' } });
        try { assert.strictEqual(t.ctx.analytics, null); } finally { await t.close(); }
    });

    await check('the stop step stops the collector last', async () => {
        const steps = [];
        const ctx = {
            keys: { client: { stop: () => { steps.push('keys.stop'); } } },
            store: { close: async () => { steps.push('store.close'); } },
            analytics: { stop: async () => { steps.push('analytics.stop'); } },
        };
        const server = http.createServer((req, res) => res.end('ok'));
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        await createLifecycle({ server, ctx, exit: () => {}, signals: false }).stop('SIGTERM');
        assert.deepStrictEqual(steps, ['keys.stop', 'store.close', 'analytics.stop']);
    });

    await new Promise((resolve) => ingest.close(resolve));
    done();
})().catch((err) => { console.error(err); process.exit(1); });
