'use strict';
/**
 * AI at work (plan-ai-activity-1217): only work that is public is counted. A task that is private, shared with a
 * link or with named people, whose share was revoked, or that the sharing system does not know at all is never
 * counted - not even as a number. The proof is the task's own share row: without a row that says "public", the
 * work of a task stays in Codes.
 */
const assert = require('assert');
const { parseArgs } = require('../harness/job');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    let readState = 'succeeded';
    let jobs = 0;
    const run = {
        enabled: true,
        async submit() {
            jobs += 1;
            return { id: 'job_01J8Z3Q4R5S6T7V8W9X0Y1Z2' + String(jobs).padStart(2, '0'), state: 'queued' };
        },
        async read(jobId) {
            return {
                // A finished job carries the runner's result document: a success without one is not an ending yet.
                id: jobId, state: readState, result: readState === 'succeeded' ? { ok: true, summary: 'done' } : null, error: null,
                timings: { started_at: new Date(Date.now() - 90000).toISOString(), finished_at: new Date().toISOString() },
            };
        },
        async cancel() { return { state: 'cancelled' }; },
        async streamUrl() { throw new Error('not used'); },
    };
    const t = await boot({ run });
    const db = t.ctx.store.db;
    const ada = t.network.addUser('ada');
    const project = 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1';
    const activities = () => db.many("SELECT * FROM codes_outbox WHERE topic = 'ai.activity'");
    const viewer = { subject: { type: 'user', id: ada.subject } };
    const refOf = (id) => ({ service: 'codes', kind: 'task', id: String(id) });
    const share = (id, audience) => t.ctx.sharing.shares.setAudience(viewer, refOf(id), audience);

    /** A task that is started: like every task, it is Only me until its owner says otherwise. */
    async function started(prompt) {
        const args = parseArgs(JSON.stringify({ repo: 'https://github.com/Octocat/Hello-World', prompt, permission: 'edit' }));
        const task = await t.ctx.tasks.start({ subject: ada.subject, project, args });
        assert.strictEqual(await t.ctx.sharing.audienceOf(task.id), 'private', 'a new task is Only me');
        return task;
    }

    /** The task runs to its end: this is the moment a count would be written. */
    async function ended(task) {
        const row = await db.one('SELECT * FROM run_tasks WHERE id = $1', [task.id]);
        const done_ = await t.ctx.tasks.refresh(row, { force: true });
        assert.strictEqual(done_.state, 'succeeded', 'the task really ended');
    }

    try {
        await check('a task that is private is not counted', async () => {
            const task = await started('Fix the typo');
            await ended(task);
            assert.strictEqual((await activities()).length, 0, 'private work is never counted');
        });

        await check('a task shared with a link is not counted', async () => {
            const task = await started('Fix another typo');
            await share(task.id, 'link');
            await ended(task);
            assert.strictEqual((await activities()).length, 0, 'an unlisted task is never counted');
        });

        await check('a task shared with named people is not counted', async () => {
            const task = await started('Fix a third typo');
            await share(task.id, 'people');
            await ended(task);
            assert.strictEqual((await activities()).length, 0, 'a task for named people is never counted');
        });

        await check('a task whose share was revoked is not counted', async () => {
            const task = await started('Fix a fourth typo');
            await share(task.id, 'public');
            await share(task.id, 'private');   // the revocation: the owner takes the share back
            assert.strictEqual(await t.ctx.sharing.audienceOf(task.id), 'private', 'the share is gone');
            await ended(task);
            assert.strictEqual((await activities()).length, 0, 'revoked work is never counted');
        });

        await check('a task the sharing system does not know is not counted', async () => {
            const task = await started('Fix a fifth typo');
            await db.exec("DELETE FROM shares WHERE service = 'codes' AND kind = 'task' AND resource_id = $1", [task.id]);
            assert.strictEqual(await t.ctx.sharing.audienceOf(task.id), null, 'no row, no proof');
            await ended(task);
            assert.strictEqual((await activities()).length, 0, 'an unknown task is never counted');
        });

        await check('a task that is public is counted', async () => {
            const task = await started('Fix the last typo');
            await share(task.id, 'public');
            await ended(task);
            const rows = await activities();
            assert.strictEqual(rows.length, 1, 'public work is counted');
            const payload = rows[0].payload;
            assert.strictEqual(payload.kind, 'coding_task');
            assert.strictEqual(payload.site, 'codes');
            assert.strictEqual(payload.actor, null, 'nobody is named');
            assert.strictEqual(payload.counts.actions, 1);
        });
    } finally {
        await t.close();
    }
    done();
})();
