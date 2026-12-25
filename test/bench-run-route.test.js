'use strict';
/**
 * Bench starts a verified benchmark run with POST /api/v1/benchmarks/:id/run on Codes (server/http/tasks-api.js).
 * That address must stay here (server/http/moved.js): a 308 to openvibe.services would carry the person's Network
 * token in X-OV-User-Token to another site and start nothing. Bench's other /api/v1/benchmarks addresses still move.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');
const { movedTo } = require('../server/http/moved');

(async () => {
    // A stand-in OpenVibe.Bench: the definition Codes reads before it starts the matrix.
    const benchReads = [];
    const bench = await new Promise((resolve) => {
        const s = http.createServer((req, res) => {
            benchReads.push({ path: req.url, auth: String(req.headers.authorization || '').startsWith('Bearer ') });
            res.setHeader('Content-Type', 'application/json');
            if (req.url !== '/api/v1/benchmarks/svg-1') { res.statusCode = 404; return res.end('{}'); }
            return res.end(JSON.stringify({ definition: { version: 2, kind: 'artifact', limits: { ms: 60000, tokens: 4000, usd: 0.05 }, tasks: [{ id: 'cat', prompt: 'Draw a cat as SVG.' }] } }));
        });
        s.listen(0, '127.0.0.1', () => resolve(s));
    });
    const submits = [];
    const run = {
        enabled: true,
        async submit(o) { submits.push(o); return { id: `job_01J8Z3Q4R5S6T7V8W9X0Y1Z2J${submits.length}`, state: 'queued' }; },
        async read(jobId) { return { id: jobId, state: 'queued', result: null, error: null }; },
        async cancel(jobId) { return { id: jobId, state: 'cancelled' }; },
        async streamUrl() { throw new Error('not used'); },
    };
    const t = await boot({ run, env: { CODES_BENCH_URL: `http://127.0.0.1:${bench.address().port}` } });
    try {
        const ada = t.network.addUser('ada-bench');
        const service = t.network.mintService('svc:bench', 'openvibe.codes', ['codes.task.start']);
        const start = (path = '/api/v1/benchmarks/svg-1/run') => fetch(`${t.base}${path}`, {
            method: 'POST', redirect: 'manual',
            headers: { Authorization: `Bearer ${service}`, 'X-OV-Subject': ada.subject, 'X-OV-User-Token': t.network.userToken(ada), 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ benchmark: 'svg-1', models: ['deepseek/deepseek-chat'], harnesses: ['deepseek'], repeat: 2 }),
        });

        await check('Bench\'s start of a benchmark run is answered here, not redirected with the person\'s token', async () => {
            const res = await start();
            const body = await res.json().catch(() => null);
            assert.notStrictEqual(res.status, 308, `redirected to ${res.headers.get('location')}`);
            assert.strictEqual(res.headers.get('location'), null);
            assert.strictEqual(res.status, 202, JSON.stringify(body));
            assert.strictEqual(body.total, 2);
            assert.strictEqual(body.tasks.length, 2);
            assert.deepStrictEqual(benchReads, [{ path: '/api/v1/benchmarks/svg-1', auth: true }]);
            assert.strictEqual(submits.length, 2);
        });

        await check('a request without a service token reaches the route\'s own guard (401), not a redirect', async () => {
            const res = await fetch(`${t.base}/api/v1/benchmarks/svg-1/run`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/json' }, body: '{}' });
            assert.strictEqual(res.status, 401);
        });

        await check('only the run address stays: Bench\'s other benchmark addresses still move to openvibe.services', async () => {
            const at = (p) => movedTo({ path: p, originalUrl: p });
            assert.strictEqual(at('/api/v1/benchmarks/svg-1/run'), null);
            assert.strictEqual(at('/api/v1/benchmarks/svg-1'), 'https://openvibe.services/api/v1/benchmarks/svg-1');
            assert.strictEqual(at('/api/v1/benchmarks'), 'https://openvibe.services/api/v1/benchmarks');
            assert.strictEqual(at('/api/v1/benchmarks/svg-1/run/x'), 'https://openvibe.services/api/v1/benchmarks/svg-1/run/x');
            assert.strictEqual(at('/api/v1/benchmarks/a/b/run'), 'https://openvibe.services/api/v1/benchmarks/a/b/run');
        });
    } finally {
        await t.close();
        await new Promise((resolve) => bench.close(resolve));
    }
    done();
})().catch((e) => { process.stderr.write(`${e.stack || e}\n`); process.exit(1); });
