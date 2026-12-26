'use strict';

/**
 * Benchmark slots (plan 276) under the daily free minutes on shared nodes (plan new 269). The two limits meet in two
 * places: a benchmark task carried on while three run is refused for its slot after its free minutes were held, and
 * that hold goes back; and a waiting cell whose start is refused because today's minutes are used writes nothing and
 * keeps its place in the line, so it starts once minutes are free again. With plan 273, a refused Continue or message
 * leaves an archived conversation archived, and one let through reopens it.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { parseArgs } = require('../harness/job');

const SHARED = 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2SH';
const MIN = 60_000;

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
    const benchRows = (subject) => db.many("SELECT * FROM run_tasks WHERE subject = $1 AND actor_ref ? 'bench' ORDER BY created_at, id", [subject]);
    const openHolds = (subject) => db.many("SELECT * FROM codes_free_minute_holds WHERE subject = $1 AND state = 'held' ORDER BY created_at, id", [subject]);
    const openHoldCount = async (subject) => Number((await db.one("SELECT count(*)::int AS n FROM codes_free_minute_holds WHERE subject = $1 AND state = 'held'", [subject])).n);
    const end = (row) => t.ctx.tasks.applyJob(row, { id: row.job_id, state: 'succeeded', result: { ok: true, summary: 'ok', output: 'ok' } });
    try {
        await check('continue-refused-releases-hold: a benchmark Continue refused for its slot gives back the free minutes it held', async () => {
            assert.ok(t.ctx.freeMinutes.enforced, 'the daily free minutes are on in this test');
            const p = t.network.addUser('bench-free-continue');
            await queue.admit({ subject: p.subject, project, session: 'fc1', cells: [1, 2, 3, 4].map((n) => cell('fc1', n)) });
            assert.strictEqual((await activeRows(p.subject)).length, 3);
            assert.strictEqual((await openHolds(p.subject)).length, 3, 'each live benchmark task holds its free minutes');

            // One ends; the waiting cell takes its slot (and holds its own minutes).
            const [ended] = await activeRows(p.subject);
            await end(ended);
            // A benchmark task runs at bench://, which a follow-up job cannot take: put it in a repository, so only
            // the slot can refuse the Continue.
            await db.exec("UPDATE run_tasks SET repo = 'https://git.openvibe.codes/bench/fixture.git' WHERE id = $1", [ended.id]);
            await queue.drain(p.subject);
            assert.strictEqual((await activeRows(p.subject)).length, 3);
            const live = await openHolds(p.subject);
            assert.strictEqual(live.length, 3, 'the ended task settled its hold, the cell that took its slot holds one');

            const sends = jobs.length;
            const fresh = (await benchRows(p.subject)).find((r) => r.id === ended.id);
            const out = await t.ctx.tasks.continueTask(fresh, { note: 'once more' });
            assert.strictEqual(out.code, 'codes.bench_concurrency_limit', JSON.stringify(out));
            const pressed = await t.get(`/api/v1/tasks/${ended.id}/continue`, { method: 'POST', bearer: t.network.userToken(p), json: { note: 'again' } });
            assert.strictEqual(pressed.status, 429, pressed.text);
            assert.strictEqual(pressed.json().code, 'codes.bench_concurrency_limit');
            assert.strictEqual(jobs.length, sends, 'no job was sent');
            assert.deepStrictEqual((await openHolds(p.subject)).map((h) => h.id), live.map((h) => h.id), 'no hold is left open by a refused Continue');
            const released = await db.many("SELECT * FROM codes_free_minute_holds WHERE task_id = $1 AND job_id IS NULL", [ended.id]);
            assert.strictEqual(released.length, 2, 'both refused presses took a hold first');
            for (const h of released) assert.deepStrictEqual([h.state, Number(h.used_ms)], ['settled', 0], 'and gave it back unused');
            const policy = await t.ctx.freeMinutes.policy(p.subject);
            assert.strictEqual(policy.held_minutes, 90, 'three live tasks hold 30 minutes each, nothing more');
        });

        await check('cell-waits-for-minutes: a waiting cell refused because today\'s free minutes are used writes nothing and starts later', async () => {
            const p = t.network.addUser('bench-free-wait');
            // Today's 600 minutes are used already.
            const today = new Date(t.ctx.store.now()).toISOString().slice(0, 10);
            const usedId = t.ctx.store.newId('fmh');
            await db.exec(`INSERT INTO codes_free_minute_holds (id, subject, day, task_id, job_key, node, held_ms, used_ms, state, created_at, settled_at)
                VALUES ($1, $2, $3::date, NULL, $4, $5, $6, $6, 'settled', now(), now())`, [usedId, p.subject, today, `key_${usedId}`, SHARED, 600 * MIN]);
            const sends = jobs.length;
            const admitted = await queue.admit({ subject: p.subject, project, session: 'fw1', cells: [cell('fw1', 1), cell('fw1', 2)] });
            assert.deepStrictEqual(admitted.started, [], 'nothing starts');
            assert.strictEqual(admitted.counts.waiting, 2, 'both cells wait');
            assert.strictEqual(admitted.counts.total, 2);
            assert.strictEqual((await benchRows(p.subject)).length, 0, 'no task row');
            assert.strictEqual(jobs.length, sends, 'no job was sent');
            const claimed = await db.many('SELECT id FROM codes_bench_waiting WHERE subject = $1 AND claim IS NOT NULL', [p.subject]);
            assert.deepStrictEqual(claimed, [], 'the refused cell let go of its claim: it holds no slot');
            assert.strictEqual(await queue.active(p.subject), 0);

            // The minutes come back (a new day, here the used row goes): the next drain starts both, oldest first.
            await db.exec('DELETE FROM codes_free_minute_holds WHERE id = $1', [usedId]);
            const started = await queue.drain(p.subject);
            assert.strictEqual(started.length, 2);
            assert.deepStrictEqual(started.map((r) => (typeof r.actor_ref === 'string' ? JSON.parse(r.actor_ref) : r.actor_ref).bench.task_id), ['t1', 't2']);
            assert.strictEqual(await queue.waiting(p.subject), 0);
            assert.strictEqual((await openHolds(p.subject)).length, 2);
        });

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

            const before = { holds: await openHoldCount(p.subject), policy: await t.ctx.freeMinutes.policy(p.subject), jobs: jobs.length };
            assert.ok(before.policy.enforced, 'the free-minutes limit is on in this test');
            const pressed = await t.get(`/api/v1/tasks/${ended.id}/continue`, { method: 'POST', bearer: t.network.userToken(p), json: { note: 'once more' } });
            assert.strictEqual(pressed.status, 429, pressed.text);
            assert.strictEqual(pressed.json().code, 'codes.bench_concurrency_limit');
            assert.strictEqual(jobs.length, before.jobs, 'no job was sent');
            assert.strictEqual(await openHoldCount(p.subject), before.holds, 'no hold is left open by the refused Continue');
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
