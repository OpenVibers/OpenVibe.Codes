'use strict';

// Plan 276 meets plan new 269: a benchmark task carried on while three of the person's benchmark tasks run is refused
// (429 codes.bench_concurrency_limit), and the free minutes held for that turn before the slot check go back at once,
// so a refused Continue never spends any of the person's daily free minutes on shared nodes.
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { parseArgs } = require('../harness/job');

const SHARED = 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2SH';

(async () => {
    const jobs = [];
    const t = await boot({
        run: {
            enabled: true,
            async submit(j) {
                jobs.push(j);
                return { id: `job_01J8Z3Q4R5S6T7V8W9X0Y1Z${String(jobs.length).padStart(3, '0')}`, state: 'queued' };
            },
            async read(jobId) { return { id: jobId, state: 'queued' }; },
            // Run answers a cancel with the job (run.job-read-result@1); a queued job, sent to no node, is cancelled at once.
            async cancel(id) { return { id, state: 'cancelled' }; },
        },
        benchAttemptEnded: async () => {},
        env: { CODES_FREE_MINUTES_DAILY: '600', CODES_SHARED_NODES: SHARED },
    });
    const queue = t.ctx.benchQueue;
    const db = t.ctx.store.db;
    const project = 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1';
    const cell = (session, n) => ({
        args: parseArgs(JSON.stringify({ kind: 'bench', prompt: `Task ${n}: return one short answer.`, agent: 'deepseek', model: 'deepseek/a' })),
        actorRef: { bench: { run_id: `brn_${session}`, task_count: 4, session, model: 'deepseek/a', harness: 'deepseek', task_id: `t${n}` } },
    });
    const activeRows = (subject) => db.many("SELECT * FROM run_tasks WHERE subject = $1 AND actor_ref ? 'bench' AND state IN ('queued','placed','running') ORDER BY created_at, id", [subject]);
    const openHolds = async (subject) => Number((await db.one("SELECT count(*)::int AS n FROM codes_free_minute_holds WHERE subject = $1 AND state = 'held'", [subject])).n);
    try {
        await check('a Continue refused at the benchmark slot limit gives back the free minutes it held', async () => {
            const p = t.network.addUser('bench-free-minutes');
            await queue.admit({ subject: p.subject, project, session: 'f1', cells: [1, 2, 3, 4].map((n) => cell('f1', n)) });
            assert.strictEqual((await activeRows(p.subject)).length, 3);
            // One ends and the waiting cell takes its slot: three are live again, and the ended one carried on would be
            // a fourth. It is put in a repository so a Continue let through would really start a job.
            const [ended] = await activeRows(p.subject);
            await t.ctx.tasks.applyJob(ended, { id: ended.job_id, state: 'succeeded', result: { ok: true, summary: 'ok', output: 'ok' } });
            await db.exec("UPDATE run_tasks SET repo = 'https://git.openvibe.codes/bench/fixture.git' WHERE id = $1", [ended.id]);
            await queue.drain(p.subject);
            assert.strictEqual((await activeRows(p.subject)).length, 3);

            const before = { holds: await openHolds(p.subject), policy: await t.ctx.freeMinutes.policy(p.subject), jobs: jobs.length };
            assert.ok(before.policy.enforced, 'the free-minutes limit is on in this test');
            const pressed = await t.get(`/api/v1/tasks/${ended.id}/continue`, { method: 'POST', bearer: t.network.userToken(p), json: { note: 'once more' } });
            assert.strictEqual(pressed.status, 429, pressed.text);
            assert.strictEqual(pressed.json().code, 'codes.bench_concurrency_limit');
            assert.strictEqual(jobs.length, before.jobs, 'no job was sent');
            assert.strictEqual(await openHolds(p.subject), before.holds, 'no hold is left open by the refused Continue');
            const after = await t.ctx.freeMinutes.policy(p.subject);
            assert.strictEqual(after.left_minutes, before.policy.left_minutes, 'the free minutes left today are unchanged');
            assert.strictEqual((await activeRows(p.subject)).length, 3, 'no fourth benchmark task is live');
        });

        await check('a refused benchmark Continue or message leaves an archived conversation archived; one let through reopens it', async () => {
            // Plan 273 meets plan 276: only a write that was taken brings an archived conversation back to the list.
            const p = t.network.addUser('bench-archived');
            await queue.admit({ subject: p.subject, project, session: 'a1', cells: [1, 2, 3, 4].map((n) => cell('a1', n)) });
            const [ended] = await activeRows(p.subject);
            await t.ctx.tasks.applyJob(ended, { id: ended.job_id, state: 'succeeded', result: { ok: true, summary: 'ok', output: 'ok' } });
            await db.exec("UPDATE run_tasks SET repo = 'https://git.openvibe.codes/bench/fixture.git' WHERE id = $1", [ended.id]);
            await queue.drain(p.subject);
            assert.strictEqual((await activeRows(p.subject)).length, 3);
            await db.exec('UPDATE run_tasks SET archived_at = now() - interval \'1 minute\' WHERE id = $1', [ended.id]);
            const archived = async () => (await db.one('SELECT archived_at FROM run_tasks WHERE id = $1', [ended.id])).archived_at;

            const pressed = await t.get(`/api/v1/tasks/${ended.id}/continue`, { method: 'POST', bearer: t.network.userToken(p), json: { note: 'once more' } });
            assert.strictEqual(pressed.status, 429, pressed.text);
            assert.strictEqual(pressed.json().code, 'codes.bench_concurrency_limit');
            const said = await t.get(`/api/v1/tasks/${ended.id}/message`, { method: 'POST', bearer: t.network.userToken(p), json: { text: 'once more' } });
            assert.strictEqual(said.status, 429, said.text);
            assert.strictEqual(said.json().code, 'codes.bench_concurrency_limit');
            assert.ok(await archived(), 'a refused write leaves it archived');

            // A slot frees (no cell waits any more): the same Continue is taken, and the conversation comes back.
            const [other] = await activeRows(p.subject);
            await t.ctx.tasks.applyJob(other, { id: other.job_id, state: 'succeeded', result: { ok: true, summary: 'ok', output: 'ok' } });
            await queue.drain(p.subject);
            const taken = await t.get(`/api/v1/tasks/${ended.id}/continue`, { method: 'POST', bearer: t.network.userToken(p), json: { note: 'once more' } });
            assert.ok(taken.status < 300, `${taken.status} ${taken.text}`);
            assert.strictEqual(await archived(), null, 'a write that was taken reopens it');
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
