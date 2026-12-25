'use strict';

/**
 * OpenVibe's shared nodes for coding tasks (plan new 269, server/domain/shared-nodes.js). Off by default, and on only
 * with CODES_SHARED_PLACEMENT=1, a daily free-minutes limit and a shared node. While on, a task of a person with no
 * machine of their own is pinned to a shared node, and its Run job names first-party trust; a person with a machine,
 * a task pinned to a machine, a benchmark and a person whose fleet cannot be read are never sent to a shared node. A
 * shared-node job takes the daily limit's hold (domain/free-minutes.js), which pins every job while the limit is on.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { createSharedNodes } = require('../server/domain/shared-nodes');
const { createRunClient } = require('../server/domain/run-client');
const configLib = require('../server/config');
const { parseArgs } = require('../harness/job');

const SHARED = 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2SH';
const SHARED2 = 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2SJ';
const OWN = 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2W1';
const PROJECT = 'prj_01ARZ3NDEKTSV4RRFFQ69G5FAW';
const REPO = 'https://github.com/Octocat/Hello-World';
const ON = { CODES_SHARED_PLACEMENT: '1', CODES_FREE_MINUTES_DAILY: '30', CODES_SHARED_NODES: `${SHARED}, not-a-device` };

(async () => {
    await check('shared placement is off by default and needs the switch, the daily limit and a shared node', async () => {
        const of = (env) => createSharedNodes({ config: configLib.load({ NODE_ENV: 'test', ...env }) });
        assert.strictEqual(of({}).enabled, false, 'off by default');
        assert.strictEqual(of({ ...ON, CODES_SHARED_PLACEMENT: '' }).enabled, false, 'off without the switch');
        assert.strictEqual(of({ ...ON, CODES_FREE_MINUTES_DAILY: '0' }).enabled, false, 'off without a daily limit');
        assert.strictEqual(of({ ...ON, CODES_SHARED_NODES: 'not-a-device' }).enabled, false, 'off without a real shared node');
        assert.strictEqual(of({}).pick('usr_a'), null);
        assert.deepStrictEqual(of({ CODES_SHARED_NODES: SHARED, CODES_FREE_MINUTES_DAILY: '30' }).trustFor(SHARED), ['user-owned']);
        const on = of(ON);
        assert.strictEqual(on.enabled, true);
        assert.deepStrictEqual(on.nodes, [SHARED], 'an id that is not a device id is dropped');
        const two = of({ ...ON, CODES_SHARED_NODES: `${SHARED},${SHARED2}` });
        assert.strictEqual(two.pick('usr_a'), two.pick('usr_a'), 'the same node for the same person each time');
        assert.ok([SHARED, SHARED2].includes(two.pick('usr_b')));
    });

    await check('a Run job pinned to a shared node names first-party trust; any other job stays user-owned', async () => {
        const bodies = [];
        const config = configLib.load({ NODE_ENV: 'test', ...ON, OV_OAUTH_CLIENT_SECRET: 'local-fixture', CODES_RUN_URL: 'http://mock.run', OV_NETWORK_INTERNAL_URL: 'http://mock.network' });
        const client = createRunClient({ config, async fetchImpl(url, init) {
            if (new URL(url).pathname === '/api/v1/jobs') { bodies.push(JSON.parse(init.body)); return Response.json({ job: { state: 'queued' } }); }
            return Response.json({ access_token: 'synthetic-token', token_type: 'Bearer', expires_in: 60 });
        } });
        await client.submit({ subject: 'usr_a', project: PROJECT, args: {}, key: 'k1', node: SHARED });
        await client.submit({ subject: 'usr_a', project: PROJECT, args: {}, key: 'k2', node: OWN });
        await client.submit({ subject: 'usr_a', project: PROJECT, args: {}, key: 'k3' });
        assert.deepStrictEqual(bodies.map((b) => [b.node, b.requirements.trust]), [
            [SHARED, ['user-owned', 'first-party']], [OWN, ['user-owned']], [undefined, ['user-owned']],
        ]);
    });

    await check('with shared placement on, a hosted job (plan 271) still names first-party only and is never pinned', async () => {
        const bodies = [];
        const config = configLib.load({ NODE_ENV: 'test', ...ON, CODES_HOSTED_JOBS: '1', OV_OAUTH_CLIENT_SECRET: 'local-fixture', CODES_RUN_URL: 'http://mock.run', OV_NETWORK_INTERNAL_URL: 'http://mock.network' });
        assert.strictEqual(config.run.sharedPlacement, true);
        assert.strictEqual(config.hosted.enabled, true);
        assert.strictEqual(configLib.load({ NODE_ENV: 'test' }).run.sharedPlacement, false, 'shared placement off by default');
        assert.strictEqual(configLib.load({ NODE_ENV: 'test' }).hosted.enabled, false, 'hosted jobs off by default');
        const client = createRunClient({ config, async fetchImpl(url, init) {
            if (new URL(url).pathname === '/api/v1/jobs') { bodies.push(JSON.parse(init.body)); return Response.json({ job: { state: 'queued' } }); }
            return Response.json({ access_token: 'synthetic-token', token_type: 'Bearer', expires_in: 60 });
        } });
        await client.submit({ subject: 'usr_a', project: PROJECT, args: {}, key: 'h1', hosted: true });
        await client.submit({ subject: 'usr_a', project: PROJECT, args: {}, key: 'h2', node: SHARED });
        assert.deepStrictEqual(bodies.map((b) => [b.node, b.requirements.trust]), [
            [undefined, ['first-party']], [SHARED, ['user-owned', 'first-party']],
        ]);
        await assert.rejects(client.submit({ subject: 'usr_a', project: PROJECT, args: {}, key: 'h3', hosted: true, node: SHARED }), (e) => e.code === 'run.hosted_pinned');
    });

    const calls = [];
    let failNext = false;
    const run = {
        enabled: true,
        async submit(o) {
            calls.push(o);
            if (failNext) { failNext = false; throw new Error('Run did not answer in time'); }
            return { id: `job_01J8Z3Q4R5S6T7V8W9X0Y1Z2S${String(calls.length).padStart(2, '0')}`, state: 'queued' }; },
        async read(jobId) { return { id: jobId, state: 'queued' }; },
        async cancel(jobId) { return { id: jobId, state: 'cancelled' }; },
        async streamUrl() { throw new Error('no stream in this test'); },
    };
    const t = await boot({ run, env: ON });
    const db = t.ctx.store.db;
    const tasks = t.ctx.tasks;
    const args = (extra = {}) => parseArgs(JSON.stringify({ repo: REPO, prompt: 'Fix the typo', permission: 'edit', agent: 'codex', ...extra }));
    const onMachine = (subject, machine) => db.exec(
        `INSERT INTO codes_machine_fleet (subject, machine, name, agent, installed, signed_in, online, reported_at)
         VALUES ($1, $2, 'box', 'codex', true, true, true, now())`, [subject, machine]);

    try {
        await check('a person with no machine of their own gets the shared node, and the task keeps it', async () => {
            const ada = t.network.addUser('ada');
            const row = await tasks.start({ subject: ada.subject, project: PROJECT, args: args() });
            assert.strictEqual(calls[calls.length - 1].node, SHARED, 'the job is pinned to the shared node');
            assert.strictEqual(row.pin, SHARED, 'the task keeps the pin, so its retries and next turns go there too');
            // The daily limit (domain/free-minutes.js) counts it: the job took a hold on that shared node, and its wall
            // clock is capped to the hold.
            const hold = await db.maybe('SELECT node, held_ms FROM codes_free_minute_holds WHERE subject = $1 AND task_id = $2', [ada.subject, row.id]);
            assert.ok(hold, 'a shared-node job holds free minutes');
            assert.strictEqual(hold.node, SHARED);
            assert.strictEqual(calls[calls.length - 1].limits.wall_ms, Number(hold.held_ms));
        });

        await check('a person whose machine Bot lists, with no fleet report in Codes yet, is never sent to a shared node', async () => {
            // The machine is paired (Bot lists it) but its Link has not reported a fleet, so Codes stores no row of it:
            // the task belongs on the person's own machine, unpinned, as before.
            const eve = t.network.addUser('eve');
            t.bot.addMachine({ id: OWN, node_id: 'lnk_eve', name: 'Desk' });
            try {
                const row = await tasks.start({ subject: eve.subject, project: PROJECT, args: args() });
                assert.strictEqual(calls[calls.length - 1].node, undefined, 'their own machine: Run places it, as before');
                assert.strictEqual(row.pin, null, 'no shared pin is kept');
            } finally { t.bot.state.machines.length = 0; }
        });

        await check('a person whose machines Bot cannot list right now is never sent to a shared node', async () => {
            const fay = t.network.addUser('fay');
            t.bot.setDown(true);
            try {
                const row = await tasks.start({ subject: fay.subject, project: PROJECT, args: args() });
                assert.strictEqual(calls[calls.length - 1].node, undefined, 'an unreadable machine list places nothing on a shared node');
                assert.strictEqual(row.pin, null);
            } finally { t.bot.setDown(false); }
        });

        await check('a person with a machine, a machine they named and a benchmark are placed as before', async () => {
            const bea = t.network.addUser('bea');
            await onMachine(bea.subject, OWN);
            const own = await tasks.start({ subject: bea.subject, project: PROJECT, args: args() });
            // While the daily limit is on, free-minutes pins the job to the machine the fleet's router picks: theirs.
            assert.strictEqual(calls[calls.length - 1].node, OWN, 'their own machine, never a shared node');
            assert.strictEqual(own.pin, null, 'no shared pin is kept');
            const cal = t.network.addUser('cal');
            await tasks.start({ subject: cal.subject, project: PROJECT, args: args(), pin: OWN });
            assert.strictEqual(calls[calls.length - 1].node, OWN, 'the machine they named wins');
            const dee = t.network.addUser('dee');
            await tasks.start({ subject: dee.subject, project: PROJECT, args: args({ kind: 'bench' }) });
            assert.strictEqual(calls[calls.length - 1].node, undefined, 'a benchmark never goes to a shared node');
        });
        await check('a PR wake sent again after a lost reply keeps the node its task row was written with', async () => {
            // The first send: Bot cannot list the person's machines, so the task is written unpinned and its job sent
            // unpinned; Run's reply is lost. The retry of that same job (same task, same Run key) must send the same
            // node, whatever Bot answers now: otherwise the job runs on OpenVibe's node while the row names none.
            const gus = t.network.addUser('gus');
            const id = t.ctx.store.newId('tsk');
            const prWake = { id, uncertain: true, admit: async () => true, accept: async () => null };
            t.bot.setDown(true);
            failNext = true;
            try {
                const first = await tasks.start({ subject: gus.subject, project: PROJECT, args: args(), prWake });
                assert.strictEqual(first.wakeOutcome, 'unknown', 'the reply was lost');
                assert.strictEqual(first.pin, null);
                assert.strictEqual(calls[calls.length - 1].node, undefined);
            } finally { t.bot.setDown(false); failNext = false; }
            await tasks.start({ subject: gus.subject, project: PROJECT, args: args(), prWake });
            const retry = calls[calls.length - 1];
            assert.strictEqual(retry.key, id, 'the same Run job is sent again');
            assert.strictEqual(retry.node, undefined, 'the retry sends the node the row was written with, not a new shared pin');
            const row = await db.one('SELECT pin FROM run_tasks WHERE id = $1', [id]);
            assert.strictEqual(row.pin, null);
        });
    } finally {
        await t.close();
    }
    done();
})();
