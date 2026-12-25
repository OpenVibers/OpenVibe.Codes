'use strict';
/**
 * Bench's start of a benchmark run (POST /api/v1/benchmarks/:id/run) under the daily free minutes on shared nodes
 * (plan new 269, server/domain/free-minutes.js). A person whose minutes run out part-way through a matrix gets the
 * same 429 `codes.free_minutes_used` every other start route answers (app.js), saying how many tasks did start, not
 * a 502 as if Codes had failed. Nothing more is sent to Run once the minutes are used.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');

const SHARED = 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2SH';

(async () => {
    // A stand-in OpenVibe.Bench: one task with a one-minute limit, so each Bench task holds one free minute.
    const bench = await new Promise((resolve) => {
        const s = http.createServer((req, res) => {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ definition: { version: 1, kind: 'artifact', limits: { ms: 60000, tokens: 4000, usd: 0.05 }, tasks: [{ id: 'cat', prompt: 'Draw a cat as SVG.' }] } }));
        });
        s.listen(0, '127.0.0.1', () => resolve(s));
    });
    const submits = [];
    const run = {
        enabled: true,
        async submit(o) { submits.push(o); return { id: `job_01J8Z3Q4R5S6T7V8W9X0Y1Z${String(submits.length).padStart(3, '0')}`, state: 'queued' }; },
        async read(jobId) { return { id: jobId, state: 'queued', result: null, error: null }; },
        async cancel(jobId) { return { id: jobId, state: 'cancelled' }; },
        async streamUrl() { throw new Error('not used'); },
    };
    const t = await boot({ run, env: { CODES_BENCH_URL: `http://127.0.0.1:${bench.address().port}`, CODES_FREE_MINUTES_DAILY: '1', CODES_SHARED_NODES: SHARED } });
    try {
        const service = t.network.mintService('svc:bench', 'openvibe.codes', ['codes.task.start']);
        const ada = t.network.addUser('ada-free');

        await check('a matrix that runs out of free minutes part-way is answered 429 codes.free_minutes_used, not 502', async () => {
            const res = await fetch(`${t.base}/api/v1/benchmarks/svg-1/run`, {
                method: 'POST', redirect: 'manual',
                headers: { Authorization: `Bearer ${service}`, 'X-OV-Subject': ada.subject, 'X-OV-User-Token': t.network.userToken(ada), 'Content-Type': 'application/json' },
                body: JSON.stringify({ benchmark: 'svg-1', models: ['deepseek/a', 'deepseek/b'], harnesses: ['deepseek'], repeat: 1 }),
            });
            const body = await res.json().catch(() => null);
            assert.strictEqual(res.status, 429, JSON.stringify(body));
            assert.strictEqual(body.code, 'codes.free_minutes_used');
            assert.match(String(body.detail), /^Codes started 1 of 2 tasks: Your 1 free minutes on shared nodes are used for today/);
            assert.strictEqual(submits.length, 1, 'the second task was never sent to Run');
            const rows = await t.ctx.store.db.many("SELECT id FROM run_tasks WHERE subject = $1 AND actor_ref ? 'bench'", [ada.subject]);
            assert.strictEqual(rows.length, 1, 'only the task that held a minute exists');
        });
    } finally {
        await t.close();
        await new Promise((resolve) => bench.close(resolve));
    }
    done();
})().catch((e) => { process.stderr.write(`${e.stack || e}\n`); process.exit(1); });
