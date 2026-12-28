'use strict';
/**
 * Bench's start of a benchmark run (POST /api/v1/benchmarks/:id/run) sent twice. Bench gives up on Codes after 15
 * seconds and tells the person to try again; a double click sends it twice at once. Each matrix costs the person
 * model time, so neither may start a second matrix: a start already under way for the person is refused (429, as
 * Bench's run form reads a 409 as a cost confirmation), and the same request again within ten minutes answers the
 * matrix it already started. Two different starts at once
 * cannot both slip under the daily cap either.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');
const { movedTo } = require('../server/http/moved');
const { parseArgs } = require('../harness/job');

(async () => {
    // A stand-in OpenVibe.Bench. While `hold` is set it keeps every definition read open until the test lets go.
    const reads = [];
    let hold = null;
    let onRead = () => {};
    const definition = { version: 1, kind: 'artifact', limits: { ms: 60000, tokens: 4000, usd: 0.05 }, tasks: [{ id: 'cat', prompt: 'Draw a cat as SVG.' }] };
    const bench = await new Promise((resolve) => {
        const s = http.createServer(async (req, res) => {
            reads.push(req.url);
            onRead();
            if (hold) await hold;
            res.setHeader('Content-Type', 'application/json');
            if (req.url === '/api/v1/benchmarks/down') { res.statusCode = 503; return res.end('{"code":"bench.down"}'); }
            return res.end(JSON.stringify({ definition }));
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
    const t = await boot({ run, env: { CODES_BENCH_URL: `http://127.0.0.1:${bench.address().port}`, CODES_BENCH_DAILY_TASKS: '2' } });
    try {
        const service = t.network.mintService('svc:bench', 'openvibe.codes', ['codes.task.start']);
        const start = (person, body, id = 'svg-1') => fetch(`${t.base}/api/v1/benchmarks/${id}/run`, {
            method: 'POST', redirect: 'manual',
            headers: { Authorization: `Bearer ${service}`, 'X-OV-Subject': person.subject, 'X-OV-User-Token': t.network.userToken(person), 'Content-Type': 'application/json' },
            body: JSON.stringify({ benchmark: id, harnesses: ['deepseek'], repeat: 1, ...body }),
        }).then(async (res) => ({ status: res.status, body: await res.json().catch(() => null) }));
        // Two starts sent together while Bench is slow: Bench is let go once it has seen both reads (each start went
        // on) or one start has been answered without reading it (it was refused at once).
        const together = async (a, b) => {
            let release;
            hold = new Promise((r) => { release = r; });
            const before = reads.length;
            let answered;
            const oneAnswered = new Promise((r) => { answered = r; });
            const bothRead = new Promise((r) => { onRead = () => { if (reads.length - before >= 2) r(); }; });
            const calls = [a(), b()].map((p) => p.then((x) => { answered(); return x; }));
            await Promise.race([bothRead, oneAnswered]);
            release();
            hold = null;
            onRead = () => {};
            return await Promise.all(calls);
        };

        await check('a double click starts one matrix: the second start, sent while the first is under way, is refused (429)', async () => {
            const ada = t.network.addUser('ada-twice');
            const body = { models: ['deepseek/deepseek-chat'] };
            const answers = await together(() => start(ada, body), () => start(ada, body));
            const statuses = answers.map((a) => a.status).sort();
            assert.deepStrictEqual(statuses, [202, 429], JSON.stringify(answers));
            assert.strictEqual(answers.find((a) => a.status === 429).body.code, 'codes.bench_start_in_progress');
            const rows = await t.ctx.store.db.many("SELECT id FROM run_tasks WHERE subject = $1 AND actor_ref ? 'bench'", [ada.subject]);
            assert.strictEqual(rows.length, 1, 'one matrix of one task');
        });

        await check('two different starts at once cannot both pass the daily cap', async () => {
            const bea = t.network.addUser('bea-cap');
            const answers = await together(() => start(bea, { models: ['deepseek/a', 'deepseek/b'] }), () => start(bea, { models: ['deepseek/c', 'deepseek/d'] }));
            assert.deepStrictEqual(answers.map((a) => a.status).sort(), [202, 429], JSON.stringify(answers));
            const rows = await t.ctx.store.db.many("SELECT id FROM run_tasks WHERE subject = $1 AND actor_ref ? 'bench'", [bea.subject]);
            assert.strictEqual(rows.length, 2, 'the daily cap of 2 holds');
        });

        await check('the same start again after the first was answered (a retry after Bench gave up) answers the first matrix', async () => {
            const cy = t.network.addUser('cy-retry');
            const body = { models: ['deepseek/deepseek-chat'] };
            const first = await start(cy, body);
            assert.strictEqual(first.status, 202, JSON.stringify(first.body));
            const submitted = submits.length;
            const again = await start(cy, body);
            assert.strictEqual(again.status, 200, JSON.stringify(again.body));
            assert.strictEqual(again.body.created, false);
            assert.strictEqual(again.body.session, first.body.session);
            assert.deepStrictEqual(again.body.tasks.map((x) => x.id), first.body.tasks.map((x) => x.id));
            assert.strictEqual(submits.length, submitted, 'nothing new was sent to Run');
            const rows = await t.ctx.store.db.many("SELECT id FROM run_tasks WHERE subject = $1 AND actor_ref ? 'bench'", [cy.subject]);
            assert.strictEqual(rows.length, 1);
        });

        await check('the same start after the person stopped that matrix starts a new one, not the stopped one again', async () => {
            const gus = t.network.addUser('gus-stopped');
            const body = { models: ['deepseek/deepseek-chat'] };
            const first = await start(gus, body);
            assert.strictEqual(first.status, 202, JSON.stringify(first.body));
            const row = await t.ctx.store.db.one('SELECT * FROM run_tasks WHERE id = $1', [first.body.tasks[0].id]);
            const stopped = await t.ctx.tasks.stopTask(row);
            assert.strictEqual(stopped.error, undefined, String(stopped.error));
            const again = await start(gus, body);
            assert.strictEqual(again.status, 202, JSON.stringify(again.body));
            assert.notStrictEqual(again.body.session, first.body.session);
        });

        await check('another matrix, or another person, is not taken for a repeat', async () => {
            const dee = t.network.addUser('dee-other');
            const eve = t.network.addUser('eve-other');
            const a = await start(dee, { models: ['deepseek/deepseek-chat'] });
            const b = await start(dee, { models: ['deepseek/deepseek-reasoner'] });
            const c = await start(eve, { models: ['deepseek/deepseek-chat'] });
            assert.deepStrictEqual([a.status, b.status, c.status], [202, 202, 202], JSON.stringify([a.body, b.body, c.body]));
            assert.notStrictEqual(a.body.session, b.body.session);
            assert.notStrictEqual(a.body.session, c.body.session);
        });

        await check('a start that failed (Bench answered 503) leaves nothing held: the next try reaches Bench again', async () => {
            const fay = t.network.addUser('fay-down');
            const before = reads.length;
            const first = await start(fay, { models: ['deepseek/deepseek-chat'] }, 'down');
            assert.strictEqual(first.status, 503);
            const again = await start(fay, { models: ['deepseek/deepseek-chat'] }, 'down');
            assert.strictEqual(again.status, 503, JSON.stringify(again.body));
            assert.strictEqual(reads.length - before, 2);
        });

        await check('the same request admitted twice past the route (another process, or a lost answer) is one matrix, under the person\'s lock', async () => {
            const hal = t.network.addUser('hal-lock');
            const queue = t.ctx.benchQueue;
            const repeatOf = { request: 'req-hal-1', since: t.ctx.store.now() - 60_000 };
            const cell = (session) => ({
                args: parseArgs(JSON.stringify({ kind: 'bench', prompt: 'Draw a cat as SVG.', agent: 'deepseek', model: 'deepseek/a' })),
                actorRef: { bench: { request: 'req-hal-1', run_id: `brn_${session}`, task_count: 1, session, model: 'deepseek/a', harness: 'deepseek', task_id: 'cat' } },
            });
            const project = 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1';
            const [a, b] = await Promise.all([
                queue.admit({ subject: hal.subject, project, via: 'svc:bench', session: 'hal-a', cells: [cell('hal-a')], repeatOf }),
                queue.admit({ subject: hal.subject, project, via: 'svc:bench', session: 'hal-b', cells: [cell('hal-b')], repeatOf }),
            ]);
            assert.deepStrictEqual([a.replay, b.replay, b.session], [false, true, 'hal-a']);
            const rows = await t.ctx.store.db.many("SELECT id FROM run_tasks WHERE subject = $1 AND actor_ref ? 'bench'", [hal.subject]);
            assert.strictEqual(rows.length, 1, 'one matrix of one task');
            // Another service's matrix, and the same request made longer ago than `since`, are not taken for a repeat.
            assert.strictEqual(await queue.recent({ subject: hal.subject, via: 'svc:other', ...repeatOf }), null);
            assert.strictEqual(await queue.recent({ subject: hal.subject, via: 'svc:bench', request: 'req-hal-1', since: t.ctx.store.now() + 60_000 }), null);
        });

        await check('the run address with a trailing slash (which Express serves) stays here too', async () => {
            const at = (p) => movedTo({ path: p, originalUrl: p });
            assert.strictEqual(at('/api/v1/benchmarks/svg-1/run/'), null);
            assert.strictEqual(at('/api/v1/benchmarks/svg-1/RUN'), null, 'Express matches the letter case loosely too');
            assert.strictEqual(at('/api/v1/benchmarks/svg-1/'), 'https://openvibe.services/api/v1/benchmarks/svg-1/');
            assert.strictEqual(at('/api/v1/benchmarks/svg-1/run/x'), 'https://openvibe.services/api/v1/benchmarks/svg-1/run/x');
        });
    } finally {
        await t.close();
        await new Promise((resolve) => bench.close(resolve));
    }
    done();
})().catch((e) => { process.stderr.write(`${e.stack || e}\n`); process.exit(1); });
