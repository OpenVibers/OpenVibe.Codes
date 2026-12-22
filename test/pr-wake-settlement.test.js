'use strict';

// Real signed event ingress and migrated Codes stores; Run, machine auth, and GitHub are inert.
const assert = require('node:assert/strict');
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
const at = () => new Date(++time).toISOString();
const ev = (event_type, source, subject, payload, timestamp = at()) => ({
    event_id: ids.newId('event'), event_type, version: 1, source, actor: ACTOR, timestamp, subject, payload,
});
const gh = (n, type, payload, timestamp) => ev(type, 'github', { type: 'pr', id: `${SLUG}#${n}` }, { repo: SLUG, pr_number: n, ...payload }, timestamp);
const red = (n, name = 'build') => gh(n, 'github.check.completed', { conclusion: 'failure', check_name: name });
const comment = (n, body) => gh(n, 'github.pr.commented', { author_type: 'User', author: 'fixture', body });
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
        async cancel() { throw new Error('this fixture never calls Run cancellation'); },
    };
    const t = await boot({ run, env: { CODES_EVENTS_SECRET: SECRET, CODES_PR_FOLLOW_ENABLED: '1' } });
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
    const finishWake = async (job, eventState = 'succeeded') => {
        Object.assign(job, finish());
        return outcome(runEvent(job, eventState), 'succeeded');
    };

    try {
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

        await check('two concurrent red checks across five bindings spend exactly 3 automatic fixes; manual work and another PR still run', async () => {
            const n = 2130;
            for (let k = 0; k < 5; k++) await seed(n);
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
    } finally { await t.close(); }
    done();
})().catch((e) => { process.stderr.write((e.stack || String(e)) + '\n'); process.exit(1); });
