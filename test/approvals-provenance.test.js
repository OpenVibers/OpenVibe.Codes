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
const { boot, check, done } = require('./helpers/boot');

const NODE = 'lnk_01J8Z3Q4R5S6T7V8W9X0Y1Z2N2';
const REPO = 'https://github.com/OpenVibers/OpenVibe.Codes';
const PROJECT = 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1';

(async () => {
    const cancelledJobs = new Set();
    const run = {
        enabled: true,
        async submit() { return { id: 'job_01J8Z3Q4R5S6T7V8W9X0Y1Z2M99', state: 'queued' }; },
        async read(jobId) { return cancelledJobs.has(jobId) ? { id: jobId, state: 'cancelled' } : { id: jobId, state: 'running' }; },
        async cancel(jobId) { if (jobId) cancelledJobs.add(jobId); return { state: 'cancelled' }; },
    };
    const t = await boot({ run, notify: { enabled: true, async push() { return { sent: true }; } } });
    const db = t.ctx.store.db;
    const approvals = t.ctx.approvals;
    const ada = t.network.addUser('ada');
    const bob = t.network.addUser('bob');
    t.network.addNode(ada.subject, { principal: NODE, node_id: 'node_ada', name: 'ada-laptop', status: 'active', last_seen_at: new Date().toISOString() });
    t.bot.addMachine({ id: 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2N2', node_id: NODE, name: 'ada-laptop', online: true });
    const stored = (id) => db.maybe('SELECT * FROM codes_approvals WHERE id = $1', [id]);
    const formPost = (path, who, form) => t.get(path, { as: who, method: 'POST', headers: { 'sec-fetch-site': 'same-origin' }, form });
    const makeConductor = async () => {
        const created = await t.get('/api/v1/conductor', { as: ada, json: { folder: '/home/ada/openvibe', machine: NODE, safety: 'ask' } });
        assert.strictEqual(created.status, 201, created.text);
        return created.json().task.id;
    };
    const waiting = async (taskId) => {
        const row = await approvals.create({ task: { id: taskId, subject: ada.subject }, tool: 'Bash', input: { command: 'rm -rf build' } });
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

    await t.close();
    done();
})().catch((e) => { process.stderr.write((e.stack || String(e)) + '\n'); process.exit(1); });
