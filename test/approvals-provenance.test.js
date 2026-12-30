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
    let verifiedGoals = 0;
    const goalVerifier = { async verify() { verifiedGoals++; return { status: 'accepted', reason: 'inert fixture' }; } };
    const t = await boot({ run, goalVerifier, env: { CODES_EVENTS_SECRET: EVENT_FIXTURE, CODES_GOALS_ENABLED: '1' },
        notify: { enabled: true, async push() { return { sent: true }; } } });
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
            readResults.set(task.job_id, () => ({ id: task.job_id, state, ...(state === 'succeeded' ? { result: { ok: true, summary: 'finished' } } : {}) }));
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

    const stopTask = (task) => t.get('/api/v1/tasks/' + task.id + '/stop', { as: ada, json: {} });
    const terminalJob = (task, state) => ({
        id: task.job_id, state, result: { ok: state === 'succeeded', summary: 'the final turn', session: 'fixture-session' },
    });

    const queueNote = async (task) => {
        const msg = await t.get('/api/v1/tasks/' + task.id + '/message', { as: ada, json: { text: 'keep this queued' } });
        assert.strictEqual(msg.status, 202, msg.text);
    };
    const queuedNotes = (task) => db.many('SELECT state FROM codes_task_messages WHERE task_id = $1', [task.id]);

    for (const state of ['succeeded', 'failed', 'expired', 'cancelled']) {
        await check('Standalone Stop waits for Run to confirm a pending request: ' + state, async () => {
            const task = await taskRow(await plainTask());
            const approval = await waiting(task.id);
            await queueNote(task);
            const count = jobSequence;
            cancelResults.set(task.job_id, () => ({ id: task.job_id, state: 'placed' }));
            const reply = await stopTask(task);
            assert.strictEqual(reply.status, 202, reply.text);
            assert.strictEqual((await taskRow(task.id)).outcome, null);
            await assertUnsettled(approval);
            const job = terminalJob(task, state);
            Object.assign(job.result, { cost_usd: 0.012, tokens: 32, log: [{ t: 'done', ok: state === 'succeeded', text: 'the final turn' }],
                proof: { items: [{ kind: 'test', label: 'inert proof', ok: true, summary: 'ran' }] } });
            readResults.set(task.job_id, () => job);
            const delivery = jobEnded(task, state);
            const landed = await delivery();
            assert.strictEqual(landed.status, 200, landed.text);
            assert.strictEqual((await delivery()).json().duplicate, true);
            await t.ctx.tasks.afterEnd(task.id); // the quiet-read fallback cannot restart it either
            const saved = await taskRow(task.id);
            assert.strictEqual(saved.job_id, task.job_id, 'the accepted Stop keeps any follow-up from dispatching');
            assert.strictEqual(saved.state, state);
            assert.strictEqual(jobSequence, count);
            assert.strictEqual((await t.ctx.tasks.attempts.list(task.id)).length, 1);
            assert.deepStrictEqual(await queuedNotes(task), [{ state: 'queued' }]);
            const attempt = await t.ctx.tasks.attempts.byJob(task.job_id);
            assert.strictEqual(attempt.state, { succeeded: 'done', failed: 'failed', expired: 'failed', cancelled: 'stopped' }[state]);
            assert.deepStrictEqual(saved.result, job.result);
            if (state === 'cancelled') {
                assert.strictEqual(saved.outcome, 'stopped');
                await assertStop(approval);
            } else {
                const done = state === 'succeeded';
                assert.strictEqual(saved.outcome, done ? 'done' : 'unfinished');
                assert.ok(Math.abs(Number(attempt.cost_usd) - 0.012) < 1e-9);
                assert.strictEqual(Number(attempt.tokens), 32);
                assert.ok(saved.session_complete_at, 'the terminal session is completed');
                assert.strictEqual((await t.ctx.tasks.proof.list(task.id)).length, 1, 'proof is kept once');
                const notices = await db.many('SELECT kind FROM codes_notices WHERE task_id = $1', [task.id]);
                assert.deepStrictEqual(notices, [{ kind: done ? 'done' : 'needs' }], 'the natural outcome is announced exactly once');
                await assertUnsettled(approval);
            }
        });
    }

    for (const state of ['succeeded', 'failed', 'expired']) {
        for (const accepted of [true, false]) {
            await check('Standalone terminal event before ' + (accepted ? 'accepted' : 'refused') + ' Stop reply: ' + state, async () => {
                const task = await taskRow(await plainTask());
                const approval = await waiting(task.id);
                await queueNote(task);
                const count = jobSequence;
                const job = terminalJob(task, state);
                readResults.set(task.job_id, () => job);
                const delivery = jobEnded(task, state);
                let inFlight;
                cancelResults.set(task.job_id, async () => {
                    const applied = await delivery();
                    inFlight = { applied, task: await taskRow(task.id), jobs: jobSequence };
                    return accepted ? { id: task.job_id, state: 'running' } : null;
                });
                const reply = await stopTask(task);
                assert.ok(inFlight, 'the terminal event arrived before the reply');
                assert.strictEqual(inFlight.applied.status, 200, inFlight.applied.text);
                assert.strictEqual(inFlight.task.job_id, task.job_id, 'hold dispatch while the Stop reply is in flight');
                assert.strictEqual(inFlight.task.state, state);
                assert.strictEqual(inFlight.jobs, count);
                assert.strictEqual(reply.status, 409, reply.text); // Run's terminal state still wins
                const saved = await taskRow(task.id);
                assert.deepStrictEqual(saved.result, job.result);
                assert.strictEqual((await delivery()).json().duplicate, true);
                await assertUnsettled(approval);
                assert.ok(accepted ? saved.job_id === task.job_id : saved.job_id !== task.job_id);
                assert.strictEqual(jobSequence, count + Number(!accepted));
                assert.deepStrictEqual(await queuedNotes(task), [{ state: accepted ? 'queued' : 'delivered' }]);
            });
        }
    }

    for (const disposition of ['refused', 'missing', 'different job', 'transport failure']) {
        await check('Standalone Stop leaves an unconfirmed request actionable: ' + disposition, async () => {
            const task = await taskRow(await plainTask());
            const approval = await waiting(task.id);
            cancelResults.set(task.job_id, () => {
                if (disposition === 'refused') return { id: task.job_id, state: 'queued' };
                if (disposition === 'different job') return { id: 'another-job', state: 'cancelled' };
                if (disposition === 'missing') return null;
                throw new Error('fixture transport failure');
            });
            const reply = await stopTask(task);
            assert.strictEqual(reply.status, 409, reply.text);
            await assertUnsettled(approval);
            const state = disposition === 'transport failure' ? 'succeeded' : 'cancelled';
            const job = terminalJob(task, state);
            readResults.set(task.job_id, () => job);
            assert.strictEqual((await jobEnded(task, state)()).status, 200);
            assert.deepStrictEqual((await taskRow(task.id)).result, job.result);
            await assertUnsettled(approval);
        });
    }

    await check('A refused standalone Stop remains retryable; an accepted retry cannot be erased by another refusal', async () => {
        const task = await taskRow(await plainTask());
        const approval = await waiting(task.id);
        await queueNote(task);
        const count = jobSequence;
        cancelResults.set(task.job_id, () => null);
        assert.strictEqual((await stopTask(task)).status, 409);
        await assertUnsettled(approval);
        cancelResults.set(task.job_id, () => ({ id: task.job_id, state: 'running' }));
        assert.strictEqual((await stopTask(task)).status, 202);
        cancelResults.set(task.job_id, () => null);
        assert.strictEqual((await stopTask(task)).status, 202);
        readResults.set(task.job_id, () => ({ id: task.job_id, state: 'expired', result: null, error: { code: 'run.job.expired' } }));
        assert.strictEqual((await jobEnded(task, 'expired')()).status, 200);
        const saved = await taskRow(task.id);
        assert.strictEqual(saved.job_id, task.job_id);
        assert.strictEqual(saved.state, 'expired');
        assert.strictEqual(saved.result, null);
        assert.strictEqual(jobSequence, count);
        assert.deepStrictEqual(await queuedNotes(task), [{ state: 'queued' }]);
        await assertUnsettled(approval);
        const continued = await t.get('/api/v1/tasks/' + task.id + '/continue', { as: ada, json: { note: 'carry on deliberately' } });
        assert.strictEqual(continued.status, 200, continued.text);
        assert.notStrictEqual((await taskRow(task.id)).job_id, task.job_id);
        assert.strictEqual((await taskRow(task.id)).stop_job_id, null);
        assert.deepStrictEqual(await queuedNotes(task), [{ state: 'delivered' }]);
        assert.strictEqual(jobSequence, count + 1);
    });

    await check('An abandoned unconfirmed standalone Stop cannot hold the owner queue forever', async () => {
        const task = await taskRow(await plainTask());
        const approval = await waiting(task.id);
        await queueNote(task);
        const count = jobSequence;
        await db.exec('UPDATE run_tasks SET conductor_stop_requests = 1, stop_reply_deadline_ms = $2 WHERE id = $1', [task.id, t.ctx.store.now() - 1]);
        readResults.set(task.job_id, () => terminalJob(task, 'succeeded'));
        assert.strictEqual((await jobEnded(task, 'succeeded')()).status, 200);
        assert.notStrictEqual((await taskRow(task.id)).job_id, task.job_id);
        assert.strictEqual(jobSequence, count + 1);
        assert.deepStrictEqual(await queuedNotes(task), [{ state: 'delivered' }]);
        await assertUnsettled(approval);
    });

    for (const receipt of ['running', 'cancelled']) {
        await check('Standalone Stop confirms the same job when the event arrives before its ' + receipt + ' reply', async () => {
            const task = await taskRow(await plainTask());
            const answered = await waiting(task.id);
            const prior = await approvals.decide(task.id, answered.id, { decision: 'allow', decidedBy: ada.subject });
            const approval = await waiting(task.id);
            assert.notStrictEqual(answered.id, approval.id);
            cancelResults.set(task.job_id, async () => {
                readResults.set(task.job_id, () => terminalJob(task, 'cancelled'));
                const landed = await jobEnded(task, 'cancelled')();
                assert.strictEqual(landed.status, 200, landed.text);
                return { id: task.job_id, state: receipt };
            });
            const reply = await stopTask(task);
            assert.strictEqual(reply.status, 200, reply.text);
            await assertStop(approval);
            assert.deepStrictEqual(await stored(answered.id), prior);
        });
    }

    for (const state of ['succeeded', 'failed', 'expired', 'cancelled']) {
        await check('Conductor Stop preserves the terminal turn returned by Run: ' + state, async () => {
            const task = await taskRow(await makeConductor());
            await t.ctx.conductor.enqueue(task, { text: 'queued turn' });
            const approval = await waiting(task.id);
            const job = terminalJob(task, state);
            cancelResults.set(task.job_id, () => job);
            const reply = await t.get('/api/v1/conductor/' + task.id + '/stop', { as: ada, json: {} });
            assert.strictEqual(reply.status, 200, reply.text);
            const saved = await taskRow(task.id);
            assert.strictEqual(saved.outcome, 'stopped');
            assert.strictEqual(saved.state, 'cancelled', 'a closed conversation is cancelled; the turn keeps its own ending');
            const [turn, queued] = await db.many('SELECT * FROM codes_conductor_messages WHERE task_id = $1 ORDER BY n', [task.id]);
            assert.strictEqual(turn.state, { succeeded: 'done', failed: 'failed', expired: 'failed', cancelled: 'stopped' }[state]);
            assert.deepStrictEqual(turn.result, job.result);
            assert.strictEqual(turn.session, job.result.session);
            assert.strictEqual(queued.state, 'stopped');
            assert.strictEqual(queued.job_id, null);
            await assertStop(approval);
        });
    }

    await check('A pending conductor Stop saves a successful turn and closes its queue on delivery', async () => {
        const task = await taskRow(await makeConductor());
        await t.ctx.conductor.enqueue(task, { text: 'waiting for this turn' });
        const approval = await waiting(task.id);
        cancelResults.set(task.job_id, () => ({ id: task.job_id, state: 'running' }));
        const reply = await t.get('/api/v1/conductor/' + task.id + '/stop', { as: ada, json: {} });
        assert.strictEqual(reply.status, 202, reply.text);
        await assertUnsettled(approval);
        const job = terminalJob(task, 'succeeded');
        readResults.set(task.job_id, () => job);
        assert.strictEqual((await jobEnded(task, job.state)()).status, 200);
        const saved = await taskRow(task.id);
        assert.strictEqual(saved.state, 'cancelled', 'a closed conversation is cancelled; the turn keeps its own ending');
        assert.strictEqual(saved.outcome, 'stopped');
        const turns = await db.many('SELECT * FROM codes_conductor_messages WHERE task_id = $1 ORDER BY n', [task.id]);
        assert.deepStrictEqual(turns.map((m) => m.state), ['done', 'stopped']);
        assert.deepStrictEqual(turns[0].result, job.result);
        assert.strictEqual(turns[1].job_id, null);
        await assertStop(approval);
    });

    for (const state of ['succeeded', 'failed', 'expired']) {
        for (const eventFirst of [false, true]) {
            await check('Conductor retries incomplete terminal evidence, ' + state + (eventFirst ? ' before Stop reply' : ' after Stop reply'), async () => {
                const task = await taskRow(await makeConductor());
                await t.ctx.conductor.enqueue(task, { text: 'waiting for the terminal evidence' });
                const approval = await waiting(task.id);
                const count = jobSequence;
                const path = '/api/v1/conductor/' + task.id + '/stop';
                const deliver = jobEnded(task, state);
                const job = {
                    ...terminalJob(task, state),
                    result: state === 'succeeded' ? terminalJob(task, state).result : null,
                    error: state === 'succeeded' ? null : { code: 'run.job.' + state, detail: 'fixture terminal reason' },
                };
                const apply = async () => {
                    const invalid = [
                        () => null,
                        () => { throw new Error('fixture read error'); },
                        () => ({ ...job, id: 'other-job' }),
                        () => ({ ...job, state: 'running' }),
                        () => ({ ...job, state: state === 'failed' ? 'expired' : 'failed' }),
                        () => ({ ...job, project_id: 'different-project' }),
                        () => ({ ...job, requester: { id: 'different-owner' } }),
                    ];
                    if (state === 'succeeded') invalid.push(
                        () => ({ ...job, result: null }), () => ({ ...job, result: [] }), () => ({ ...job, result: 'not JSON' }),
                        () => ({ ...job, result: { session: 'metadata-only', tokens: 32, model: 'fixture' } }),
                        () => ({ ...job, result: { ok: true, session: 'metadata-only', log: [{ t: 'agent', agent: 'fixture' }] } }),
                        () => ({ ...job, result: { ok: false, session: 'only metadata and a status' } }),
                    );
                    const turns = () => db.many('SELECT * FROM codes_conductor_messages WHERE task_id = $1 ORDER BY n', [task.id]);
                    for (const read of invalid) {
                        readResults.set(task.job_id, read);
                        const refused = await deliver();
                        assert.strictEqual(refused.status, 503, refused.text);
                        assert.strictEqual(refused.json().code, 'codes.event_failed');
                        assert.strictEqual((await taskRow(task.id)).session_complete_at, null);
                        assert.deepStrictEqual((await turns()).map((m) => m.state), ['running', 'queued']);
                        await assertUnsettled(approval);
                    }
                    assert.strictEqual(await db.value('SELECT COUNT(*)::int FROM codes_events_inbox WHERE task_id = $1', [task.id]), 0);
                    readResults.set(task.job_id, () => job);
                    const applied = await deliver();
                    assert.strictEqual(applied.status, 200, applied.text);
                    assert.strictEqual(applied.json().duplicate, false);
                    assert.strictEqual((await deliver()).json().duplicate, true);
                };
                let appliedInCancel;
                cancelResults.set(task.job_id, async () => {
                    if (eventFirst) {
                        appliedInCancel = apply();
                        await appliedInCancel;
                        await assertUnsettled(approval);
                    }
                    return { id: task.job_id, state: 'running' };
                });
                const reply = await t.get(path, { as: ada, json: {} });
                if (eventFirst) await appliedInCancel;
                assert.strictEqual(reply.status, eventFirst ? 200 : 202, reply.text);
                if (!eventFirst) await apply();
                const saved = await taskRow(task.id);
                assert.strictEqual(saved.state, 'cancelled', 'a closed conversation is cancelled; the turn keeps its own ending');
                assert.strictEqual(saved.outcome, 'stopped');
                assert.strictEqual(saved.job_id, task.job_id);
                assert.deepStrictEqual(saved.result, job.result);
                if (job.error) assert.ok(saved.error.includes('fixture terminal reason'));
                assert.strictEqual(jobSequence, count);
                const turns = await db.many('SELECT * FROM codes_conductor_messages WHERE task_id = $1 ORDER BY n', [task.id]);
                assert.deepStrictEqual(turns.map((m) => m.state), [state === 'succeeded' ? 'done' : 'failed', 'stopped']);
                assert.deepStrictEqual(turns[0].result, job.result);
                assert.strictEqual(turns[1].job_id, null);
                await assertStop(approval);
            });
        }
    }

    await check('A conductor success event arriving inside Stop keeps the turn and never dispatches its queued successor', async () => {
        const task = await taskRow(await makeConductor());
        await t.ctx.conductor.enqueue(task, { text: 'queued successor' });
        const approval = await waiting(task.id);
        const job = terminalJob(task, 'succeeded');
        readResults.set(task.job_id, () => job);
        cancelResults.set(task.job_id, async () => {
            // A second Stop loses its reply while the first is still in flight.
            cancelResults.set(task.job_id, () => { throw new Error('fixture transport failure'); });
            const refused = await stopTask(task);
            assert.strictEqual(refused.status, 409, refused.text);
            await assertUnsettled(approval);
            const landed = await jobEnded(task, job.state)();
            assert.strictEqual(landed.status, 200, landed.text);
            return job;
        });
        const reply = await stopTask(task);
        assert.strictEqual(reply.status, 200, reply.text);
        const [turn, next] = await db.many('SELECT * FROM codes_conductor_messages WHERE task_id = $1 ORDER BY n', [task.id]);
        assert.strictEqual(turn.state, 'done');
        assert.deepStrictEqual(turn.result, job.result);
        assert.strictEqual(next.state, 'stopped');
        assert.strictEqual(next.job_id, null);
        await assertStop(approval);
    });

    await check('A refused conductor Stop leaves the conversation able to start its queued turn', async () => {
        const task = await taskRow(await makeConductor());
        await t.ctx.conductor.enqueue(task, { text: 'still wanted' });
        const approval = await waiting(task.id);
        cancelResults.set(task.job_id, () => { throw new Error('Run is unavailable'); });
        const reply = await stopTask(task);
        assert.strictEqual(reply.status, 409, reply.text);
        const job = terminalJob(task, 'succeeded');
        readResults.set(task.job_id, () => job);
        assert.strictEqual((await jobEnded(task, job.state)()).status, 200);
        assert.notStrictEqual((await taskRow(task.id)).job_id, task.job_id);
        await assertUnsettled(approval);
    });

    for (const state of ['succeeded', 'failed', 'expired', 'cancelled']) {
        for (const disposition of ['refused', 'missing', 'thrown']) {
            for (const eventFirst of [true, false]) {
                await check(`An unaccepted conductor Stop releases its turn exactly once: ${state}, ${disposition}, event ${eventFirst ? 'first' : 'last'}`, async () => {
                    const task = await taskRow(await makeConductor());
                    await t.ctx.conductor.enqueue(task, { text: 'keep this wanted turn' });
                    const approval = await waiting(task.id);
                    const count = jobSequence;
                    const job = terminalJob(task, state);
                    const deliver = jobEnded(task, state);
                    const turns = () => db.many('SELECT * FROM codes_conductor_messages WHERE task_id = $1 ORDER BY n', [task.id]);
                    readResults.set(task.job_id, () => job);
                    cancelResults.set(task.job_id, async () => {
                        if (eventFirst) {
                            const ended = await deliver();
                            assert.strictEqual(ended.status, 200, ended.text);
                            const held = await taskRow(task.id);
                            assert.strictEqual(held.state, state);
                            assert.strictEqual(held.outcome, null, 'terminal evidence alone makes no Stop decision');
                            assert.strictEqual(jobSequence, count);
                            assert.deepStrictEqual((await turns()).map((m) => m.state), ['running', 'queued']);
                            assert.strictEqual((await stopTask(task)).status, 202, 'a second press cannot close an unconfirmed Stop');
                            await assertUnsettled(approval);
                        }
                        if (disposition === 'refused') return { id: task.job_id, state: 'queued' };
                        if (disposition === 'missing') return null;
                        throw new Error('inert transport failure');
                    });
                    const refused = await stopTask(task);
                    assert.strictEqual(refused.status, 409, refused.text);
                    if (!eventFirst) assert.strictEqual((await deliver()).status, 200);
                    assert.strictEqual((await deliver()).json().duplicate, true);
                    const [ended, successor] = await turns();
                    assert.strictEqual(ended.state, state === 'succeeded' ? 'done' : state === 'cancelled' ? 'stopped' : 'failed');
                    assert.deepStrictEqual(ended.result, job.result);
                    assert.strictEqual(successor.state, 'running');
                    assert.ok(successor.job_id && successor.job_id !== task.job_id);
                    assert.strictEqual(jobSequence, count + 1);
                    await t.ctx.tasks.afterEnd(task.id, task.job_id);
                    assert.strictEqual(jobSequence, count + 1);
                    await assertUnsettled(approval);
                    const saved = await taskRow(task.id);
                    assert.strictEqual(saved.outcome, null);
                    assert.strictEqual(saved.conductor_stop_requests, 0);
                    assert.strictEqual(saved.stop_reply_deadline_ms, null);
                });
            }
        }
    }

    await check('A conductor terminal result waits for all replies; the last refusal releases one turn', async () => {
        const task = await taskRow(await makeConductor());
        const approval = await waiting(task.id);
        await t.ctx.conductor.enqueue(task, { text: 'wait for all Stop receipts' });
        const count = jobSequence;
        const gotFirst = latch(), gotSecond = latch(), declineFirst = latch(), declineSecond = latch();
        let calls = 0;
        cancelResults.set(task.job_id, async () => {
            if (++calls === 1) { gotFirst.open(); await declineFirst.promise; }
            else { gotSecond.open(); await declineSecond.promise; }
            return null;
        });
        const first = stopTask(task);
        await gotFirst.promise;
        const second = stopTask(task);
        await gotSecond.promise;
        try {
            readResults.set(task.job_id, () => terminalJob(task, 'succeeded'));
            assert.strictEqual((await jobEnded(task, 'succeeded')()).status, 200);
            declineFirst.open();
            assert.strictEqual((await first).status, 409);
            assert.strictEqual(jobSequence, count);
            await assertUnsettled(approval);
            declineSecond.open();
            assert.strictEqual((await second).status, 409);
            assert.strictEqual(jobSequence, count + 1);
            await assertUnsettled(approval);
        } finally { declineFirst.open(); declineSecond.open(); await Promise.all([first, second]); }
    });

    for (const result of [
        { ok: true, summary: '', files: [], patch: '', log: [] },
        { ok: true, log: [{ t: 'done', ok: true, text: '' }] },
        { ok: true, proof: { items: [{ kind: 'test', label: 'inert proof', ok: true, summary: 'ran' }] } },
        { ok: false, summary: '', error: 'the runner returned its complete failure result', log: [{ t: 'done', ok: false, text: '' }] },
    ]) {
        await check('Complete no-text results land unchanged through both refresh and delivered evidence', async () => {
            for (const eventFirst of [true, false]) {
                const task = await taskRow(await makeConductor());
                const deliver = jobEnded(task, 'succeeded');
                const job = { id: task.job_id, state: 'succeeded', result };
                if (eventFirst) {
                    readResults.set(task.job_id, () => job);
                    assert.strictEqual((await deliver()).status, 200);
                    assert.strictEqual((await deliver()).json().duplicate, true);
                } else {
                    await t.ctx.tasks.applyJob(task, { ...job, result: { ok: true, session: 'metadata-only' } });
                    assert.strictEqual((await taskRow(task.id)).result, null);
                    await t.ctx.tasks.applyJob(task, job);
                }
                const saved = await taskRow(task.id);
                assert.strictEqual(saved.state, 'succeeded');
                assert.deepStrictEqual(saved.result, result);
                const turn = await db.one('SELECT state, result FROM codes_conductor_messages WHERE job_id = $1', [task.job_id]);
                assert.deepStrictEqual(turn, { state: 'done', result });
            }
        });
    }

    await check('Stop finalizes a natural goal result without starting its independent verifier', async () => {
        const args = parseArgs(JSON.stringify({ repo: REPO, prompt: 'write a short fixture note', permission: 'edit',
            goal: { goal: 'Write a short fixture note.', check: { kind: 'command', value: 'test -s notes.txt' } },
        }), {});
        const task = await taskRow((await t.ctx.tasks.start({ subject: ada.subject, project: PROJECT, args })).id);
        const count = jobSequence;
        const checks = verifiedGoals;
        cancelResults.set(task.job_id, () => ({ id: task.job_id, state: 'running' }));
        assert.strictEqual((await stopTask(task)).status, 202);
        const job = terminalJob(task, 'succeeded');
        job.result.goal = { proposal: 'The fixture note is ready.', check_output: 'ok', evidence: 'ordinary fixture evidence' };
        readResults.set(task.job_id, () => job);
        assert.strictEqual((await jobEnded(task, 'succeeded')()).status, 200);
        const saved = await taskRow(task.id);
        assert.strictEqual(saved.state, 'succeeded');
        assert.strictEqual(saved.outcome, 'unfinished');
        assert.strictEqual(saved.end_state, 'waiting');
        assert.deepStrictEqual(saved.result, job.result);
        assert.strictEqual(verifiedGoals, checks, 'Stop cannot fund a new independent check');
        assert.strictEqual(jobSequence, count);
    });

    await check('A metadata-only Stop receipt neither closes the queue nor consumes the later actual answer', async () => {
        const task = await taskRow(await makeConductor());
        const approval = await waiting(task.id);
        await t.ctx.conductor.enqueue(task, { text: 'a wanted successor after the real result' });
        const count = jobSequence;
        cancelResults.set(task.job_id, () => ({ id: task.job_id, state: 'succeeded', result: { ok: true, session: 'no answer' } }));
        const refused = await stopTask(task);
        assert.strictEqual(refused.status, 409, refused.text);
        assert.strictEqual(jobSequence, count);
        await assertUnsettled(approval);
        const job = terminalJob(task, 'succeeded');
        readResults.set(task.job_id, () => job);
        const deliver = jobEnded(task, 'succeeded');
        assert.strictEqual((await deliver()).status, 200);
        assert.strictEqual((await deliver()).json().duplicate, true);
        assert.strictEqual(jobSequence, count + 1);
        assert.deepStrictEqual((await db.one('SELECT result FROM codes_conductor_messages WHERE job_id = $1', [task.job_id])).result, job.result);
        await assertUnsettled(approval);
    });

    await check('A previous job document cannot finish the current conductor turn', async () => {
        const task = await taskRow(await makeConductor());
        await t.ctx.tasks.applyJob(task, { ...terminalJob(task, 'succeeded'), id: 'previous-job' });
        const saved = await taskRow(task.id);
        assert.strictEqual(saved.state, task.state);
        assert.strictEqual(saved.result, null);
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
        const task = await taskRow(id);
        const job = terminalJob(task, 'succeeded');
        await t.ctx.tasks.applyJob(task, job);
        const turn = await db.one('SELECT * FROM codes_conductor_messages WHERE task_id = $1', [id]);
        const res = await t.get('/api/v1/conductor/' + id + '/stop', { as: ada, json: {} });
        assert.strictEqual(res.status, 200, res.text);
        assert.strictEqual((await taskRow(id)).outcome, 'stopped');
        assert.strictEqual(res.json().task.state, 'cancelled');
        assert.deepStrictEqual(await db.one('SELECT * FROM codes_conductor_messages WHERE task_id = $1', [id]), turn);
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
        const entered = latch(), release = latch();
        const task = await taskRow(id);
        let reachedRun = false;
        cancelResults.set(task.job_id, () => {
            reachedRun = true;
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
            // Stop now claims the task before contacting Run. Let it contend for the lock without
            // withholding the in-flight approval until the (necessarily later) external call.
            await new Promise((resolve) => setImmediate(resolve));
            assert.strictEqual(reachedRun, false, 'the approval still has the task lock');
            release.open();
            const [made, stop] = await Promise.all([pending, stopped]);
            assert.strictEqual(reachedRun, true);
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

    // Review of 0f718a48, point 2: Stop answers 202 and the attempt stays live while Run cancels it. A message taken then
    // would be answered 202 and never run (Run's confirmation closes the task, its queue with it): it is refused, as a
    // message to a stopped task is, while Run has not answered the Stop yet and after it accepted it.
    await check('A message while a standalone Stop waits for Run, or after Run accepted it, is refused, never taken and dropped', async () => {
        const task = await taskRow(await plainTask());
        const entered = latch(), answer = latch();
        cancelResults.set(task.job_id, () => { entered.open(); return answer.promise; });
        const stopping = stopTask(task);
        try {
            await entered.promise;
            const during = await t.get('/api/v1/tasks/' + task.id + '/message', { as: ada, json: { text: 'sent while Run is asked to stop' } });
            assert.strictEqual(during.status, 409, during.text);
        } finally { answer.open(null); } // Run did not confirm: the Stop no longer holds the task
        assert.strictEqual((await stopping).status, 409);
        await queueNote(task); // taken again once nothing holds it
        cancelResults.set(task.job_id, () => ({ id: task.job_id, state: 'running' }));
        assert.strictEqual((await stopTask(task)).status, 202);
        const after = await t.get('/api/v1/tasks/' + task.id + '/message', { as: ada, json: { text: 'sent after Run accepted the Stop' } });
        assert.strictEqual(after.status, 409, after.text);
        const viaRun = await t.get('/api/v1/runs/' + task.id + '/messages', { as: ada, json: { text: 'the Run API path' } });
        assert.strictEqual(viaRun.status, 409, viaRun.text);
        assert.strictEqual(viaRun.json().code, 'agents.run_closed', viaRun.text);
        assert.deepStrictEqual(await queuedNotes(task), [{ state: 'queued' }], 'only the message sent before the Stop was taken');
        readResults.set(task.job_id, () => ({ id: task.job_id, state: 'cancelled', result: null }));
        assert.strictEqual((await jobEnded(task, 'cancelled')()).status, 200);
        assert.strictEqual((await taskRow(task.id)).outcome, 'stopped');
        const closed = await t.get('/api/v1/tasks/' + task.id + '/message', { as: ada, json: { text: 'sent after the stop' } });
        assert.strictEqual(closed.status, 409, closed.text);
    });

    await check('A message to a conductor whose Stop Run accepted is refused, never queued behind the closing turn', async () => {
        const task = await taskRow(await makeConductor());
        cancelResults.set(task.job_id, () => ({ id: task.job_id, state: 'running' }));
        assert.strictEqual((await t.get('/api/v1/conductor/' + task.id + '/stop', { as: ada, json: {} })).status, 202);
        const before = await db.many('SELECT id FROM codes_conductor_messages WHERE task_id = $1', [task.id]);
        const msg = await t.get('/api/v1/conductor/' + task.id + '/messages', { as: ada, json: { text: 'sent while it stops' } });
        assert.strictEqual(msg.status, 409, msg.text);
        const form = await formPost('/tasks/' + task.id + '/messages', ada, { text: 'sent from the page while it stops' });
        assert.strictEqual(form.status, 303);
        assert.match(decodeURIComponent(form.headers.get('location') || ''), /error=this conductor is being stopped/);
        assert.deepStrictEqual(await db.many('SELECT id FROM codes_conductor_messages WHERE task_id = $1', [task.id]), before, 'no message was written');
    });

    // Review of 0f718a48, point 3: a closed conversation reads as stopped wherever its state is read, the Dock included.
    for (const state of ['succeeded', 'failed']) {
        await check('Closing an idle conversation whose last turn ' + state + ' shows it stopped, in the Dock too', async () => {
            const id = await makeConductor();
            const task = await taskRow(id);
            await t.ctx.tasks.applyJob(task, terminalJob(task, state));
            const turn = await db.one('SELECT * FROM codes_conductor_messages WHERE task_id = $1', [id]);
            assert.strictEqual(turn.state, state === 'succeeded' ? 'done' : 'failed');
            const res = await t.get('/api/v1/conductor/' + id + '/stop', { as: ada, json: {} });
            assert.strictEqual(res.status, 200, res.text);
            const saved = await taskRow(id);
            assert.deepStrictEqual([saved.state, saved.outcome, res.json().task.state], ['cancelled', 'stopped', 'cancelled']);
            assert.strictEqual(require('../server/domain/task-summary').summarize([saved])[0].status, 'stopped');
            assert.deepStrictEqual(await db.one('SELECT * FROM codes_conductor_messages WHERE task_id = $1', [id]), turn, 'the last turn keeps its own ending');
            const updates = await db.many("SELECT payload->>'state' AS state FROM codes_outbox WHERE topic = 'codes.task.updated' AND payload->>'task_id' = $1 ORDER BY created_at, event_id", [id]);
            assert.strictEqual(updates.at(-1).state, 'cancelled', 'codes.task.updated says it was cancelled');
        });
    }

    await t.close();
    done();
})().catch((e) => { process.stderr.write((e.stack || String(e)) + '\n'); process.exit(1); });
