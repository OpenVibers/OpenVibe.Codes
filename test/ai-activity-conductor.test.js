'use strict';
/**
 * AI at work (plan-ai-activity-1217): a conductor is never counted, on its first turn or any later one. Only public
 * work is counted, and the proof is the task's own share row; a conductor never gets one (only tasks.start registers a
 * task with the sharing system, and "apply to all" moves rows that exist), so the sharing system cannot make it public
 * and the gate refuses every one of its turns. There are no later turns' minutes to lose.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

const NODE = 'lnk_01J8Z3Q4R5S6T7V8W9X0Y1Z2N1';
const DEVICE = 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2N1';

(async () => {
    let counter = 0;
    const run = {
        enabled: true,
        async submit() {
            counter++;
            return { id: `job_01J8Z3Q4R5S6T7V8W9X0Y1Z2K${String(counter).padStart(2, '0')}`, state: 'queued' };
        },
        async read(jobId) { return { id: jobId, state: 'running' }; },
        async cancel(jobId) { return { id: jobId, state: 'cancelled' }; },
        async streamUrl() { throw new Error('no stream in this test'); },
    };
    const t = await boot({ run });
    const db = t.ctx.store.db;
    const ada = t.network.addUser('ada');
    t.network.addNode(ada.subject, { principal: NODE, node_id: 'node_ada', name: 'ada-laptop', status: 'active', last_seen_at: new Date().toISOString() });
    t.bot.addMachine({ id: DEVICE, node_id: NODE, name: 'ada-laptop', online: true });

    const post = (path, body) => t.get(path, { as: ada, json: body });
    const rowOf = (id) => db.one('SELECT * FROM run_tasks WHERE id = $1', [id]);
    const activities = () => db.many("SELECT * FROM codes_outbox WHERE topic = 'ai.activity'");
    const ago = (seconds) => new Date(Date.now() - seconds * 1000).toISOString();
    const viewer = { subject: { type: 'user', id: ada.subject } };
    /** A turn's ending as the events consumer applies it, with the timings Run reports, then the next turn. */
    const endTurn = async (id, startedAgo, finishedAgo) => {
        const row = await rowOf(id);
        const job = { id: row.job_id, state: 'succeeded', result: { ok: true, summary: 'Done.', log: [] }, timings: { started_at: ago(startedAgo), finished_at: ago(finishedAgo) } };
        const updated = await t.ctx.tasks.applyEvent(row, { state: 'succeeded', job, error: null, timings: job.timings });
        return await t.ctx.tasks.afterEnd(updated.id);
    };

    try {
        await check('a conductor has no share row, so the owner cannot make it public', async () => {
            // Ada's default audience for new tasks is public, and she asks to move all her tasks there too.
            await t.ctx.sharing.setDefault(ada.subject, 'public', { applyAll: true });
            const res = await post('/api/v1/conductor', { folder: '/home/ada/openvibe', machine: NODE, model: 'opus', safety: 'ask' });
            assert.strictEqual(res.status, 201, res.text);
            const taskId = res.json().task.id;
            assert.strictEqual(await t.ctx.sharing.audienceOf(taskId), null, 'the sharing system does not know the conductor');
            await assert.rejects(t.ctx.sharing.shares.setAudience(viewer, { service: 'codes', kind: 'task', id: taskId }, 'public'),
                /not found/i, 'and the Share sheet cannot make it public');
            await t.ctx.sharing.setDefault(ada.subject, 'public', { applyAll: true });
            assert.strictEqual(await t.ctx.sharing.audienceOf(taskId), null, '"apply to all" does not reach it either');

            // So neither its first turn nor a later one is counted.
            const message = await post(`/api/v1/conductor/${taskId}/messages`, { text: 'now the second piece' });
            assert.strictEqual(message.status, 201, message.text);
            await endTurn(taskId, 1800, 1500);
            assert.strictEqual((await rowOf(taskId)).state, 'queued', 'the second turn is on its way');
            await endTurn(taskId, 590, 0);
            assert.strictEqual((await rowOf(taskId)).state, 'succeeded', 'both turns ended');
            assert.strictEqual((await activities()).length, 0, 'no turn of a conductor is counted');
            assert.strictEqual((await rowOf(taskId)).activity_counted_at, null, 'and no marker stops a later turn');
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { process.stderr.write(`${(e && e.stack) || e}\n`); process.exit(1); });
