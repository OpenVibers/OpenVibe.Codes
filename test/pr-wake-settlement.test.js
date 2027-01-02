'use strict';

// Real signed event ingress and migrated Codes stores; Run, machine auth, and GitHub are inert.
const assert = require('node:assert/strict');
const { AsyncLocalStorage } = require('node:async_hooks');
const { ids } = require('openvibe-contracts');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { parseArgs } = require('../harness/job');
const { createRunClient, RunError } = require('../server/domain/run-client');
const { boot, check, done } = require('./helpers/boot');

const SECRET = `local_fixture_${'wake-settlement-'.repeat(3)}`;
const REPO = 'https://github.com/OpenVibers/OpenVibe.Codes';
const SLUG = 'openvibers/openvibe.codes';
const PROJECT = 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1';
const ACTOR = { type: 'service', id: 'fixture' };
let time = Date.now();
const at = () => new Date(time = Math.max(time + 1, Date.now())).toISOString();
const ev = (event_type, source, subject, payload, timestamp = at()) => ({
    event_id: ids.newId('event'), event_type, version: 1, source, actor: ACTOR, timestamp, subject, payload,
});
const gh = (n, type, payload, timestamp) => ev(type, 'github', { type: 'pr', id: `${SLUG}#${n}` }, { repo: SLUG, pr_number: n, ...payload }, timestamp);
const red = (n, name = 'build') => gh(n, 'github.check.completed', { conclusion: 'failure', check_name: name });
// A writer's comment, named by GitHub account id (AW-07: only an account GitHub verifies as a writer steers).
const comment = (n, body) => gh(n, 'github.pr.commented', { author_type: 'User', author: 'fixture', author_id: 4242, body });
const ending = (n, how) => how === 'stop' ? comment(n, 'stop') : gh(n, 'github.pr.updated', { action: 'closed', merged: how === 'merge' });
const finish = () => ({ state: 'succeeded', result: { ok: true, summary: 'the real fixture result' }, timings: { finished_at: at() } });
const runEvent = (j, state = j.state) => ev(`run.job.${state === 'running' ? 'started' : state}`, 'run',
    { type: 'job', id: j.id }, { job_id: j.id, requester: j.requester, project_id: j.project_id, state });
function gate() {
    let enter;
    let open;
    const entered = new Promise((r) => { enter = r; });
    const released = new Promise((r) => { open = r; });
    return { entered, wait: () => { enter(); return released; }, open };
}
const deadline = (promise) => {
    let timer;
    return Promise.race([promise, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('fixture did not reach the expected ordering')), 5000);
    })]).finally(() => clearTimeout(timer));
};

(async () => {
    const sent = [];
    const byKey = new Map();
    const byId = new Map();
    let next = null;
    const cancels = [];
    let cancelFault = null;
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
        // A binding that ends stops the follow-up Run accepted (AW-07): Run confirms the cancel, unless a fault is set.
        async cancel(id) {
            cancels.push(id);
            const fault = cancelFault;
            cancelFault = null;
            if (fault) throw new RunError(fault, 'run.unavailable');
            return { id, state: 'cancelled' };
        },
    };
    // GitHub as Codes reads it before a comment steers and before any launch (AW-07): a writer, an open PR.
    const github = { async writeAccess(repo, { id }) { return id === 4242; },
        async pullRequestNow(repo, n) { return { state: 'open', head_ref: `fixture-${n}`, head_same_repo: true }; } };
    const t = await boot({ run, github, env: { CODES_EVENTS_SECRET: SECRET, CODES_PR_FOLLOW_ENABLED: '1' } });
    const db = t.ctx.store.db;
    const ada = t.network.addUser('ada');
    const bindings = (n) => t.ctx.prBindings.forPr(SLUG, n);
    const row = async (n) => (await bindings(n))[0];
    const task = (id) => db.one('SELECT * FROM run_tasks WHERE id = $1', [id]);
    const count = async (n) => (await bindings(n)).reduce((sum, b) => sum + Number(b.fix_count), 0);
    const deliver = (event) => {
        const body = JSON.stringify({ event, seq: 1 });
        return t.get('/internal/events', { method: 'POST', body, headers: {
            'content-type': 'application/json', ...signDeliveryHeaders(body, SECRET),
        } });
    };
    const outcome = async (event, value) => {
        const r = await deadline(deliver(event));
        assert.equal(r.status, 200, r.text);
        assert.equal(r.json().outcome, value, r.text);
        return r.json();
    };
    const seed = async (n, subject = ada.subject) => {
        const args = parseArgs(JSON.stringify({ repo: REPO, prompt: 'Fix a fixture typo', agent: 'claude-code', permission: 'edit',
            push: { pull_request: true } }));
        const initial = await t.ctx.tasks.start({ subject, project: PROJECT, args });
        const job = finish();
        job.result.push = { pushed: true, branch: `fixture-${n}`, pull_request: `${REPO}/pull/${n}` };
        return t.ctx.tasks.applyEvent(initial, { state: 'succeeded', job, timings: job.timings });
    };
    // Bindings written before a PR bound once (AW-07), which the wake still serves: each a finished ticket of its own on
    // the same PR branch.
    const preRuleBindings = async (n, k) => {
        for (let j = 0; j < k; j++) {
            const args = parseArgs(JSON.stringify({ repo: REPO, prompt: 'Fix a fixture typo', agent: 'claude-code', permission: 'edit' }));
            const ticket = await t.ctx.tasks.start({ subject: ada.subject, project: PROJECT, args });
            const job = finish();
            await t.ctx.tasks.applyEvent(ticket, { state: 'succeeded', job, timings: job.timings });
            await db.exec(`INSERT INTO pr_bindings (id, task_id, repo, pr_number, role, how_found, branch, state, fix_count, created_at, updated_at)
                VALUES ($1, $2, $3, $4, 'fix', 'created', $5, 'active', 0, $6, $6)`, [t.ctx.store.newId('prb'), ticket.id, SLUG, n, `fixture-${n}`, t.ctx.store.now()]);
        }
    };
    const finishWake = async (job, eventState = 'succeeded') => {
        Object.assign(job, finish());
        return outcome(runEvent(job, eventState), 'succeeded');
    };

    const ageClaim = n => db.exec(`UPDATE pr_bindings SET wake_claim = wake_claim || '{"at":1}'::jsonb
        WHERE repo = $1 AND pr_number = $2 AND wake_claim IS NOT NULL`, [SLUG, n]);

    try {
        await check('a sweep settles a lost automatic fix once without a new red check', async () => {
            const n = 2191; await seed(n); const i = sent.length;
            const first = red(n, 'original');
            next = o => { mint(o); throw new RunError(503, 'run.unavailable'); };
            assert.equal((await deliver(first)).status, 503);
            const key = sent[i].key;
            const sweep = () => t.ctx.prBindings.sweepUnsettled();
            await sweep();
            assert.equal(sent.length, i + 1, 'a fresh claim is left for normal redelivery');
            await ageClaim(n);
            await Promise.all([sweep(), sweep()]);
            assert.deepEqual(sent.slice(i).map(o => o.key), [key, key]);
            assert.equal(sent[i + 1].args.prompt, sent[i].args.prompt);
            assert.equal((await task(key)).job_id, byKey.get(key).id);
            assert.equal((await row(n)).wake_claim, null);
            assert.equal(await count(n), 1);
            await sweep();
            await outcome(first, 'ignored:fix_running');
            assert.equal(sent.length, i + 2);
        });

        await check('a second unknown waits for ordinary delivery; no repeated sweep or new key', async () => {
            const n = 2192; await seed(n); const i = sent.length;
            const first = red(n);
            const unavailable = () => { throw new RunError(503, 'run.unavailable'); };
            next = unavailable;
            assert.equal((await deliver(first)).status, 503);
            await ageClaim(n);
            next = unavailable;
            await t.ctx.prBindings.sweepUnsettled();
            await ageClaim(n);
            await t.ctx.prBindings.sweepUnsettled();
            assert.equal(sent.length, i + 2);
            assert.equal(await count(n), 0);
            await outcome(first, 'woke');
            assert.deepEqual(sent.slice(i).map(o => o.key), Array(3).fill(sent[i].key));
            assert.equal(await count(n), 1);
        });

        await check('Stop while the sweep reads GitHub wins before retry', async () => {
            const n = 2193; await seed(n); const i = sent.length;
            next = () => { throw new RunError(503, 'run.unavailable'); };
            assert.equal((await deliver(red(n))).status, 503);
            await ageClaim(n);
            const read = github.pullRequestNow;
            const barrier = gate();
            github.pullRequestNow = async (...a) => { await barrier.wait(); return read(...a); };
            let pending;
            try {
                pending = t.ctx.prBindings.sweepUnsettled();
                await deadline(barrier.entered);
                github.pullRequestNow = read;
                await outcome(ending(n, 'stop'), 'stopped');
            } finally {
                github.pullRequestNow = read;
                barrier.open();
                await pending;
            }
            assert.equal(sent.length, i + 1);
            assert.equal((await row(n)).state, 'ended');
        });

        await check('Stop after the sweep sent its retry, cancel refused once: the next sweep cancels once, sends nothing', async () => {
            const n = 2194; await seed(n); const i = sent.length;
            next = () => { throw new RunError(503, 'run.unavailable'); };
            assert.equal((await deliver(red(n))).status, 503);
            await ageClaim(n);
            // The person's Stop lands while Run has the sweep's request; Run accepts it, then does not answer the cancel.
            next = async (o) => {
                await outcome(ending(n, 'stop'), 'stopped');
                cancelFault = 503;
                return mint(o);
            };
            const c = cancels.length;
            await t.ctx.prBindings.sweepUnsettled();
            assert.equal(sent.length, i + 2);
            const job = byKey.get(sent[i].key);
            assert.equal((await task(sent[i].key)).job_id, job.id);
            assert.deepEqual(cancels.slice(c), [job.id]);
            assert.notEqual((await task(sent[i].key)).outcome, 'stopped', 'Run never confirmed the cancel');
            assert.equal((await row(n)).state, 'ended');
            await t.ctx.prBindings.sweepUnsettled();
            assert.deepEqual(cancels.slice(c), [job.id, job.id], 'the next sweep cancels it again');
            const stopped = await task(sent[i].key);
            assert.deepEqual([stopped.state, stopped.outcome], ['cancelled', 'stopped']);
            await t.ctx.prBindings.sweepUnsettled();
            assert.equal(cancels.length, c + 2, 'a confirmed cancel is not sent again');
            assert.equal(sent.length, i + 2, 'the sweep never sends the wake again');
            assert.equal(await db.value('SELECT halt_unconfirmed_at FROM pr_lifecycle WHERE repo = $1 AND pr_number = $2', [SLUG, n]), null);
        });

        await check('the real Run client checks admission after awaiting auth, immediately before sending', async () => {
            const barrier = gate();
            let allow = true;
            const paths = [];
            const client = createRunClient({ config: { oauth: { clientId: 'codes', clientSecret: 'local-fixture' },
                networkInternalUrl: 'http://mock.network', run: { url: 'http://mock.run' } },
            async fetchImpl(url, { headers }) {
                const path = new URL(url).pathname;
                paths.push(path);
                if (path === '/api/v1/jobs') {
                    assert.equal(headers['Idempotency-Key'], 'fixture');
                    return Response.json({ job: { state: 'queued' } });
                }
                await barrier.wait();
                return Response.json({ access_token: 'synthetic-token', token_type: 'Bearer', expires_in: 60 });
            } });
            const submit = client.submit({ subject: ada.subject, project: PROJECT, args: {}, key: 'fixture',
                beforeSend: async () => allow });
            try {
                await deadline(barrier.entered);
                allow = false;
                barrier.open();
                await assert.rejects(deadline(submit), { code: 'run.submit_not_admitted' });
                assert.deepEqual(paths, ['/oauth/token']);
                const ordinary = await client.submit({ subject: ada.subject, project: PROJECT, args: {}, key: 'fixture' });
                assert.equal(ordinary.state, 'queued');
                assert.deepEqual(paths.filter((p) => p !== '/oauth/token'), ['/api/v1/jobs']);
            } finally { barrier.open(); await submit.catch(() => {}); }
        });

        await check('confirmed refusal releases the claim and does not spend a slot or move the ticket', async () => {
            const n = 2101; const parent = await seed(n); const countBefore = sent.length;
            next = () => { throw new RunError(409, 'run.job.node_offline', 'fixture machine offline'); };
            await outcome(red(n), 'ignored:fix_refused');
            const refused = sent[countBefore].key;
            const saved = await row(n);
            assert.equal(saved.task_id, parent.id); assert.equal(saved.fix_count, 0); assert.equal(saved.wake_claim, null);
            assert.equal((await task(refused)).state, 'failed');
            await outcome(red(n, 'next check'), 'woke');
            assert.notEqual(sent[countBefore + 1].key, refused);
            assert.match(sent[countBefore + 1].args.prompt, /Automatic follow-up 1 of 3/);
            assert.equal(await count(n), 1);
        });

        await check('lost acknowledgement keeps one task and key across retry with different red-check evidence', async () => {
            const n = 2102; const parent = await seed(n); const i = sent.length;
            const first = red(n, 'first evidence');
            next = (o) => { mint(o); throw new RunError(503, 'run.unavailable'); };
            const r = await deadline(deliver(first)); assert.equal(r.status, 503, r.text);
            const pending = await row(n);
            assert.equal(pending.fix_count, 0);
            assert.equal(pending.task_id, parent.id);
            assert.equal(pending.wake_claim.id, sent[i].key);
            assert.equal((await task(sent[i].key)).state, 'queued');
            await outcome(red(n, 'new evidence'), 'woke');
            assert.equal(sent[i + 1].key, sent[i].key);
            assert.equal(sent[i + 1].args.prompt, sent[i].args.prompt);
            assert.equal(await count(n), 1);
            assert.equal((await row(n)).task_id, sent[i].key);
            assert.equal((await task(sent[i].key)).job_id, byKey.get(sent[i].key).id);
            await outcome(first, 'ignored:fix_running');
            assert.equal((await deliver(first)).json().duplicate, true);
            assert.equal(sent.length, i + 2);
        });

        await check('ambiguous delivery with no Run row retries the same key, while an accepted terminal failure still spends once', async () => {
            const n = 2133; await seed(n); const i = sent.length;
            const first = red(n);
            next = () => { throw new RunError(503, 'run.unavailable'); };
            assert.equal((await deadline(deliver(first))).status, 503);
            assert.equal(byKey.has(sent[i].key), false);
            next = (o) => Object.assign(mint(o), { state: 'failed', error: { code: 'run.fixture', detail: 'fixture work failed after admission' },
                timings: { finished_at: at() } });
            await outcome(first, 'woke');
            assert.equal(sent.length, i + 2);
            assert.equal(sent[i + 1].key, sent[i].key);
            assert.equal(await count(n), 1);
            assert.equal((await task(sent[i].key)).state, 'failed');
        });

        await check('malformed success and a retry refusal stay unknown until a scoped matching Run receipt', async () => {
            const n = 2103; await seed(n); const i = sent.length;
            const first = red(n);
            next = (o) => { mint(o); return { state: 'queued' }; };
            assert.equal((await deadline(deliver(first))).status, 503);
            next = () => { throw new RunError(409, 'run.idempotency.conflict', 'fixture inputs rotated'); };
            assert.equal((await deadline(deliver(first))).status, 503);
            assert.equal(sent[i + 1].key, sent[i].key);
            assert.equal(await count(n), 0);
            const o = sent[i];
            const other = mint({ ...o, key: `tsk_${ids.ulid()}` });
            await outcome(runEvent(other), 'ignored:not_a_codes_task');
            assert.equal(await count(n), 0);
            const actual = byKey.get(o.key);
            const spoofedScope = runEvent({ ...actual, requester: { type: 'user', id: t.network.addUser('bea').subject } });
            await outcome(spoofedScope, 'ignored:not_a_codes_task');
            await finishWake(actual);
            assert.equal(await count(n), 1);
            assert.equal((await task(o.key)).result.summary, 'the real fixture result');
        });

        await check('lost acknowledgement settles the existing receipt when request preparation changed', async () => {
            const n = 2150; await seed(n); const i = sent.length;
            const first = red(n);
            next = o => { mint(o); throw new RunError(503, 'run.unavailable'); };
            assert.equal((await deadline(deliver(first))).status, 503);
            const original = sent[i].key;
            const actual = byKey.get(original);
            t.ctx.tasks.setForge({ async jobEnv() { return { FIXTURE_SETUP: 'updated harmless label' }; } });
            try {
                next = o => {
                    assert.equal(o.key, original);
                    assert.equal(o.args.env.FIXTURE_SETUP, 'updated harmless label');
                    throw new RunError(409, 'run.idempotency.conflict',
                        'idempotency_key ' + original + ' was first used by ' + actual.id + ' with a different body');
                };
                await outcome(first, 'woke');
                assert.equal((await task(original)).job_id, actual.id);
                assert.equal(await count(n), 1);
                assert.equal(byKey.get(original), actual);
                assert.equal((await deliver(first)).json().duplicate, true);
            } finally { t.ctx.tasks.setForge(null); }
        });

        await check('the same delivery can recover an interrupted inbox claim before it reserved a binding', async () => {
            const n = 2151; await seed(n); const i = sent.length;
            const event = red(n);
            const many = db.many;
            let failed = false;
            db.many = async (...args) => {
                if (!failed && args[0].startsWith('SELECT id FROM pr_bindings WHERE repo') && args[1][1] === n) {
                    failed = true;
                    throw new Error('fixture storage unavailable before durable reservation');
                }
                return many(...args);
            };
            try {
                assert.equal((await deadline(deliver(event))).status, 503);
                assert.ok(failed); assert.equal(sent.length, i);
            } finally { db.many = many; }
            await outcome(event, 'woke');
            assert.equal(sent.length, i + 1);
            assert.equal(await count(n), 1);
            assert.equal((await deliver(event)).json().duplicate, true);
        });

        await check('accepted wake repeats do not allocate another task even after inbox finalization is lost', async () => {
            const n = 2152; await seed(n); const i = sent.length;
            const event = red(n);
            const exec = db.exec;
            let failed = false;
            db.exec = async (...args) => {
                if (!failed && args[0].startsWith("UPDATE codes_events_inbox SET outcome = $2") && args[1][0] === event.event_id) {
                    failed = true;
                    throw new Error('fixture storage unavailable after the known acceptance');
                }
                return exec(...args);
            };
            try {
                assert.equal((await deadline(deliver(event))).status, 503);
                assert.ok(failed); assert.equal(await count(n), 1);
                await finishWake(byKey.get(sent[i].key));
            } finally { db.exec = exec; }
            const replay = await deadline(deliver(event));
            assert.equal(replay.status, 200, replay.text);
            assert.equal(sent.length, i + 1);
            assert.equal(await count(n), 1);
        });

        await check('independent feedback retains its words and does not consume an automatic slot', async () => {
            const n = 2153; await seed(n); const i = sent.length;
            const first = red(n);
            const feedback = comment(n, 'Please keep my independent feedback.');
            next = o => { mint(o); throw new RunError(503, 'run.unavailable'); };
            assert.equal((await deadline(deliver(first))).status, 503);
            assert.equal((await deadline(deliver(feedback))).status, 503);
            assert.equal(sent.length, i + 1);
            const firstJob = byKey.get(sent[i].key);
            await outcome(runEvent(firstJob), 'queued');
            assert.equal((await deadline(deliver(feedback))).status, 503, 'accepted but unfinished old work is not safe to replace');
            assert.equal(sent.length, i + 1);
            await finishWake(firstJob);
            await outcome(feedback, 'woke');
            assert.notEqual(sent[i + 1].key, sent[i].key);
            assert.match(sent[i + 1].args.prompt, /Please keep my independent feedback/);
            assert.equal(await count(n), 1);
            assert.equal((await deliver(feedback)).json().duplicate, true);
        });

        await check('a local pending Stop before admission is terminal and cannot later send', async () => {
            const n = 2154; await seed(n); const i = sent.length;
            const barrier = gate();
            t.ctx.tasks.setForge({ async jobEnv() { await barrier.wait(); return null; } });
            const started = deliver(red(n));
            try {
                await deadline(barrier.entered);
                const claim = (await row(n)).wake_claim;
                const stopped = await t.ctx.tasks.stopTask(await task(claim.id));
                assert.equal(stopped.row.state, 'cancelled');
                barrier.open();
                assert.equal((await deadline(started)).status, 200);
                assert.equal(sent.length, i);
                assert.equal((await row(n)).state, 'ended');
                await outcome(red(n), 'ignored:ended');
                assert.equal(await count(n), 0);
            } finally { barrier.open(); await deadline(started).catch(() => {}); t.ctx.tasks.setForge(null); }
        });

        await check('an unanswered late receipt after local Stop remains terminal and counts only once', async () => {
            const n = 2155; await seed(n); const i = sent.length;
            const first = red(n);
            next = o => { mint(o); throw new RunError(503, 'run.unavailable'); };
            assert.equal((await deadline(deliver(first))).status, 503);
            const original = sent[i].key;
            const stopped = await t.ctx.tasks.stopTask(await task(original));
            assert.equal(stopped.row.state, 'cancelled');
            await outcome(red(n), 'ignored:ended');
            assert.equal(sent.length, i + 1);
            await finishWake(byKey.get(original));
            assert.equal((await task(original)).state, 'cancelled');
            assert.equal((await row(n)).state, 'ended');
            assert.equal(await count(n), 1);
            assert.equal((await row(n)).wake_claim, null);
            const followup = await db.many("SELECT event_id FROM codes_outbox WHERE topic = 'codes.pr.followup' AND payload->>'task_id' = $1", [original]);
            assert.equal(followup.length, 0);
            await outcome(comment(n, 'Please reopen with this new feedback.'), 'reopened');
            assert.equal((await row(n)).state, 'active');
            assert.equal(await count(n), 1);
            assert.notEqual(sent[i + 1].key, original);
        });

        for (const order of ['event first', 'response first']) await check(`terminal proof stays terminal when ${order}`, async () => {
            const n = order === 'event first' ? 2104 : 2105; await seed(n);
            const i = sent.length;
            const barrier = gate();
            let actual;
            next = async (o) => {
                actual = mint(o);
                const queuedReply = { ...actual };
                await barrier.wait();
                return queuedReply;
            };
            const req = deliver(red(n));
            try {
                await deadline(barrier.entered);
                if (order === 'event first') await finishWake(actual);
                barrier.open();
                assert.equal((await deadline(req)).json().outcome, 'woke');
                if (order === 'response first') await finishWake(actual);
                await outcome(runEvent(actual, 'queued'), 'queued');
                const child = await task(sent[i].key);
                assert.equal(child.state, 'succeeded');
                assert.equal(child.result.summary, 'the real fixture result');
                assert.equal(await count(n), 1);
                const receipts = await db.many("SELECT event_id FROM codes_outbox WHERE topic = 'codes.pr.followup' AND payload->>'task_id' = $1", [child.id]);
                assert.equal(receipts.length, 1);
            } finally { barrier.open(); await deadline(req).catch(() => {}); }
        });

        await check('an earlier wake reply cannot reclaim a binding after its event let a newer wake start', async () => {
            const n = 2134; await seed(n);
            const i = sent.length;
            const barrier = gate();
            let actual;
            next = async (o) => { actual = mint(o); const queued = { ...actual }; await barrier.wait(); return queued; };
            const req = deliver(red(n));
            try {
                await deadline(barrier.entered);
                await finishWake(actual);
                await outcome(red(n, 'later automatic fix'), 'woke');
                barrier.open();
                await deadline(req);
                assert.equal((await row(n)).task_id, sent[i + 1].key);
                assert.equal(await count(n), 2);
                assert.equal((await task(sent[i].key)).state, 'succeeded');
            } finally { barrier.open(); await deadline(req).catch(() => {}); }
        });

        await check('a red check that read an active candidate cannot claim it after Stop wins', async () => {
            const n = 2135; await seed(n); const i = sent.length;
            const barrier = gate();
            const original = db.many;
            let captured = false;
            db.many = async (...args) => {
                const results = await original(...args);
                if (!captured && args[0].startsWith('SELECT * FROM pr_bindings WHERE repo') && args[1][1] === n) {
                    captured = true;
                    await barrier.wait();
                }
                return results;
            };
            const req = deliver(red(n));
            try {
                await deadline(barrier.entered);
                await outcome(ending(n, 'stop'), 'stopped');
                barrier.open();
                await deadline(req);
                assert.equal(sent.length, i);
                assert.equal((await row(n)).state, 'ended');
            } finally { barrier.open(); await deadline(req).catch(() => {}); db.many = original; }
        });

        for (const [offset, how] of ['stop', 'close', 'merge'].entries()) {
            const expected = how === 'stop' ? 'stopped' : `ended:${how === 'close' ? 'closed' : 'merged'}`;
            await check(`${how} after claim but before dispatch bars the reserved and future red checks`, async () => {
                const n = 2110 + offset; const parent = await seed(n); const i = sent.length;
                const barrier = gate();
                t.ctx.tasks.setForge({ async jobEnv() { await barrier.wait(); return null; } });
                const req = deliver(red(n));
                try {
                    await deadline(barrier.entered);
                    assert.equal((await row(n)).task_id, parent.id, 'claim retains the real owner/display task');
                    await outcome(ending(n, how), expected);
                    await outcome(red(n), 'ignored:ended');
                    barrier.open();
                    assert.notEqual((await deadline(req)).json().outcome, 'woke');
                    assert.equal(sent.length, i);
                    const stopped = await row(n);
                    assert.equal(stopped.state, 'ended'); assert.equal(stopped.fix_count, 0); assert.equal(stopped.wake_claim, null);
                } finally { barrier.open(); await deadline(req).catch(() => {}); t.ctx.tasks.setForge(null); }
            });
            await check(`${how} can finish before a previously dispatched reply without reopening or a second start`, async () => {
                const n = 2120 + offset; const parent = await seed(n); const i = sent.length;
                const barrier = gate();
                next = async (o) => { const j = mint(o); await barrier.wait(); return j; };
                const req = deliver(red(n));
                try {
                    await deadline(barrier.entered);
                    await outcome(ending(n, how), expected);
                    await outcome(red(n), 'ignored:ended');
                    barrier.open();
                    await deadline(req);
                    const stopped = await row(n);
                    assert.equal(stopped.state, 'ended'); assert.equal(stopped.fix_count, 1);
                    assert.equal(stopped.wake_claim, null); assert.equal(sent.length, i + 1);
                    const ended = await db.many("SELECT event_id FROM codes_outbox WHERE topic = 'codes.pr.ended' AND payload->>'task_id' = $1", [parent.id]);
                    assert.equal(ended.length, 1);
                    const followup = await db.many("SELECT event_id FROM codes_outbox WHERE topic = 'codes.pr.followup' AND payload->>'task_id' = $1", [sent[i].key]);
                    assert.equal(followup.length, 0, 'late acknowledgement cannot publish an active binding');
                } finally { barrier.open(); await deadline(req).catch(() => {}); }
            });
        }

        await check('two red checks that each pass bindings by during the other\'s slot still spend all 3 automatic fixes', async () => {
            // The interleaving the PostgreSQL run met: A holds the PR's slot while B passes four bindings by; B takes
            // the fifth after A's first fix, so A passes the rest by in turn. Each pause sits outside a transaction.
            // A PR binds once (AW-07), so its other four tickets are bindings written before that rule.
            const n = 2141; await seed(n); await preRuleBindings(n, 4);
            assert.equal((await bindings(n)).length, 5);
            const i = sent.length;
            const als = new AsyncLocalStorage();
            const store = t.ctx.store;
            const tx = store.tx;
            const entered = { A: 0, B: 0 };
            const aSend = gate(); const aAfterFix = gate(); const bFifth = gate(); const bSend = gate();
            let first = null;
            let aPaused = false;
            store.tx = async (fn) => {
                const who = als.getStore();
                if (!who || db.inTransaction()) return tx(fn);
                if (who === 'B' && ++entered.B === 5) await bFifth.wait();
                const out = await tx(fn);
                if (who === 'A' && first && !aPaused && !(await db.one('SELECT wake_claim FROM pr_bindings WHERE id = $1', [first])).wake_claim) {
                    aPaused = true;
                    await aAfterFix.wait();
                }
                return out;
            };
            const handle = (who, event) => als.run(who, () => t.ctx.prBindings.handleGithubEvent(event));
            next = async (o) => { const j = mint(o); await aSend.wait(); return j; };
            const a = handle('A', red(n));
            const b = (async () => { await aSend.entered; return handle('B', red(n, 'another CI')); })();
            try {
                await deadline(aSend.entered);
                first = (await bindings(n)).find((r) => r.wake_claim).id;
                await deadline(bFifth.entered);
                aSend.open();
                await deadline(aAfterFix.entered);
                next = async (o) => { const j = mint(o); await bSend.wait(); return j; };
                bFifth.open();
                await deadline(bSend.entered);
                aAfterFix.open();
                await deadline(a);
                bSend.open();
                await deadline(b);
                assert.equal(sent.length - i, 3);
                assert.equal(await count(n), 3);
                assert.deepEqual(sent.slice(i).map((o) => Number(o.args.prompt.match(/Automatic follow-up (\d) of 3/)[1])), [1, 2, 3]);
                await outcome(red(n), 'ignored:max_fixes');
            } finally {
                for (const g of [aSend, aAfterFix, bFifth, bSend]) g.open();
                await Promise.allSettled([a, b]);
                store.tx = tx; next = null;
            }
        });

        await check('bindings a red check had not read when its fix went out still get the PR\'s remaining fixes', async () => {
            const n = 2145; await seed(n); const i = sent.length;
            const barrier = gate();
            next = async (o) => { const j = mint(o); await barrier.wait(); return j; };
            const req = deliver(red(n));
            try {
                await deadline(barrier.entered);
                await preRuleBindings(n, 4);
                // The other check passes every binding by while the first one's slot is outstanding.
                await outcome(red(n, 'another CI'), 'ignored:fix_running');
                barrier.open();
                assert.equal((await deadline(req)).json().outcome, 'woke');
                assert.equal(sent.length - i, 3);
                assert.equal(await count(n), 3);
                assert.deepEqual(sent.slice(i).map((o) => Number(o.args.prompt.match(/Automatic follow-up (\d) of 3/)[1])), [1, 2, 3]);
                await outcome(red(n, 'a third check'), 'ignored:max_fixes');
            } finally { barrier.open(); await deadline(req).catch(() => {}); next = null; }
        });

        await check('two concurrent red checks across five bindings spend exactly 3 automatic fixes; manual work and another PR still run', async () => {
            const n = 2130;
            // A PR binds once (AW-07), so its other four tickets are bindings written before that rule.
            await seed(n);
            await seed(n);
            assert.equal((await bindings(n)).length, 1, 'a second ticket\'s result on the PR binds nothing');
            await preRuleBindings(n, 4);
            assert.equal((await bindings(n)).length, 5);
            const i = sent.length;
            const replies = await deadline(Promise.all([deliver(red(n)), deliver(red(n, 'another CI'))]));
            for (const r of replies) assert.equal(r.status, 200, r.text);
            assert.equal(sent.length - i, 3);
            assert.equal(await count(n), 3);
            assert.deepEqual(sent.slice(i).map((o) => Number(o.args.prompt.match(/Automatic follow-up (\d) of 3/)[1])), [1, 2, 3]);
            await outcome(red(n), 'ignored:max_fixes');
            for (const o of sent.slice(i)) await finishWake(byKey.get(o.key));
            const beforeManual = sent.length;
            await outcome(comment(n, 'please fix this manually'), 'woke');
            assert.equal(sent.length - beforeManual, 5);
            assert.ok(sent.slice(beforeManual).every((o) => /Follow-up requested by a person/.test(o.args.prompt)));
            assert.equal(await count(n), 3);
            await seed(n + 1);
            await outcome(red(n + 1), 'woke');
            assert.equal(await count(n + 1), 1);
        });

        await check('a red check that passed the bindings while another held the automatic slot is not left short: 3 fixes', async () => {
            // A holds the PR's one automatic slot (fix 1, first binding) while B passes the first four bindings; A's slot
            // settles just before B claims the last one, and A passes the rest while B's request is out. B, the last
            // holder, looks at the PR again once its slot settles, so the PR still gets its 3 automatic fixes.
            const n = 2140; await seed(n); await preRuleBindings(n, 4);
            assert.equal((await bindings(n)).length, 5);
            const i = sent.length;
            const first = gate();
            const second = gate();
            const { tx } = t.ctx.store;
            const { exec } = db;
            next = async (o) => { const j = mint(o); await first.wait(); return j; };
            const a = deliver(red(n));
            let b = null;
            try {
                await deadline(first.entered);
                next = async (o) => { const j = mint(o); await second.wait(); return j; };
                let settled;
                let aSettledYet = false;
                const aSettled = new Promise((r) => { settled = r; });
                db.exec = async (...args) => {
                    const out = await exec(...args);
                    if (args[0].startsWith('UPDATE pr_bindings SET task_id')) { aSettledYet = true; settled(); }
                    return out;
                };
                let claimed;
                const bClaimed = new Promise((r) => { claimed = r; });
                let calls = 0;
                t.ctx.store.tx = async (fn) => {
                    // Only B runs while A waits on Run: its claims of bindings 1-4 found A's slot; the fifth is the last one.
                    if (++calls === 5) {
                        first.open(); await aSettled;
                        try { return await tx(fn); } finally { claimed(); }
                    }
                    // A's slot settled inside a transaction that is already open; A's next one (its claim of the bindings
                    // after the first) waits for B's claim of the fifth, which waits on A's commit. Otherwise on a loaded
                    // PostgreSQL A can take the PR's lock first, claim fix 2 itself and wait on B's Run gate.
                    if (aSettledYet) await bClaimed;
                    return tx(fn);
                };
                b = deliver(red(n, 'another CI'));
                await deadline(second.entered);
                t.ctx.store.tx = tx; db.exec = exec;
                const ra = await deadline(a);
                assert.equal(ra.status, 200, ra.text);
                assert.equal(ra.json().outcome, 'woke');
                second.open();
                const rb = await deadline(b);
                assert.equal(rb.status, 200, rb.text);
                assert.equal(rb.json().outcome, 'woke');
                assert.equal(sent.length - i, 3);
                assert.equal(await count(n), 3);
                assert.deepEqual(sent.slice(i).map((o) => Number(o.args.prompt.match(/Automatic follow-up (\d) of 3/)[1])), [1, 2, 3]);
                await outcome(red(n), 'ignored:max_fixes');
            } finally {
                t.ctx.store.tx = tx; db.exec = exec; first.open(); second.open(); next = null;
                await deadline(a).catch(() => {}); if (b) await deadline(b).catch(() => {});
            }
        });
    } finally { await t.close(); }
    done();
})().catch((e) => { process.stderr.write((e.stack || String(e)) + '\n'); process.exit(1); });
