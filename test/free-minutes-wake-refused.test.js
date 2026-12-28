'use strict';
/**
 * Free coding minutes (plan new 269) meet a PR fix whose first submit answer was lost (#870). When Run says a definite
 * no to the retry, the fix is settled as one that could not start, but the first send may still have made a job that
 * runs on a shared node. So the fix's hold is not given back on that no: the late job's events name it (by its Run
 * key), record when it started and settle it at what it ran. A plain refusal, with no lost answer before it, gives the
 * hold back as before. A fix on a day whose free minutes are used is refused the same way: nothing is sent and its claim
 * is released, never left unknown and retried. Real signed event ingress and migrated Codes stores; Run is a fixture that keeps its jobs by key.
 */
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { parseArgs } = require('../harness/job');
const { RunError } = require('../server/domain/run-client');
const { boot, check, done } = require('./helpers/boot');

const SECRET = `local_fixture_${'free-wake-refused-'.repeat(3)}`;
const REPO = 'https://github.com/OpenVibers/OpenVibe.Codes';
const SLUG = 'openvibers/openvibe.codes';
const PROJECT = 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1';
const SHARED = 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2SH';
const ACTOR = { type: 'service', id: 'fixture' };
const MIN = 60_000;
const DAILY = 600;
let time = Date.now();
const at = () => new Date(time = Math.max(time + 1, Date.now())).toISOString();
const iso = (ms) => new Date(ms).toISOString();
const ev = (event_type, source, subject, payload) => ({
    event_id: ids.newId('event'), event_type, version: 1, source, actor: ACTOR, timestamp: at(), subject, payload,
});
const red = (n) => ev('github.check.completed', 'github', { type: 'pr', id: `${SLUG}#${n}` },
    { repo: SLUG, pr_number: n, conclusion: 'failure', check_name: 'build' });
const runEvent = (j, state, timings) => ev(`run.job.${state === 'running' ? 'started' : state}`, 'run',
    { type: 'job', id: j.id }, { job_id: j.id, requester: j.requester, project_id: j.project_id, state,
        placement: { node: SHARED, provider: null, region: null }, timings });

(async () => {
    const sent = [];
    const cancelled = [];
    const byKey = new Map();
    const byId = new Map();
    let next = null;
    const mint = (o) => {
        if (byKey.has(o.key)) return byKey.get(o.key);
        const job = { id: `job_${ids.ulid()}`, state: 'queued', idempotency_key: o.key,
            requester: { type: 'user', id: o.subject }, project_id: o.project };
        byKey.set(o.key, job); byId.set(job.id, job);
        return job;
    };
    const run = {
        enabled: true,
        async submit(o) {
            if (!o.args.push?.update) return mint(o);
            sent.push(o);
            const step = next;
            next = null;
            return step ? step(o) : mint(o);
        },
        async read(id) {
            if (!byId.has(id)) throw new RunError(404, 'run.job_not_found');
            return byId.get(id);
        },
        async cancel(id) {
            cancelled.push(id);
            return Object.assign(byId.get(id), { state: 'cancelled' });
        },
    };
    const notify = { async push() { return { sent: true }; } };
    // GitHub as Codes reads it before any launch (main's AW-07 rule): the PR is open on the fix's branch.
    const github = { async pullRequestNow(repo, n) { return { state: 'open', head_ref: `fixture-${n}`, head_same_repo: true }; } };
    const t = await boot({ run, notify, github, env: {
        CODES_EVENTS_SECRET: SECRET, CODES_PR_FOLLOW_ENABLED: '1',
        CODES_FREE_MINUTES_DAILY: String(DAILY), CODES_SHARED_NODES: SHARED,
    } });
    const db = t.ctx.store.db;
    const ada = t.network.addUser('ada');
    const binding = async (n) => (await t.ctx.prBindings.forPr(SLUG, n))[0];
    const task = (id) => db.one('SELECT * FROM run_tasks WHERE id = $1', [id]);
    const holdOf = (key) => db.one('SELECT * FROM codes_free_minute_holds WHERE job_key = $1', [key]);
    const deliver = async (event) => {
        const body = JSON.stringify({ event, seq: 1 });
        return t.get('/internal/events', { method: 'POST', body, headers: {
            'content-type': 'application/json', ...signDeliveryHeaders(body, SECRET),
        } });
    };
    const outcome = async (event, value) => {
        const r = await deliver(event);
        assert.equal(r.status, 200, r.text);
        assert.equal(r.json().outcome, value, r.text);
    };
    const seed = async (n) => {
        const args = parseArgs(JSON.stringify({ repo: REPO, prompt: 'Fix a fixture typo', agent: 'claude-code', permission: 'edit',
            push: { pull_request: true } }));
        const initial = await t.ctx.tasks.start({ subject: ada.subject, project: PROJECT, args });
        const job = { state: 'succeeded', result: { ok: true, summary: 'done', push: { pushed: true, branch: `fixture-${n}`, pull_request: `${REPO}/pull/${n}` } },
            timings: { started_at: at(), finished_at: at() } };
        return t.ctx.tasks.applyEvent(initial, { state: 'succeeded', job, timings: job.timings });
    };

    try {
        assert.equal(t.ctx.freeMinutes.enforced, true);

        await check('a definite refusal of a lost fix\'s retry keeps its hold, and the late first job settles it at what it ran', async () => {
            const n = 4201;
            await seed(n);
            const i = sent.length;
            next = (o) => { mint(o); throw new RunError(503, 'run.unavailable', 'OpenVibe.Run did not answer: aborted'); };
            assert.equal((await deliver(red(n))).status, 503);
            const key = sent[i].key;
            const job = byKey.get(key);
            assert.equal((await binding(n)).wake_claim.uncertain, true);
            const held = Number((await holdOf(key)).held_ms);
            assert.ok(held >= MIN, 'the fix holds minutes before it is sent');

            next = (o) => {
                assert.equal(o.key, key, 'the retry uses the same Run key');
                throw new RunError(422, 'run.limits.exceeded', 'the fixture limits changed');
            };
            await outcome(red(n), 'ignored:fix_refused');
            assert.equal((await task(key)).state, 'failed', 'main\'s rule: the fix is settled as one that could not start');
            let h = await holdOf(key);
            assert.deepEqual([h.state, Number(h.held_ms), h.job_id], ['held', held, null],
                'Run\'s no to the retry does not prove the first send made no job: the hold stays');

            const t0 = Date.now() - 5 * MIN;
            await outcome(runEvent(job, 'running', { placed_at: iso(t0), started_at: iso(t0), finished_at: null }), 'ignored:not_a_codes_task');
            assert.deepEqual(cancelled, [job.id], 'the job nobody tracks any more is stopped');
            h = await holdOf(key);
            assert.deepEqual([h.state, h.job_id, new Date(h.started_at).toISOString()], ['held', job.id, iso(t0)],
                'the hold now names the late job and knows when it started');

            await outcome(runEvent(job, 'cancelled', { placed_at: iso(t0), started_at: iso(t0), finished_at: iso(t0 + 2 * MIN) }), 'ignored:not_a_codes_task');
            h = await holdOf(key);
            assert.deepEqual([h.state, Number(h.used_ms)], ['settled', 2 * MIN], 'two minutes ran on the shared node; the rest goes back');
            assert.equal((await task(key)).job_id, null, 'the job is still not adopted');
        });

        await check('a definite refusal whose late first job already ended settles the hold from that job\'s end event', async () => {
            const n = 4202;
            await seed(n);
            const i = sent.length;
            next = (o) => { mint(o); throw new RunError(503, 'run.unavailable', 'OpenVibe.Run did not answer: aborted'); };
            assert.equal((await deliver(red(n))).status, 503);
            const key = sent[i].key;
            const job = byKey.get(key);
            next = () => { throw new RunError(403, 'project.not_delegated', 'the person is no longer an admin of this project'); };
            await outcome(red(n), 'ignored:fix_refused');
            const before = cancelled.length;
            job.state = 'succeeded';
            const t0 = Date.now() - 9 * MIN;
            await outcome(runEvent(job, 'succeeded', { placed_at: iso(t0), started_at: iso(t0), finished_at: iso(t0 + 3 * MIN) }), 'ignored:not_a_codes_task');
            assert.equal(cancelled.length, before, 'an ended job is not cancelled');
            const h = await holdOf(key);
            assert.deepEqual([h.state, h.job_id, Number(h.used_ms)], ['settled', job.id, 3 * MIN]);
        });

        await check('a plain refusal of a fix, with no lost answer before it, gives the whole hold back', async () => {
            const n = 4203;
            await seed(n);
            const i = sent.length;
            next = () => { throw new RunError(403, 'project.not_delegated', 'the person is no longer an admin of this project'); };
            await outcome(red(n), 'ignored:fix_refused');
            const h = await holdOf(sent[i].key);
            assert.deepEqual([h.state, Number(h.used_ms)], ['settled', 0], 'Run never had the job: nothing was used');
        });

        await check('a fix on a day whose free minutes are used is refused and its claim released, not left unknown and retried', async () => {
            const n = 4204;
            const bo = t.network.addUser('bo');
            const args = parseArgs(JSON.stringify({ repo: REPO, prompt: 'Fix a fixture typo', agent: 'claude-code', permission: 'edit', push: { pull_request: true } }));
            const initial = await t.ctx.tasks.start({ subject: bo.subject, project: PROJECT, args });
            const job = { state: 'succeeded', result: { ok: true, summary: 'done', push: { pushed: true, branch: `fixture-${n}`, pull_request: `${REPO}/pull/${n}` } },
                timings: { started_at: at(), finished_at: at() } };
            await t.ctx.tasks.applyEvent(initial, { state: 'succeeded', job, timings: job.timings });
            // Other jobs of hers hold the rest of today's minutes on the shared node.
            for (let k = 0; (await t.ctx.freeMinutes.policy(bo.subject)).left_minutes > 0; k++) {
                await t.ctx.freeMinutes.hold({ subject: bo.subject, key: `fmk-bo-${k}`, node: SHARED, wallMs: 90 * MIN });
            }
            const holds = () => db.many('SELECT id, state FROM codes_free_minute_holds WHERE subject = $1 ORDER BY id', [bo.subject]);
            const before = await holds();
            const i = sent.length;
            const failing = red(n);
            const r = await deliver(failing);
            assert.equal(r.status, 200, `a used-up day is a refusal, not a "Run did not confirm" retry: ${r.status} ${r.text}`);
            assert.equal(r.json().outcome, 'ignored:fix_refused', r.text);
            assert.equal(sent.length, i, 'nothing was sent to Run');
            const b = await binding(n);
            assert.equal(b.wake_claim, null, 'the claim is released, so her own next comment is not blocked behind it');
            assert.equal(Number(b.fix_count), 0, 'no automatic fix is spent');
            const fix = await db.maybe('SELECT * FROM run_tasks WHERE subject = $1 AND id <> $2', [bo.subject, initial.id]);
            assert.ok(fix && fix.state === 'failed' && /free minutes/.test(fix.outcome_note || fix.error || ''), `the fix says why it did not start: ${fix && (fix.outcome_note || fix.error)}`);
            assert.deepEqual(await holds(), before, 'the refused fix takes no hold and changes none');
            // Events delivers the same check again: still nothing is sent, held or spent.
            assert.equal((await deliver(failing)).status, 200);
            assert.equal(sent.length, i, 'the repeat sends nothing');
            assert.deepEqual(await holds(), before);
            assert.equal(Number((await binding(n)).fix_count), 0);
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { process.stderr.write((e.stack || String(e)) + '\n'); process.exit(1); });
