'use strict';

// Plan 276 (bench-b3-codes-runs.task.md:14): a person runs at most three benchmark tasks at once, counted across every
// cell of a model × harness matrix, across matrices, across Codes processes and across a Continue; the rest wait and
// start, oldest first, as tasks end. A cell starts exactly once, whatever interrupts its hand-off, and nothing of an
// erased person starts or waits on. The daily cap holds under concurrent admissions, and a retried request gets its
// first matrix back.
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { parseArgs } = require('../harness/job');
const { createBenchQueue, CLAIM_MS } = require('../server/domain/bench-queue');
const { createBenchPublisher } = require('../server/domain/bench-publisher');

(async () => {
    const jobs = [];
    // Run's cancel: `cancelFault` makes it fail (no answer), `onCancel` runs before it answers (Run's cancelled event first).
    let cancelFault = null;
    let onCancel = null;
    // A Run that never answers (model hang/model): the start is cut off after its task was written, before Run had it.
    let onHang = () => {};
    const hung = () => new Promise((resolve) => { onHang = resolve; });
    const t = await boot({
        run: {
            enabled: true,
            async submit(j) {
                if (j.args && j.args.model === 'broken/model') throw new Error('machine unavailable');
                if (j.args && j.args.model === 'hang/model') { onHang(); return new Promise(() => {}); }
                jobs.push(j);
                return { id: `job_01J8Z3Q4R5S6T7V8W9X0Y1Z${String(jobs.length).padStart(3, '0')}`, state: 'queued' };
            },
            // Run answers a cancel with the job (run.job-read-result@1); a queued job, sent to no node, is cancelled at once.
            async cancel(id) { if (cancelFault) throw cancelFault; if (onCancel) await onCancel(id); return { id, state: 'cancelled' }; },
        },
        benchAttemptEnded: async () => {},
    });
    const queue = t.ctx.benchQueue;
    const store = t.ctx.store;
    const db = store.db;
    const quiet = { info() {}, warn() {}, error() {}, log() {} };
    // A second Codes process: its own queue (its own in-process chain), the same database.
    const other = createBenchQueue({ store, tasks: t.ctx.tasks, log: quiet });
    const project = 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1';
    const cell = (session, model, n) => ({
        args: parseArgs(JSON.stringify({ kind: 'bench', prompt: `Task ${n}: return one short answer.`, agent: 'deepseek', model })),
        actorRef: { bench: { run_id: `brn_${session}_${model}`, task_count: 4, session, model, harness: 'deepseek', task_id: `t${n}` } },
    });
    const refOf = (row) => (typeof row.actor_ref === 'string' ? JSON.parse(row.actor_ref) : row.actor_ref);
    const sessionOf = (row) => refOf(row).bench.session;
    const activeRows = (subject) => db.many("SELECT * FROM run_tasks WHERE subject = $1 AND actor_ref ? 'bench' AND state IN ('queued','placed','running') ORDER BY created_at, id", [subject]);
    const benchRows = (subject) => db.many("SELECT * FROM run_tasks WHERE subject = $1 AND actor_ref ? 'bench' ORDER BY created_at, id", [subject]);
    const end = async (row) => t.ctx.tasks.applyJob(row, { id: row.job_id, state: 'succeeded', result: { ok: true, summary: 'ok', output: 'ok' } });
    const owner = (user) => t.network.userToken(user);
    // A worker that dies inside the hand-off: `at` says how far it got (before the task, or after it).
    const dying = (at) => {
        let called;
        const reached = new Promise((resolve) => { called = resolve; });
        const tasks = {
            async start(o) {
                if (at === 'after') await t.ctx.tasks.start(o);
                called();
                return new Promise(() => {});
            },
            stopTask: t.ctx.tasks.stopTask,
        };
        return { queue: createBenchQueue({ store, tasks, log: quiet }), reached };
    };
    const age = (subject) => db.exec('UPDATE codes_bench_waiting SET claimed_at = claimed_at - $2 WHERE subject = $1 AND claim IS NOT NULL', [subject, CLAIM_MS + 1]);
    try {
        const person = t.network.addUser('bench-queue-person');
        const second = t.network.addUser('bench-queue-other');

        await check('a matrix of eight tasks over two cells starts three; five wait', async () => {
            const cells = [1, 2, 3, 4].map((n) => cell('s1', 'deepseek/a', n)).concat([1, 2, 3, 4].map((n) => cell('s1', 'deepseek/b', n)));
            const admitted = await queue.admit({ subject: person.subject, project, session: 's1', cells });
            assert.strictEqual(admitted.started.length, 3);
            assert.deepStrictEqual(admitted.counts, { total: 8, running: 3, ended: 0, waiting: 5 });
            assert.strictEqual((await activeRows(person.subject)).length, 3);
            assert.strictEqual(jobs.length, 3);
        });

        await check('a second matrix waits behind the first while three are running', async () => {
            const admitted = await queue.admit({ subject: person.subject, project, session: 's2', cells: [cell('s2', 'deepseek/c', 1), cell('s2', 'deepseek/c', 2)] });
            assert.strictEqual(admitted.started.length, 0);
            assert.deepStrictEqual(admitted.counts, { total: 2, running: 0, ended: 0, waiting: 2 });
            assert.strictEqual(await queue.waiting(person.subject), 7);
            assert.strictEqual((await activeRows(person.subject)).length, 3);
        });

        await check('another person has their own three', async () => {
            const admitted = await queue.admit({ subject: second.subject, project, session: 'o1', cells: [1, 2, 3, 4].map((n) => cell('o1', 'deepseek/a', n)) });
            assert.strictEqual(admitted.started.length, 3);
            assert.strictEqual(admitted.counts.waiting, 1);
        });

        await check('when a task ends, the oldest waiting task takes its slot, never a fourth', async () => {
            const [first] = await activeRows(person.subject);
            await end(first);
            await queue.drain(person.subject);
            const rows = await activeRows(person.subject);
            assert.strictEqual(rows.length, 3);
            assert.strictEqual(await queue.waiting(person.subject), 6);
            const newest = rows[rows.length - 1];
            assert.strictEqual(sessionOf(newest), 's1');
            assert.ok(/Task 4:/.test(newest.prompt), newest.prompt);
            // A second drain with no slot free starts nothing.
            assert.deepStrictEqual(await queue.drain(person.subject), []);
        });

        await check('multiworker-and-continue: two processes admitting for the last slot, or a Continue, never make a fourth live', async () => {
            const p = t.network.addUser('bench-queue-multi');
            const c = (session, n) => cell(session, 'deepseek/a', n);
            // A benchmark task runs at bench://, which a follow-up job cannot take: the ended tasks here are put in a
            // repository, so a Continue that is let through really makes its task live again.
            const inRepo = (ids) => db.exec("UPDATE run_tasks SET repo = 'https://git.openvibe.codes/bench/fixture.git' WHERE id = ANY($1::text[])", [ids]);
            await queue.admit({ subject: p.subject, project, session: 'm0', cells: [c('m0', 1), c('m0', 2)] });
            assert.strictEqual((await activeRows(p.subject)).length, 2);
            // One slot left; two Codes processes admit a matrix each at the same moment.
            const [a, b] = await Promise.all([
                queue.admit({ subject: p.subject, project, session: 'm1', cells: [c('m1', 1)] }),
                other.admit({ subject: p.subject, project, session: 'm2', cells: [c('m2', 1)] }),
            ]);
            assert.strictEqual(a.started.length + b.started.length, 1, 'one of them took the last slot');
            assert.strictEqual((await activeRows(p.subject)).length, 3);
            assert.strictEqual(await queue.waiting(p.subject), 1);

            // A task ends: the waiting cell takes its slot. The ended task carried on now would be a fourth.
            const [ended] = await activeRows(p.subject);
            await end(ended);
            await inRepo([ended.id]);
            await queue.drain(p.subject);
            await other.drain(p.subject);
            assert.strictEqual((await activeRows(p.subject)).length, 3);
            assert.strictEqual(await queue.waiting(p.subject), 0);
            const pressed = await t.get(`/api/v1/tasks/${ended.id}/continue`, { method: 'POST', bearer: owner(p), json: { note: 'once more' } });
            assert.strictEqual(pressed.status, 429, pressed.text);
            assert.strictEqual(pressed.json().code, 'codes.bench_concurrency_limit');
            const said = await t.get(`/api/v1/tasks/${ended.id}/message`, { method: 'POST', bearer: owner(p), json: { text: 'once more' } });
            assert.strictEqual(said.status, 429, said.text);
            assert.strictEqual((await activeRows(p.subject)).length, 3, 'no fourth benchmark task is live');

            // Two slots free, and the waiting line empty: two Continues and an admission race for them.
            const live = await activeRows(p.subject);
            await end(live[0]);
            await end(live[1]);
            await queue.drain(p.subject);
            await inRepo([live[0].id, live[1].id]);
            const endedRows = (await benchRows(p.subject)).filter((r) => r.state === 'succeeded');
            const [x, y, z] = await Promise.all([
                t.ctx.tasks.continueTask(endedRows[0], { note: 'again' }),
                t.ctx.tasks.continueTask(endedRows[1], { note: 'again' }),
                other.admit({ subject: p.subject, project, session: 'm3', cells: [c('m3', 1), c('m3', 2)] }),
            ]);
            assert.strictEqual((await activeRows(p.subject)).length, 3, JSON.stringify([x.error, y.error, z.counts]));
            for (const o of [x, y]) assert.ok(!o.error || o.code === 'codes.bench_concurrency_limit', o.error);
            const continued = [x, y].filter((o) => !o.error).length;
            assert.strictEqual(continued + z.started.length, 2);
            assert.strictEqual(z.counts.waiting, 2 - z.started.length);
        });

        await check('handoff-retry-erasure: an interrupted hand-off is taken over and its cell starts exactly once', async () => {
            // Before the task: the worker claimed the cell and died. Its claim holds the slot until it is stale.
            const before = t.network.addUser('bench-queue-before');
            const dead = dying('before');
            dead.queue.admit({ subject: before.subject, project, session: 'h1', cells: [cell('h1', 'deepseek/a', 1)] });
            await dead.reached;
            assert.deepStrictEqual(await queue.drain(before.subject), [], 'a live claim is not taken over');
            assert.strictEqual((await benchRows(before.subject)).length, 0);
            await age(before.subject);
            const recovered = await queue.drain(before.subject);
            assert.strictEqual(recovered.length, 1, 'the stale claim was taken over and started');
            assert.strictEqual((await benchRows(before.subject)).length, 1);
            assert.strictEqual(await queue.waiting(before.subject), 0);

            // After the task: the worker started it and died before it recorded it. The key finds it; no second start.
            const after = t.network.addUser('bench-queue-after');
            const late = dying('after');
            late.queue.admit({ subject: after.subject, project, session: 'h2', cells: [cell('h2', 'deepseek/a', 1), cell('h2', 'deepseek/a', 2)] });
            await late.reached;
            const submitted = jobs.length;
            await age(after.subject);
            await queue.drain(after.subject);
            const rows = await benchRows(after.subject);
            assert.deepStrictEqual(rows.map((r) => refOf(r).bench.task_id).sort(), ['t1', 't2'], 'each cell once');
            assert.strictEqual(jobs.length, submitted + 1, 'only the second cell was submitted again');
            assert.strictEqual(await queue.waiting(after.subject), 0);

            // A start that made its task and then threw (its answer lost): the retry finds that task, never a twin.
            const retry = t.network.addUser('bench-queue-retry');
            const flaky = createBenchQueue({ store, log: quiet, tasks: { async start(o) { await t.ctx.tasks.start(o); throw new Error('the answer was lost'); }, stopTask: t.ctx.tasks.stopTask } });
            await flaky.admit({ subject: retry.subject, project, session: 'h3', cells: [cell('h3', 'deepseek/a', 1)] });
            await queue.drain(retry.subject);
            await queue.drain(retry.subject);
            assert.strictEqual((await benchRows(retry.subject)).length, 1);
            assert.strictEqual(await queue.waiting(retry.subject), 0);

            // The account is erased while a cell is handed off and its start fails: the cell does not come back.
            const gone = t.network.addUser('bench-queue-erased');
            let release;
            const gate = new Promise((resolve) => { release = resolve; });
            let entered;
            const inside = new Promise((resolve) => { entered = resolve; });
            const failing = createBenchQueue({ store, log: quiet, tasks: { async start() { entered(); await gate; throw new Error('machine unavailable'); }, stopTask: t.ctx.tasks.stopTask } });
            const pending = failing.admit({ subject: gone.subject, project, session: 'h4', cells: [cell('h4', 'deepseek/a', 1), cell('h4', 'deepseek/a', 2)] });
            await inside;
            await t.ctx.accountData.erase([gone.subject]);
            release();
            await pending;
            assert.strictEqual(Number(await db.value('SELECT COUNT(*)::int FROM codes_bench_waiting WHERE subject = $1', [gone.subject])), 0, 'nothing waits for an erased person');
            assert.deepStrictEqual(await queue.drain(gone.subject), []);
            assert.strictEqual((await benchRows(gone.subject)).length, 0);

            // Erased while the task was starting, and it started: it is stopped, and nothing else starts.
            const gone2 = t.network.addUser('bench-queue-erased-2');
            let release2;
            const gate2 = new Promise((resolve) => { release2 = resolve; });
            let entered2;
            const inside2 = new Promise((resolve) => { entered2 = resolve; });
            const slow = createBenchQueue({ store, log: quiet, tasks: { async start(o) { entered2(); await gate2; return t.ctx.tasks.start(o); }, stopTask: t.ctx.tasks.stopTask } });
            const pending2 = slow.admit({ subject: gone2.subject, project, session: 'h5', cells: [cell('h5', 'deepseek/a', 1), cell('h5', 'deepseek/a', 2)] });
            await inside2;
            await t.ctx.accountData.erase([gone2.subject]);
            release2();
            const out = await pending2;
            assert.strictEqual(out.started.length, 0);
            assert.strictEqual((await activeRows(gone2.subject)).length, 0, 'no task of an erased person runs');
            assert.strictEqual(Number(await db.value('SELECT COUNT(*)::int FROM codes_bench_waiting WHERE subject = $1', [gone2.subject])), 0);
        });

        await check('daily-admission-and-retry: the daily cap holds across processes, a retried request admits nothing twice, and the counts are true', async () => {
            // Two matrices of three race for a cap of five: exactly one is admitted.
            const d = t.network.addUser('bench-queue-daily');
            const results = await Promise.allSettled([
                queue.admit({ subject: d.subject, project, session: 'd1', cells: [1, 2, 3].map((n) => cell('d1', 'deepseek/a', n)), dailyCap: 5 }),
                other.admit({ subject: d.subject, project, session: 'd2', cells: [1, 2, 3].map((n) => cell('d2', 'deepseek/a', n)), dailyCap: 5 }),
            ]);
            assert.strictEqual(results.filter((r) => r.status === 'fulfilled').length, 1);
            const refused = results.find((r) => r.status === 'rejected');
            assert.strictEqual(refused.reason.code, 'codes.bench_daily_limit');
            const admittedCells = Number(await db.value('SELECT COUNT(*)::int FROM codes_bench_waiting WHERE subject = $1', [d.subject]));
            assert.strictEqual(admittedCells, 3);
            // Waiting cells count toward the cap as well as started ones.
            await assert.rejects(queue.admit({ subject: d.subject, project, session: 'd3', cells: [1, 2, 3].map((n) => cell('d3', 'deepseek/a', n)), dailyCap: 5 }), (e) => e.code === 'codes.bench_daily_limit');

            // The answer was lost and Bench asks again with the same key: the first matrix, nothing new.
            const r = t.network.addUser('bench-queue-retried');
            const ask = (session, q) => q.admit({ subject: r.subject, project, session, key: 'bench-request-0001', dailyCap: 50, cells: [1, 2, 3, 4].map((n) => cell(session, 'deepseek/a', n)) });
            const [first, twin] = await Promise.all([ask('r1', queue), ask('r2', other)]);
            const again = await ask('r3', queue);
            const sessions = [first, twin, again].map((x) => x.session);
            assert.strictEqual(new Set(sessions).size, 1, sessions.join(' '));
            assert.strictEqual([first, twin].filter((x) => x.replay).length, 1);
            assert.strictEqual(again.replay, true);
            assert.strictEqual(Number(await db.value('SELECT COUNT(*)::int FROM codes_bench_waiting WHERE subject = $1', [r.subject])), 4);
            assert.strictEqual((await benchRows(r.subject)).length, 3);
            assert.deepStrictEqual(again.counts, { total: 4, running: 3, ended: 0, waiting: 1 });

            // A cell that cannot start ends at once: it is counted as ended, not running, and does not hold a slot.
            const f = t.network.addUser('bench-queue-failed');
            const admitted = await queue.admit({ subject: f.subject, project, session: 'x1',
                cells: [cell('x1', 'broken/model', 1), cell('x1', 'deepseek/a', 2), cell('x1', 'deepseek/a', 3), cell('x1', 'deepseek/a', 4)] });
            assert.strictEqual(admitted.started.length, 4);
            assert.strictEqual(admitted.started[0].state, 'failed');
            assert.deepStrictEqual(admitted.counts, { total: 4, running: 3, ended: 1, waiting: 0 });
            assert.strictEqual((await activeRows(f.subject)).length, 3);
        });

        await check('daily-cap-one-snapshot: a cell another process starts while the cap is counted is counted once, never missed', async () => {
            // Three cells wait (their machine was away); a second matrix of three asks under a cap of five.
            const u = t.network.addUser('bench-queue-daily-handoff');
            const away = createBenchQueue({ store, log: quiet, tasks: { async start() { throw new Error('machine unavailable'); }, stopTask: t.ctx.tasks.stopTask } });
            await away.admit({ subject: u.subject, project, session: 'e1', cells: [1, 2, 3].map((n) => cell('e1', 'deepseek/a', n)) });
            assert.strictEqual(await queue.waiting(u.subject), 3);
            // Right after the cap's count reads the started tasks, another process's hand-off (outside the person's lock)
            // starts one of the waiting cells, as fill does: on PostgreSQL on its own connection, on PGlite in line.
            let handedOff = false;
            const handOff = async () => {
                const w = await db.one('SELECT * FROM codes_bench_waiting WHERE subject = $1 AND task_id IS NULL ORDER BY created_at, n LIMIT 1', [u.subject]);
                const object = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
                await t.ctx.tasks.start({ subject: u.subject, project: w.project_id, args: object(w.args), via: w.via, key: `bench:${w.id}`, actorRef: object(w.actor_ref) });
                handedOff = true;
            };
            const counting = (sql) => !handedOff && /FROM run_tasks WHERE subject = \$1 AND actor_ref \? 'bench' AND created_at >= \$2/.test(sql);
            const value = async (sql, params) => {
                const out = await db.value(sql, params);
                if (counting(sql)) await (process.env.CODES_TEST_STORE === 'pg' ? db.detached(handOff) : handOff());
                return out;
            };
            const watched = { ...store, db: new Proxy(db, { get: (d, k) => (k === 'value' ? value : (typeof d[k] === 'function' ? d[k].bind(d) : d[k])) }) };
            const asking = createBenchQueue({ store: watched, tasks: t.ctx.tasks, log: quiet });
            await assert.rejects(asking.admit({ subject: u.subject, project, session: 'e2', cells: [1, 2, 3].map((n) => cell('e2', 'deepseek/a', n)), dailyCap: 5 }),
                (e) => e.code === 'codes.bench_daily_limit', 'three used and three asked for is over five');
            assert.ok(handedOff, 'the hand-off ran while the cap was counted');
            assert.deepStrictEqual((await benchRows(u.subject)).filter((r) => sessionOf(r) === 'e2'), [], 'no task of the refused matrix');
            assert.strictEqual(Number(await db.value('SELECT COUNT(*)::int FROM codes_bench_waiting WHERE subject = $1', [u.subject])), 3, 'nothing of the second matrix was admitted');
        });

        await check('stop-withdraws: a benchmark task stopped or cancelled lets go of its matrix\'s waiting cells, never hands its slot to them', async () => {
            const sessionRows = (subject, session) => db.many("SELECT * FROM run_tasks WHERE subject = $1 AND actor_ref->'bench'->>'session' = $2 ORDER BY created_at, id", [subject, session]);
            const waitingOf = (subject, session) => db.value("SELECT COUNT(*)::int AS n FROM codes_bench_waiting WHERE subject = $1 AND session = $2 AND task_id IS NULL AND cancelled_at IS NULL", [subject, session]).then(Number);
            // Stop (the page, the API, the chat): five cells, three run and two wait; a second matrix waits behind it.
            const s = t.network.addUser('bench-queue-stop');
            await queue.admit({ subject: s.subject, project, via: 'service:bench', session: 'w1', cells: [1, 2, 3, 4, 5].map((n) => cell('w1', 'deepseek/a', n)) });
            await queue.admit({ subject: s.subject, project, via: 'service:bench', session: 'w2', cells: [cell('w2', 'deepseek/b', 1)] });
            const [stopping] = await activeRows(s.subject);
            const stopped = await t.get(`/api/v1/tasks/${stopping.id}/stop`, { method: 'POST', bearer: owner(s), json: {} });
            assert.strictEqual(stopped.status, 200, stopped.text);
            assert.strictEqual(await waitingOf(s.subject, 'w1'), 0, 'the stopped matrix\'s waiting cells are withdrawn');
            assert.strictEqual(await waitingOf(s.subject, 'w2'), 1, 'another matrix keeps its place');
            await t.ctx.tasks.applyJob(await db.one('SELECT * FROM run_tasks WHERE id = $1', [stopping.id]), { id: stopping.job_id, state: 'cancelled' });
            await queue.drain(s.subject);
            assert.strictEqual((await sessionRows(s.subject, 'w1')).length, 3, 'no cell of the stopped matrix started');
            assert.strictEqual((await sessionRows(s.subject, 'w2')).length, 1, 'the freed slot went to the other matrix');
            // Withdrawn as a cancelled matrix's cells are (#820): each keeps its row without its prompt and counts as
            // ended, so the matrix still answers its whole size and running + ended + waiting = total.
            assert.deepStrictEqual(await queue.counts(s.subject, 'w1'), { total: 5, running: 2, ended: 3, waiting: 0 });
            const withdrawn = await db.many('SELECT args, actor_ref, cancelled_at FROM codes_bench_waiting WHERE subject = $1 AND session = $2 AND task_id IS NULL', [s.subject, 'w1']);
            assert.strictEqual(withdrawn.length, 2, 'the withdrawn cells keep their rows');
            for (const w of withdrawn) {
                assert.ok(w.cancelled_at != null, 'a withdrawn cell is cancelled');
                assert.deepStrictEqual([w.args, w.actor_ref].map((v) => JSON.stringify(typeof v === 'string' ? JSON.parse(v) : v)), ['{}', '{}'], 'and has let go of its prompt');
            }

            // Cancel (a service's /tasks/:id/cancel): the same, before Run's cancelled event frees the slot.
            const c = t.network.addUser('bench-queue-cancel');
            await queue.admit({ subject: c.subject, project, via: 'service:bench', session: 'k1', cells: [1, 2, 3, 4].map((n) => cell('k1', 'deepseek/a', n)) });
            const [cancelling] = await activeRows(c.subject);
            const bench = t.network.mintService('svc:bench', 'openvibe.codes', ['codes.task.cancel']);
            const cancelled = await fetch(`${t.base}/api/v1/tasks/${cancelling.id}/cancel`, { method: 'POST', headers: { Authorization: `Bearer ${bench}`, 'X-OV-Subject': c.subject, Accept: 'application/json' } });
            assert.strictEqual(cancelled.status, 200, await cancelled.text());
            await t.ctx.tasks.applyJob(await db.one('SELECT * FROM run_tasks WHERE id = $1', [cancelling.id]), { id: cancelling.job_id, state: 'cancelled' });
            await queue.drain(c.subject);
            assert.strictEqual((await sessionRows(c.subject, 'k1')).length, 3, 'the cancelled matrix starts nothing more');
            assert.strictEqual(await waitingOf(c.subject, 'k1'), 0);

            // A hand-off in flight in another process when the stop lands: its cell is withdrawn, and the task it then
            // makes is stopped at once.
            const h = t.network.addUser('bench-queue-stop-inflight');
            let release;
            const gate = new Promise((resolve) => { release = resolve; });
            let entered;
            const inside = new Promise((resolve) => { entered = resolve; });
            let calls = 0;
            const gated = createBenchQueue({ store, log: quiet, tasks: { async start(o) { calls += 1; if (calls === 2) { entered(); await gate; } return t.ctx.tasks.start(o); }, stopTask: t.ctx.tasks.stopTask } });
            const pending = gated.admit({ subject: h.subject, project, via: 'service:bench', session: 'f1', cells: [1, 2, 3, 4].map((n) => cell('f1', 'deepseek/a', n)) });
            await inside;
            const [running] = await sessionRows(h.subject, 'f1');
            await t.ctx.tasks.stopTask(running);
            release();
            await pending;
            assert.strictEqual(await waitingOf(h.subject, 'f1'), 0);
            const rows = await sessionRows(h.subject, 'f1');
            assert.strictEqual(rows.length, 2, 'the cells not yet started never started');
            assert.deepStrictEqual(rows.filter((r) => ['queued', 'placed', 'running'].includes(r.state)).map((r) => r.id), [], 'the task the in-flight hand-off made was stopped');
        });

        await check('stop-ended: a Stop or Cancel of a benchmark task that has already ended stops nothing, and its matrix keeps its waiting cells', async () => {
            const e = t.network.addUser('bench-queue-ended-stop');
            await queue.admit({ subject: e.subject, project, via: 'service:bench', session: 'e1', cells: [1, 2, 3, 4, 5].map((n) => cell('e1', 'deepseek/a', n)) });
            const [finished] = await activeRows(e.subject);
            await end(finished);
            await queue.drain(e.subject);
            assert.strictEqual(await queue.waiting(e.subject), 1);
            // Late or twice: the task ended before the Stop arrived; the Stop is refused, and so changes nothing.
            const stopped = await t.get(`/api/v1/tasks/${finished.id}/stop`, { method: 'POST', bearer: owner(e), json: {} });
            assert.strictEqual(stopped.status, 409, stopped.text);
            assert.strictEqual(await queue.waiting(e.subject), 1, 'a Stop answered "already ended" withdraws nothing');
            const bench = t.network.mintService('svc:bench', 'openvibe.codes', ['codes.task.cancel']);
            const cancelled = await fetch(`${t.base}/api/v1/tasks/${finished.id}/cancel`, { method: 'POST', headers: { Authorization: `Bearer ${bench}`, 'X-OV-Subject': e.subject, Accept: 'application/json' } });
            assert.strictEqual(cancelled.status, 200, await cancelled.text());
            assert.strictEqual(await queue.waiting(e.subject), 1, 'a Cancel of an ended task withdraws nothing');
            // The matrix carries on: the next end starts its last cell.
            const [next] = await activeRows(e.subject);
            await end(next);
            await queue.drain(e.subject);
            assert.strictEqual(await queue.waiting(e.subject), 0);
            assert.strictEqual((await activeRows(e.subject)).length, 3);
        });

        await check('stop-confirm: a stop Run must confirm withdraws nothing until Run confirms it, then withdraws even past Run\'s cancelled event', async () => {
            const u = t.network.addUser('bench-queue-confirm-stop');
            await queue.admit({ subject: u.subject, project, via: 'service:bench', session: 'c1', cells: [1, 2, 3, 4, 5].map((n) => cell('c1', 'deepseek/a', n)) });
            const all = await activeRows(u.subject);
            const [stopping] = all;
            // Run does not answer the cancel: nothing is written, the caller is told to try again, the matrix is whole.
            cancelFault = Object.assign(new Error('Run did not answer'), { status: 503 });
            let out;
            try { out = await t.ctx.tasks.stopTask(stopping, { confirmCancel: true }); } finally { cancelFault = null; }
            assert.strictEqual(out.retry, true, JSON.stringify(out));
            assert.strictEqual(await queue.waiting(u.subject), 2, 'an unconfirmed stop withdraws no waiting cell');
            assert.strictEqual((await activeRows(u.subject)).length, 3, 'the task is still live');
            // The retry: Run confirms, and its cancelled event has ended the task before the answer arrives.
            onCancel = async () => { await t.ctx.tasks.applyJob(await db.one('SELECT * FROM run_tasks WHERE id = $1', [stopping.id]), { id: stopping.job_id, state: 'cancelled' }); };
            try { await t.ctx.tasks.stopTask(stopping, { confirmCancel: true }); } finally { onCancel = null; }
            assert.strictEqual(await queue.waiting(u.subject), 0, 'the confirmed stop withdraws the matrix\'s waiting cells');
            await queue.drain(u.subject); // after the hand-off the cancelled event began (one chain per person)
            const others = (await activeRows(u.subject)).map((r) => r.id);
            assert.deepStrictEqual(others, [1, 2].map((i) => all[i].id), 'only the two tasks that ran before the stop still run: a cell its slot went to was stopped');
        });

        await check('unsent: a start cut off after its task was written and before Run had the job ends that task, which never holds a slot', async () => {
            // The process stopped mid-start (a restart): the sweep takes the stale claim over and finds the task by its key.
            const u = t.network.addUser('bench-queue-unsent');
            const reached = hung();
            const stuck = createBenchQueue({ store, tasks: t.ctx.tasks, log: quiet });
            stuck.admit({ subject: u.subject, project, session: 'u1', cells: [cell('u1', 'hang/model', 1)].concat([2, 3, 4].map((n) => cell('u1', 'deepseek/a', n))) });
            await reached;
            const [unsent] = await benchRows(u.subject);
            assert.strictEqual(unsent.job_id, null);
            await age(u.subject);
            await queue.drain(u.subject);
            await queue.drain(u.subject);
            const live = await activeRows(u.subject);
            assert.deepStrictEqual(live.filter((r) => !r.job_id).map((r) => r.id), [], 'the task Run never had is not live');
            assert.strictEqual(live.length, 3, 'the three other cells run');
            assert.strictEqual((await db.one('SELECT state FROM run_tasks WHERE id = $1', [unsent.id])).state, 'failed');
            assert.deepStrictEqual(await queue.counts(u.subject, 'u1'), { total: 4, running: 3, ended: 1, waiting: 0 });

            // The start threw after it wrote the task and before Run had it: the same, and the cell records that task.
            const v = t.network.addUser('bench-queue-unsent-threw');
            const cut = hung();
            const threw = createBenchQueue({ store, log: quiet, tasks: { ...t.ctx.tasks, async start(o) { t.ctx.tasks.start(o).catch(() => {}); await cut; throw new Error('the start was cut short'); } } });
            await threw.admit({ subject: v.subject, project, session: 'v1', cells: [cell('v1', 'hang/model', 1)] });
            await queue.drain(v.subject);
            assert.strictEqual((await activeRows(v.subject)).length, 0, 'no slot is held by a task Run never had');
            const [made] = await benchRows(v.subject);
            assert.strictEqual(made.state, 'failed');
            assert.strictEqual(await db.value('SELECT task_id FROM codes_bench_waiting WHERE subject = $1', [v.subject]), made.id, 'the cell records its task');
        });

        await check('a benchmark run is published once, each of its tasks once, whichever process sees the last end', async () => {
            const posts = [];
            const fetchImpl = async (url, init) => {
                if (String(url).includes('/oauth/token')) return new Response(JSON.stringify({ access_token: 'test-token', token_type: 'Bearer', expires_in: 300 }), { status: 200, headers: { 'content-type': 'application/json' } });
                posts.push(JSON.parse(init.body));
                return new Response('{}', { status: 201, headers: { 'content-type': 'application/json' } });
            };
            const pub = t.network.addUser('bench-queue-publish');
            const runRef = (taskId) => ({ bench: { run_id: 'brn_publish_once', task_count: 3, session: 'pb', model: 'deepseek/a', harness: 'deepseek', task_id: taskId } });
            const args = parseArgs(JSON.stringify({ kind: 'bench', prompt: 'Return one short answer.', agent: 'deepseek', model: 'deepseek/a' }));
            const rows = [];
            // Three cells: two repeat the benchmark's task id t1 (a benchmark may repeat one; each repeat is a cell of
            // its own), and the t2 cell has a twin row under its start key (only a NULL via lets the unique index take it).
            for (const [taskId, key] of [['t1', 'bench:bwt_pub_1'], ['t1', 'bench:bwt_pub_2'], ['t2', 'bench:bwt_pub_3'], ['t2', 'bench:bwt_pub_3']]) {
                rows.push(await t.ctx.tasks.start({ subject: pub.subject, project, args, key, actorRef: runRef(taskId) }));
            }
            const ended = [];
            for (const row of rows) ended.push(await end(row));
            const one = createBenchPublisher({ config: t.config, store, fetchImpl, log: quiet });
            const two = createBenchPublisher({ config: t.config, store, fetchImpl, log: quiet });
            await Promise.all([one.onTaskTerminal(ended[3]), two.onTaskTerminal(ended[3])]);
            await two.onTaskTerminal(ended[0]);
            assert.strictEqual(posts.length, 1, 'published once');
            assert.deepStrictEqual(posts[0].tasks.map((x) => x.task_id).sort(), ['t1', 't1', 't2'], 'each cell once, a repeated task id included');
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
