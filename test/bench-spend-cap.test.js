'use strict';

// Plan 280: a benchmark start may name a spending cap (max_usd) for its whole matrix. Codes keeps it with every cell,
// and once what the matrix's tasks report spending reaches it, nothing more of it starts: no waiting cell, no Continue,
// no hand-off that was in flight. A matrix without a cap (every one admitted before this) runs as before.
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');
const { parseArgs } = require('../harness/job');
const { createBenchQueue } = require('../server/domain/bench-queue');

(async () => {
    const jobs = [];
    // A stand-in OpenVibe.Bench: the definition Codes reads before it starts the matrix.
    const bench = await new Promise((resolve) => {
        const s = http.createServer((req, res) => {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ definition: { version: 1, kind: 'text', limits: { usd: 0.05 }, tasks: [{ id: 'a', prompt: 'Say a.' }, { id: 'b', prompt: 'Say b.' }] } }));
        });
        s.listen(0, '127.0.0.1', () => resolve(s));
    });
    const t = await boot({
        run: {
            enabled: true,
            async submit(j) { jobs.push(j); return { id: `job_01J8Z3Q4R5S6T7V8W9X0Y1Z${String(jobs.length).padStart(3, '0')}`, state: 'queued' }; },
            async cancel(id) { return { id, state: 'cancelled' }; },
        },
        env: { CODES_BENCH_URL: `http://127.0.0.1:${bench.address().port}` },
        benchAttemptEnded: async () => {},
    });
    const queue = t.ctx.benchQueue;
    const store = t.ctx.store;
    const db = store.db;
    const quiet = { info() {}, warn() {}, error() {}, log() {} };
    const project = 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1';
    const cell = (session, n, extra = {}) => ({
        args: parseArgs(JSON.stringify({ kind: 'bench', prompt: `Task ${n}: answer.`, agent: 'deepseek', model: 'deepseek/a' })),
        actorRef: { bench: { run_id: `brn_${session}`, task_count: 5, session, model: 'deepseek/a', harness: 'deepseek', task_id: `t${n}`, ...extra } },
    });
    const five = (session, extra) => [1, 2, 3, 4, 5].map((n) => cell(session, n, extra));
    const activeRows = (subject) => db.many("SELECT * FROM run_tasks WHERE subject = $1 AND actor_ref ? 'bench' AND state IN ('queued','placed','running') ORDER BY created_at, id", [subject]);
    const benchRows = (subject) => db.many("SELECT * FROM run_tasks WHERE subject = $1 AND actor_ref ? 'bench' ORDER BY created_at, id", [subject]);
    const end = (row, cost) => t.ctx.tasks.applyJob(row, { id: row.job_id, state: 'succeeded', result: { ok: true, summary: 'ok', output: 'ok', cost_usd: cost } });
    try {
        await check('a matrix stops starting tasks once what it spent reaches its cap', async () => {
            const p = t.network.addUser('cap-person');
            const first = await queue.admit({ subject: p.subject, project, session: 'c1', cells: five('c1', { max_usd: 0.1, request: 'req-c1' }) });
            assert.strictEqual(first.started.length, 3);
            assert.deepStrictEqual(first.counts, { total: 5, running: 3, ended: 0, waiting: 2, max_usd: 0.1, spent_usd: 0, capped: false });
            const [a, b] = await activeRows(p.subject);
            await end(a, 0.04);
            await queue.drain(p.subject);
            assert.strictEqual((await benchRows(p.subject)).length, 4, 'under the cap the next cell starts');
            await end(b, 0.07);
            assert.deepStrictEqual(await queue.drain(p.subject), [], 'at the cap nothing starts');
            assert.strictEqual((await benchRows(p.subject)).length, 4);
            assert.deepStrictEqual(await queue.counts(p.subject, 'c1'), { total: 5, running: 2, ended: 3, waiting: 0, max_usd: 0.1, spent_usd: 0.11, capped: true });
            assert.strictEqual(await queue.waiting(p.subject), 0);
            // The live tasks end: still nothing starts, however many slots are free.
            for (const row of await activeRows(p.subject)) await end(row, 0);
            assert.deepStrictEqual(await queue.drain(p.subject), []);
            assert.strictEqual(jobs.filter((j) => j.args && /Task 5:/.test(j.args.prompt)).length, 0, 'the fifth cell never reached Run');
            // The same request sent again (a lost answer) answers the capped matrix: it was not stopped by the person.
            assert.strictEqual(await queue.recent({ subject: p.subject, request: 'req-c1', since: 0 }), 'c1');
            // A Continue of one of its tasks is refused too.
            const [done1] = await benchRows(p.subject);
            await db.exec("UPDATE run_tasks SET repo = 'https://git.openvibe.codes/bench/fixture.git' WHERE id = $1", [done1.id]);
            const fresh = await db.one('SELECT * FROM run_tasks WHERE id = $1', [done1.id]);
            const out = await t.ctx.tasks.continueTask(fresh, { note: 'again' });
            assert.strictEqual(out.code, 'codes.bench_spend_cap', JSON.stringify(out));
            const pressed = await t.get(`/api/v1/tasks/${done1.id}/continue`, { method: 'POST', bearer: t.network.userToken(p), json: { note: 'again' } });
            assert.strictEqual(pressed.status, 409, pressed.text);
            assert.strictEqual(pressed.json().code, 'codes.bench_spend_cap');
            assert.strictEqual((await activeRows(p.subject)).length, 0);
        });

        await check('a matrix without a cap (one admitted before caps) starts every cell whatever it spends', async () => {
            const p = t.network.addUser('cap-none');
            const admitted = await queue.admit({ subject: p.subject, project, session: 'n1', cells: five('n1') });
            assert.deepStrictEqual(admitted.counts, { total: 5, running: 3, ended: 0, waiting: 2 });
            for (const row of await activeRows(p.subject)) await end(row, 50);
            await queue.drain(p.subject);
            assert.strictEqual((await benchRows(p.subject)).length, 5);
        });

        await check('what the attempts recorded counts when it is more than the result says (a task carried on)', async () => {
            const p = t.network.addUser('cap-attempts');
            await queue.admit({ subject: p.subject, project, session: 'a1', cells: five('a1', { max_usd: 1 }) });
            const [row] = await activeRows(p.subject);
            await end(row, 0.1);
            const moved = await db.many('UPDATE codes_attempts SET cost_usd = 1.2 WHERE task_id = $1 RETURNING id', [row.id]);
            assert.ok(moved.length, 'the task has an attempt');
            assert.deepStrictEqual(await queue.drain(p.subject), []);
            const c = await queue.counts(p.subject, 'a1');
            assert.strictEqual(c.capped, true);
            assert.strictEqual(c.spent_usd, 1.2 * moved.length);
        });

        await check('a cap that cannot be read starts nothing (never read as no cap)', async () => {
            const p = t.network.addUser('cap-broken');
            await queue.admit({ subject: p.subject, project, session: 'b1', cells: five('b1', { max_usd: 5 }) });
            await db.exec(`UPDATE codes_bench_waiting SET actor_ref = jsonb_set(actor_ref, '{bench,max_usd}', '"five"'::jsonb) WHERE subject = $1 AND task_id IS NULL`, [p.subject]);
            const [row] = await activeRows(p.subject);
            await end(row, 0.01);
            await assert.rejects(queue.drain(p.subject));
            assert.strictEqual((await benchRows(p.subject)).length, 3);
        });

        await check('single-queue-handoff: spend that comes in while this process hands off a cell caps that cell before it starts', async () => {
            const p = t.network.addUser('cap-handoff');
            await queue.admit({ subject: p.subject, project, session: 'h1', cells: five('h1', { max_usd: 0.1 }) });
            const sent = jobs.length;
            // This process's own queue (limit 3) holds its fourth start before the task is written.
            const original = t.ctx.tasks.start;
            let release; const gate = new Promise((resolve) => { release = resolve; });
            let claimed; const reached = new Promise((resolve) => { claimed = resolve; });
            t.ctx.tasks.start = async (o) => { t.ctx.tasks.start = original; claimed(); await gate; return original(o); };
            try {
                const [a, b] = await activeRows(p.subject);
                await end(a, 0.04); // under the cap: its end hands the fourth cell off
                await reached;
                await end(b, 0.07); // $0.11 spent; its drain waits behind that same hand-off
                release();
                await queue.drain(p.subject);
            } finally {
                t.ctx.tasks.start = original;
                release();
            }
            const live = await activeRows(p.subject);
            assert.deepStrictEqual(live.map((r) => r.actor_ref.bench.task_id), ['t3'], 'only the third task is live');
            assert.strictEqual((await benchRows(p.subject)).length, 3, 'the fourth cell wrote no task');
            assert.strictEqual(jobs.length, sent, 'nothing more reached Run');
            const cells = await db.many('SELECT n, task_id, claim, capped_at FROM codes_bench_waiting WHERE subject = $1 ORDER BY n', [p.subject]);
            assert.deepStrictEqual(cells.slice(3).map((c) => [c.task_id, c.claim, c.capped_at != null]), [[null, null, true], [null, null, true]], 'cells 4 and 5 are capped');
            assert.deepStrictEqual(await queue.counts(p.subject, 'h1'), { total: 5, running: 1, ended: 4, waiting: 0, max_usd: 0.1, spent_usd: 0.11, capped: true });
            assert.strictEqual(await queue.active(p.subject), 1, 'the capped cell holds no slot');
            // (A task written before the spend came in runs on: the first check, where B ends after the fourth started.)
        });

        await check('spend-before-insert: spend that lands after a start read the matrix\'s spend waits until that cell\'s task is written', async () => {
            const p = t.network.addUser('cap-insert');
            await queue.admit({ subject: p.subject, project, session: 'i1', cells: five('i1', { max_usd: 0.1 }) });
            const [a, b] = await activeRows(p.subject);
            const sent = jobs.length;
            const pg = process.env.CODES_TEST_STORE === 'pg';
            // The fourth start pauses just after it read the matrix's spend ($0.04) under the person's lock. Then B's
            // $0.07 comes in: on PostgreSQL on a connection of its own (PGlite takes turns, so there B ends after).
            const { many, one, exec } = db;
            const original = t.ctx.tasks.start;
            let starting = false; let paused = false; let ending = null; let committed = false; let doneAtInsert = null;
            let atLock; const waits = new Promise((resolve) => { atLock = resolve; });
            let wrote; const written = new Promise((resolve) => { wrote = resolve; });
            db.many = async (sql, params) => {
                const out = await many(sql, params);
                if (starting && !paused && /capped_at = \$2/.test(sql) && params[0] === p.subject) {
                    paused = true;
                    if (pg) {
                        ending = db.detached(() => end(b, 0.07)).then(() => { committed = true; });
                        // Either B commits now (its spend is then what the start goes on to decide on), or it waits.
                        await Promise.race([ending, waits]);
                    }
                }
                return out;
            };
            db.exec = async (sql, params) => {
                if (ending && /pg_advisory_xact_lock/.test(sql) && params && params[0] === p.subject) atLock();
                return exec(sql, params);
            };
            db.one = async (sql, params) => {
                if (starting && /^INSERT INTO run_tasks/.test(sql.trim()) && params[1] === p.subject) doneAtInsert = committed;
                return one(sql, params);
            };
            t.ctx.tasks.start = async (o) => {
                t.ctx.tasks.start = original;
                starting = true;
                try { return await original(o); } finally { starting = false; wrote(); }
            };
            try {
                await end(a, 0.04); // under the cap: its end hands the fourth cell off
                await written;
                if (ending) await ending; else await end(b, 0.07);
                await queue.drain(p.subject);
            } finally {
                Object.assign(db, { many, one, exec });
                t.ctx.tasks.start = original;
            }
            assert.ok(paused, 'the fourth start read the spend');
            assert.strictEqual(doneAtInsert, false, 'B\'s spend did not land between the start\'s read and its task');
            const live = await activeRows(p.subject);
            assert.deepStrictEqual(live.map((r) => r.actor_ref.bench.task_id), ['t3', 't4'], 'the fourth task was written before the cap was reached: it runs on');
            assert.strictEqual(jobs.length, sent + 1, 'only the fourth task reached Run');
            const cells = await db.many('SELECT n, task_id, capped_at FROM codes_bench_waiting WHERE subject = $1 ORDER BY n', [p.subject]);
            assert.deepStrictEqual(cells.slice(3).map((c) => [c.task_id != null, c.capped_at != null]), [[true, false], [false, true]], 'cell 4 started, cell 5 is capped');
            assert.deepStrictEqual(await queue.counts(p.subject, 'i1'), { total: 5, running: 2, ended: 3, waiting: 0, max_usd: 0.1, spent_usd: 0.11, capped: true });
        });

        await check('a hand-off in flight when the cap is reached writes no task', async () => {
            const p = t.network.addUser('cap-race');
            await queue.admit({ subject: p.subject, project, session: 'r1', cells: five('r1', { max_usd: 1 }) });
            // Another Codes process claims the fourth cell and is slow to start it (it sees a free slot: limit 4, so that
            // no task has to end first, which would let this process's own queue start the cell).
            let release; const gate = new Promise((resolve) => { release = resolve; });
            let claimed; const reached = new Promise((resolve) => { claimed = resolve; });
            const slow = createBenchQueue({ store, log: quiet, limit: 4, tasks: { ...t.ctx.tasks, async start(o) { claimed(); await gate; return t.ctx.tasks.start(o); } } });
            const handing = slow.drain(p.subject);
            await reached;
            // Meanwhile a task ends over the cap: this process caps the matrix, in-flight cell included.
            const [b] = await activeRows(p.subject);
            await end(b, 1.1);
            await queue.drain(p.subject);
            release();
            assert.deepStrictEqual(await handing, []);
            const rows = await benchRows(p.subject);
            assert.strictEqual(rows.length, 3, 'the slow hand-off made no task');
            const c = await queue.counts(p.subject, 'r1');
            assert.strictEqual(c.capped, true);
            assert.strictEqual(c.waiting, 0);
            assert.strictEqual(await queue.active(p.subject), 2, 'its cell holds no slot');
        });

        await check('the hand-off the cap stopped is not a stop by the person: the same request again answers the capped matrix', async () => {
            const p = t.network.addUser('cap-race-again');
            await queue.admit({ subject: p.subject, project, session: 'q1', cells: five('q1', { max_usd: 1, request: 'req-q1' }) });
            let release; const gate = new Promise((resolve) => { release = resolve; });
            let claimed; const reached = new Promise((resolve) => { claimed = resolve; });
            const slow = createBenchQueue({ store, log: quiet, limit: 4, tasks: { ...t.ctx.tasks, async start(o) { claimed(); await gate; return t.ctx.tasks.start(o); } } });
            const handing = slow.drain(p.subject);
            await reached;
            const [b] = await activeRows(p.subject);
            await end(b, 1.1);
            await queue.drain(p.subject);
            release();
            await handing;
            assert.strictEqual((await benchRows(p.subject)).length, 3, 'the cap stopped the slow hand-off before it made a task');
            // Bench sends no Idempotency-Key and tries again after a lost answer: that must not admit a second matrix.
            assert.strictEqual(await queue.recent({ subject: p.subject, request: 'req-q1', since: 0 }), 'q1');
            const again = await queue.admit({ subject: p.subject, project, session: 'q2', cells: five('q2', { max_usd: 1, request: 'req-q1' }), repeatOf: { request: 'req-q1', since: 0 } });
            assert.deepStrictEqual([again.session, again.replay, again.started.length], ['q1', true, 0]);
            assert.strictEqual((await benchRows(p.subject)).length, 3, 'nothing more started');
            // The person's own Stop of one of its live tasks still ends it on purpose: the same request then starts anew.
            const [live] = await activeRows(p.subject);
            await t.ctx.tasks.stopTask(live);
            assert.strictEqual(await queue.recent({ subject: p.subject, request: 'req-q1', since: 0 }), null);
        });

        const service = t.network.mintService('svc:bench', 'openvibe.codes', ['codes.task.start']);
        const start = (user, body) => fetch(`${t.base}/api/v1/benchmarks/cap-1/run`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${service}`, 'X-OV-Subject': user.subject, 'X-OV-User-Token': t.network.userToken(user), 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ models: ['deepseek/deepseek-chat'], harnesses: ['deepseek'], repeat: 1, ...body }),
        });

        await check('Bench\'s start keeps max_usd with the matrix and says what it spent', async () => {
            const ada = t.network.addUser('cap-ada');
            for (const bad of ['5', 0, -1, 1000.01, true, [1], { usd: 1 }]) {
                const res = await start(ada, { max_usd: bad });
                assert.strictEqual(res.status, 422, `${JSON.stringify(bad)}: ${res.status}`);
            }
            assert.strictEqual((await benchRows(ada.subject)).length, 0, 'a refused cap admits nothing');
            const res = await start(ada, { max_usd: 0.5 });
            const body = await res.json();
            assert.strictEqual(res.status, 202, JSON.stringify(body));
            assert.strictEqual(body.total, 2);
            assert.strictEqual(body.max_usd, 0.5);
            assert.strictEqual(body.spent_usd, 0);
            assert.strictEqual(body.capped, false);
            for (const row of await benchRows(ada.subject)) assert.strictEqual(row.actor_ref.bench.max_usd, 0.5);
            // The largest cap there is, just inside the bound, is taken.
            const top = await start(t.network.addUser('cap-top'), { max_usd: 1000 });
            assert.strictEqual(top.status, 202);
            assert.strictEqual((await top.json()).max_usd, 1000);
            // Without a cap the answer has no spend fields, as before.
            const bob = t.network.addUser('cap-bob');
            const plain = await (await start(bob, {})).json();
            assert.strictEqual(plain.total, 2);
            assert.ok(!('max_usd' in plain) && !('capped' in plain), JSON.stringify(plain));
        });
    } finally {
        await t.close();
        await new Promise((resolve) => bench.close(resolve));
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
