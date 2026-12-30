'use strict';

// Plan 276: a person (or Bench, for the matrices it admitted) cancels a whole benchmark session. Its live tasks stop,
// its waiting tasks never start, the freed slots go to the person's other waiting matrix, and a read of a matrix says
// how many of its tasks still wait.
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { parseArgs } = require('../harness/job');
const { createBenchQueue } = require('../server/domain/bench-queue');
const { createBenchPublisher } = require('../server/domain/bench-publisher');

(async () => {
    const jobs = [];
    const cancels = [];
    const t = await boot({
        run: {
            enabled: true,
            async submit(j) {
                jobs.push(j);
                return { id: `job_01J8Z3Q4R5S6T7V8W9X0Y1Z${String(jobs.length).padStart(3, '0')}`, state: 'queued' };
            },
            // Run answers a cancel with the job (run.job-read-result@1); a queued job, sent to no node, is cancelled at once.
            async cancel(id) { cancels.push(id); return { id, state: 'cancelled' }; },
        },
        benchAttemptEnded: async () => {},
    });
    const queue = t.ctx.benchQueue;
    const store = t.ctx.store;
    const db = store.db;
    const quiet = { info() {}, warn() {}, error() {}, log() {} };
    const project = 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1';
    const cell = (session, n) => ({
        args: parseArgs(JSON.stringify({ kind: 'bench', prompt: `Task ${n}: return one short answer.`, agent: 'deepseek', model: 'deepseek/a' })),
        actorRef: { bench: { run_id: `brn_${session}`, task_count: 9, session, model: 'deepseek/a', harness: 'deepseek', task_id: `t${n}` } },
    });
    const cells = (session, k) => Array.from({ length: k }, (_, i) => cell(session, i + 1));
    const live = (subject, session) => db.many(`SELECT * FROM run_tasks WHERE subject = $1 AND actor_ref ? 'bench' AND actor_ref->'bench'->>'session' = $2
        AND state IN ('queued','placed','running')`, [subject, session]);
    const all = (subject, session) => db.many("SELECT * FROM run_tasks WHERE subject = $1 AND actor_ref->'bench'->>'session' = $2", [subject, session]);
    const path = (session) => `/api/v1/benchmarks/sessions/${encodeURIComponent(session)}`;
    const counts = (b) => ({ total: b.total, running: b.running, ended: b.ended, waiting: b.waiting });
    try {
        const ada = t.network.addUser('bench-cancel-ada');
        const bo = t.network.addUser('bench-cancel-bo');
        const s1 = 'bmk_demo:1766400000000:abc123';
        const s2 = 'bmk_demo:1766400000001:def456';

        await check('a read of a matrix says how many of its tasks wait', async () => {
            await queue.admit({ subject: ada.subject, project, session: s1, cells: cells(s1, 5), key: 'bench-cancel-key-1' });
            await queue.admit({ subject: ada.subject, project, session: s2, cells: cells(s2, 2) });
            const r = await t.get(path(s1), { bearer: t.network.userToken(ada) });
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(counts(r.json()), { total: 5, running: 3, ended: 0, waiting: 2 });
            assert.strictEqual(r.json().tasks.length, 3);
            const other = await t.get(path(s2), { bearer: t.network.userToken(ada) });
            assert.deepStrictEqual(counts(other.json()), { total: 2, running: 0, ended: 0, waiting: 2 });
        });

        await check('nobody else reads or cancels it', async () => {
            const read = await t.get(path(s1), { bearer: t.network.userToken(bo) });
            assert.strictEqual(read.status, 404, read.text);
            const cancel = await t.get(`${path(s1)}/cancel`, { method: 'POST', bearer: t.network.userToken(bo) });
            assert.strictEqual(cancel.status, 404, cancel.text);
            assert.strictEqual(cancel.json().code, 'codes.bench_session_unknown');
            const unknown = await t.get(`${path('bmk_demo:0:none')}/cancel`, { method: 'POST', bearer: t.network.userToken(ada) });
            assert.strictEqual(unknown.status, 404);
            assert.strictEqual((await live(ada.subject, s1)).length, 3);
        });

        await check('cancelling the whole session stops its tasks, and its waiting tasks never start', async () => {
            const r = await t.get(`${path(s1)}/cancel`, { method: 'POST', bearer: t.network.userToken(ada) });
            assert.strictEqual(r.status, 200, r.text);
            const body = r.json();
            assert.strictEqual(body.cancelled, 2, 'two waiting tasks dropped');
            assert.strictEqual(body.stopped, 3, 'three live tasks stopped');
            assert.deepStrictEqual(counts(body), { total: 5, running: 0, ended: 5, waiting: 0 });
            assert.strictEqual(cancels.length, 3, 'Run was asked to cancel each live job');
            assert.strictEqual((await live(ada.subject, s1)).length, 0);
            await queue.drain(ada.subject);
            assert.strictEqual((await all(ada.subject, s1)).length, 3, 'no cancelled cell ever becomes a task');
        });

        await check('the freed slots go to the person\u2019s other waiting matrix', async () => {
            const r = await t.get(path(s2), { bearer: t.network.userToken(ada) });
            assert.deepStrictEqual(counts(r.json()), { total: 2, running: 2, ended: 0, waiting: 0 });
            assert.strictEqual(await queue.waiting(ada.subject), 0);
        });

        await check('a second cancel changes nothing, and a retried request does not admit the matrix again', async () => {
            const r = await t.get(`${path(s1)}/cancel`, { method: 'POST', bearer: t.network.userToken(ada) });
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.json().cancelled, 0);
            assert.strictEqual(r.json().stopped, 0);
            const again = await queue.admit({ subject: ada.subject, project, session: 'bmk_demo:2:retry', cells: cells('bmk_demo:2:retry', 5), key: 'bench-cancel-key-1' });
            assert.strictEqual(again.replay, true);
            assert.strictEqual(again.session, s1);
            assert.strictEqual(await queue.waiting(ada.subject), 0);
            const kept = await db.many('SELECT args, actor_ref FROM codes_bench_waiting WHERE subject = $1 AND cancelled_at IS NOT NULL', [ada.subject]);
            assert.strictEqual(kept.length, 2);
            for (const row of kept) assert.strictEqual(JSON.stringify(row.args), '{}', 'a cancelled cell keeps no prompt');
        });

        await check('a task being handed off when its session is cancelled is stopped, not left running', async () => {
            const cy = t.network.addUser('bench-cancel-cy');
            const s3 = 'bmk_demo:3:handoff';
            let release;
            const gate = new Promise((resolve) => { release = resolve; });
            let entered;
            const inside = new Promise((resolve) => { entered = resolve; });
            const slow = createBenchQueue({ store, log: quiet, tasks: { async start(o) { entered(); await gate; return t.ctx.tasks.start(o); }, stopTask: t.ctx.tasks.stopTask } });
            const pending = slow.admit({ subject: cy.subject, project, session: s3, cells: cells(s3, 2) });
            await inside;
            const r = await t.get(`${path(s3)}/cancel`, { method: 'POST', bearer: t.network.userToken(cy) });
            assert.strictEqual(r.status, 200, r.text);
            release();
            const out = await pending;
            assert.strictEqual(out.started.length, 0);
            assert.strictEqual((await live(cy.subject, s3)).length, 0, 'nothing of the cancelled session runs');
            assert.strictEqual((await all(cy.subject, s3)).length, 1, 'the second cell never started');
            assert.strictEqual(await queue.waiting(cy.subject), 0);
        });

        await check('a service cancels only the sessions it admitted for the person', async () => {
            const di = t.network.addUser('bench-cancel-di');
            const s4 = 'bmk_demo:4:service';
            await queue.admit({ subject: di.subject, project, via: 'service:bench', session: s4, cells: cells(s4, 4) });
            const headers = { 'X-OV-Subject': di.subject };
            const stranger = t.network.mintService('svc:actor', 'openvibe.codes', ['codes.task.cancel']);
            const refused = await t.get(`${path(s4)}/cancel`, { method: 'POST', bearer: stranger, headers });
            assert.strictEqual(refused.status, 404, refused.text);
            const reader = t.network.mintService('svc:bench', 'openvibe.codes', ['codes.task.read']);
            const read = await t.get(path(s4), { bearer: reader, headers });
            assert.strictEqual(read.status, 200, read.text);
            assert.strictEqual(read.json().waiting, 1);
            const bench = t.network.mintService('svc:bench', 'openvibe.codes', ['codes.task.cancel']);
            const r = await t.get(`${path(s4)}/cancel`, { method: 'POST', bearer: bench, headers });
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(counts(r.json()), { total: 4, running: 0, ended: 4, waiting: 0 });
            assert.strictEqual(r.json().cancelled, 1);
            assert.strictEqual(r.json().stopped, 3);
        });

        await check('a run of a cancelled session is never published, whatever ends after the cancel', async () => {
            const posts = [];
            const fetchImpl = async (url, init) => {
                if (String(url).includes('/oauth/token')) return new Response(JSON.stringify({ access_token: 'test-token', token_type: 'Bearer', expires_in: 300 }), { status: 200, headers: { 'content-type': 'application/json' } });
                posts.push(JSON.parse(init.body));
                return new Response('{}', { status: 201, headers: { 'content-type': 'application/json' } });
            };
            const publisher = createBenchPublisher({ config: t.config, store, fetchImpl, log: quiet });
            const ev = t.network.addUser('bench-cancel-ev');
            const s5 = 'bmk_demo:5:published';
            // One run of two tasks, both started: the first ends, then the session is cancelled while the second runs.
            const run = ['t1', 't2'].map((taskId) => ({
                args: parseArgs(JSON.stringify({ kind: 'bench', prompt: `Task ${taskId}: return ok.`, agent: 'deepseek', model: 'deepseek/a' })),
                actorRef: { bench: { run_id: 'brn_cancel_published', task_count: 2, session: s5, model: 'deepseek/a', harness: 'deepseek', task_id: taskId, judges: [{ type: 'automatic_grader' }], expected: 'ok' } },
            }));
            const admitted = await queue.admit({ subject: ev.subject, project, session: s5, cells: run });
            assert.strictEqual(admitted.started.length, 2);
            const first = await t.ctx.tasks.applyJob(admitted.started[0], { id: admitted.started[0].job_id, state: 'succeeded', result: { ok: true, summary: 'ok', output: 'ok' } });
            await publisher.onTaskTerminal(first);
            assert.strictEqual(posts.length, 0, 'half a run is not published');
            const r = await t.get(`${path(s5)}/cancel`, { method: 'POST', bearer: t.network.userToken(ev) });
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.json().stopped, 1);
            // Run confirms the cancel (or answers late with a finish): the task's end reaches the publisher.
            const stopped = await db.one('SELECT * FROM run_tasks WHERE id = $1', [admitted.started[1].id]);
            for (const state of ['cancelled', 'succeeded']) {
                const after = await t.ctx.tasks.applyJob(stopped, { id: stopped.job_id, state, result: { output: 'ok' } });
                assert.strictEqual(after.state, 'cancelled');
                await publisher.onTaskTerminal(after);
            }
            await publisher.onTaskTerminal(first);
            assert.deepStrictEqual(posts, [], 'a cancelled matrix never reaches Bench as a verified result');
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
