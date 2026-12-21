'use strict';
/**
 * Item 52 (AL1) FIX round: approval provenance through its real entry points.
 * Decisions: the task-page form, the approvals-inbox form and the conductor API — each records who decided
 * and from where, the first answer wins against opposing repeats from the other forms, and another person
 * still cannot decide. Stops: the dedicated conductor Stop, the chat page's Stop form, the legacy task Stop
 * API and the run page's cancel all settle a waiting approval the same way (denied, by conductor, via stop)
 * instead of leaving it waiting on a dead turn.
 */
const assert = require('assert');
const { parseArgs } = require('../harness/job');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { boot, check, done } = require('./helpers/boot');

const NODE = 'lnk_01J8Z3Q4R5S6T7V8W9X0Y1Z2N2';
const REPO = 'https://github.com/OpenVibers/OpenVibe.Codes';
const PROJECT = 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1';
const EVENT_FIXTURE = `fixture_${'approval'.repeat(6)}`;

(async () => {
    const cancelledJobs = new Set();
    const cancelResults = new Map();
    const readResults = new Map();
    let jobSequence = 0;
    const run = {
        enabled: true,
        async submit() { return { id: 'job_01J8Z3Q4R5S6T7V8W9X0Y1' + String(++jobSequence).padStart(4, '0'), state: 'queued' }; },
        async read(jobId) {
            if (readResults.has(jobId)) return readResults.get(jobId)();
            return { id: jobId, state: cancelledJobs.has(jobId) ? 'cancelled' : 'running' };
        },
        async cancel(jobId) {
            if (cancelResults.has(jobId)) return cancelResults.get(jobId)();
            if (jobId) cancelledJobs.add(jobId);
            return { id: jobId, state: 'cancelled' };
        },
    };
    const t = await boot({ run, env: { CODES_EVENTS_SECRET: EVENT_FIXTURE }, notify: { enabled: true, async push() { return { sent: true }; } } });
    const db = t.ctx.store.db;
    const approvals = t.ctx.approvals;
    const ada = t.network.addUser('ada');
    const bob = t.network.addUser('bob');
    t.network.addNode(ada.subject, { principal: NODE, node_id: 'node_ada', name: 'ada-laptop', status: 'active', last_seen_at: new Date().toISOString() });
    t.bot.addMachine({ id: 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2N2', node_id: NODE, name: 'ada-laptop', online: true });
    const taskRow = (id) => db.one('SELECT * FROM run_tasks WHERE id = $1', [id]);
    const stored = (id) => db.maybe('SELECT * FROM codes_approvals WHERE id = $1', [id]);
    const formPost = (path, who, form) => t.get(path, { as: who, method: 'POST', headers: { 'sec-fetch-site': 'same-origin' }, form });
    const makeConductor = async () => {
        const created = await t.get('/api/v1/conductor', { as: ada, json: { folder: '/home/ada/openvibe', machine: NODE, safety: 'ask' } });
        assert.strictEqual(created.status, 201, created.text);
        return created.json().task.id;
    };
    const waiting = async (taskId) => {
        const row = await approvals.create({ task: { id: taskId, subject: ada.subject }, tool: 'Bash', input: { command: 'show the fixture plan' } });
        assert.ok(!('decided_by' in approvals.present(row)), 'a waiting approval has no provenance yet');
        return row;
    };
    const plainTask = async () => {
        const args = parseArgs(JSON.stringify({ repo: REPO, prompt: 'fix it', permission: 'edit' }), {});
        const task = await t.ctx.tasks.start({ subject: ada.subject, project: PROJECT, args });
        return task.id;
    };

    await check('the task-page form records the decider and via=task; an opposing inbox answer loses', async () => {
        const taskId = await makeConductor();
        const row = await waiting(taskId);
        const res = await formPost(`/tasks/${taskId}/approvals/${row.id}`, ada, { decision: 'allow' });
        assert.strictEqual(res.status, 303, res.text.slice(0, 200));
        let s = await stored(row.id);
        assert.strictEqual(s.decision, 'allow');
        assert.strictEqual(s.decided_by, ada.subject);
        assert.strictEqual(s.decided_via, 'task');
        const repeat = await formPost(`/approvals/${row.id}`, ada, { decision: 'deny' });
        assert.ok(decodeURIComponent(repeat.headers.get('location') || '').includes('ok=Allowed'),
            `the repeat receipt reports the stored decision, got ${repeat.headers.get('location')}`);
        s = await stored(row.id);
        assert.strictEqual(s.decision, 'allow', 'the first answer wins across forms');
        assert.strictEqual(s.decided_via, 'task');
    });

    await check('the inbox form records via=inbox; another person cannot decide by form', async () => {
        const taskId = await makeConductor();
        const row = await waiting(taskId);
        await formPost(`/approvals/${row.id}`, bob, { decision: 'allow' });
        let s = await stored(row.id);
        assert.strictEqual(s.decision, null, 'bob decided nothing');
        assert.strictEqual(s.decided_by, null);
        const res = await formPost(`/approvals/${row.id}`, ada, { decision: 'deny' });
        assert.strictEqual(res.status, 303, res.text.slice(0, 200));
        s = await stored(row.id);
        assert.strictEqual(s.decision, 'deny');
        assert.strictEqual(s.decided_by, ada.subject);
        assert.strictEqual(s.decided_via, 'inbox');
    });

    await check('the conductor API records via=api, and present() shows it', async () => {
        const taskId = await makeConductor();
        const row = await waiting(taskId);
        const res = await t.get(`/api/v1/approvals/${row.id}`, { as: ada, json: { decision: 'allow' } });
        assert.strictEqual(res.status, 200, res.text);
        assert.strictEqual(res.json().decided_by, ada.subject);
        assert.strictEqual(res.json().decided_via, 'api');
        const again = await t.get(`/api/v1/approvals/${row.id}`, { as: ada, json: { decision: 'deny' } });
        assert.strictEqual(again.json().decision, 'allow', 'the first API answer wins too');
        assert.strictEqual(again.json().decided_via, 'api');
    });

    await check('the dedicated conductor Stop settles a waiting approval (conductor/stop), and it stands', async () => {
        const taskId = await makeConductor();
        const row = await waiting(taskId);
        const res = await t.get(`/api/v1/conductor/${taskId}/stop`, { as: ada, json: {} });
        assert.strictEqual(res.status, 200, res.text.slice(0, 300));
        let s = await stored(row.id);
        assert.strictEqual(s.decision, 'deny');
        assert.strictEqual(s.decided_by, 'conductor');
        assert.strictEqual(s.decided_via, 'stop');
        const late = await t.get(`/api/v1/approvals/${row.id}`, { as: ada, json: { decision: 'allow' } });
        assert.strictEqual(late.json().decision, 'deny', 'a late allow cannot undo the stop');
        assert.strictEqual(late.json().decided_via, 'stop');
        s = await stored(row.id);
        assert.strictEqual(s.decided_by, 'conductor');
    });

    await check("the chat page's Stop form settles a waiting approval the same way", async () => {
        const taskId = await makeConductor();
        const row = await waiting(taskId);
        const res = await formPost(`/tasks/${taskId}/stop`, ada, {});
        assert.strictEqual(res.status, 303, res.text.slice(0, 200));
        const s = await stored(row.id);
        assert.strictEqual(s.decision, 'deny');
        assert.strictEqual(s.decided_by, 'conductor');
        assert.strictEqual(s.decided_via, 'stop');
    });

    await check('the legacy task Stop API settles a waiting approval', async () => {
        const taskId = await plainTask();
        const row = await waiting(taskId);
        const res = await t.get(`/api/v1/tasks/${taskId}/stop`, { as: ada, json: {} });
        assert.strictEqual(res.status, 200, res.text.slice(0, 300));
        const s = await stored(row.id);
        assert.strictEqual(s.decision, 'deny');
        assert.strictEqual(s.decided_by, 'conductor');
        assert.strictEqual(s.decided_via, 'stop');
    });

    await check('the Actor cancel route settles a waiting approval once the cancelled job lands terminal', async () => {
        // Actor's routes are service calls: its token plus the person named in X-OV-Subject, and the task
        // must be one the service started (tasks-api.test.js pattern).
        const token = t.network.mintService('svc:actor', 'openvibe.codes', ['codes.task.start', 'codes.task.read', 'codes.task.cancel']);
        const svc = (method, path, body) => fetch(`${t.base}/api/v1${path}`, {
            method,
            headers: { Accept: 'application/json', Authorization: `Bearer ${token}`, 'X-OV-Subject': ada.subject, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
            body: body === undefined ? undefined : JSON.stringify(body),
            redirect: 'manual',
        });
        const started = await svc('POST', '/tasks', { repo: REPO, prompt: 'fix it', agent: 'deepseek', permission: 'edit', idempotency_key: 'act_cancel_test:1' });
        assert.strictEqual(started.status, 201, await started.clone().text().then((x) => x.slice(0, 300)));
        const taskId = (await started.json()).task.id;
        const row = await waiting(taskId);
        const res = await svc('POST', `/tasks/${taskId}/cancel`);
        assert.strictEqual(res.status, 200, await res.clone().text().then((x) => x.slice(0, 300)).catch(() => ''));
        const s = await stored(row.id);
        assert.strictEqual(s.decision, 'deny');
        assert.strictEqual(s.decided_by, 'conductor');
        assert.strictEqual(s.decided_via, 'stop');
    });

    await check('stopping an already-finished task stamps no false stop provenance', async () => {
        const taskId = await plainTask();
        const row = await waiting(taskId);
        await db.exec("UPDATE run_tasks SET state = 'succeeded', outcome = 'succeeded' WHERE id = $1", [taskId]);
        const res = await t.get(`/api/v1/tasks/${taskId}/stop`, { as: ada, json: {} });
        assert.strictEqual(res.status, 409, res.text.slice(0, 300));
        const s = await stored(row.id);
        assert.strictEqual(s.decision, null, 'the approval was not settled by a stop that never happened');
        assert.strictEqual(s.decided_by, null);
        assert.strictEqual(s.decided_via, null);
    });

    await check('the API audit log credits the decider of record, including after a stop', async () => {
        const taskId = await makeConductor();
        const row = await waiting(taskId);
        await t.get(`/api/v1/conductor/${taskId}/stop`, { as: ada, json: {} });
        await t.get(`/api/v1/approvals/${row.id}`, { as: ada, json: { decision: 'allow' } });
        await new Promise((r) => setTimeout(r, 50));
        const lines = t.logs().split('\n').filter((l) => l.includes(`approval ${row.id}`));
        assert.ok(lines.length >= 1, 'the repeat API decision was logged');
        assert.ok(lines.at(-1).includes('by conductor'), `the audit log credits the stop, got: ${lines.at(-1)}`);
        assert.ok(!lines.at(-1).includes(`by ${ada.subject}`), 'and does not credit the repeat clicker');
    });

    await check("the run page's cancel settles a waiting approval", async () => {
        const taskId = await plainTask();
        const row = await waiting(taskId);
        const res = await formPost(`/run/tasks/${taskId}/cancel`, ada, {});
        assert.strictEqual(res.status, 303, res.text.slice(0, 200));
        const s = await stored(row.id);
        assert.strictEqual(s.decision, 'deny');
        assert.strictEqual(s.decided_by, 'conductor');
        assert.strictEqual(s.decided_via, 'stop');
    });

    const actorToken = t.network.mintService('svc:actor', 'openvibe.codes', ['codes.task.start', 'codes.task.read', 'codes.task.cancel']);
    const requestAsActor = (path, options = {}) => t.get('/api/v1' + path, {
        method: 'POST', bearer: actorToken, headers: { 'X-OV-Subject': ada.subject }, ...options,
    });
    let actorKey = 0;
    const actorTask = async () => {
        const res = await requestAsActor('/tasks', { json: {
            repo: REPO, prompt: 'inspect the fixture', agent: 'deepseek', permission: 'edit',
            idempotency_key: 'approval_actor:' + (++actorKey),
        } });
        assert.strictEqual(res.status, 201, res.text);
        return await taskRow(res.json().task.id);
    };
    const assertUnsettled = async (a) => {
        const row = await stored(a.id);
        assert.strictEqual(row.decision, null);
        assert.strictEqual(row.decided_by, null);
        assert.strictEqual(row.decided_via, null);
    };
    const assertStop = async (a) => {
        const row = await stored(a.id);
        assert.strictEqual(row.decision, 'deny');
        assert.strictEqual(row.decided_by, 'conductor');
        assert.strictEqual(row.decided_via, 'stop');
    };
    const latch = () => {
        let open;
        const promise = new Promise((resolve) => { open = resolve; });
        return { promise, open };
    };

    for (const state of ['succeeded', 'failed', 'expired']) {
        await check('Actor does not attribute an already ' + state + ' job to Stop', async () => {
            const task = await actorTask();
            const approval = await waiting(task.id);
            await db.exec('UPDATE run_tasks SET state = $2 WHERE id = $1', [task.id, state]);
            const res = await requestAsActor('/tasks/' + task.id + '/cancel');
            assert.strictEqual(res.status, 200, res.text);
            assert.strictEqual(res.json().state, state);
            await assertUnsettled(approval);
        });
        await check('Actor cancellation that loses to ' + state + ' records no Stop', async () => {
            const task = await actorTask();
            const approval = await waiting(task.id);
            const result = { id: task.job_id, state, ...(state === 'succeeded' ? { result: { ok: true, summary: 'work completed' } } : {}) };
            cancelResults.set(task.job_id, () => result);
            readResults.set(task.job_id, () => result);
            const res = await requestAsActor('/tasks/' + task.id + '/cancel');
            assert.strictEqual(res.status, 200, res.text);
            assert.strictEqual(res.json().state, state);
            await assertUnsettled(approval);
        });
    }

    for (const disposition of ['still running', 'already cancelled without a confirmed reply', 'different job']) {
        await check('Actor preserves approval when cancellation is unconfirmed: ' + disposition, async () => {
            const task = await actorTask();
            const approval = await waiting(task.id);
            cancelResults.set(task.job_id, () => {
                if (disposition === 'different job') return { id: 'job_01J8Z3Q4R5S6T7V8W9X0Y19990', state: 'cancelled' };
                throw new Error('Run could not confirm this cancellation');
            });
            if (disposition !== 'still running') readResults.set(task.job_id, () => ({ id: task.job_id, state: 'cancelled' }));
            const res = await requestAsActor('/tasks/' + task.id + '/cancel');
            assert.strictEqual(res.status, 200, res.text);
            await assertUnsettled(approval);
        });
    }

    await check('Actor uses its confirmed reply when a concurrent status read still says running', async () => {
        const task = await actorTask();
        const approval = await waiting(task.id);
        readResults.set(task.job_id, () => ({ id: task.job_id, state: 'running' }));
        const res = await requestAsActor('/tasks/' + task.id + '/cancel');
        assert.strictEqual(res.json().state, 'cancelled', res.text);
        await assertStop(approval);
        const repeat = await requestAsActor('/tasks/' + task.id + '/cancel');
        assert.strictEqual(repeat.json().state, 'cancelled');
        await assertStop(approval);
    });

    let eventSequence = 0;
    const jobEnded = (task, state) => {
        const event = {
            event_id: 'evt_01J8Z3Q4R5S6T7V8W9X0Y1' + String(++eventSequence).padStart(4, '0'),
            event_type: 'run.job.' + state, version: 1, source: 'run',
            subject: { type: 'job', id: task.job_id }, visibility: 'internal',
            payload: { job_id: task.job_id, project_id: task.project_id, requester: { type: 'user', id: ada.subject }, state },
        };
        const body = JSON.stringify({ event, seq: eventSequence });
        return () => t.get('/internal/events', {
            method: 'POST', body, headers: { 'content-type': 'application/json', ...signDeliveryHeaders(body, EVENT_FIXTURE) },
        });
    };
    for (const state of ['cancelled', 'succeeded', 'failed', 'expired']) {
        await check('Only a CANCELLED event confirms an accepted request made while running: ' + state, async () => {
            const task = await actorTask();
            const approval = await waiting(task.id);
            cancelResults.set(task.job_id, () => ({ id: task.job_id, state: 'running' }));
            const asked = await requestAsActor('/tasks/' + task.id + '/cancel');
            assert.strictEqual(asked.json().state, 'running', asked.text);
            await assertUnsettled(approval);
            readResults.set(task.job_id, () => ({ id: task.job_id, state }));
            const deliver = jobEnded(task, state);
            const landed = await deliver();
            assert.strictEqual(landed.status, 200, landed.text);
            assert.strictEqual((await taskRow(task.id)).state, state);
            if (state === 'cancelled') await assertStop(approval);
            else await assertUnsettled(approval);
            const replay = await deliver();
            assert.strictEqual(replay.json().duplicate, true, replay.text);
            if (state === 'cancelled') await assertStop(approval);
            else await assertUnsettled(approval);
        });
    }

    await check('An event reaching Codes before the POST receipt does not lose a confirmed stop', async () => {
        const task = await actorTask();
        const approval = await waiting(task.id);
        const entered = latch(), release = latch();
        cancelResults.set(task.job_id, async () => {
            entered.open();
            await release.promise;
            return { id: task.job_id, state: 'running' };
        });
        try {
            const pending = requestAsActor('/tasks/' + task.id + '/cancel');
            await entered.promise;
            readResults.set(task.job_id, () => ({ id: task.job_id, state: 'cancelled' }));
            const landed = await jobEnded(task, 'cancelled')();
            assert.strictEqual(landed.status, 200, landed.text);
            await assertUnsettled(approval);
            release.open();
            assert.strictEqual((await pending).json().state, 'cancelled');
            await assertStop(approval);
        } finally { release.open(); }
    });

    await check('An old cancellation cannot settle an approval after the task starts another job', async () => {
        const task = await actorTask();
        const approval = await waiting(task.id);
        const entered = latch(), release = latch();
        cancelResults.set(task.job_id, async () => {
            entered.open();
            await release.promise;
            return { id: task.job_id, state: 'cancelled' };
        });
        try {
            const pending = requestAsActor('/tasks/' + task.id + '/cancel');
            await entered.promise;
            const replacement = 'job_01J8Z3Q4R5S6T7V8W9X0Y19989';
            await db.exec("UPDATE run_tasks SET job_id = $2, state = 'running' WHERE id = $1", [task.id, replacement]);
            readResults.set(task.job_id, () => ({ id: task.job_id, state: 'cancelled' }));
            const oldDelivery = await jobEnded(task, 'cancelled')();
            assert.strictEqual(oldDelivery.status, 200, oldDelivery.text);
            release.open();
            const res = await pending;
            assert.strictEqual(res.json().state, 'running', res.text);
            assert.strictEqual((await taskRow(task.id)).job_id, replacement);
            await assertUnsettled(approval);
        } finally { release.open(); }
    });

    await check('Stop refuses successful standalone work still finalizing without an outcome', async () => {
        const id = await plainTask();
        const approval = await waiting(id);
        const result = { ok: true, summary: 'kept work' };
        await db.exec("UPDATE run_tasks SET state = 'succeeded', result = $2::jsonb WHERE id = $1", [id, JSON.stringify(result)]);
        const res = await t.get('/api/v1/tasks/' + id + '/stop', { as: ada, json: {} });
        assert.strictEqual(res.status, 409, res.text);
        const saved = await taskRow(id);
        assert.strictEqual(saved.state, 'succeeded');
        assert.deepStrictEqual(saved.result, result);
        assert.strictEqual(saved.outcome, null);
        await assertUnsettled(approval);
    });

    await check('Standalone Stop preserves work when Run reports completion before Codes sees it', async () => {
        const id = await plainTask();
        const approval = await waiting(id);
        const task = await taskRow(id);
        cancelResults.set(task.job_id, () => ({ id: task.job_id, state: 'succeeded', result: { ok: true, summary: 'already done' } }));
        const res = await t.get('/api/v1/tasks/' + id + '/stop', { as: ada, json: {} });
        assert.strictEqual(res.status, 409, res.text);
        assert.strictEqual((await taskRow(id)).state, 'succeeded');
        assert.strictEqual((await taskRow(id)).result.summary, 'already done');
        await assertUnsettled(approval);
    });

    await check('Conductor Stop still closes an idle task after its turn succeeded', async () => {
        const id = await makeConductor();
        const approval = await waiting(id);
        await db.exec("UPDATE run_tasks SET state = 'succeeded' WHERE id = $1", [id]);
        const res = await t.get('/api/v1/conductor/' + id + '/stop', { as: ada, json: {} });
        assert.strictEqual(res.status, 200, res.text);
        assert.strictEqual((await taskRow(id)).outcome, 'stopped');
        await assertStop(approval);
    });

    await check('Stop wins before an in-flight mounted approval creates a row', async () => {
        const id = await makeConductor();
        const entered = latch(), release = latch();
        const create = approvals.create;
        approvals.create = async (args) => { entered.open(); await release.promise; return await create(args); };
        try {
            const pending = t.get('/api/v1/tasks/' + id + '/approvals', { as: ada, json: { tool: 'Read', summary: 'look at the fixture' } });
            await entered.promise;
            const stop = await t.get('/api/v1/conductor/' + id + '/stop', { as: ada, json: {} });
            assert.strictEqual(stop.status, 200, stop.text);
            release.open();
            const ans = await pending;
            assert.strictEqual(ans.status, 409, ans.text);
            assert.strictEqual((await approvals.pending(id)).length, 0);
        } finally { release.open(); approvals.create = create; }
    });

    await check('Create wins the task lock, then Stop denies only that new pending approval', async () => {
        const id = await plainTask();
        const previous = await waiting(id);
        const allow = await t.get('/api/v1/approvals/' + previous.id, { as: ada, json: { decision: 'allow' } });
        assert.strictEqual(allow.json().decided_by, ada.subject);
        const entered = latch(), release = latch(), reachedRun = latch();
        const task = await taskRow(id);
        cancelResults.set(task.job_id, () => {
            reachedRun.open();
            return { id: task.job_id, state: 'cancelled' };
        });
        const one = db.one;
        db.one = async function (sql, args) {
            if (sql.includes('INSERT INTO codes_approvals') && args[1] === id) { entered.open(); await release.promise; }
            return await one.call(this, sql, args);
        };
        try {
            const pending = t.get('/api/v1/tasks/' + id + '/approvals', { as: ada, json: { tool: 'Read', summary: 'read a new fixture' } });
            await entered.promise;
            const stopped = t.ctx.tasks.stopTask(task);
            await reachedRun.promise;
            release.open();
            const [made, stop] = await Promise.all([pending, stopped]);
            assert.strictEqual(made.status, 201, made.text);
            assert.ok(!stop.error, stop.error);
            await assertStop(made.json());
            const kept = await stored(previous.id);
            assert.strictEqual(kept.decision, 'allow');
            assert.strictEqual(kept.decided_by, ada.subject);
            assert.strictEqual(kept.decided_via, 'api');
        } finally { release.open(); db.one = one; }
    });

    await check('A failed approval write rolls back the local Stop and leaves a clean retry', async () => {
        const id = await plainTask();
        const task = await taskRow(id);
        const approval = await waiting(id);
        const stop = approvals.stop;
        approvals.stop = async () => { throw new Error('fixture approval write unavailable'); };
        try {
            await assert.rejects(t.ctx.tasks.stopTask(task), /fixture approval write unavailable/);
            assert.strictEqual((await taskRow(id)).state, task.state);
            await assertUnsettled(approval);
        } finally { approvals.stop = stop; }
        assert.ok(!(await t.ctx.tasks.stopTask(task)).error);
        await assertStop(approval);
    });

    await check('Repeating a pre-provenance API decision keeps both fields unknown in the audit and response', async () => {
        const id = await makeConductor();
        const a = await waiting(id);
        await db.exec("UPDATE codes_approvals SET decision = 'allow', decided_at = now() WHERE id = $1", [a.id]);
        const res = await t.get('/api/v1/approvals/' + a.id, { as: ada, json: { decision: 'deny' } });
        assert.strictEqual(res.status, 200, res.text);
        assert.strictEqual(res.json().decision, 'allow');
        assert.ok(!('decided_by' in res.json()));
        assert.ok(!('decided_via' in res.json()));
        const entry = t.logs().split('\n').filter((line) => line.includes('approval ' + a.id)).at(-1);
        assert.ok(entry.includes('by unknown via unknown'), entry);
    });

    await t.close();
    done();
})().catch((e) => { process.stderr.write((e.stack || String(e)) + '\n'); process.exit(1); });
