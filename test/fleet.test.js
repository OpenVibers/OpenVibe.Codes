'use strict';

/**
 * The fleet (Codes C9c): what each of a person's machines reports with its heartbeat, kept per machine and answered for
 * the Agents page, the router and the MCP tool. Bot is stood in for here; the database is the real one.
 */
const assert = require('node:assert/strict');
const { check, done } = require('./helpers/boot');
const { createStore } = require('../server/db');
const { createFleet, windowOf } = require('../server/domain/fleet');
const { createAttempts } = require('../server/domain/attempts');
const { readiness } = require('../server/domain/readiness');
const { testDb } = require('./helpers/db');

const SUBJECT = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2AB';
const NOW = Date.parse('2026-10-30T12:00:00Z');
const RESET = '2026-11-04T00:00:00Z';

/** Bot's answer for one person's machines. */
const machines = (list) => ({ ok: true, status: 200, json: async () => ({ machines: list }) });
const answer = (doc) => ({ ok: true, status: 200, json: async () => doc });

(async () => {
    const testdb = await testDb();
    const store = createStore(testdb.db, { now: () => NOW });
    const log = { warn() {} };

    try {
        await check('the heartbeat report is stored per machine and agent, and answered per machine', async () => {
            let doc = machines([
                { id: 'dev_ada_laptop', node_id: 'lnk_ada', name: 'ada-laptop', online: true, fleet: [
                    { agent: 'codex', installed: true, signed_in: true, windows: [{ name: 'week', used: 100, limit: 100, resets_at: RESET }] },
                    { agent: 'minimax-code', installed: true, signed_in: true, windows: [] },
                ] },
                { id: 'dev_ada_desk', node_id: 'lnk_desk', name: 'ada-desk', online: false, fleet: [
                    { agent: 'opencode', installed: true, signed_in: false, windows: [] },
                ] },
            ]);
            const fleet = createFleet({ config: { bot: { internalUrl: 'http://bot.test' } }, store, log, now: () => NOW, fetchImpl: async () => doc });
            const out = await fleet.refresh(SUBJECT, 'tok');
            assert.equal(out.ok, true);
            assert.equal(out.machines.length, 2);
            const laptop = out.machines.find((m) => m.id === 'dev_ada_laptop');
            assert.equal(laptop.node_id, 'lnk_ada');
            assert.equal(laptop.agents.length, 2);
            assert.equal(laptop.agents[0].windows[0].pct, 100, 'the pct is derived from used/limit');
            assert.equal(laptop.agents[0].windows[0].resets_at, new Date(RESET).toISOString());
            const desk = out.machines.find((m) => m.id === 'dev_ada_desk');
            assert.equal(desk.online, false);
        });

        await check('the page rows: one per agent, a state each, usable first', async () => {
            const fleet = createFleet({ config: { bot: { internalUrl: 'http://bot.test' } }, store, log, now: () => NOW, fetchImpl: async () => machines([
                { id: 'dev_ada_laptop', node_id: 'lnk_ada', name: 'ada-laptop', online: true, fleet: [
                    { agent: 'codex', installed: true, signed_in: true, windows: [{ name: 'week', used: 100, limit: 100, resets_at: RESET }] },
                    { agent: 'minimax-code', installed: true, signed_in: true, windows: [{ name: 'week', used: 10, limit: 100, resets_at: RESET }] },
                    { agent: 'command-code', installed: true, signed_in: true, windows: [{ name: 'week', pct: 84, resets_at: RESET }] },
                    { agent: 'opencode', installed: true, signed_in: false, windows: [] },
                    { agent: 'deepseek', installed: false, signed_in: false, windows: [] },
                ] },
            ]) });
            await fleet.refresh(SUBJECT, 'tok');
            const rows = await fleet.agents(SUBJECT, null);
            const by = Object.fromEntries(rows.map((r) => [r.agent, r]));
            assert.equal(by['minimax-code'].state, 'ok');
            assert.equal(by['command-code'].state, 'low', '84% of the week is nearly full');
            assert.equal(by.codex.state, 'limited', 'a full window');
            assert.equal(by.opencode.state, 'login', 'installed, not signed in');
            assert.equal(by.deepseek.state, 'absent');
            assert.equal(rows[0].agent, 'minimax-code', 'the one with the most room comes first');
            assert.equal(by['minimax-code'].machines[0].machine, 'dev_ada_laptop');
        });

        await check('each window keeps when it was read; only an online, signed-in machine\'s windows are what the plan has left for a job', async () => {
            const READ = new Date(NOW - 3 * 3600e3).toISOString();
            const fleet = createFleet({ config: { bot: { internalUrl: 'http://bot.test' } }, store, log, now: () => NOW, fetchImpl: async () => machines([
                { id: 'dev_ada_laptop', node_id: 'lnk_ada', name: 'ada-laptop', online: true, fleet_at: new Date(NOW - 60e3).toISOString(), fleet: [
                    { agent: 'codex', installed: true, signed_in: true, windows: [{ name: 'week', used: 10, limit: 100, resets_at: RESET, read_at: READ }, { name: '5h', used: 0, limit: 100, read_at: 'not a time' }] },
                ] },
                { id: 'dev_ada_desk', node_id: 'lnk_desk', name: 'ada-desk', online: true, fleet_at: new Date(NOW).toISOString(), fleet: [
                    { agent: 'codex', installed: true, signed_in: false, windows: [{ name: 'week', used: 20, limit: 100, resets_at: RESET, read_at: new Date(NOW).toISOString() }] },
                ] },
                { id: 'dev_ada_old', node_id: 'lnk_old', name: 'ada-old', online: false, fleet_at: new Date(NOW).toISOString(), fleet: [
                    { agent: 'codex', installed: true, signed_in: true, windows: [{ name: 'day', used: 50, limit: 100, resets_at: RESET, read_at: new Date(NOW).toISOString() }] },
                ] },
            ]) });
            await fleet.refresh(SUBJECT, 'tok');
            const codex = (await fleet.agents(SUBJECT, null)).find((r) => r.agent === 'codex');
            assert.deepEqual(codex.windows.map((w) => [w.name, w.pct]).sort(), [['5h', 0], ['day', 50], ['week', 20]], 'the page still shows the fullest reading of every machine');
            assert.deepEqual(codex.signed_in_windows.map((w) => [w.name, w.pct, w.read_at]).sort(), [['5h', 0, null], ['week', 10, READ]],
                'the plan\'s windows: the signed-in, online laptop\'s only, each with its own reading time (a malformed one is none)');
            assert.ok(!('read_at' in codex), 'no row-wide reading time from the heartbeat');
        });

        await check('a reading time no date can hold is no time: one such window never stops the whole fleet from being read', async () => {
            const OK = new Date(NOW - 60e3).toISOString();
            for (const v of [1e20, '1e20', 9e15, -1e20]) {
                assert.equal(windowOf({ name: 'week', pct: 10, resets_at: RESET, read_at: v }).read_at, null, `read_at ${v} is unknown`);
                assert.equal(windowOf({ name: 'week', pct: 10, resets_at: v, read_at: OK }).resets_at, null, `resets_at ${v} is unknown`);
            }
            const fleet = createFleet({ config: { bot: { internalUrl: 'http://bot.test' } }, store, log, now: () => NOW, fetchImpl: async () => machines([
                { id: 'dev_ada_laptop', node_id: 'lnk_ada', name: 'ada-laptop', online: true, fleet_at: 1e20, fleet: [
                    { agent: 'codex', installed: true, signed_in: true, windows: [{ name: 'week', used: 10, limit: 100, resets_at: RESET, read_at: OK }] },
                    { agent: 'opencode', installed: true, signed_in: true, windows: [{ name: 'week', used: 10, limit: 100, resets_at: 1e20, read_at: 1e20 }] },
                ] },
            ]) });
            const out = await fleet.refresh(SUBJECT, 'tok');
            assert.equal(out.ok, true, 'the answer is stored');
            const rows = await fleet.agents(SUBJECT, null);
            assert.deepEqual(rows.find((r) => r.agent === 'codex').signed_in_windows.map((w) => [w.pct, w.read_at]), [[10, OK]], 'the good reading is there');
            assert.deepEqual(rows.find((r) => r.agent === 'opencode').signed_in_windows.map((w) => [w.read_at, w.resets_at]), [[null, null]], 'the other is stored with no times');
        });

        await check('a percent that is not a number is no number: false, a blank string or [] from a machine is never 0 used', async () => {
            const OK = new Date(NOW - 60e3).toISOString();
            for (const v of [false, true, '  ', [], [5], {}]) {
                assert.equal(windowOf({ name: '5h', used: v, limit: 100, read_at: OK }).pct, null, `used ${JSON.stringify(v)} is unknown`);
                assert.equal(windowOf({ name: '5h', pct: v, read_at: OK }).pct, null, `pct ${JSON.stringify(v)} is unknown`);
            }
            assert.equal(windowOf({ name: '5h', used: 0, limit: 100 }).pct, 0, 'a real 0 stays 0');
            assert.equal(windowOf({ name: '5h', used: '62', limit: '100' }).pct, 62, 'a number in a string is still a number');
            // Through Bot's answer to the planner: the 5h window that said `used: false` is no window that has not started.
            const fleet = createFleet({ config: { bot: { internalUrl: 'http://bot.test' } }, store, log, now: () => NOW, fetchImpl: async () => machines([
                { id: 'dev_ada_laptop', node_id: 'lnk_ada', name: 'ada-laptop', online: true, fleet: [
                    { agent: 'codex', installed: true, signed_in: true, windows: [{ name: '5h', used: false, limit: 100, read_at: OK }, { name: 'week', used: 20, limit: 100, resets_at: RESET, read_at: OK }] },
                ] },
            ]) });
            await fleet.refresh(SUBJECT, 'tok');
            const row = (await fleet.agents(SUBJECT, null)).find((r) => r.agent === 'codex');
            assert.deepEqual(row.signed_in_windows.map((w) => [w.name, w.pct]), [['5h', null], ['week', 20]]);
            const { plan } = require('../server/domain/spare');
            const p = plan({ settings: { enabled: true, reset_within_hours: 168 }, tasks: [{ id: 't1', state: 'queued', priority: 3, agent: 'any' }], agents: [{ ...row, windows: row.signed_in_windows }], now: NOW });
            assert.equal(p.picks.length, 0, 'nothing starts on an unknown 5h window');
            assert.match(p.agents[0].why, /5h window reports no usable number/);
        });

        await check('merging machines: a stale fuller reading never masks a fresh emptier one; among fresh ones the fullest wins', async () => {
            const { mergeWindows } = require('../server/domain/fleet');
            const at = (minutes) => new Date(NOW - minutes * 60e3).toISOString();
            const w = (pct, readAt, extra = {}) => ({ name: 'week', used: pct, limit: 100, pct, resets_at: RESET, read_at: readAt, ...extra });
            assert.equal(mergeWindows([[w(100, at(180))], [w(10, at(1))]], NOW)[0].pct, 10, 'a 3 h old full reading does not hide a fresh one');
            assert.equal(mergeWindows([[w(10, at(1))], [w(100, at(180))]], NOW)[0].pct, 10, 'whatever the order');
            assert.equal(mergeWindows([[w(100, null)], [w(10, at(1))]], NOW)[0].pct, 10, 'nor an undated one');
            assert.equal(mergeWindows([[w(100, at(1), { resets_at: new Date(NOW - 60e3).toISOString() })], [w(10, at(2))]], NOW)[0].pct, 10, 'nor one past its reset');
            assert.equal(mergeWindows([[w(5, at(180))], [w(90, at(1))]], NOW)[0].pct, 90, 'nor does a stale empty one hide a fresh full one');
            assert.equal(mergeWindows([[w(40, at(2))], [w(90, at(1))]], NOW)[0].pct, 90, 'two fresh readings (two accounts): the fullest');
            assert.equal(mergeWindows([[w(90, null)], [w(40, null)]], NOW)[0].pct, 90, 'two undated ones: the fullest, as before');

            // Through the fleet: two online, signed-in machines; the laptop's Link keeps resending a 3 h old full reading.
            const fleet = createFleet({ config: { bot: { internalUrl: 'http://bot.test' } }, store, log, now: () => NOW, fetchImpl: async () => machines([
                { id: 'dev_ada_laptop', node_id: 'lnk_ada', name: 'ada-laptop', online: true, fleet_at: new Date(NOW).toISOString(), fleet: [
                    { agent: 'codex', installed: true, signed_in: true, windows: [{ name: 'week', used: 100, limit: 100, resets_at: RESET, read_at: at(180) }] },
                ] },
                { id: 'dev_ada_desk', node_id: 'lnk_desk', name: 'ada-desk', online: true, fleet_at: new Date(NOW).toISOString(), fleet: [
                    { agent: 'codex', installed: true, signed_in: true, windows: [{ name: 'week', used: 10, limit: 100, resets_at: RESET, read_at: at(1) }] },
                ] },
            ]) });
            await fleet.refresh(SUBJECT, 'tok');
            const codex = (await fleet.agents(SUBJECT, null)).find((r) => r.agent === 'codex');
            assert.deepEqual(codex.signed_in_windows.map((x) => [x.pct, x.read_at]), [[10, at(1)]], 'the plan reads the fresh desk');
            assert.deepEqual(codex.windows.map((x) => x.pct), [10], 'and the page shows it');
        });

        await check('roadFacts: the fleet as the coding ladder\'s facts; roads picks the agent with room, signed in, online', async () => {
            const { roadFacts } = require('../server/domain/fleet');
            const roads = require('openvibe-sdk/agents/roads');
            const fleet = createFleet({ config: { bot: { internalUrl: 'http://bot.test' } }, store, log, now: () => NOW, fetchImpl: async () => machines([
                { id: 'dev_ada_laptop', node_id: 'lnk_ada', name: 'ada-laptop', online: true, fleet: [
                    { agent: 'codex', installed: true, signed_in: true, windows: [{ name: 'week', used: 100, limit: 100, resets_at: RESET }] },
                    { agent: 'minimax-code', installed: true, signed_in: true, windows: [{ name: 'week', used: 10, limit: 100, resets_at: RESET }] },
                    { agent: 'opencode', installed: true, signed_in: false, windows: [] },
                ] },
            ]) });
            await fleet.refresh(SUBJECT, 'tok');
            const facts = roadFacts(await fleet.agents(SUBJECT, null));
            const by = Object.fromEntries(facts.map((f) => [f.harness, f]));
            assert.deepStrictEqual([by.codex.online, by.codex.window_left, by.codex.plan], [false, 0, 'OpenAI'], 'a full week is no room');
            assert.equal(by.opencode.online, false, 'not signed in is not a road');
            assert.deepStrictEqual([by['minimax-code'].machine_name, by['minimax-code'].plan, by['minimax-code'].online], ['ada-laptop', 'MiniMax', true]);
            const r = roads.pick({ mode: 'code', fleet: facts, allowance: null });
            assert.deepStrictEqual([r.road, r.harness, r.machine.name, r.plan], ['plan', 'minimax-code', 'ada-laptop', 'MiniMax']);
            assert.match(roads.say(r), /runs it on ada-laptop, on your MiniMax plan\.$/);
        });

        await check('the router reads the fleet per runner, with the machine that has room', async () => {
            const fleet = createFleet({ config: { bot: { internalUrl: 'http://bot.test' } }, store, log, now: () => NOW, fetchImpl: async () => machines([
                { id: 'dev_ada_laptop', node_id: 'lnk_ada', name: 'ada-laptop', online: true, fleet: [
                    { agent: 'codex', installed: true, signed_in: true, windows: [{ name: 'week', pct: 100, resets_at: RESET }] },
                    { agent: 'minimax-code', installed: true, signed_in: true, windows: [] },
                ] },
            ]) });
            await fleet.refresh(SUBJECT, 'tok');
            const forRouter = await fleet.forRouter(SUBJECT, (agent) => ({ 'minimax-code': 'mm', codex: 'cx' })[agent] || null);
            assert.equal(forRouter.cx.room, false);
            assert.equal(forRouter.mm.room, true);
            assert.equal(forRouter.mm.machine, 'dev_ada_laptop');
            assert.equal(forRouter.claude, undefined, 'Claude has no place in a sub-task fleet');
        });

        await check('a plan with room on one machine is usable, and the meter shows the fullest reading', async () => {
            const fleet = createFleet({ config: { bot: { internalUrl: 'http://bot.test' } }, store, log, now: () => NOW, fetchImpl: async () => machines([
                { id: 'dev_ada_laptop', node_id: 'lnk_ada', name: 'ada-laptop', online: true, fleet: [
                    { agent: 'codex', installed: true, signed_in: true, windows: [{ name: 'week', pct: 100, resets_at: RESET }] },
                ] },
                { id: 'dev_ada_desk', node_id: 'lnk_desk', name: 'ada-desk', online: true, fleet: [
                    { agent: 'codex', installed: true, signed_in: true, windows: [{ name: 'week', pct: 10, resets_at: RESET }] },
                ] },
            ]) });
            await fleet.refresh(SUBJECT, 'tok');
            const by = await fleet.byHarness(SUBJECT);
            assert.equal(by.codex.windows[0].pct, 100, 'the fullest reading is the one a person sees');
            assert.equal(by.codex.room, true, 'the desk has room, so a job can run');
            assert.equal(by.codex.machine, 'dev_ada_desk', 'on the machine that has room');
            const row = (await fleet.agents(SUBJECT, null)).find((a) => a.agent === 'codex');
            assert.notEqual(row.state, 'limited', 'room on one machine is not full');
        });

        await check('a plan that is full on every machine is limited', async () => {
            const fleet = createFleet({ config: { bot: { internalUrl: 'http://bot.test' } }, store, log, now: () => NOW, fetchImpl: async () => machines([
                { id: 'dev_ada_laptop', node_id: 'lnk_ada', name: 'ada-laptop', online: true, fleet: [
                    { agent: 'codex', installed: true, signed_in: true, windows: [{ name: 'week', pct: 100, resets_at: RESET }] },
                ] },
                { id: 'dev_ada_desk', node_id: 'lnk_desk', name: 'ada-desk', online: true, fleet: [
                    { agent: 'codex', installed: true, signed_in: true, windows: [{ name: 'week', pct: 96, resets_at: RESET }] },
                ] },
            ]) });
            await fleet.refresh(SUBJECT, 'tok');
            const by = await fleet.byHarness(SUBJECT);
            assert.equal(by.codex.room, false);
            assert.equal((await fleet.agents(SUBJECT, null)).find((a) => a.agent === 'codex').state, 'limited');
        });

        await check('a machine gone from Bot\'s answer is gone here; one that reports no fleet keeps its reading', async () => {
            const fleet = createFleet({ config: { bot: { internalUrl: 'http://bot.test' } }, store, log, now: () => NOW, fetchImpl: async () => machines([
                { id: 'dev_ada_laptop', node_id: 'lnk_ada', name: 'ada-laptop', online: true, fleet: [
                    { agent: 'codex', installed: true, signed_in: true, windows: [] },
                ] },
                { id: 'dev_ada_desk', node_id: 'lnk_desk', name: 'ada-desk', online: true, fleet: [
                    { agent: 'opencode', installed: true, signed_in: false, windows: [] },
                ] },
            ]) });
            await fleet.refresh(SUBJECT, 'tok');
            // The desk's Node is old and reports no fleet; the laptop is unplugged from the answer.
            const next = createFleet({ config: { bot: { internalUrl: 'http://bot.test' } }, store, log, now: () => NOW, fetchImpl: async () => machines([
                { id: 'dev_ada_desk', node_id: 'lnk_desk', name: 'ada-desk', online: true },
            ]) });
            await next.refresh(SUBJECT, 'tok');
            const { machines: left } = await next.latest(SUBJECT);
            assert.deepEqual(left.map((m) => m.id), ['dev_ada_desk'], 'the laptop is gone');
            assert.equal(left[0].agents.length, 1, 'the desk keeps its last reading');
            assert.equal(left[0].agents[0].agent, 'opencode');
        });

        await check('Bot that does not answer is a problem beside the stored fleet, never an empty one', async () => {
            const down = createFleet({ config: { bot: { internalUrl: 'http://bot.test' } }, store, log, now: () => NOW, fetchImpl: async () => { throw new Error('connect ECONNREFUSED'); } });
            const out = await down.refresh(SUBJECT, 'tok');
            assert.equal(out.ok, false);
            assert.match(out.problem.detail, /did not answer/);
            const { machines: kept } = await down.latest(SUBJECT);
            assert.ok(kept.length >= 1, 'the last reading is still there');
        });

        await check('the last finished job is kept per machine and agent, and a newer job wins over an older ending', async () => {
            const fleet = createFleet({ config: { bot: { internalUrl: 'http://bot.test' } }, store, log, now: () => NOW, fetchImpl: async () => machines([
                { id: 'dev_ada_laptop', node_id: 'lnk_ada', name: 'ada-laptop', online: true, fleet: [
                    { agent: 'codex', installed: true, signed_in: true, windows: [] },
                    { agent: 'opencode', installed: true, signed_in: true, windows: [] },
                ] },
            ]) });
            await fleet.refresh(SUBJECT, 'tok');
            const attempts = createAttempts({ store, harnesses: { get: () => null } });
            const taskA = 'tsk_01J8Z3Q4R5S6T7V8W9X0Y1Z2A1';
            const taskB = 'tsk_01J8Z3Q4R5S6T7V8W9X0Y1Z2B2';
            const taskC = 'tsk_01J8Z3Q4R5S6T7V8W9X0Y1Z2C3';
            for (const [task, job] of [[taskA, 'job_A'], [taskB, 'job_B'], [taskC, 'job_C']]) {
                await store.db.exec(`INSERT INTO run_tasks (id, subject, project_id, repo, prompt, agent, state, machine, created_at, updated_at)
                    VALUES ($1, $2, 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1', 'https://github.com/a/b', 'fix it', $3, 'succeeded', 'dev_ada_laptop', 1, 2)`,
                    [task, SUBJECT, task === taskC ? 'opencode' : 'codex']);
                await store.db.exec(`INSERT INTO codes_attempts (id, task_id, n, agent, machine, job_id, state)
                    VALUES ($1, $2, 1, $3, 'dev_ada_laptop', $4, 'running')`,
                    ['att_' + task.slice(-4), task, task === taskC ? 'opencode' : 'codex', job]);
            }
            // Newer codex job, then an older codex attempt ending late, and a failed opencode job.
            await attempts.end('att_' + taskB.slice(-4), { state: 'done', finished_at: '2026-10-30T11:30:00Z' });
            await attempts.end('att_' + taskA.slice(-4), { state: 'done', finished_at: '2026-10-30T11:00:00Z' });
            await attempts.end('att_' + taskC.slice(-4), { state: 'failed', finished_at: '2026-10-30T11:45:00Z' });
            const laptop = (await fleet.latest(SUBJECT)).machines.find((m) => m.id === 'dev_ada_laptop');
            const codex = laptop.agents.find((a) => a.agent === 'codex');
            const opencode = laptop.agents.find((a) => a.agent === 'opencode');
            assert.deepStrictEqual(codex.last_job, { task_id: taskB, job_id: 'job_B', state: 'done', finished_at: '2026-10-30T11:30:00.000Z' });
            assert.equal(codex.last_job_at, '2026-10-30T11:30:00.000Z');
            assert.equal(codex.last_job_state, 'done');
            assert.equal(opencode.last_job.state, 'failed', 'the state is kept, not hidden');
            assert.equal(opencode.last_job.task_id, taskC);
            const rows = Object.fromEntries((await fleet.agents(SUBJECT, null)).map((r) => [r.agent, r]));
            assert.equal(rows.codex.last_job.task_id, taskB);
            assert.equal(rows.codex.machines[0].machine, 'dev_ada_laptop');
            assert.match(readiness([rows.codex]).get('codex').desc, /last job done 2026-10-30/);
            const old = await store.db.one('SELECT finished_at FROM codes_machine_last_jobs WHERE subject = $1 AND machine = $2 AND agent = $3', [SUBJECT, 'dev_ada_laptop', 'codex']);
            assert.equal(new Date(old.finished_at).toISOString(), '2026-10-30T11:30:00.000Z', 'an older ending never replaces the newer job');
        });

        await check('a last job that cannot be written is a log line: the attempt still ends, and so does the caller\'s transaction', async () => {
            const warned = [];
            // The write fails the way a real one does: PostgreSQL refuses the statement inside the caller's transaction
            // (the table it names is not there). The test role does not own the tables (test:pg), so the statement is
            // sent to a missing table rather than the real one renamed away.
            const failing = { ...store, db: { ...store.db, exec: (q, v) => store.db.exec(typeof q === 'string' && /INSERT INTO codes_machine_last_jobs\b/.test(q) ? q.replace(/INSERT INTO codes_machine_last_jobs\b/, 'INSERT INTO codes_machine_last_jobs_missing') : q, v) } };
            const attempts = createAttempts({ store: failing, log: { warn: (m) => warned.push(String(m)) }, harnesses: { get: () => null } });
            const task = 'tsk_01J8Z3Q4R5S6T7V8W9X0Y1Z2D4';
            await store.db.exec(`INSERT INTO run_tasks (id, subject, project_id, repo, prompt, agent, state, machine, created_at, updated_at)
                VALUES ($1, $2, 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1', 'https://github.com/a/b', 'fix it', 'codex', 'running', 'dev_ada_laptop', 1, 2)`, [task, SUBJECT]);
            await store.db.exec(`INSERT INTO codes_attempts (id, task_id, n, agent, machine, job_id, state)
                VALUES ('att_D4', $1, 1, 'codex', 'dev_ada_laptop', 'job_D', 'running')`, [task]);
            // As recordState calls it: inside a transaction that writes the task after the attempt.
            await store.tx(async () => {
                const row = await attempts.end('att_D4', { state: 'done', finished_at: '2026-10-30T11:50:00Z' });
                assert.equal(row.state, 'done');
                await store.db.exec("UPDATE run_tasks SET state = 'succeeded' WHERE id = $1", [task]);
            });
            assert.equal((await store.db.one("SELECT state FROM codes_attempts WHERE id = 'att_D4'")).state, 'done', 'the attempt ended');
            assert.equal((await store.db.one('SELECT state FROM run_tasks WHERE id = $1', [task])).state, 'succeeded', 'the transaction was not aborted');
            assert.equal(warned.length, 1, warned.join('\n'));
            assert.match(warned[0], /last job of attempt att_D4 was not recorded/);
            const kept = await store.db.one("SELECT task_id FROM codes_machine_last_jobs WHERE subject = $1 AND machine = 'dev_ada_laptop' AND agent = 'codex'", [SUBJECT]);
            assert.equal(kept.task_id, 'tsk_01J8Z3Q4R5S6T7V8W9X0Y1Z2B2', 'the last job written before is kept');
        });

        await check('a job on the machine by its Network node id is that machine\'s last job too', async () => {
            const attempts = createAttempts({ store, harnesses: { get: () => null } });
            const task = 'tsk_01J8Z3Q4R5S6T7V8W9X0Y1Z2E5';
            await store.db.exec(`INSERT INTO run_tasks (id, subject, project_id, repo, prompt, agent, state, machine, created_at, updated_at)
                VALUES ($1, $2, 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1', 'https://github.com/a/b', 'fix it', 'opencode', 'running', 'lnk_ada', 1, 2)`, [task, SUBJECT]);
            await store.db.exec(`INSERT INTO codes_attempts (id, task_id, n, agent, machine, job_id, state)
                VALUES ('att_E5', $1, 1, 'opencode', 'lnk_ada', 'job_E', 'running')`, [task]);
            await attempts.end('att_E5', { state: 'done', finished_at: '2026-10-30T11:55:00Z' });
            const laptop = (await createFleet({ config: {}, store, log, now: () => NOW }).latest(SUBJECT)).machines.find((m) => m.id === 'dev_ada_laptop');
            assert.equal(laptop.node_id, 'lnk_ada');
            const opencode = laptop.agents.find((a) => a.agent === 'opencode');
            assert.equal(opencode.last_job.task_id, task, 'the newer job, written under the node id, is the last');
            assert.equal(laptop.agents.find((a) => a.agent === 'codex').last_job.task_id, 'tsk_01J8Z3Q4R5S6T7V8W9X0Y1Z2B2', 'other agents keep theirs');
        });

        await check('a start that never reached the machine (no Run job) is not its last job', async () => {
            const attempts = createAttempts({ store, harnesses: { get: () => null } });
            const task = 'tsk_01J8Z3Q4R5S6T7V8W9X0Y1Z2F6';
            await store.db.exec(`INSERT INTO run_tasks (id, subject, project_id, repo, prompt, agent, state, machine, created_at, updated_at)
                VALUES ($1, $2, 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1', 'https://github.com/a/b', 'fix it', 'codex', 'queued', 'dev_ada_laptop', 1, 2)`, [task, SUBJECT]);
            await store.db.exec(`INSERT INTO codes_attempts (id, task_id, n, agent, machine, state)
                VALUES ('att_F6', $1, 1, 'codex', 'dev_ada_laptop', 'queued')`, [task]);
            const before = await store.db.one("SELECT * FROM codes_machine_last_jobs WHERE subject = $1 AND machine = 'dev_ada_laptop' AND agent = 'codex'", [SUBJECT]);
            // As run-tasks does when Run refuses the submit: the attempt fails at once, with no job.
            const row = await attempts.end('att_F6', { state: 'failed', reason: 'refused', finished_at: '2026-10-30T12:30:00Z' });
            assert.equal(row.state, 'failed', 'the attempt itself still ends');
            const after = await store.db.one("SELECT * FROM codes_machine_last_jobs WHERE subject = $1 AND machine = 'dev_ada_laptop' AND agent = 'codex'", [SUBJECT]);
            assert.deepStrictEqual(after, before, 'the job that really ran stays the last one');
        });

        await check('Ready says the last job when the agent is nearly at its limit too', async () => {
            const last_job = { task_id: 'tsk_x', job_id: null, state: 'failed', finished_at: '2026-10-30T11:45:00.000Z' };
            const r = readiness([
                { agent: 'codex', state: 'low', used: 84, machines: [], last_job },
                { agent: 'opencode', state: 'ok', used: 0, machines: [], last_job },
                { agent: 'command-code', state: 'low', used: 90, machines: [], last_job: null },
            ]);
            assert.equal(r.get('codex').desc, 'Nearly at its limit · last job failed 2026-10-30');
            assert.equal(r.get('opencode').desc, 'Signed in on your machine · last job failed 2026-10-30');
            assert.equal(r.get('command-code').desc, 'Nearly at its limit', 'no job, no words about one');
        });

        await check('an expired session is said, not turned into an empty fleet', async () => {
            const fleet = createFleet({ config: { bot: { internalUrl: 'http://bot.test' } }, store, log, now: () => NOW, fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({ detail: 'unauthorized' }) }) });
            await assert.rejects(fleet.refresh(SUBJECT, 'stale'), (e) => e.status === 401);
        });
    } catch (e) {
        console.error(e);
        process.exitCode = 1;
    } finally {
        await testdb.close();
    }
    done();
})();
