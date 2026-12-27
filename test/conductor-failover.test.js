'use strict';

/**
 * The conductor's failover (owner 2026-11-03): before each turn the conductor's own agent and the fallbacks the person
 * chose are read against their machine's usage windows, and the turn runs on the first with room under the switch
 * point. What this checks:
 *   - the choice itself (conductor-failover.js): room, near, full, signed out, a window that already freed, no reading;
 *   - the settings: fallbacks and the switch point are checked and kept;
 *   - a conductor whose Claude Code is at 93% of its week runs its turn on Codex, comes back when the week frees, and
 *     each agent resumes its own session; the agent taking over is told what happened while it was away;
 *   - a machine whose runner is too old to switch is said so on the turn;
 *   - the harness takes a conductor turn on Codex or OpenCode, with the Codes MCP server in a 0700 launcher.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { boot, check, done } = require('./helpers/boot');
const failover = require('../server/domain/conductor-failover');
const job = require('../harness/job');

const NODE = 'lnk_01J8Z3Q4R5S6T7V8W9X0Y1Z2F1';
const DEVICE = 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2F1';
const HOUR = 3600_000;

(async () => {
    const now = Date.now();
    const later = new Date(now + 50 * HOUR).toISOString();
    const chain = [{ agent: 'claude-code', model: 'opus' }, { agent: 'codex', model: 'gpt-5.5' }, { agent: 'opencode', model: null }];
    const row = (pct, extra = {}) => ({ installed: true, signed_in: true, windows: pct == null ? [] : [{ name: 'week', pct, resets_at: later }], ...extra });

    await check('the choice: the first agent under the switch point takes the turn', async () => {
        let c = failover.choose({ chain, fleet: { 'claude-code': row(40), codex: row(10) }, now });
        assert.deepStrictEqual(c.pick, { agent: 'claude-code', model: 'opus' });
        assert.strictEqual(c.switched, false);
        assert.strictEqual(c.note, null);

        c = failover.choose({ chain, fleet: { 'claude-code': row(93), codex: row(20) }, now });
        assert.deepStrictEqual(c.pick, { agent: 'codex', model: 'gpt-5.5' }, 'near its limit, the next agent with room takes it');
        assert.strictEqual(c.switched, true);
        assert.match(c.note, /Claude Code is at 93% of its week \(resets in 2 d|resets \w{3} \d\d:\d\d UTC\)/);
        assert.match(c.note, /this turn runs on Codex \(gpt-5\.5\)/);

        c = failover.choose({ chain, fleet: { 'claude-code': row(93), codex: row(20) }, switchPct: 95, now });
        assert.strictEqual(c.pick.agent, 'claude-code', 'the person\'s switch point decides when it moves');

        c = failover.choose({ chain, fleet: { 'claude-code': row(100), codex: row(91), opencode: row(96) }, now });
        assert.strictEqual(c.pick.agent, 'codex', 'with nothing under the point, a near agent before a full one');

        c = failover.choose({ chain, fleet: { 'claude-code': row(92), codex: row(99), opencode: row(null, { signed_in: false }) }, now });
        assert.strictEqual(c.pick.agent, 'claude-code', 'a near primary beats full and signed-out fallbacks');

        c = failover.choose({ chain, fleet: { 'claude-code': row(100), codex: row(99), opencode: row(97) }, now });
        assert.strictEqual(c.pick.agent, 'claude-code', 'all at their limit: the primary tries, and its own answer says the limit');
        assert.match(c.note, /^Every agent in your chain is at its limit/);

        c = failover.choose({ chain: chain.slice(0, 1), fleet: { 'claude-code': row(100) }, now });
        assert.match(c.note, /no fallback is set/);

        c = failover.choose({ chain, fleet: { 'claude-code': row(null, { signed_in: false }), codex: row(5) }, now });
        assert.strictEqual(c.pick.agent, 'codex', 'a signed-out primary hands over');

        const freed = { installed: true, signed_in: true, windows: [{ name: 'week', pct: 100, resets_at: new Date(now - HOUR).toISOString() }] };
        c = failover.choose({ chain, fleet: { 'claude-code': freed, codex: row(5) }, now });
        assert.strictEqual(c.pick.agent, 'claude-code', 'a window whose reset has passed is free again');

        c = failover.choose({ chain, fleet: null, now });
        assert.strictEqual(c.pick.agent, 'claude-code', 'no reading at all: the primary, as before any machine reported');
        c = failover.choose({ chain, fleet: { 'claude-code': row(97) }, now });
        assert.strictEqual(c.pick.agent, 'codex', 'an unreported fallback is still tried before a full primary');
        assert.strictEqual(c.usage[1].state, 'unknown');
    });

    await check('the settings: fallbacks and the switch point are checked', async () => {
        assert.deepStrictEqual(failover.cleanFallbacks([{ agent: 'codex', model: 'gpt-5.5' }, { agent: 'opencode', model: '' }, '']),
            [{ agent: 'codex', model: 'gpt-5.5' }, { agent: 'opencode', model: null }]);
        assert.throws(() => failover.cleanFallbacks([{ agent: 'aider' }]), /fall back to/);
        assert.throws(() => failover.cleanFallbacks([{ agent: 'codex', model: 'gpt 5; rm -rf' }]), /model name/);
        assert.throws(() => failover.cleanFallbacks([{ agent: 'codex', model: 'a' }, { agent: 'codex', model: 'b' }, { agent: 'opencode' }, { agent: 'claude-code', model: 'sonnet' }]), /at most 3/);
        assert.strictEqual(failover.cleanSwitchPct('85'), 85);
        assert.throws(() => failover.cleanSwitchPct(99), /50 to 95/);
        assert.strictEqual(failover.resetsLabel(new Date(now + 30 * 60_000).toISOString(), now), 'resets in 30 min');
    });

    // ── The conductor, end to end on the in-process services ──
    const calls = [];
    const jobs = new Map();
    let counter = 0;
    const run = {
        enabled: true,
        async submit(o) {
            counter++;
            const id = `job_01J8Z3Q4R5S6T7V8W9X0Y1Z2F${String(counter).padStart(2, '0')}`;
            jobs.set(id, { id, state: 'queued', args: o.args });
            calls.push(o);
            return { id, state: 'queued' };
        },
        async read(jobId) { return jobs.get(jobId) || { id: jobId, state: 'running' }; },
        async cancel(jobId) { const j = jobs.get(jobId); if (j) j.state = 'cancelled'; return j; },
        async streamUrl() { throw new Error('no stream in this test'); },
    };
    const t = await boot({ run });
    const db = t.ctx.store.db;
    const ada = t.network.addUser('ada');
    t.network.addNode(ada.subject, { principal: NODE, node_id: 'node_ada', name: 'ada-laptop', status: 'active', last_seen_at: new Date().toISOString() });
    const machine = t.bot.addMachine({ id: DEVICE, node_id: NODE, name: 'ada-laptop', online: true });
    const report = (claudePct, codexPct) => {
        machine.fleet = [
            { agent: 'claude-code', installed: true, signed_in: true, windows: [{ name: '5h', pct: 10, resets_at: new Date(Date.now() + 2 * HOUR).toISOString() }, { name: 'week', pct: claudePct, resets_at: later }] },
            { agent: 'codex', installed: true, signed_in: true, windows: [{ name: 'week', pct: codexPct, resets_at: later }] },
        ];
        machine.fleet_at = new Date().toISOString();
    };
    const refresh = async () => t.ctx.fleet.refresh(ada.subject, t.network.userToken(ada));
    const post = (p, body) => t.get(p, { as: ada, json: body });
    const rowOf = async (id) => await db.one('SELECT * FROM run_tasks WHERE id = $1', [id]);
    const messagesOf = async (id) => await db.many('SELECT * FROM codes_conductor_messages WHERE task_id = $1 ORDER BY n ASC', [id]);
    // The machine's last job per agent (codes_machine_last_jobs), as Ready reads it.
    const lastJobs = async () => Object.fromEntries((await db.many('SELECT * FROM codes_machine_last_jobs WHERE subject = $1 AND machine = $2', [ada.subject, NODE]))
        .map((j) => [j.agent, { job_id: j.job_id, task_id: j.task_id, state: j.state, finished_at: new Date(j.finished_at).toISOString() }]));
    const endTurn = async (id, { agent, session, summary = 'Done that.' }) => {
        const r = await rowOf(id);
        const doc = { id: r.job_id, state: 'succeeded', result: { ok: true, summary, log: [{ t: 'agent', agent, session }] } };
        const updated = await t.ctx.tasks.applyEvent(r, { state: 'succeeded', job: doc, error: null });
        return await t.ctx.tasks.afterEnd(updated.id);
    };

    let taskId = null;
    try {
        await check('Claude Code at 93% of its week: the first turn runs on the fallback', async () => {
            await t.ctx.userSettings.save(ada.subject, { conductor_fallbacks: [{ agent: 'codex', model: 'gpt-5.5' }] });
            report(93, 20);
            await refresh();
            const res = await post('/api/v1/conductor', { folder: '/home/ada/work', machine: NODE, model: 'opus', safety: 'ask' });
            assert.strictEqual(res.status, 201, res.text);
            taskId = res.json().task.id;
            const submit = calls.at(-1);
            assert.strictEqual(submit.args.agent, 'codex');
            assert.strictEqual(submit.args.model, 'gpt-5.5');
            assert.strictEqual(submit.args.resume, undefined);
            assert.doesNotMatch(submit.args.prompt, /taking over/, 'the first turn needs no catch-up: it is the brief');
            const [first] = await messagesOf(taskId);
            assert.strictEqual(first.agent, 'codex');
            assert.match(first.switch_note, /Claude Code is at 93% of its week/);
            const view = res.json();
            assert.strictEqual(view.messages[0].agent, 'codex');
            assert.strictEqual(view.usage.chain.length, 2);
            assert.strictEqual(view.usage.chain[0].state, 'near');
            assert.strictEqual(view.usage.chain[1].state, 'ok');
        });

        await check('the week frees: the next turn is Claude Code again, told what Codex did', async () => {
            await endTurn(taskId, { agent: 'codex', session: 'thr_codex_1', summary: 'Split the plan into three tasks.' });
            assert.strictEqual((await messagesOf(taskId))[0].session, 'thr_codex_1', 'Codex\'s session is kept on its turn');
            const last = await lastJobs();
            assert.deepStrictEqual(Object.keys(last), ['codex'], 'Codex ran the turn: only its last job is written, not the lead agent\'s');
            assert.strictEqual(last.codex.job_id, (await messagesOf(taskId))[0].job_id);
            assert.strictEqual(last.codex.state, 'done');
            report(12, 20);
            await refresh();
            const res = await post(`/api/v1/conductor/${taskId}/messages`, { text: 'carry on with the second task' });
            assert.strictEqual(res.status, 201, res.text);
            const submit = calls.at(-1);
            assert.strictEqual(submit.args.agent, 'claude-code');
            assert.strictEqual(submit.args.model, 'opus');
            assert.strictEqual(submit.args.resume, undefined, 'Claude Code has no session of its own yet in this conversation');
            assert.match(submit.args.prompt, /You are taking over this conversation/);
            assert.match(submit.args.prompt, /carrying on from Codex/);
            assert.match(submit.args.prompt, /carry on with the second task$/);
            assert.ok(submit.args.prompt.length <= 16000, 'a turn stays inside a job\'s prompt size');
            const m = (await messagesOf(taskId))[1];
            assert.strictEqual(m.prompt, 'carry on with the second task', 'the person\'s own words are what the row keeps');
            assert.strictEqual(m.agent, 'claude-code');
            assert.strictEqual(m.switch_note, null);
        });

        await check('near again: Codex resumes its own session and hears turn 2', async () => {
            const before = (await lastJobs()).codex;
            await endTurn(taskId, { agent: 'claude-code', session: 'sess_claude_2', summary: 'Started the second task on OpenCode.' });
            const last = await lastJobs();
            assert.strictEqual(last['claude-code'].job_id, (await messagesOf(taskId))[1].job_id, 'Claude Code\'s turn is its last job');
            assert.strictEqual(last['claude-code'].state, 'done');
            assert.deepStrictEqual(last.codex, before, 'Codex\'s last job is still its own turn');
            report(95, 30);
            await refresh();
            await post(`/api/v1/conductor/${taskId}/messages`, { text: 'and the third' });
            const submit = calls.at(-1);
            assert.strictEqual(submit.args.agent, 'codex');
            assert.strictEqual(submit.args.resume, 'thr_codex_1', 'each agent resumes its own session');
            assert.match(submit.args.prompt, /since you last took part/);
            assert.match(submit.args.prompt, /Turn 2 — Claude Code/);
            assert.match(submit.args.prompt, /Started the second task on OpenCode\./);
            assert.doesNotMatch(submit.args.prompt, /hand-over brief this conversation started with/, 'Codex already read the brief');
        });

        await check('a runner too old to switch ran Claude Code: the turn says so, and the session stays with Claude Code', async () => {
            const codexBefore = (await lastJobs()).codex;
            await endTurn(taskId, { agent: 'claude-code', session: 'sess_claude_2' });
            const m = (await messagesOf(taskId))[2];
            assert.strictEqual(m.agent, 'claude-code');
            assert.match(m.switch_note, /Update OpenVibe Link/);
            const last = await lastJobs();
            assert.strictEqual(last['claude-code'].job_id, m.job_id, 'the agent that really ran it, not the one asked');
            assert.deepStrictEqual(last.codex, codexBefore, 'Codex was asked but did not run: its last job stays');
            report(10, 30);
            await refresh();
            await post(`/api/v1/conductor/${taskId}/messages`, { text: 'status?' });
            assert.strictEqual(calls.at(-1).args.resume, 'sess_claude_2');
        });

        await check('the pages say it: the conductor\'s usage card and the Settings section', async () => {
            const page = await t.get(`/tasks/${taskId}`, { as: ada });
            assert.strictEqual(page.status, 200);
            assert.match(page.text, /<h3>Usage<\/h3>/, 'the side panel says the usage');
            assert.match(page.text, /fallback 1 · 30% of week/);
            assert.match(page.text, /class="ovt-divider"><span>.*Claude Code is at 93% of its week/, 'the switch is a line in the thread');
            const settings = await t.get('/settings', { as: ada });
            assert.match(settings.text, /id="conductor"/);
            assert.match(settings.text, /<option value="codex" selected data-state="ok" data-badge="30% used"[^>]*>Codex<\/option>/, 'the fallback picker says what each agent is ready for');
            assert.match(settings.text, /name="fallback_model_1" value="gpt-5\.5"/);
        });

        await check('stopping an idle conductor leaves its last finished turn as the machine\'s last job', async () => {
            await endTurn(taskId, { agent: 'claude-code', session: 'sess_claude_2' });
            const before = await lastJobs();
            assert.strictEqual(before['claude-code'].job_id, (await messagesOf(taskId))[3].job_id);
            assert.strictEqual(before['claude-code'].state, 'done');
            assert.strictEqual((await rowOf(taskId)).state, 'succeeded', 'idle: the turn ended, nothing runs');
            const stopped = await post(`/api/v1/conductor/${taskId}/stop`, {});
            assert.strictEqual(stopped.status, 200, stopped.text);
            assert.strictEqual((await rowOf(taskId)).outcome, 'stopped');
            assert.deepStrictEqual(await lastJobs(), before, 'no job ran or stopped: nothing is relabelled or re-dated');
        });

        await check('a turn that fails with no result of its own is its own agent\'s, not the agent of the result before it', async () => {
            report(12, 30);
            await refresh();
            const res = await post('/api/v1/conductor', { folder: '/home/ada/third', machine: NODE, model: 'opus', safety: 'ask' });
            assert.strictEqual(res.status, 201, res.text);
            const id = res.json().task.id;
            assert.strictEqual(calls.at(-1).args.agent, 'claude-code');
            await endTurn(id, { agent: 'claude-code', session: 'sess_third_1' });
            const claudeJob = (await messagesOf(id))[0].job_id;
            report(95, 30);
            await refresh();
            await post(`/api/v1/conductor/${id}/messages`, { text: 'next' });
            assert.strictEqual(calls.at(-1).args.agent, 'codex');
            const r = await rowOf(id);
            const codexJob = r.job_id;
            // The machine went away: Run says failed and sends no result, so the row still holds Claude Code's.
            const failed = async () => {
                const updated = await t.ctx.tasks.applyEvent(await rowOf(id), { state: 'failed', job: { id: codexJob, state: 'failed' }, error: 'the machine went away' });
                await t.ctx.tasks.afterEnd(updated.id);
            };
            await failed();
            const last = await lastJobs();
            assert.strictEqual(last.codex.job_id, codexJob);
            assert.strictEqual(last.codex.state, 'failed');
            assert.strictEqual(last['claude-code'].job_id, claudeJob, 'Claude Code\'s finished turn is not overwritten by Codex\'s failure');
            assert.strictEqual(last['claude-code'].state, 'done');
            const turn = (await messagesOf(id))[1];
            assert.strictEqual(turn.job_id, codexJob);
            assert.strictEqual(turn.agent, 'codex', 'the turn keeps the agent it ran on: its job sent no result naming another');
            assert.doesNotMatch(String(turn.switch_note || ''), /instead of/, 'no "your machine ran Claude Code instead" for a job that said nothing');
            assert.strictEqual(turn.session, null, 'nor Claude Code\'s session filed under Codex');
            // The stream and the signed event both observe the same ending, a minute apart: the second changes nothing.
            const realNow = Date.now;
            Date.now = () => realNow() + 60_000;
            try { await failed(); } finally { Date.now = realNow; }
            assert.deepStrictEqual(await lastJobs(), last, 'the second observation neither relabels nor re-dates a last job');
            assert.strictEqual((await messagesOf(id))[1].agent, 'codex');
        });

        await check('stopping a running turn: the agent that runs it has it as its last job, stopped; the lead agent\'s stays', async () => {
            report(95, 30);
            await refresh();
            const res = await post('/api/v1/conductor', { folder: '/home/ada/other', machine: NODE, model: 'opus', safety: 'ask' });
            assert.strictEqual(res.status, 201, res.text);
            const id = res.json().task.id;
            assert.strictEqual(calls.at(-1).args.agent, 'codex', 'the turn runs on Codex, the conductor is led by Claude Code');
            const turnJob = (await rowOf(id)).job_id;
            const before = await lastJobs();
            const stopped = await post(`/api/v1/conductor/${id}/stop`, {});
            assert.strictEqual(stopped.status, 200, stopped.text);
            const last = await lastJobs();
            assert.strictEqual(last.codex.job_id, turnJob, 'Run\'s cancelled event need not come: the stop records it');
            assert.strictEqual(last.codex.task_id, id);
            assert.strictEqual(last.codex.state, 'stopped');
            assert.deepStrictEqual(last['claude-code'], before['claude-code'], 'Claude Code ran nothing here');
            // Run's cancelled event late (no timings, the clock moved on), then twice, then a "succeeded" that lost
            // the race with the stop.
            const late = async (state, result) => t.ctx.tasks.applyEvent(await rowOf(id), { state, job: { id: turnJob, state, ...(result ? { result } : {}) }, error: null });
            const stoppedAt = (await rowOf(id)).finished_at;
            const realNow = Date.now;
            Date.now = () => realNow() + 120_000;
            try {
                await late('cancelled');
                await late('cancelled');
                await late('succeeded', { ok: true, summary: 'late', log: [{ t: 'agent', agent: 'claude-code', session: 'sess_late' }] });
            } finally { Date.now = realNow; }
            const after = await lastJobs();
            assert.deepStrictEqual(after.codex, last.codex, 'a late receipt neither revives nor re-dates the stopped turn');
            assert.deepStrictEqual(after['claude-code'], before['claude-code'], 'nor writes it under the lead agent');
            assert.strictEqual(new Date((await rowOf(id)).finished_at).toISOString(), new Date(stoppedAt).toISOString(), 'the task keeps the time it was stopped');
            const attempt = await db.one('SELECT state FROM codes_attempts WHERE task_id = $1', [id]);
            assert.strictEqual(attempt.state, 'stopped', 'nor waits again for a message: the stop is final');
        });

        await check('a Stop Run confirms with its own time: the task, its attempt and the machine\'s last job all end then', async () => {
            report(95, 30);
            await refresh();
            const id = (await post('/api/v1/conductor', { folder: '/home/ada/run-time', machine: NODE, model: 'opus', safety: 'ask' })).json().task.id;
            const turnJob = (await rowOf(id)).job_id;
            // Run's cancelled reply carries the moment it really ended the job; Codes' own clock is 90 s on by then.
            const ranUntil = new Date().toISOString();
            const cancel = run.cancel;
            const realNow = Date.now;
            run.cancel = async (jobId) => { const j = jobs.get(jobId); j.state = 'cancelled'; j.timings = { finished_at: ranUntil }; return j; };
            Date.now = () => realNow() + 90_000;
            try {
                assert.strictEqual((await post(`/api/v1/conductor/${id}/stop`, {})).status, 200);
            } finally { run.cancel = cancel; Date.now = realNow; }
            const row = await rowOf(id);
            assert.strictEqual(row.outcome, 'stopped');
            assert.strictEqual(new Date(row.finished_at).toISOString(), ranUntil, 'the task ends when Run ended its job');
            const last = await lastJobs();
            assert.strictEqual(last.codex.job_id, turnJob);
            assert.strictEqual(last.codex.finished_at, ranUntil, 'the machine\'s last job ends then too');
            const attempt = await db.one('SELECT state, finished_at FROM codes_attempts WHERE task_id = $1', [id]);
            assert.strictEqual(attempt.state, 'stopped');
            assert.strictEqual(new Date(attempt.finished_at).toISOString(), ranUntil, 'and so does its attempt: one time for the stop');
        });

        await check('a late cancelled receipt of a stopped turn never displaces a newer job on the same machine and agent', async () => {
            report(95, 30);
            await refresh();
            const a = (await post('/api/v1/conductor', { folder: '/home/ada/late-a', machine: NODE, model: 'opus', safety: 'ask' })).json().task.id;
            assert.strictEqual(calls.at(-1).args.agent, 'codex');
            const aJob = (await rowOf(a)).job_id;
            const realNow = Date.now;
            try {
                // Later than anything before it in this file: the stop is Codex's last job.
                Date.now = () => realNow() + 10 * 60_000;
                assert.strictEqual((await post(`/api/v1/conductor/${a}/stop`, {})).status, 200);
                assert.strictEqual((await lastJobs()).codex.job_id, aJob);
                // A minute later another conductor's Codex turn finishes on the machine: it is Codex's last job.
                Date.now = () => realNow() + 11 * 60_000;
                const b = (await post('/api/v1/conductor', { folder: '/home/ada/late-b', machine: NODE, model: 'opus', safety: 'ask' })).json().task.id;
                assert.strictEqual(calls.at(-1).args.agent, 'codex');
                const bJob = (await rowOf(b)).job_id;
                await endTurn(b, { agent: 'codex', session: 'thr_late_b' });
                const newer = await lastJobs();
                assert.strictEqual(newer.codex.job_id, bJob);
                // Two minutes later Run's cancelled receipt for the stopped turn arrives, without timings, twice.
                Date.now = () => realNow() + 12 * 60_000;
                const receipt = async () => t.ctx.tasks.applyEvent(await rowOf(a), { state: 'cancelled', job: { id: aJob, state: 'cancelled' }, error: null });
                await receipt();
                await receipt();
                assert.deepStrictEqual(await lastJobs(), newer, 'the newer job stays the last one');
            } finally { Date.now = realNow; }
        });
    } finally {
        await t.close();
    }

    await check('the harness: a conductor turn on Codex or OpenCode, with the Codes tools in a launcher', async () => {
        const base = { kind: 'conductor', folder: '/home/ada/work', prompt: 'go', task_id: 'tsk_01J8Z3Q4R5S6T7V8W9X0Y1Z2F1', mcp: true, codes_url: 'https://codes.test' };
        assert.strictEqual(job.parseArgs(JSON.stringify({ ...base, agent: 'codex', safety: 'ask' }), {}).agent, 'codex');
        assert.strictEqual(job.parseArgs(JSON.stringify({ ...base, agent: 'codex', safety: 'ask' }), {}).permission, 'edit');
        assert.strictEqual(job.parseArgs(JSON.stringify({ ...base, agent: 'opencode', safety: 'full' }), {}).permission, 'full');
        assert.strictEqual(job.parseArgs(JSON.stringify({ ...base, agent: 'claude-code', safety: 'full' }), {}).permission, 'edit', 'Claude Code keeps its own permission modes');
        assert.strictEqual(job.parseArgs(JSON.stringify({ ...base, agent: 'aider' }), {}).agent, 'aider', 'every harness may lead');
        assert.strictEqual(job.parseArgs(JSON.stringify({ ...base, agent: 'not-a-harness' }), {}).agent, 'claude-code');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-codes-failover-'));
        try {
            const parsed = job.parseArgs(JSON.stringify({ ...base, agent: 'codex' }), {});
            const server = job.conductorMcpLauncher(path.join(dir, 'codes-mcp.sh'), parsed, { OPENVIBE_TOKEN: "tok'en" });
            assert.strictEqual(server.command, '/bin/sh');
            const st = fs.statSync(server.args[0]);
            assert.strictEqual(st.mode & 0o077, 0, 'only the job may read the launcher');
            const text = fs.readFileSync(server.args[0], 'utf8');
            assert.match(text, /export OPENVIBE_TOKEN='tok'\\''en'/, 'the token is quoted for the shell');
            assert.match(text, /export OPENVIBE_CONDUCTOR_TASK='tsk_/);
            assert.match(text, /exec '.+' '.+openvibe-codes\.js' mcp/);
            const oc = JSON.parse(fs.readFileSync(job.opencodeConfig(path.join(dir, 'opencode.json'), server), 'utf8'));
            assert.deepStrictEqual(oc.mcp.codes, { type: 'local', command: ['/bin/sh', server.args[0]], enabled: true });
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });

    done();
})().catch((e) => { console.error(e); process.exit(1); });
