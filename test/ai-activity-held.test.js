'use strict';
/**
 * AI at work (plan-ai-activity-1217): an ai.activity count is never lost to a release that has not happened yet.
 *
 * OpenVibe.Events lets codes publish a type outside codes.* only when the codes manifest of its pinned Contracts names
 * it. Until then Events answers 403 events.type_not_allowed, and a refusal used to kill the row after three tries; the
 * task's marker was already set, so the count was gone for good. Now the publisher holds an activity its own pinned
 * contracts do not declare (never sent, never dead), and an activity it does declare that Events still refuses for its
 * type is held at the longest backoff instead of dying. Any other refusal still dies as before.
 */
const assert = require('assert');
const http = require('http');
const { parseArgs } = require('../harness/job');
const { boot, check, done } = require('./helpers/boot');
const { createPublisher, MAX_BACKOFF_MS, DEAD_AFTER_REFUSALS } = require('../server/events/outbox');

(async () => {
    // Events as production runs it today: codes may publish codes.* and nothing else of this kind.
    let acceptActivity = false;
    let refuseActivityAs = { status: 403, code: 'events.type_not_allowed' };
    const received = [];
    const events = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            const event = JSON.parse(body);
            if (event.event_type === 'ai.activity' && !acceptActivity) {
                res.writeHead(refuseActivityAs.status, { 'Content-Type': 'application/problem+json' });
                return res.end(JSON.stringify({ code: refuseActivityAs.code, status: refuseActivityAs.status, detail: 'codes may publish codes.* only, not ai.activity' }));
            }
            received.push(event);
            res.writeHead(201, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ event_id: event.event_id }));
        });
    });
    await new Promise((ok) => events.listen(0, '127.0.0.1', ok));

    let jobs = 0;
    const run = {
        enabled: true,
        async submit() { jobs += 1; return { id: 'job_01J8Z3Q4R5S6T7V8W9X0Y1Z2' + String(jobs).padStart(2, '0'), state: 'queued' }; },
        async read(jobId) { return { id: jobId, state: 'queued', result: null, error: null, timings: {} }; },
        async cancel() { return { state: 'cancelled' }; },
        async streamUrl() { throw new Error('not used'); },
    };
    const t = await boot({ run, env: { EVENTS_URL: `http://127.0.0.1:${events.address().port}` } });
    const db = t.ctx.store.db;
    const ada = t.network.addUser('ada');
    const project = 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1';
    const quiet = { warn() {}, log() {}, error() {}, info() {} };
    const publisher = (activityDeclared) => createPublisher({ config: t.config, store: t.ctx.store, fetchImpl: globalThis.fetch, log: quiet, activityDeclared });
    const activityRow = async () => (await db.many("SELECT * FROM codes_outbox WHERE topic = 'ai.activity' ORDER BY created_at DESC"))[0];
    const due = () => db.exec("UPDATE codes_outbox SET next_attempt_at = now() - interval '1 second' WHERE published_at IS NULL AND dead_at IS NULL");
    const ago = (seconds) => new Date(Date.now() - seconds * 1000).toISOString();

    /** One public task that ran and ended: one ai.activity row in the outbox. */
    async function countedTask(prompt) {
        const args = parseArgs(JSON.stringify({ repo: 'https://github.com/Octocat/Hello-World', prompt, permission: 'edit' }));
        const task = await t.ctx.tasks.start({ subject: ada.subject, project, args });
        await t.ctx.sharing.shares.setAudience({ subject: { type: 'user', id: ada.subject } }, { service: 'codes', kind: 'task', id: task.id }, 'public');
        const row = await db.one('SELECT * FROM run_tasks WHERE id = $1', [task.id]);
        await t.ctx.tasks.applyEvent(row, { state: 'succeeded', timings: { started_at: ago(90), finished_at: ago(0) } });
        const activity = await activityRow();
        assert.ok(activity && activity.payload.counts.actions === 1, 'the task was counted');
        return activity;
    }

    try {
        await check('an activity the pinned contracts do not declare is held in the outbox: never sent, never dead', async () => {
            const activity = await countedTask('Fix the typo');
            const p = publisher(false);
            for (let i = 0; i < DEAD_AFTER_REFUSALS + 2; i++) {
                await p.runOnce();
                await due();
            }
            const after = await db.one('SELECT * FROM codes_outbox WHERE event_id = $1', [activity.event_id]);
            assert.strictEqual(after.dead_at, null, 'the count is not dead');
            assert.strictEqual(after.published_at, null, 'and not sent');
            assert.strictEqual(Number(after.attempts), 0, 'it was never tried: Events would refuse it');
            assert.ok(!received.some((e) => e.event_type === 'ai.activity'), 'nothing reached Events');
            assert.ok(received.some((e) => e.event_type === 'codes.task.succeeded'), 'the task events still go out');
        });

        await check('a declared activity that Events still refuses for its type waits at the longest backoff, never dies', async () => {
            const activity = await activityRow();
            const p = publisher(true);
            for (let i = 0; i < DEAD_AFTER_REFUSALS + 2; i++) {
                const before = Date.now();
                await p.runOnce();
                const row = await db.one('SELECT * FROM codes_outbox WHERE event_id = $1', [activity.event_id]);
                assert.strictEqual(row.dead_at, null, `try ${i + 1}: the count is not dead`);
                assert.ok(new Date(row.next_attempt_at).getTime() >= before + MAX_BACKOFF_MS - 1000, 'the next try is at the longest backoff');
                await due();
            }
            const row = await db.one('SELECT * FROM codes_outbox WHERE event_id = $1', [activity.event_id]);
            assert.strictEqual(Number(row.attempts), DEAD_AFTER_REFUSALS + 2, 'every try is recorded');
            assert.match(row.last_error, /events 403/);
        });

        await check('once Events accepts it, the held count is published as the service', async () => {
            acceptActivity = true;
            const activity = await activityRow();
            await publisher(true).runOnce();
            const row = await db.one('SELECT * FROM codes_outbox WHERE event_id = $1', [activity.event_id]);
            assert.ok(row.published_at, 'the count reached the network');
            const sent = received.find((e) => e.event_id === activity.event_id);
            assert.deepStrictEqual(sent.subject, { type: 'service', id: 'codes' });
            assert.deepStrictEqual(sent.payload, activity.payload);
        });

        await check('an activity refused for anything but its type still dies after its tries', async () => {
            acceptActivity = false;
            refuseActivityAs = { status: 422, code: 'events.invalid_envelope' };
            const activity = await countedTask('Fix the other typo');
            const p = publisher(true);
            for (let i = 0; i < DEAD_AFTER_REFUSALS; i++) {
                await p.runOnce();
                await due();
            }
            const row = await db.one('SELECT * FROM codes_outbox WHERE event_id = $1', [activity.event_id]);
            assert.ok(row.dead_at, 'an envelope Events can never accept is not held forever');
            assert.strictEqual(row.dead_reason, 'refused');
        });
    } finally {
        await t.close();
        events.close();
    }
    done();
})().catch((e) => { process.stderr.write(`${(e && e.stack) || e}\n`); process.exit(1); });
