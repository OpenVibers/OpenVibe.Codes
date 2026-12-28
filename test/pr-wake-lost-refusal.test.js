'use strict';
/**
 * A PR fix whose first submit answer was lost is retried with the same Run key. When Run says a definite no to that
 * retry (a 4xx it sent back, not a conflict, a timeout, an expired token or a rate limit), the fix is settled as one
 * that could not start: the task stops showing "queued", the person is told once, and a person's next comment on the
 * pull request wakes it again. Run checks a request before it looks up the key, so the first send may still have
 * made a job: when that job's event arrives it is cancelled, never left running uncounted behind "could not start".
 * Real signed event ingress and migrated Codes stores; Run is a fixture that keeps its jobs by key.
 */
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { parseArgs } = require('../harness/job');
const { RunError } = require('../server/domain/run-client');
const { boot, check, done } = require('./helpers/boot');

const SECRET = `local_fixture_${'lost-refusal-wake-'.repeat(3)}`;
const REPO = 'https://github.com/OpenVibers/OpenVibe.Codes';
const SLUG = 'openvibers/openvibe.codes';
const PROJECT = 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1';
const ACTOR = { type: 'service', id: 'fixture' };
let time = Date.now();
const at = () => new Date(time = Math.max(time + 1, Date.now())).toISOString();
const ev = (event_type, source, subject, payload) => ({
    event_id: ids.newId('event'), event_type, version: 1, source, actor: ACTOR, timestamp: at(), subject, payload,
});
const gh = (n, type, payload) => ev(type, 'github', { type: 'pr', id: `${SLUG}#${n}` }, { repo: SLUG, pr_number: n, ...payload });
const red = (n) => gh(n, 'github.check.completed', { conclusion: 'failure', check_name: 'build' });
// A writer's comment, named by GitHub account id (AW-07: only an account GitHub verifies as a writer steers).
const comment = (n, body) => gh(n, 'github.pr.commented', { author_type: 'User', author: 'fixture', author_id: 4242, body });
const runEvent = (j, state = j.state) => ev(`run.job.${state === 'running' ? 'started' : state}`, 'run',
    { type: 'job', id: j.id }, { job_id: j.id, requester: j.requester, project_id: j.project_id, state });

(async () => {
    const sent = [];
    const cancelled = [];
    const pushes = [];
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
    const notify = { async push(n) { pushes.push(n); return { sent: true }; } };
    // GitHub as Codes reads it before a comment steers and before any launch (AW-07): a writer, an open PR.
    const github = { async writeAccess(repo, { id }) { return id === 4242; },
        async pullRequestNow(repo, n) { return { state: 'open', head_ref: `fixture-${n}`, head_same_repo: true }; } };
    const t = await boot({ run, notify, github, env: { CODES_EVENTS_SECRET: SECRET, CODES_PR_FOLLOW_ENABLED: '1' } });
    const db = t.ctx.store.db;
    const ada = t.network.addUser('ada');
    const binding = async (n) => (await t.ctx.prBindings.forPr(SLUG, n))[0];
    const task = (id) => db.one('SELECT * FROM run_tasks WHERE id = $1', [id]);
    const needsFor = (id) => pushes.filter((p) => p.title === 'Your task needs you' && p.url.endsWith(`/tasks/${encodeURIComponent(id)}`));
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
            timings: { finished_at: at() } };
        return t.ctx.tasks.applyEvent(initial, { state: 'succeeded', job, timings: job.timings });
    };
    // The first send's answer is lost; makeJob says whether Run had stored the job before the line dropped.
    const loseFirstAnswer = async (n, makeJob) => {
        await seed(n);
        const i = sent.length;
        next = (o) => { if (makeJob) mint(o); throw new RunError(503, 'run.unavailable', 'OpenVibe.Run did not answer: aborted'); };
        const r = await deliver(red(n));
        assert.equal(r.status, 503, r.text);
        const key = sent[i].key;
        assert.equal((await task(key)).state, 'queued');
        assert.equal((await binding(n)).wake_claim.uncertain, true);
        return { i, key };
    };

    try {
        await check('a definite refusal of the retry settles the lost fix, tells the person once, and a comment wakes it again', async () => {
            const n = 4101;
            const { i, key } = await loseFirstAnswer(n, false);
            next = (o) => {
                assert.equal(o.key, key, 'the retry uses the same Run key');
                throw new RunError(403, 'project.not_delegated', 'the person is no longer an admin of this project');
            };
            await outcome(red(n), 'ignored:fix_refused');
            assert.equal(sent.length, i + 2);
            const row = await task(key);
            assert.equal(row.state, 'failed', 'the fix no longer shows "queued"');
            assert.match(row.outcome_note, /could not start: project\.not_delegated/);
            assert.equal((await binding(n)).wake_claim, null, 'the claim is released');
            assert.equal((await binding(n)).fix_count, 0, 'a refused fix spends no slot');
            assert.equal(needsFor(key).length, 1, 'the person hears once that the fix could not start');

            await outcome(comment(n, 'Please rename the helper too.'), 'woke');
            assert.equal(sent.length, i + 3);
            assert.notEqual(sent[i + 2].key, key, 'a new fix, not the refused one');
            assert.match(sent[i + 2].args.prompt, /Please rename the helper too/);
            assert.equal((await task(sent[i + 2].key)).job_id, byKey.get(sent[i + 2].key).id);
        });

        for (const [status, code] of [[401, 'token.invalid'], [429, 'run.rate_limited'], [409, 'run.idempotency.in_progress']]) {
            await check(`a ${status} ${code} on the retry is not a definite no: the fix stays unsettled`, async () => {
                const n = 4110 + status;
                const { key } = await loseFirstAnswer(n, false);
                next = () => { throw new RunError(status, code, 'fixture'); };
                const r = await deliver(red(n));
                assert.equal(r.status, 503, r.text);
                assert.equal((await task(key)).state, 'queued');
                assert.equal((await binding(n)).wake_claim.uncertain, true);
                assert.equal(needsFor(key).length, 0);
            });
        }

        await check('a job Run stored before it refused the retry is cancelled when its event arrives, never adopted', async () => {
            const n = 4102;
            const { key } = await loseFirstAnswer(n, true);
            const job = byKey.get(key);
            next = () => { throw new RunError(422, 'run.limits.exceeded', 'the fixture limits changed'); };
            await outcome(red(n), 'ignored:fix_refused');
            assert.equal((await task(key)).state, 'failed');

            await outcome(runEvent(job), 'ignored:not_a_codes_task');
            assert.deepEqual(cancelled, [job.id], 'the job nobody tracks any more is stopped');
            const row = await task(key);
            assert.equal(row.state, 'failed');
            assert.equal(row.job_id, null);
            assert.equal((await binding(n)).fix_count, 0);
            await outcome(runEvent(job, 'cancelled'), 'ignored:not_a_codes_task');
            assert.equal(cancelled.length, 1, 'an ended job is not cancelled again');
        });

        await check('a job Run stored is cancelled too when the pull request closed while Run refused the retry', async () => {
            const n = 4104;
            const { key } = await loseFirstAnswer(n, true);
            const job = byKey.get(key);
            const before = cancelled.length;
            next = async () => {
                await outcome(gh(n, 'github.pr.updated', { action: 'closed', merged: false }), 'ended:closed');
                throw new RunError(422, 'run.limits.exceeded', 'the fixture limits changed');
            };
            const r = await deliver(red(n));
            assert.equal(r.status, 200, r.text);
            const settled = await task(key);
            assert.equal(settled.state, 'cancelled', 'the wake ended with its binding');
            assert.equal(needsFor(key).length, 0, 'nobody is told a fix for a closed pull request could not start');

            await outcome(runEvent(job), 'ignored:not_a_codes_task');
            assert.deepEqual(cancelled.slice(before), [job.id], 'the job that would push to the closed pull request is stopped');
            assert.equal((await task(key)).job_id, null);
        });

        await check('a refusal that settles the wake while its job event is being matched cancels that job, never attaches it', async () => {
            const n = 4105;
            const { key } = await loseFirstAnswer(n, true);
            const job = byKey.get(key);
            const before = cancelled.length;
            const maybe = db.maybe;
            let raced = false;
            db.maybe = async function (sql, params) {
                const out = await maybe.call(this, sql, params);
                if (!raced && out && /wake_claim->>'phase' <> 'reserved'/.test(sql)) {
                    raced = true;
                    // Between matching the claim and accepting the job, the retry is refused and settles the wake.
                    next = () => { throw new RunError(422, 'run.limits.exceeded', 'the fixture limits changed'); };
                    await outcome(red(n), 'ignored:fix_refused');
                }
                return out;
            };
            try { await outcome(runEvent(job), 'ignored:not_a_codes_task'); }
            finally { db.maybe = maybe; }
            assert.equal(raced, true);
            const row = await task(key);
            assert.equal(row.job_id, null, 'the job is not attached to the fix that could not start');
            assert.equal(row.state, 'failed');
            assert.deepEqual(cancelled.slice(before), [job.id], 'the job is stopped');
            assert.equal((await binding(n)).fix_count, 0);
        });

        await check('a job event that wins before the retry is still adopted and counted, as before', async () => {
            const n = 4103;
            const { key } = await loseFirstAnswer(n, true);
            const before = cancelled.length;
            await outcome(runEvent(byKey.get(key)), 'queued');
            assert.equal((await task(key)).job_id, byKey.get(key).id);
            assert.equal((await binding(n)).fix_count, 1);
            assert.equal(cancelled.length, before, 'a job that was never refused is not cancelled');
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { process.stderr.write((e.stack || String(e)) + '\n'); process.exit(1); });
