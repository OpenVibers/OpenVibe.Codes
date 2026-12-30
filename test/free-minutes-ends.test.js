'use strict';

/**
 * Free coding minutes on shared nodes (plan new 269): how a job's hold ends, through the real signed run.job.* path
 * (POST /internal/events) and Run's job document (run.job-read-result@1).
 *
 * - A job Run says never started (timings.started_at null) used nothing, whatever its end state.
 * - A job's end settles its hold even when the task already ended otherwise (the owner's stop lost the race).
 * - A job Run placed on the person's own machine used nothing, also when its end comes as an event.
 * - A PR wake whose reply was lost keeps its hold, and the receipt recovered later settles it.
 * - A submit whose answer is unknown (a timeout, a 5xx) keeps its hold: Run may be running the job. Only a proven
 *   refusal gives it back.
 * - A race's check jobs (placed by Run) and an agent sign-in or agent-home set-up on a shared node hold before they are
 *   sent, are capped to the hold, are refused when the day is used, and are settled by their run.job.* end.
 * - A job is never charged more than its hold, however late its end comes.
 */
const assert = require('assert');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { boot, check, done } = require('./helpers/boot');
const { RunError } = require('../server/domain/run-client');
const { parseArgs } = require('../harness/job');

const SECRET = `fixture_${'freeends'.repeat(6)}`;
const SHARED = 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2SH';
const OWN = 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2W1';
const NODE = 'lnk_01J8Z3Q4R5S6T7V8W9X0Y1Z2SH';
const PROJECT = 'prj_01ARZ3NDEKTSV4RRFFQ69G5FAW';
const MIN = 60_000;
const DAILY = 30;
const REPO = 'https://github.com/Octocat/Hello-World';

(async () => {
    const calls = [];
    const jobs = new Map();
    let jobN = 0;
    let eventN = 0;
    /** What Run does with the next submit: accept it (null), or create the job and lose the reply, or refuse it. */
    let nextSubmit = null;
    const iso = (ms) => new Date(ms).toISOString();
    const run = {
        enabled: true,
        async submit(o) {
            calls.push(o);
            const mode = nextSubmit;
            nextSubmit = null;
            if (mode === 'refuse') throw new RunError(409, 'run.job.node_offline', 'the machine is away');
            jobN++;
            const id = `job_01J8Z3Q4R5S6T7V8W9X0Y1Z${String(jobN).padStart(3, '0')}`;
            jobs.set(id, {
                id, state: 'queued', idempotency_key: o.key, project_id: o.project, requester: { type: 'user', id: o.subject },
                placement: null, result: null, error: null,
                timings: { created_at: iso(Date.now()), placed_at: null, started_at: null, finished_at: null },
            });
            // Run took the job, but its answer never reached Codes (a timeout after 15 s, or a 5xx from the proxy).
            if (mode === 'lost') throw new RunError(503, 'run.unavailable', 'OpenVibe.Run did not answer: The operation was aborted due to timeout');
            return { ...jobs.get(id) };
        },
        async read(jobId) { return { ...jobs.get(jobId) }; },
        async cancel(jobId) {
            const j = jobs.get(jobId);
            // A job that already ended cannot be cancelled: Run says so, and the stop goes on locally.
            if (['succeeded', 'failed', 'cancelled', 'expired'].includes(j.state)) throw new RunError(409, 'run.job.terminal', 'the job has already ended');
            Object.assign(j, { state: 'cancelled', timings: { ...j.timings, finished_at: iso(Date.now()) } });
            return { ...j };
        },
        async streamUrl() { throw new Error('no stream in this test'); },
    };
    const t = await boot({ run, env: { CODES_EVENTS_SECRET: SECRET, CODES_FREE_MINUTES_DAILY: String(DAILY), CODES_SHARED_NODES: SHARED } });
    const db = t.ctx.store.db;
    const tasks = t.ctx.tasks;
    const holdsOf = (subject) => db.many('SELECT * FROM codes_free_minute_holds WHERE subject = $1 ORDER BY created_at ASC, id ASC', [subject]);
    const rowOf = (id) => db.one('SELECT * FROM run_tasks WHERE id = $1', [id]);
    const policyOf = async (user) => (await t.get('/api/v1/me/free-minutes', { as: user })).json();
    const onMachine = (subject, machine) => db.exec(
        `INSERT INTO codes_machine_fleet (subject, machine, name, agent, installed, signed_in, online, reported_at)
         VALUES ($1, $2, 'box', 'codex', true, true, true, now())`, [subject, machine]);
    const args = () => parseArgs(JSON.stringify({ repo: REPO, prompt: 'Fix the typo', permission: 'edit', agent: 'codex' }));
    /** Run's job changes, then its signed run.job.* delivery, as the events consumer receives it. */
    async function deliver(jobId, patch) {
        const j = jobs.get(jobId);
        Object.assign(j, patch, { timings: { ...j.timings, ...(patch.timings || {}) } });
        eventN++;
        const event = {
            event_id: `evt_01J8Z3Q4R5S6T7V8W9X0Y1Z${String(eventN).padStart(3, '0')}`, event_type: `run.job.${j.state}`, version: 1, source: 'run',
            subject: { type: 'job', id: jobId }, visibility: 'internal',
            payload: { job_id: jobId, project_id: j.project_id, requester: j.requester, state: j.state, placement: j.placement, timings: j.timings, error: null },
        };
        const body = JSON.stringify({ event, seq: eventN });
        const res = await t.get('/internal/events', { method: 'POST', body, headers: { 'content-type': 'application/json', ...signDeliveryHeaders(body, SECRET) } });
        assert.strictEqual(res.status, 200, res.text);
        return res.json();
    }
    const done_ = { ok: true, summary: 'done', files: [], log: [{ t: 'done', ok: true, text: 'done' }] };

    try {
        await check('never-started: a job stopped while it waited for its shared node used nothing', async () => {
            const ann = t.network.addUser('ann');
            await onMachine(ann.subject, SHARED);
            const task = await tasks.start({ subject: ann.subject, project: PROJECT, args: args() });
            assert.strictEqual(calls[calls.length - 1].node, SHARED);
            assert.strictEqual((await policyOf(ann)).left_minutes, 0, 'the whole day is held while it waits');
            const stopped = await tasks.stopTask(await rowOf(task.id));
            assert.strictEqual(stopped.row.state, 'cancelled');
            // Run: cancelled before placement, so no placement and no start.
            await deliver(task.job_id, { state: 'cancelled', placement: null, timings: { started_at: null } });
            const [h] = await holdsOf(ann.subject);
            assert.deepStrictEqual([h.state, Number(h.used_ms)], ['settled', 0], 'it never ran, so nothing is used');
            const p = await policyOf(ann);
            assert.deepStrictEqual([p.used_minutes, p.held_minutes, p.left_minutes], [0, 0, DAILY], JSON.stringify(p));
        });

        await check('stop-race: a job that ended before the owner\'s stop reached Run is settled at what it ran', async () => {
            const ben = t.network.addUser('ben');
            await onMachine(ben.subject, SHARED);
            const task = await tasks.start({ subject: ben.subject, project: PROJECT, args: args() });
            const t0 = Date.now() - 3 * MIN;
            await deliver(task.job_id, { state: 'running', placement: { node: SHARED, provider: null, region: null }, timings: { placed_at: iso(t0), started_at: iso(t0) } });
            // The job ends after two minutes; the owner's stop arrives a moment later, and Run refuses it (409, ended).
            jobs.get(task.job_id).state = 'succeeded';
            jobs.get(task.job_id).timings.finished_at = iso(t0 + 2 * MIN);
            jobs.get(task.job_id).result = done_;
            const stopped = await tasks.stopTask(await rowOf(task.id));
            assert.strictEqual(stopped.error, 'Run did not confirm the stop', 'a stop Run did not confirm does not end the task');
            await deliver(task.job_id, { state: 'succeeded' });
            const [h] = await holdsOf(ben.subject);
            assert.deepStrictEqual([h.state, Number(h.used_ms)], ['settled', 2 * MIN], 'two minutes ran on the shared node; the rest goes back');
            assert.strictEqual((await policyOf(ben)).left_minutes, DAILY - 2);
            assert.strictEqual((await rowOf(task.id)).state, 'succeeded', 'the work that finished is kept, not recorded as stopped');
        });

        await check('own-machine-by-event: a job Run placed on the person\'s own machine used nothing when its end comes as an event', async () => {
            const cat = t.network.addUser('cat');
            // The fleet could not say where codex runs, so Run places the job: it may land on a shared node, so it holds.
            const task = await tasks.start({ subject: cat.subject, project: PROJECT, args: args() });
            assert.strictEqual(calls[calls.length - 1].node, undefined, 'placed by Run');
            assert.strictEqual(Number((await holdsOf(cat.subject))[0].held_ms), DAILY * MIN);
            const t0 = Date.now() - 5 * MIN;
            await deliver(task.job_id, { state: 'succeeded', result: done_, placement: { node: OWN, provider: null, region: null }, timings: { placed_at: iso(t0), started_at: iso(t0), finished_at: iso(t0 + 3 * MIN) } });
            const [h] = await holdsOf(cat.subject);
            assert.deepStrictEqual([h.state, Number(h.used_ms)], ['settled', 0], 'her own machine is never counted');
            assert.strictEqual((await policyOf(cat)).left_minutes, DAILY);
        });

        await check('wake-recovered: a PR wake whose reply was lost keeps its hold, and the receipt recovered later settles it', async () => {
            const dee = t.network.addUser('dee');
            await onMachine(dee.subject, SHARED);
            const id = t.ctx.store.newId('tsk');
            nextSubmit = 'lost';
            const out = await tasks.start({
                subject: dee.subject, project: PROJECT, args: args(),
                prWake: { id, uncertain: true, admit: async () => true, accept: async () => null },
            });
            assert.strictEqual(out.wakeOutcome, 'unknown');
            const jobId = [...jobs.values()].find((j) => j.idempotency_key === id).id;
            let [h] = await holdsOf(dee.subject);
            assert.deepStrictEqual([h.state, h.job_id], ['held', null], 'Run may hold the job: its minutes stay held');
            // The binding recovers Run's receipt (pr-bindings recoverRunJob → accept → attachWakeJob).
            await t.ctx.store.tx(() => tasks.attachWakeJob(id, jobId));
            const t0 = Date.now() - 4 * MIN;
            await deliver(jobId, { state: 'succeeded', result: done_, placement: { node: SHARED, provider: null, region: null }, timings: { placed_at: iso(t0), started_at: iso(t0), finished_at: iso(t0 + MIN) } });
            [h] = await holdsOf(dee.subject);
            assert.deepStrictEqual([h.state, h.job_id, Number(h.used_ms)], ['settled', jobId, MIN], 'settled at the minute it ran');
            assert.strictEqual((await policyOf(dee)).left_minutes, DAILY - 1);
        });

        await check('submit-unknown: a start, a next turn and a conductor turn whose submit answer was lost keep their hold; a refusal gives it back', async () => {
            const eli = t.network.addUser('eli');
            await onMachine(eli.subject, SHARED);
            // A proven refusal: Run made no job, so nothing is held.
            nextSubmit = 'refuse';
            const refused = await tasks.start({ subject: eli.subject, project: PROJECT, args: args() });
            assert.strictEqual(refused.state, 'failed');
            assert.deepStrictEqual((await holdsOf(eli.subject)).map((h) => [h.state, Number(h.used_ms)]), [['settled', 0]]);

            // Run took the job but the answer was lost: Run runs it on the shared node, so its hold stays.
            nextSubmit = 'lost';
            const lost = await tasks.start({ subject: eli.subject, project: PROJECT, args: args() });
            assert.strictEqual(lost.state, 'failed');
            const job = [...jobs.values()].find((j) => j.idempotency_key === lost.id);
            assert.ok(job, 'Run has the job');
            let holds = await holdsOf(eli.subject);
            assert.deepStrictEqual([holds[1].state, Number(holds[1].held_ms)], ['held', DAILY * MIN], 'held, not released');
            await assert.rejects(tasks.start({ subject: eli.subject, project: PROJECT, args: args() }), (e) => e.status === 429,
                'a retry cannot run a second free job beside the first');

            // The owner's next turn on a task, with its submit answer lost.
            const fay = t.network.addUser('fay');
            await onMachine(fay.subject, SHARED);
            const first = await tasks.start({ subject: fay.subject, project: PROJECT, args: args() });
            const t0 = Date.now() - 3 * MIN;
            await deliver(first.job_id, { state: 'succeeded', result: done_, placement: { node: SHARED, provider: null, region: null }, timings: { placed_at: iso(t0), started_at: iso(t0), finished_at: iso(t0 + MIN) } });
            nextSubmit = 'lost';
            const next = await tasks.continueTask(await rowOf(first.id), { note: 'go on' });
            assert.ok(next.error, 'the next turn could not start');
            holds = await holdsOf(fay.subject);
            assert.deepStrictEqual(holds.map((h) => [h.state, h.state === 'held' ? Number(h.held_ms) : Number(h.used_ms)]), [['settled', MIN], ['held', (DAILY - 1) * MIN]]);

            // A conductor's turn, with its submit answer lost.
            const gil = t.network.addUser('gil');
            t.network.addNode(gil.subject, { principal: NODE, node_id: 'node_gil', name: 'shared-1', status: 'active', last_seen_at: new Date().toISOString() });
            t.bot.addMachine({ id: SHARED, node_id: NODE, name: 'shared-1', online: true });
            nextSubmit = 'lost';
            const sends = calls.length;
            await t.get('/api/v1/conductor', { as: gil, json: { folder: '/home/gil/work', machine: NODE, safety: 'ask' } });
            assert.strictEqual(calls.length, sends + 1, 'the turn was sent');
            assert.strictEqual(calls[calls.length - 1].node, SHARED);
            holds = await holdsOf(gil.subject);
            assert.deepStrictEqual(holds.map((h) => h.state), ['held'], 'the turn\'s minutes stay held');
        });

        await check('race-checks: a race\'s check jobs, placed by Run, hold before they are sent, run no longer than the hold, and their end settles it', async () => {
            const ivy = t.network.addUser('ivy');
            // Both sides run on her own machine: they hold nothing. The check jobs are placed by Run, so they may land
            // on a shared node and must hold.
            await db.exec(
                `INSERT INTO codes_machine_fleet (subject, machine, name, agent, installed, signed_in, online, reported_at)
                 VALUES ($1, $2, 'box', 'codex', true, true, true, now()), ($1, $2, 'box', 'opencode', true, true, true, now())`, [ivy.subject, OWN]);
            const race = await t.ctx.races.start({ subject: ivy.subject, project: PROJECT, agents: ['codex', 'opencode'], repo: REPO, prompt: 'Fix the typo' });
            assert.ok(race.sides.every((s) => s.task_id), JSON.stringify(race.sides));
            assert.strictEqual((await holdsOf(ivy.subject)).length, 0, 'the sides ran on her own machine');
            const sends = calls.length;
            for (const side of race.sides) {
                const row = await rowOf(side.task_id);
                const branch = `openvibe-codes/free-${side.slot}`;
                await tasks.applyEvent(row, { state: 'succeeded', job: { id: row.job_id, state: 'succeeded', placement: { node: OWN }, result: { ...done_, push: { pushed: true, branch } } } });
            }
            const checks = calls.slice(sends).filter((c) => c.args && c.args.kind === 'check');
            assert.strictEqual(checks.length, 1, 'the first check holds the whole day; the second is not sent');
            assert.strictEqual(checks[0].limits.wall_ms, DAILY * MIN, 'its wall clock is capped to the hold');
            let holds = await holdsOf(ivy.subject);
            assert.deepStrictEqual(holds.map((h) => [h.state, Number(h.held_ms), h.node]), [['held', DAILY * MIN, null]]);
            const rows = await db.many('SELECT * FROM codes_race_checks WHERE race_id = $1 ORDER BY slot', [race.id]);
            const sent = rows.find((c) => c.job_id);
            const skipped = rows.find((c) => !c.job_id);
            assert.strictEqual(holds[0].job_id, sent.job_id, 'the hold names the check job');
            assert.strictEqual(skipped.state, 'skipped');
            assert.match(String(skipped.error), /free minutes on shared nodes are used/, skipped.error);

            // The check ran two minutes on the shared node: that is used, the rest comes back.
            const t0 = Date.now() - 5 * MIN;
            await deliver(sent.job_id, { state: 'succeeded', result: { kind: 'check', conclusion: 'success', steps: [] }, placement: { node: SHARED, provider: null, region: null }, timings: { placed_at: iso(t0), started_at: iso(t0), finished_at: iso(t0 + 2 * MIN) } });
            holds = await holdsOf(ivy.subject);
            assert.deepStrictEqual(holds.map((h) => [h.state, Number(h.used_ms)]), [['settled', 2 * MIN]]);
            assert.strictEqual((await policyOf(ivy)).left_minutes, DAILY - 2);
        });

        await check('pinned-jobs: an agent sign-in and an agent-home set-up on a shared node hold, are capped, are refused with 429 when the day is used, and their ends settle', async () => {
            const hal = t.network.addUser('hal');
            t.bot.addMachine({ id: SHARED, node_id: NODE, name: 'shared-1', online: true });
            const me = (method, path, body) => t.get(`/api/v1/me${path}`, { as: hal, method, json: body });

            const signIn = await me('POST', '/agents/codex/sign-in', { machine: NODE });
            assert.strictEqual(signIn.status, 201, signIn.text);
            let sent = calls[calls.length - 1];
            assert.deepStrictEqual([sent.node, sent.limits.wall_ms], [SHARED, 10 * MIN], 'a sign-in holds its ten minutes');
            const saved = await me('PUT', '/home', { spec: { format: 'openvibe.home@1', agents: ['codex'], repos: [] } });
            assert.strictEqual(saved.status, 200, saved.text);
            const home = await me('POST', '/home/apply', { machine: NODE });
            assert.strictEqual(home.status, 201, home.text);
            sent = calls[calls.length - 1];
            assert.deepStrictEqual([sent.node, sent.limits.wall_ms], [SHARED, (DAILY - 10) * MIN], 'the set-up runs no longer than what is left');
            let holds = await holdsOf(hal.subject);
            assert.deepStrictEqual(holds.map((h) => [h.state, Number(h.held_ms), h.job_id]), [['held', 10 * MIN, signIn.json().job_id], ['held', (DAILY - 10) * MIN, home.json().job_id]]);

            // The day is held: another sign-in is a 429 with the reason, and nothing is sent.
            const sends = calls.length;
            const refused = await me('POST', '/agents/claude-code/sign-in', { machine: NODE });
            assert.strictEqual(refused.status, 429, refused.text);
            assert.strictEqual(refused.json().code, 'codes.free_minutes_used');
            assert.strictEqual(calls.length, sends, 'no job was sent');

            // Their ends settle by event: the sign-in ran a minute; the set-up's end came late, and is never charged
            // more than its hold.
            const t0 = Date.now() - 3 * 60 * MIN;
            await deliver(signIn.json().job_id, { state: 'succeeded', placement: { node: SHARED, provider: null, region: null }, timings: { placed_at: iso(t0), started_at: iso(t0), finished_at: iso(t0 + MIN) } });
            await deliver(home.json().job_id, { state: 'succeeded', placement: { node: SHARED, provider: null, region: null }, timings: { placed_at: iso(t0), started_at: iso(t0), finished_at: iso(t0 + 2 * 60 * MIN) } });
            holds = await holdsOf(hal.subject);
            assert.deepStrictEqual(holds.map((h) => [h.state, Number(h.used_ms)]), [['settled', MIN], ['settled', (DAILY - 10) * MIN]]);
            assert.strictEqual((await policyOf(hal)).left_minutes, 9);

            // Her own machine holds nothing and is never refused.
            t.bot.addMachine({ id: OWN, node_id: 'lnk_hal_own', name: 'own', online: true });
            const own = await me('POST', '/agents/opencode/sign-in', { machine: 'lnk_hal_own' });
            assert.strictEqual(own.status, 201, own.text);
            assert.deepStrictEqual([calls[calls.length - 1].node, calls[calls.length - 1].limits.wall_ms], [OWN, 10 * MIN]);
            assert.strictEqual((await holdsOf(hal.subject)).length, 2);
        });

        await check('settle-capped: an end later than the hold is charged the hold, never more', async () => {
            const jo = t.network.addUser('jo');
            const fm = t.ctx.freeMinutes;
            const hold = await fm.hold({ subject: jo.subject, key: 'fmk-capped', node: SHARED, wallMs: 5 * MIN });
            await fm.attach(hold.id, 'job_01J8Z3Q4R5S6T7V8W9X0Y1ZCAP');
            const t0 = Date.now() - 60 * MIN;
            const settled = await fm.settle({ jobId: 'job_01J8Z3Q4R5S6T7V8W9X0Y1ZCAP', state: 'succeeded', startedAt: iso(t0), finishedAt: iso(t0 + 40 * MIN), machine: SHARED, timed: true });
            assert.deepStrictEqual([settled.state, Number(settled.used_ms)], ['settled', 5 * MIN], 'five minutes held, five charged');
            assert.strictEqual((await policyOf(jo)).left_minutes, DAILY - 5);
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
