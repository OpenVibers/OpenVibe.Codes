'use strict';
/**
 * Spare usage (plan §AD.37; the owner, 11-21: "if the weekly reset's coming up and there's still usage available … a task
 * list if it's not doing something else already … every ounce of your usage across all your code harnesses"): the
 * planner picks an agent whose window resets soon with time left and that is idle, the list's next task for it starts as
 * an ordinary Codes task, and what ended settles (back on the list when it repeats).
 */
const assert = require('node:assert/strict');
const { check, done } = require('./helpers/boot');
const { createStore } = require('../server/db');
const { testDb } = require('./helpers/db');
const { plan, createSpare, taskFields } = require('../server/domain/spare');
const { createFleet } = require('../server/domain/fleet');

const SUBJECT = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2AB';
const NOW = Date.parse('2026-11-21T01:00:00Z');
const inH = (h) => new Date(NOW + h * 3600e3).toISOString();
const FRESH = new Date(NOW - 60e3).toISOString();
const ago = (h) => new Date(NOW - h * 3600e3).toISOString();
/** A fleet.agents() row: each window read a minute ago unless it says otherwise; the signed-in machines read the same. The
 *  row-level read_at is the heartbeat's time (what this branch's first try trusted): a reading's age is its windows' own. */
const agent = (id, windows, extra = {}) => {
    const read = windows.map((w) => (w && !('read_at' in w) ? { ...w, read_at: FRESH } : w));
    return { agent: id, name: id, state: 'ok', signed_in: true, windows: read, signed_in_windows: read, read_at: FRESH, ...extra };
};
const task = (id, extra = {}) => ({ id, state: 'queued', priority: 3, agent: 'any', created_at: `2026-11-20T00:0${id.slice(-1)}:00Z`, ...extra });

(async () => {
    await check('the planner: soonest reset with time left, idle, short windows not full; one at a time; priorities and named agents', () => {
        const settings = { enabled: true, reset_within_hours: 12, min_left_pct: 15, keep_pct: 5, max_running: 1 };
        const agents = [
            agent('claude-code', [{ name: '5h', pct: 10, resets_at: inH(3) }, { name: 'week', pct: 40, resets_at: inH(6) }]),
            agent('codex', [{ name: 'week', pct: 0, resets_at: inH(80) }]),
            agent('command-code', [{ name: '5h', pct: 97, resets_at: inH(2) }, { name: 'week', pct: 10, resets_at: inH(4) }]),
            agent('opencode', [{ name: 'week', pct: 92, resets_at: inH(5) }]),
            agent('minimax-code', [{ name: 'week', pct: 20, resets_at: inH(1) }], { signed_in: false }),
        ];
        const out = plan({ settings, tasks: [task('t2', { priority: 2 }), task('t1', { priority: 1, agent: 'codex' }), task('t3')], agents, now: NOW });
        assert.deepEqual(out.picks.map((p) => [p.task.id, p.agent, p.window]), [['t2', 'claude-code', '5h']], 'claude-code\'s 5h window resets first; the codex-only task waits for codex');
        const why = Object.fromEntries(out.agents.map((a) => [a.agent, a.why]));
        assert.match(why.codex, /next reset is in 80 h/);
        assert.match(why['command-code'], /window of its plan is full/);
        assert.match(why.opencode, /8% of its week window is left \(you asked for 15%\)/);
        assert.match(why['minimax-code'], /not signed in/);
        const busy = plan({ settings, tasks: [task('t3')], agents, busy: new Set(['claude-code']), now: NOW });
        assert.equal(busy.picks.length, 0, 'an agent working on something of yours takes nothing');
        const full = plan({ settings, tasks: [task('t3')], agents, running: 1, now: NOW });
        assert.match(full.agents.find((a) => a.agent === 'claude-code').why, /1 of the list already running/);
        const stale = plan({ settings, tasks: [task('t3')], agents: [agent('codex', [{ name: 'week', pct: 100, resets_at: new Date(NOW - 1000).toISOString() }, { name: 'next', pct: 0, resets_at: inH(2) }])], now: NOW });
        assert.equal(stale.picks.length, 0, 'a reading past its reset is not assumed refilled');
        assert.match(stale.agents[0].why, /week window was due to reset 1 min ago and has no new reading yet/);
    });

    await check('only a known, fresh reading starts anything: stale, malformed, late resets and unknown times are refused, each said', () => {
        const settings = { enabled: true, reset_within_hours: 12, min_left_pct: 15, keep_pct: 5, max_running: 4 };
        const ok = [{ name: '5h', pct: 20, resets_at: inH(2) }, { name: 'week', pct: 30, resets_at: inH(10) }];
        const at = (when) => ok.map((w) => ({ ...w, read_at: when }));
        const cases = {
            fresh: [agent('fresh', ok), null],
            notstarted: [agent('notstarted', [{ name: '5h', pct: 0, resets_at: null }, ok[1]]), null],
            exhausted: [agent('exhausted', [{ name: '5h', pct: 100, resets_at: inH(1) }, ok[1]]), /window of its plan is full/],
            stale: [agent('stale', at(ago(2))), /5h window was read 2 h ago: waiting for a fresh reading/],
            resent: [agent('resent', [ok[0], { ...ok[1], read_at: ago(3) }], { read_at: FRESH }), /week window was read 3 h ago/],
            undated: [agent('undated', at(null)), /do not send when they read its plan yet \(an OpenVibe Link and OpenVibe\.Bot update carries it\)/],
            halfdated: [agent('halfdated', [{ ...ok[0], read_at: null }, ok[1]]), /have not said when they read its 5h window/],
            malformed: [agent('malformed', at('yesterday')), /have not said when they read its 5h window/],
            future: [agent('future', at(inH(1))), /5h window has a reading time in the future/],
            noreset: [agent('noreset', [{ name: '5h', pct: 62 }, ok[1]]), /5h window is 62% used and reports no reset time/],
            negative: [agent('negative', [{ name: '5h', pct: -5, resets_at: inH(2) }, ok[1]]), /5h window reports no usable number/],
            nopct: [agent('nopct', [{ name: '5h', pct: null, used: null, limit: 100, resets_at: inH(2) }, ok[1]]), /5h window reports no usable number/],
            nan: [agent('nan', [{ name: '5h', pct: 'abc', resets_at: inH(2) }]), /5h window reports no usable number/],
            empty: [agent('empty', [{ name: '5h', used: null, limit: 100, resets_at: inH(2) }]), /5h window reports no usable number/],
            badtime: [agent('badtime', [{ name: 'week', pct: 10, resets_at: 'soon' }]), /no readable reset time/],
            late: [agent('late', [{ name: '5h', pct: 100, resets_at: new Date(NOW - 10 * 60e3).toISOString() }, ok[1]]), /5h window was due to reset 10 min ago/],
            // Not numbers, so not a genuine 0 and not a window that has not started: the 5h window is unknown.
            falseused: [agent('falseused', [{ name: '5h', used: false, limit: 100, resets_at: null }, ok[1]]), /5h window reports no usable number/],
            blankpct: [agent('blankpct', [{ name: '5h', pct: '  ', resets_at: null }, ok[1]]), /5h window reports no usable number/],
            arraypct: [agent('arraypct', [{ name: '5h', pct: [], resets_at: null }, ok[1]]), /5h window reports no usable number/],
        };
        const tasks = Object.keys(cases).map((k, i) => task(`t${i}`, { agent: k }));
        const out = plan({ settings, tasks, agents: Object.values(cases).map(([a]) => a), now: NOW });
        assert.deepEqual(out.picks.map((p) => p.agent), ['fresh', 'notstarted'], 'a start only where every window is known and fresh; a window not started yet (a genuine 0, no reset) is known');
        for (const [id, [, why]] of Object.entries(cases)) if (why) assert.match(out.agents.find((a) => a.agent === id).why, why, id);
    });

    await check('a task needs words and a repository; owner/name becomes its GitHub address', () => {
        assert.match(taskFields({ repo: 'a/b' }).error, /Say what to do/);
        assert.match(taskFields({ prompt: 'x' }).error, /Name the repository/);
        assert.equal(taskFields({ prompt: 'Add tests', repo: 'OpenVibers/OpenVibe.Codes' }).fields.repo, 'https://github.com/OpenVibers/OpenVibe.Codes');
        assert.match(taskFields({ prompt: 'x', repo: 'a/b', agent: 'Bad Agent!' }).error, /agent/);
    });

    const testdb = await testDb();
    const store = createStore(testdb.db, { now: () => NOW });
    const started = [];
    const fakeTasks = {
        async start({ subject, project, args, via }) {
            const id = store.newId('tsk');
            await store.db.exec('INSERT INTO run_tasks (id, subject, project_id, repo, prompt, agent, state, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)', [id, subject, project, args.repo, args.prompt, args.agent, 'running', NOW]);
            started.push({ id, subject, project, agent: args.agent, repo: args.repo, via });
            return { id };
        },
        async latestProject() { return null; },
    };
    const fleet = { async agents() { return [agent('codex', [{ name: 'week', pct: 30, resets_at: inH(5) }])]; } };
    const pushed = [];
    const notify = { async push(n) { pushed.push(n); return { sent: true }; } };
    const spare = createSpare({ store, fleet, tasks: fakeTasks, notify, log: { warn() {}, info() {} }, now: () => NOW });
    try {
        await check('the list starts its next task on the agent with time left, as an ordinary Codes task, and settles it', async () => {
            const t = await spare.add(SUBJECT, { title: 'Fleet tests', prompt: 'Add tests for fleet.js', repo: 'OpenVibers/OpenVibe.Codes', repeat: true });
            assert.equal(t.state, 'queued');
            const off = await spare.tick();
            assert.deepEqual([off.started, off.settled], [0, 0], 'nothing while the list is off');
            await spare.saveSettings(SUBJECT, { enabled: true }, { project: null });
            await spare.tick();
            assert.match((await spare.list(SUBJECT))[0].note, /which project to run in/, 'without a project it says what is missing');
            await spare.saveSettings(SUBJECT, { enabled: true }, { project: 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2AB' });
            const first = await spare.tick();
            assert.deepEqual([first.started, first.settled], [1, 0]);
            assert.deepEqual(started.map((s) => [s.agent, s.repo, s.via]), [['codex', 'https://github.com/OpenVibers/OpenVibe.Codes', 'spare']]);
            const running = (await spare.list(SUBJECT))[0];
            assert.equal(running.state, 'running');
            assert.match(running.note, /70% of its week window left, resetting in 5 h/);
            const again = await spare.tick();
            assert.deepEqual([again.started, again.settled], [0, 0], 'one at a time, and codex is busy with it');
            await store.db.exec("UPDATE run_tasks SET state = 'succeeded' WHERE id = $1", [running.task_id]);
            const third = await spare.tick();
            assert.deepEqual([third.started, third.settled], [1, 1], 'settled (it repeats: back on the list) and started again');
            assert.equal((await spare.list(SUBJECT))[0].runs, 2);
        });

        await check('a plan about to reset with much left and nothing to use it: the person is told once per window', async () => {
        const OTHER = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2AC';
        const nudgeFleet = { async agents() { return [agent('claude-code', [{ name: 'week', pct: 25, resets_at: inH(6) }])]; } };
        const told = [];
        const s2 = createSpare({ store, fleet: nudgeFleet, tasks: fakeTasks, notify: { async push(n) { told.push(n); return { sent: true }; } }, log: { warn() {}, info() {} }, now: () => NOW, config: { baseUrl: 'https://openvibe.codes' } });
        await s2.saveSettings(OTHER, { enabled: false });
        await s2.tick();
        const mine = told.filter((n) => n.subject === OTHER);
        assert.equal(mine.length, 1);
        assert.equal(mine[0].type, 'WATCH_TRIGGERED');
        assert.equal(mine[0].title, 'claude-code: 75% of its week left');
        assert.match(mine[0].message, /resets in 6 h and what is left is lost\. Turn on spare usage: give it something to do\./);
        assert.equal(mine[0].url, 'https://openvibe.codes/settings/spare');
        await s2.tick();
        assert.equal(told.filter((n) => n.subject === OTHER).length, 1, 'once per window');
    });

    await check('a stale fleet starts nothing and tells nothing; the same list starts once when the reading is fresh', async () => {
        const MEMBER = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2AD';
        let readAt = ago(3);
        const told = [];
        const s3 = createSpare({ store, fleet: { async agents(subject) { return subject === MEMBER ? [agent('opencode', [{ name: 'week', pct: 10, resets_at: inH(4), read_at: readAt }])] : []; } }, tasks: fakeTasks, notify: { async push(n) { told.push(n); return { sent: true }; } }, log: { warn() {}, info() {} }, now: () => NOW });
        await s3.saveSettings(MEMBER, { enabled: true }, { project: 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2AB' });
        await s3.add(MEMBER, { prompt: 'Tidy the docs', repo: 'OpenVibers/OpenVibe.Codes' });
        const before = started.length;
        await s3.tick();
        assert.equal(started.filter((s) => s.subject === MEMBER).length, 0, 'no start on a 3 h old reading');
        assert.equal(told.filter((n) => n.subject === MEMBER).length, 0, 'no nudge on a 3 h old reading');
        assert.match((await s3.view(MEMBER)).agents[0].why, /week window was read 3 h ago/);
        readAt = FRESH;
        await s3.tick();
        await s3.tick();
        const mine = started.slice(before).filter((s) => s.subject === MEMBER);
        assert.deepEqual(mine.map((s) => [s.agent, s.via]), [['opencode', 'spare']], 'one attributable start, not repeated by a second wake');
    });

    await check('only a machine that could take the job speaks for the plan: a newer signed-out machine never makes an old reading fresh', async () => {
        const PERSON = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2AE';
        // The laptop is signed in and last read its plan 3 h ago (its Link keeps sending that reading); the desk, signed
        // out, read its login file a minute ago. The heartbeat times are both recent.
        const bot = async () => ({ ok: true, status: 200, json: async () => ({ machines: [
            { id: 'dev_laptop', node_id: 'lnk_laptop', name: 'laptop', online: true, fleet_at: ago(0.01), fleet: [
                { agent: 'codex', installed: true, signed_in: true, windows: [{ name: 'week', used: 10, limit: 100, resets_at: inH(4), read_at: ago(3) }] },
            ] },
            { id: 'dev_desk', node_id: 'lnk_desk', name: 'desk', online: true, fleet_at: FRESH, fleet: [
                { agent: 'codex', installed: true, signed_in: false, windows: [{ name: 'week', used: 5, limit: 100, resets_at: inH(4), read_at: FRESH }] },
            ] },
        ] }) });
        const fleet2 = createFleet({ config: { bot: { internalUrl: 'http://bot.test' } }, store, log: { warn() {} }, now: () => NOW, fetchImpl: bot, balance: async () => ({}) });
        await fleet2.refresh(PERSON, 'tok');
        const s4 = createSpare({ store, fleet: fleet2, tasks: fakeTasks, log: { warn() {}, info() {} }, now: () => NOW });
        await s4.saveSettings(PERSON, { enabled: true }, { project: 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2AB' });
        await s4.add(PERSON, { prompt: 'Tidy the docs', repo: 'OpenVibers/OpenVibe.Codes' });
        await s4.tick();
        assert.equal(started.filter((s) => s.subject === PERSON).length, 0, 'no start on the laptop\'s 3 h old reading');
        const why = (await s4.view(PERSON)).agents[0].why;
        assert.match(why, /week window was read 3 h ago/, 'the signed-out desk\'s fresh reading does not stand in');
    });

    await check('each start is checked at its own moment: a window that resets while an earlier start is accepted starts nothing', async () => {
        const PERSON = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2AF';
        let t = NOW;
        const rows = [
            agent('claude-code', [{ name: '5h', pct: 10, resets_at: inH(10 / 60) }]),
            agent('codex', [{ name: '5h', pct: 10, resets_at: inH(15 / 60) }]),
        ];
        // Accepting a task takes 20 minutes here: past codex's reset, while its reading is still within its age.
        const slow = { async start(x) { const r = await fakeTasks.start(x); t += 20 * 60e3; return r; }, async latestProject() { return null; } };
        const s5 = createSpare({ store, fleet: { async agents(subject) { return subject === PERSON ? rows : []; } }, tasks: slow, log: { warn() {}, info() {} }, now: () => t });
        await s5.saveSettings(PERSON, { enabled: true, max_running: 2 }, { project: 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2AB' });
        await s5.add(PERSON, { prompt: 'First', repo: 'OpenVibers/OpenVibe.Codes', agent: 'claude-code' });
        await s5.add(PERSON, { prompt: 'Second', repo: 'OpenVibers/OpenVibe.Codes', agent: 'codex' });
        const before = started.length;
        await s5.tick();
        assert.deepEqual(started.slice(before).filter((s) => s.subject === PERSON).map((s) => s.agent), ['claude-code'], 'only the start whose window still held');
        const second = (await s5.list(PERSON)).find((x) => x.agent === 'codex');
        assert.equal(second.state, 'queued');
        assert.match(second.note, /not started: its 5h window was due to reset 5 min ago/);
    });

    await check('a fleet as Bot reports it today (no reading times) starts nothing and says why, not that the reading is old', async () => {
        const PERSON = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2AG';
        // Bot's server/fleet.js keeps name/used/limit/resets_at of each window, and the Link's FleetWindow the same: no read_at.
        const bot = async () => ({ ok: true, status: 200, json: async () => ({ machines: [
            { id: 'dev_laptop', node_id: 'lnk_laptop', name: 'laptop', online: true, fleet_at: FRESH, fleet: [
                { agent: 'codex', installed: true, signed_in: true, windows: [{ name: '5h', used: 10, limit: 100, resets_at: inH(2) }, { name: 'week', used: 20, limit: 100, resets_at: inH(9) }] },
            ] },
        ] }) });
        const fleet3 = createFleet({ config: { bot: { internalUrl: 'http://bot.test' } }, store, log: { warn() {} }, now: () => NOW, fetchImpl: bot, balance: async () => ({}) });
        await fleet3.refresh(PERSON, 'tok');
        const told = [];
        const s6 = createSpare({ store, fleet: fleet3, tasks: fakeTasks, notify: { async push(n) { told.push(n); return { sent: true }; } }, log: { warn() {}, info() {} }, now: () => NOW });
        await s6.saveSettings(PERSON, { enabled: true }, { project: 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2AB' });
        await s6.add(PERSON, { prompt: 'Tidy the docs', repo: 'OpenVibers/OpenVibe.Codes' });
        await s6.tick();
        assert.equal(started.filter((x) => x.subject === PERSON).length, 0, 'a heartbeat time is no reading time: nothing starts');
        assert.equal(told.filter((n) => n.subject === PERSON).length, 0, 'and nobody is nudged');
        const v = await s6.view(PERSON);
        assert.match(v.agents[0].why, /do not send when they read its plan yet/);
        assert.deepEqual(v.agents[0].windows.map((w) => [w.name, w.used_pct, w.read_at]), [['5h', 10, null], ['week', 20, null]], 'the meters still show the reading');
    });

    await check('each start rechecks busy and the fleet: an agent that turns busy or goes offline during an earlier start does not start', async () => {
        const PERSON = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2AH';
        const up = { codex: true };
        const rows = () => [
            agent('claude-code', [{ name: '5h', pct: 10, resets_at: inH(1) }]),
            agent('codex', [{ name: '5h', pct: 10, resets_at: inH(2) }]),
            agent('opencode', [{ name: '5h', pct: 10, resets_at: inH(3) }]),
        ].map((a) => (a.agent === 'codex' && !up.codex ? { ...a, signed_in_windows: [] } : a));
        // Accepting the first task: codex goes offline (its machine leaves), and something of the person's starts on opencode.
        const busyMaker = { async start(x) {
            const r = await fakeTasks.start(x);
            if (x.args.agent === 'claude-code') {
                up.codex = false;
                await store.db.exec('INSERT INTO run_tasks (id, subject, project_id, repo, prompt, agent, state, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)', [store.newId('tsk'), PERSON, 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2AB', 'https://github.com/OpenVibers/OpenVibe.Codes', 'mine', 'opencode', 'running', NOW]);
            }
            return r;
        }, async latestProject() { return null; } };
        const s7 = createSpare({ store, fleet: { async agents(subject) { return subject === PERSON ? rows() : []; } }, tasks: busyMaker, log: { warn() {}, info() {} }, now: () => NOW });
        await s7.saveSettings(PERSON, { enabled: true, max_running: 3 }, { project: 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2AB' });
        await s7.add(PERSON, { prompt: 'First', repo: 'OpenVibers/OpenVibe.Codes', agent: 'claude-code' });
        await s7.add(PERSON, { prompt: 'Second', repo: 'OpenVibers/OpenVibe.Codes', agent: 'codex' });
        await s7.add(PERSON, { prompt: 'Third', repo: 'OpenVibers/OpenVibe.Codes', agent: 'opencode' });
        const before = started.length;
        await s7.tick();
        assert.deepEqual(started.slice(before).filter((x) => x.subject === PERSON).map((x) => x.agent), ['claude-code'], 'only the first; the others changed under it');
        const list = await s7.list(PERSON);
        assert.equal(list.find((x) => x.agent === 'claude-code').state, 'running', 'the first start itself went through');
        assert.match(list.find((x) => x.agent === 'codex').note, /not started: its plan reports no window with a reset time/, 'offline: no reading from a machine that could take it');
        assert.match(list.find((x) => x.agent === 'opencode').note, /not started: it is working on something of yours/, 'busy now');
    });

    await check('each start rereads the person\'s list and settings: a task deleted or paused, or spare usage turned off, during an earlier start does not start', async () => {
        const rows = () => [
            agent('claude-code', [{ name: '5h', pct: 10, resets_at: inH(1) }]),
            agent('codex', [{ name: '5h', pct: 10, resets_at: inH(2) }]),
            agent('opencode', [{ name: '5h', pct: 10, resets_at: inH(3) }]),
        ];
        const run = async (PERSON, during) => {
            const mine = [];
            const s9 = createSpare({ store, fleet: { async agents(subject) { return subject === PERSON ? rows() : []; } }, tasks: { async start(x) {
                const r = await fakeTasks.start(x);
                mine.push(x.args.agent);
                if (x.args.agent === 'claude-code') await during(s9, PERSON);
                return r;
            }, async latestProject() { return null; } }, log: { warn() {}, info() {} }, now: () => NOW });
            await s9.saveSettings(PERSON, { enabled: true, max_running: 3 }, { project: 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2AB' });
            for (const [prompt, a] of [['First', 'claude-code'], ['Second', 'codex'], ['Third', 'opencode']]) await s9.add(PERSON, { prompt, repo: 'OpenVibers/OpenVibe.Codes', agent: a });
            await s9.tick();
            return { mine, list: await s9.list(PERSON) };
        };
        // While the first task is being accepted, the person deletes the second and pauses the third.
        const withdrawn = await run('usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2AK', async (s, p) => {
            const l = await s.list(p);
            await s.remove(p, l.find((t) => t.agent === 'codex').id);
            await s.update(p, l.find((t) => t.agent === 'opencode').id, { state: 'paused' });
        });
        assert.deepEqual(withdrawn.mine, ['claude-code'], 'a deleted or paused task never starts on the person\'s plan');
        assert.equal(withdrawn.list.find((t) => t.agent === 'opencode').state, 'paused', 'the pause stands');
        assert.ok(!withdrawn.list.some((t) => t.agent === 'codex'), 'the deleted task stays deleted');
        // While the first task is being accepted, the person turns spare usage off.
        const off = await run('usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2AM', (s, p) => s.saveSettings(p, { enabled: false }));
        assert.deepEqual(off.mine, ['claude-code'], 'once spare usage is off, nothing more of the list starts');
        assert.ok(off.list.filter((t) => t.agent !== 'claude-code').every((t) => t.state === 'queued'), 'the rest stays on the list');
        // While the first task is being accepted, the person lowers how many of the list may run at once to one.
        const one = await run('usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2AN', (s, p) => s.saveSettings(p, { max_running: 1 }));
        assert.deepEqual(one.mine, ['claude-code'], 'the lower limit holds for the rest of the tick');
        assert.match(one.list.find((t) => t.agent === 'codex').note, /not started: .*1 of the list already running/);
    });

    await check('what the person withdraws while the fleet is being read again for a later start (a slow Bot) does not start either', async () => {
        const rows = () => [
            agent('claude-code', [{ name: '5h', pct: 10, resets_at: inH(1) }]),
            agent('codex', [{ name: '5h', pct: 10, resets_at: inH(2) }]),
        ];
        const run = async (PERSON, during) => {
            const mine = [];
            let reads = 0;
            const s10 = createSpare({ store, fleet: {
                // The fleet is read again before the second start; while Bot is answering, the person acts.
                async refreshAsService(subject) { if (subject === PERSON && ++reads === 2) await during(s10, PERSON); return { ok: true }; },
                async agents(subject) { return subject === PERSON ? rows() : []; },
            }, tasks: { async start(x) { const r = await fakeTasks.start(x); mine.push(x.args.agent); return r; }, async latestProject() { return null; } },
            log: { warn() {}, info() {} }, now: () => NOW });
            await s10.saveSettings(PERSON, { enabled: true, max_running: 2 }, { project: 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2AB' });
            for (const [prompt, a] of [['First', 'claude-code'], ['Second', 'codex']]) await s10.add(PERSON, { prompt, repo: 'OpenVibers/OpenVibe.Codes', agent: a });
            await s10.tick();
            assert.equal(reads, 2, 'the fleet was read again before the second start');
            return { mine, list: await s10.list(PERSON) };
        };
        const paused = await run('usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2AP', async (s, p) => s.update(p, (await s.list(p)).find((t) => t.agent === 'codex').id, { state: 'paused' }));
        assert.deepEqual(paused.mine, ['claude-code'], 'a task paused while the fleet was read does not start');
        assert.equal(paused.list.find((t) => t.agent === 'codex').state, 'paused', 'and the pause stands');
        const deleted = await run('usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2AQ', async (s, p) => s.remove(p, (await s.list(p)).find((t) => t.agent === 'codex').id));
        assert.deepEqual(deleted.mine, ['claude-code'], 'a task deleted while the fleet was read does not start');
        const off = await run('usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2AR', (s, p) => s.saveSettings(p, { enabled: false }));
        assert.deepEqual(off.mine, ['claude-code'], 'spare usage turned off while the fleet was read: nothing more starts');
        const one = await run('usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2AS', (s, p) => s.saveSettings(p, { max_running: 1 }));
        assert.deepEqual(one.mine, ['claude-code'], 'the limit lowered while the fleet was read holds');
    });

    await check('the meters show every reading the fleet holds, also a signed-out or offline machine\'s; the plan still ignores them', async () => {
        const PERSON = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2AJ';
        const row = { ...agent('codex', [{ name: 'week', pct: 40, resets_at: inH(5) }]), signed_in_windows: [] };
        const s8 = createSpare({ store, fleet: { async agents(subject) { return subject === PERSON ? [row] : []; } }, tasks: fakeTasks, log: { warn() {}, info() {} }, now: () => NOW });
        const v = await s8.view(PERSON);
        assert.deepEqual(v.agents[0].windows, [{ name: 'week', used_pct: 40, resets_at: inH(5), read_at: FRESH }], 'the offline machine\'s reading is on the page');
        assert.equal(v.agents[0].take, false);
        assert.match(v.agents[0].why, /no window with a reset time/, 'but it is not what the plan reads');
    });

    await check('the view says per agent what it has left and why it would or would not take a task', async () => {
            const v = await spare.view(SUBJECT);
            assert.equal(v.settings.enabled, true);
            assert.ok(!('project_id' in v.settings), 'the project stays inside');
            assert.deepEqual(v.agents[0].windows, [{ name: 'week', used_pct: 30, resets_at: inH(5), read_at: FRESH }]);
            assert.match(v.agents[0].why, /working on something of yours/);
            await assert.rejects(spare.saveSettings(SUBJECT, { reset_within_hours: 'soon' }), /reset_within_hours/);
            const s = await spare.saveSettings(SUBJECT, { min_left_pct: 10, keep_pct: 20 });
            assert.equal(s.keep_pct, 9, 'what you keep stays under what you ask for');
        });
    } finally {
        await testdb.close();
    }
    done();
})();
