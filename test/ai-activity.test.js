'use strict';
/**
 * AI at work (plan-ai-activity-1217): a coding task that really ran and ended is one anonymous ai.activity count for
 * Network's rollups. Nobody is named, the minute is rounded down, and nothing about the task leaves Codes: the kind,
 * the minutes it took and the minute it ended. A task that never ran writes nothing, and neither does a task whose
 * work is not public (test/ai-activity-public.test.js carries those cases).
 */
const assert = require('assert');
const http = require('http');
const { validate } = require('openvibe-contracts');
const { parseArgs } = require('../harness/job');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    let readState = 'queued';
    const run = {
        enabled: true,
        async submit() { return { id: 'job_01J8Z3Q4R5S6T7V8W9X0Y1Z2J1', state: 'queued' }; },
        async read(jobId) {
            return {
                // A finished job carries the runner's result document: a success without one is not an ending yet.
                id: jobId, state: readState, result: readState === 'succeeded' ? { ok: true, summary: 'done' } : null, error: null,
                timings: { started_at: new Date(Date.now() - 90000).toISOString(), finished_at: readState === 'succeeded' ? new Date().toISOString() : null },
            };
        },
        async cancel() { return { state: 'cancelled' }; },
        async streamUrl() { throw new Error('not used'); },
    };
    // The envelope that leaves Codes is what the bus sees: the activity is the service's own work, and no
    // account may travel with it.
    const received = [];
    const events = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            received.push(JSON.parse(body));
            res.writeHead(201, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ event_id: JSON.parse(body).event_id }));
        });
    });
    await new Promise((ok) => events.listen(0, '127.0.0.1', ok));
    const t = await boot({ run, env: { EVENTS_URL: `http://127.0.0.1:${events.address().port}` } });
    const db = t.ctx.store.db;
    const ada = t.network.addUser('ada');
    const project = 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1';
    const args = parseArgs(JSON.stringify({ repo: 'https://github.com/Octocat/Hello-World', prompt: 'Fix the typo', permission: 'edit' }));
    const activities = () => db.many("SELECT * FROM codes_outbox WHERE topic = 'ai.activity'");

    try {
        const task = await t.ctx.tasks.start({ subject: ada.subject, project, args });

        await check('a task that ran and ended writes one anonymous activity', async () => {
            assert.strictEqual((await activities()).length, 0, 'a queued task is not activity yet');
            readState = 'succeeded';
            // Only work that is public is counted (plan-ai-activity-1217): the owner shares the task, and the
            // task's own share row is then the proof that its work may be counted at all.
            await t.ctx.sharing.shares.setAudience(
                { subject: { type: 'user', id: ada.subject } },
                { service: 'codes', kind: 'task', id: task.id }, 'public',
            );
            const row = await db.one('SELECT * FROM run_tasks WHERE id = $1', [task.id]);
            const done_ = await t.ctx.tasks.refresh(row, { force: true });
            assert.strictEqual(done_.state, 'succeeded');
            const rows = await activities();
            assert.strictEqual(rows.length, 1, 'one activity for the finished task');
            const payload = rows[0].payload;
            assert.strictEqual(payload.kind, 'coding_task');
            assert.strictEqual(payload.site, 'codes');
            assert.strictEqual(payload.actor, null, 'nobody is named: no consent switch exists here yet');
            assert.strictEqual(payload.counts.actions, 1);
            assert.strictEqual(payload.counts.minutes, 2, 'the ninety seconds it took, in whole minutes');
            assert.ok(/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:00(?:\.000)?Z$/.test(payload.at), 'at is rounded down to the minute');
            assert.deepStrictEqual(Object.keys(payload).sort(), ['actor', 'at', 'counts', 'kind', 'site']);
            const v = validate('ai.activity@1', payload);
            assert.ok(v.valid, 'the payload matches the contract: ' + JSON.stringify(v.errors));
        });

        await check('a task that never ran writes no activity', async () => {
            readState = 'cancelled';
            const second = await t.ctx.tasks.start({ subject: ada.subject, project, args: parseArgs(JSON.stringify({ repo: 'https://github.com/Octocat/Hello-World', prompt: 'Another one', permission: 'edit' })) });
            const row = await db.one('SELECT * FROM run_tasks WHERE id = $1', [second.id]);
            const ended = await t.ctx.tasks.refresh(row, { force: true });
            assert.strictEqual(ended.state, 'cancelled');
            assert.strictEqual((await activities()).length, 1, 'only the task that ran is counted');
        });

        await check('the activity is published as the service, not as a person', async () => {
            const row = (await activities())[0];
            const envelope = require('../server/events/outbox');
            assert.ok(typeof envelope.createOutbox === 'function', 'the outbox module is what publishes it');
            assert.strictEqual(row.subject, ada.subject, 'the row keeps the account it belongs to, in Codes');
            assert.strictEqual(row.payload.actor, null, 'but nobody is named in the payload');

            // And the envelope the bus gets names nobody either: the subject is the service, and no account
            // travels with the event.
            // Published by a publisher whose pinned contracts name ai.activity (until the release that does, the
            // app's own publisher holds it: test/ai-activity-held.test.js).
            const { createPublisher } = require('../server/events/outbox');
            const quiet = { warn() {}, log() {}, error() {}, info() {} };
            await createPublisher({ config: t.config, store: t.ctx.store, fetchImpl: globalThis.fetch, log: quiet, activityDeclared: true }).runOnce();
            const sent = received.find((e) => e.event_type === 'ai.activity');
            assert.ok(sent, 'the activity was published');
            assert.deepStrictEqual(sent.subject, { type: 'service', id: 'codes' }, 'the subject is the service');
            assert.deepStrictEqual(sent.actor, { type: 'service', id: 'codes' }, 'and so is the actor');
            assert.ok(!JSON.stringify(sent).includes(ada.subject), 'no account travels with the event');
            const v = validate('events.event-envelope@1', sent);
            assert.ok(v.valid, 'the envelope still matches the contract: ' + JSON.stringify(v.errors));
        });
    } finally {
        await t.close();
        events.close();
    }
    done();
})();