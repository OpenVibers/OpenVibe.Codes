'use strict';
/**
 * AI at work (plan-ai-activity-1217): the minute an activity belongs to is the minute the work ended in, not the
 * minute the result was read. A task that finished at 10:04 and was read at 10:14 belongs to 10:04, or the
 * network's rollups put the work in the wrong hour.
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
    const minuteOf = (iso) => new Date(Math.floor(Date.parse(iso) / 60000) * 60000).toISOString();
    const rowOf = (id) => db.one('SELECT * FROM run_tasks WHERE id = $1', [id]);
    const end = (row, state, timings) => t.ctx.tasks.applyEvent(row, { state, timings });

    /** A task that is public: only public work is counted. */
    async function publicTask(prompt) {
        const args = parseArgs(JSON.stringify({ repo: 'https://github.com/Octocat/Hello-World', prompt, permission: 'edit' }));
        const task = await t.ctx.tasks.start({ subject: ada.subject, project, args });
        await t.ctx.sharing.shares.setAudience(viewer, { service: 'codes', kind: 'task', id: task.id }, 'public');
        return task;
    }

    try {
        await check('the activity belongs to the minute the work ended in', async () => {
            const before = (await activities()).length;
            const finishedAt = ago(600);   // ten minutes ago: the result is read now, the work ended then
            const task = await publicTask('Fix the typo');
            const row = await rowOf(task.id);
            await end(row, 'succeeded', { started_at: ago(1200), finished_at: finishedAt });
            const rows = await activities();
            assert.strictEqual(rows.length, before + 1, 'the finished task is counted');
            assert.strictEqual(rows[rows.length - 1].payload.at, minuteOf(finishedAt), 'the minute is the one the work ended in');
            assert.notStrictEqual(rows[rows.length - 1].payload.at, minuteOf(new Date().toISOString()), 'and not the minute the result was read');
        });

        await check('a task that ended without a finish time belongs to the minute it ended', async () => {
            const before = (await activities()).length;
            const task = await publicTask('Fix another typo');
            const row = await rowOf(task.id);
            await end(row, 'succeeded', { started_at: ago(120) });
            const rows = await activities();
            assert.strictEqual(rows.length, before + 1, 'the finished task is counted');
            const at = rows[rows.length - 1].payload.at;
            assert.ok(Math.abs(Date.parse(at) - Date.parse(new Date().toISOString())) < 60000, 'the minute the ending was written in');
        });

        await check('a delivery without a finish time takes the one the job reported', async () => {
            const before = (await activities()).length;
            const finishedAt = ago(600);   // Run's job says it ended ten minutes ago; the event itself says nothing
            const task = await publicTask('Fix a typo the event forgot to date');
            const row = await rowOf(task.id);
            await t.ctx.tasks.applyEvent(row, {
                state: 'succeeded', timings: { started_at: ago(1200) },
                job: { id: row.job_id, state: 'succeeded', result: null, timings: { started_at: ago(1200), finished_at: finishedAt } },
            });
            const rows = await activities();
            assert.strictEqual(rows.length, before + 1, 'the finished task is counted');
            assert.strictEqual(rows[rows.length - 1].payload.at, minuteOf(finishedAt), 'the minute the job ended in, not the minute it was read');
            assert.strictEqual(rows[rows.length - 1].payload.counts.minutes, 10, 'and the ten minutes it ran');
            const ended = await rowOf(task.id);
            assert.strictEqual(new Date(ended.finished_at).toISOString(), new Date(finishedAt).toISOString(), 'the task keeps the job\u2019s own finish time');
        });

        await check('an ending nobody dated counts the action and no minutes', async () => {
            const before = (await activities()).length;
            const task = await publicTask('Fix a typo recovered hours later');
            const row = await rowOf(task.id);
            // Started three hours ago, the ending reaches Codes now with no finish time at all (the recovery read):
            // the delay of the delivery is not work, so it is not counted as minutes.
            await end(row, 'succeeded', { started_at: ago(3 * 3600) });
            const rows = await activities();
            assert.strictEqual(rows.length, before + 1, 'the task is still counted');
            const counts = rows[rows.length - 1].payload.counts;
            assert.strictEqual(counts.actions, 1);
            assert.ok(!('minutes' in counts), 'no minutes are counted for a duration nobody measured: ' + JSON.stringify(counts));
            const { validate } = require('openvibe-contracts');
            assert.ok(validate('ai.activity@1', rows[rows.length - 1].payload).valid, 'the payload still matches the contract');
        });
    } finally {
        await t.close();
    }
    done();
})();
