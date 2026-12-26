'use strict';
/**
 * AI at work (plan-ai-activity-1217): the work of one task is counted once. A redelivery of the same ending, a
 * continue that starts a new attempt and the recovery fallback all reach the same task again, and it stays one
 * count. A new attempt never inherits the start time of the attempt before it: the minutes of an attempt are its
 * own. The states a task can end in are all covered here: success, failure, cancellation, expiry and an ending
 * without any timestamp.
 */
const assert = require('assert');
const { parseArgs } = require('../harness/job');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    let jobs = 0;
    const run = {
        enabled: true,
        async submit() {
            jobs += 1;
            return { id: 'job_01J8Z3Q4R5S6T7V8W9X0Y1Z2' + String(jobs).padStart(2, '0'), state: 'queued' };
        },
        async read(jobId) { return { id: jobId, state: 'queued', result: null, error: null, timings: {} }; },
        async cancel() { return { state: 'cancelled' }; },
        async streamUrl() { throw new Error('not used'); },
    };
    const t = await boot({ run });
    const db = t.ctx.store.db;
    const ada = t.network.addUser('ada');
    const project = 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1';
    const activities = () => db.many("SELECT * FROM codes_outbox WHERE topic = 'ai.activity'");
    const viewer = { subject: { type: 'user', id: ada.subject } };
    const ago = (seconds) => new Date(Date.now() - seconds * 1000).toISOString();
    const now = () => new Date().toISOString();
    const rowOf = (id) => db.one('SELECT * FROM run_tasks WHERE id = $1', [id]);
    const end = (row, state, timings) => t.ctx.tasks.applyEvent(row, { state, timings });

    /** A task that is public: only public work is counted (test/ai-activity-public.test.js carries the rest). */
    async function publicTask(prompt) {
        const args = parseArgs(JSON.stringify({ repo: 'https://github.com/Octocat/Hello-World', prompt, permission: 'edit' }));
        const task = await t.ctx.tasks.start({ subject: ada.subject, project, args });
        await t.ctx.sharing.shares.setAudience(viewer, { service: 'codes', kind: 'task', id: task.id }, 'public');
        return task;
    }

    try {
        await check('a task that ran and ended is counted once', async () => {
            const before = (await activities()).length;
            const task = await publicTask('Fix the typo');
            const row = await rowOf(task.id);
            await end(row, 'succeeded', { started_at: ago(90), finished_at: now() });
            const rows = await activities();
            assert.strictEqual(rows.length, before + 1, 'the finished task is counted');
            assert.strictEqual(rows[rows.length - 1].payload.counts.minutes, 2, 'the ninety seconds it took, in whole minutes');
        });

        await check('the same ending delivered twice is counted once', async () => {
            const before = (await activities()).length;
            const task = await publicTask('Fix the typo again');
            const row = await rowOf(task.id);
            await end(row, 'succeeded', { started_at: ago(90), finished_at: now() });
            assert.strictEqual((await activities()).length, before + 1, 'the first ending is counted');
            const again = await rowOf(task.id);
            await end(again, 'succeeded', { started_at: ago(90), finished_at: now() });
            assert.strictEqual((await activities()).length, before + 1, 'the redelivery adds nothing');
        });

        await check('a task that failed is counted once', async () => {
            const before = (await activities()).length;
            const task = await publicTask('Break the typo');
            const row = await rowOf(task.id);
            await end(row, 'failed', { started_at: ago(90), finished_at: now() });
            assert.strictEqual((await activities()).length, before + 1, 'the failed task is counted');
        });

        await check('a task that was stopped is not counted', async () => {
            const before = (await activities()).length;
            const task = await publicTask('Stop the typo');
            const row = await rowOf(task.id);
            await end(row, 'running', { started_at: ago(90) });
            await end(await rowOf(task.id), 'cancelled', { finished_at: now() });
            assert.strictEqual((await activities()).length, before, 'a task that was stopped is not work that ended');
        });

        await check('a task that expired is not counted', async () => {
            const before = (await activities()).length;
            const task = await publicTask('Expire the typo');
            const row = await rowOf(task.id);
            await end(row, 'expired', { finished_at: now() });
            assert.strictEqual((await activities()).length, before, 'a task no machine took is not work that ended');
        });

        await check('a task that ended without a start time is not counted', async () => {
            const before = (await activities()).length;
            const task = await publicTask('End the typo without a clock');
            const row = await rowOf(task.id);
            await end(row, 'succeeded', {});
            const ended = await rowOf(task.id);
            assert.strictEqual(ended.started_at, null, 'the task never started, so it has no start time');
            assert.strictEqual((await activities()).length, before, 'work without a start time is not counted');
        });

        await check('a continued task is counted once', async () => {
            const before = (await activities()).length;
            const task = await publicTask('Carry the typo on');
            const row = await rowOf(task.id);
            await end(row, 'succeeded', { started_at: ago(90), finished_at: now() });
            assert.strictEqual((await activities()).length, before + 1, 'the first attempt is counted');
            const carried = await t.ctx.tasks.continueTask(row);
            assert.ok(!carried.error, 'the task was carried on: ' + JSON.stringify(carried.error));
            const after = await rowOf(task.id);
            assert.strictEqual(after.state, 'queued', 'the new attempt is waiting');
            await end(after, 'succeeded', { started_at: ago(30), finished_at: now() });
            assert.strictEqual((await activities()).length, before + 1, 'the same task is still counted once');
        });

        await check('a new attempt does not inherit the start time of the one before it', async () => {
            const task = await publicTask('Carry the typo on again');
            const row = await rowOf(task.id);
            await end(row, 'succeeded', { started_at: ago(90), finished_at: now() });
            const carried = await t.ctx.tasks.continueTask(row);
            assert.ok(!carried.error, 'the task was carried on: ' + JSON.stringify(carried.error));
            const after = await rowOf(task.id);
            assert.strictEqual(after.started_at, null, 'the new attempt starts the clock again');
            const startedAt = ago(30);
            await end(after, 'succeeded', { started_at: startedAt, finished_at: now() });
            const ended = await rowOf(task.id);
            assert.ok(Math.abs(new Date(ended.started_at).getTime() - new Date(startedAt).getTime()) < 1000,
                'the new attempt has its own start time');
        });
    } finally {
        await t.close();
    }
    done();
})();
