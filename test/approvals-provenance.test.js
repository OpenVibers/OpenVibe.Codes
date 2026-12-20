'use strict';

/**
 * Item 52 (AL1): approval provenance. A decision row said allow/deny, when and the person's message — but not
 * who decided or from where (the task page, the inbox, the API, or the conductor stopping). The API log line
 * knew ("by <subject>"); the record did not. decided_by / decided_via now travel with the decision, first
 * answer still wins, and another person still cannot decide at all.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

const NODE = 'lnk_01J8Z3Q4R5S6T7V8W9X0Y1Z2N2';

(async () => {
    const run = {
        enabled: true,
        async submit() { return { id: 'job_01J8Z3Q4R5S6T7V8W9X0Y1Z2M99', state: 'queued' }; },
        async read(jobId) { return { id: jobId, state: 'running' }; },
        async cancel() { return { state: 'cancelled' }; },
    };
    const t = await boot({ run, notify: { enabled: true, async push() { return { sent: true }; } } });
    const db = t.ctx.store.db;
    const approvals = t.ctx.approvals;
    const ada = t.network.addUser('ada');
    const bob = t.network.addUser('bob');
    t.network.addNode(ada.subject, { principal: NODE, node_id: 'node_ada', name: 'ada-laptop', status: 'active', last_seen_at: new Date().toISOString() });
    t.bot.addMachine({ id: 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2N2', node_id: NODE, name: 'ada-laptop', online: true });
    const created = await t.get('/api/v1/conductor', { as: ada, json: { folder: '/home/ada/openvibe', machine: NODE, safety: 'ask' } });
    assert.strictEqual(created.status, 201, created.text);
    const taskId = created.json().task.id;
    const task = { id: taskId, subject: ada.subject };
    const stored = (id) => db.maybe('SELECT * FROM codes_approvals WHERE id = $1', [id]);

    await check('an API decision records who decided and from where, and present() shows it', async () => {
        const row = await approvals.create({ task, tool: 'Bash', input: { command: 'rm -rf build' } });
        assert.ok(!('decided_by' in approvals.present(row)), 'a waiting approval has no provenance yet');
        const res = await t.get(`/api/v1/approvals/${row.id}`, { as: ada, json: { decision: 'allow' } });
        assert.strictEqual(res.status, 200, res.text);
        assert.strictEqual(res.json().decided_by, ada.subject);
        assert.strictEqual(res.json().decided_via, 'api');
        const s = await stored(row.id);
        assert.strictEqual(s.decided_by, ada.subject);
        assert.strictEqual(s.decided_via, 'api');
    });

    await check('the first answer wins, provenance included', async () => {
        const row = await approvals.create({ task, tool: 'Bash', input: { command: 'make deploy' } });
        await t.get(`/api/v1/approvals/${row.id}`, { as: ada, json: { decision: 'allow' } });
        const again = await t.get(`/api/v1/approvals/${row.id}`, { as: ada, json: { decision: 'deny' } });
        assert.strictEqual(again.json().decision, 'allow');
        assert.strictEqual(again.json().decided_by, ada.subject);
        assert.strictEqual(again.json().decided_via, 'api');
    });

    await check('another person cannot decide, and nothing is recorded', async () => {
        const row = await approvals.create({ task, tool: 'Write', input: { file_path: '/etc/hosts' } });
        const res = await t.get(`/api/v1/approvals/${row.id}`, { as: bob, json: { decision: 'allow' } });
        assert.strictEqual(res.status, 404, res.text);
        const s = await stored(row.id);
        assert.strictEqual(s.decision, null);
        assert.strictEqual(s.decided_by, null);
        await approvals.decide(taskId, row.id, { decision: 'deny', decidedBy: ada.subject, decidedVia: 'task' });
    });

    await check('a task-page decision records via=task', async () => {
        const row = await approvals.create({ task, tool: 'Bash', input: { command: 'make release' } });
        await approvals.decide(taskId, row.id, { decision: 'deny', decidedBy: ada.subject, decidedVia: 'task' });
        const s = await stored(row.id);
        assert.strictEqual(s.decided_by, ada.subject);
        assert.strictEqual(s.decided_via, 'task');
    });

    await check('an unknown surface is not recorded as one', async () => {
        const row = await approvals.create({ task, tool: 'Bash', input: { command: 'make test' } });
        await approvals.decide(taskId, row.id, { decision: 'allow', decidedBy: ada.subject, decidedVia: 'carrier-pigeon' });
        const s = await stored(row.id);
        assert.strictEqual(s.decided_by, ada.subject);
        assert.strictEqual(s.decided_via, null);
    });

    await check('stopping the conductor records its own provenance', async () => {
        const row = await approvals.create({ task, tool: 'Bash', input: { command: 'make ship' } });
        await approvals.stop(taskId);
        const s = await stored(row.id);
        assert.strictEqual(s.decision, 'deny');
        assert.strictEqual(s.decided_by, 'conductor');
        assert.strictEqual(s.decided_via, 'stop');
    });

    await t.close();
    done();
})().catch((e) => { process.stderr.write((e.stack || String(e)) + '\n'); process.exit(1); });
