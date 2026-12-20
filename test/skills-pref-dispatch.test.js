'use strict';
/**
 * Item 68 FIX round: the skills preference through its real paths.
 * - Saving the /settings/agents form without naming skills preserves the saved switch (and the form's own
 *   checkbox, unchecked, is an explicit off).
 * - An ordinary job carries the agent's switch to Run.
 * - Conductor turns carry the switch of the agent actually taking the turn: the fallback when Claude Code is
 *   near its limit, Claude Code when the window frees (continued turn), and the fallback again after — each
 *   turn's own agent pref, on or off.
 */
const assert = require('assert');
const { parseArgs } = require('../harness/job');
const { boot, check, done } = require('./helpers/boot');

const NODE = 'lnk_01J8Z3Q4R5S6T7V8W9X0Y1Z2F1';
const DEVICE = 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2F1';
const HOUR = 3600_000;
const REPO = 'https://github.com/OpenVibers/OpenVibe.Codes';
const PROJECT = 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1';

(async () => {
    const calls = [];
    const jobs = new Map();
    let counter = 0;
    const run = {
        enabled: true,
        async submit(o) {
            counter++;
            const id = `job_01J8Z3Q4R5S6T7V8W9X0Y1Z2F${counter}`;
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
    const later = new Date(Date.now() + 50 * HOUR).toISOString();
    const report = (claudePct, codexPct) => {
        machine.fleet = [
            { agent: 'claude-code', installed: true, signed_in: true, windows: [{ name: 'week', pct: claudePct, resets_at: later }] },
            { agent: 'codex', installed: true, signed_in: true, windows: [{ name: 'week', pct: codexPct, resets_at: later }] },
        ];
        machine.fleet_at = new Date().toISOString();
    };
    const refresh = async () => t.ctx.fleet.refresh(ada.subject, t.network.userToken(ada));
    const post = (p, body) => t.get(p, { as: ada, json: body });
    const rowOf = async (id) => await db.one('SELECT * FROM run_tasks WHERE id = $1', [id]);
    const endTurn = async (id, { agent, session }) => {
        const r = await rowOf(id);
        const doc = { id: r.job_id, state: 'succeeded', result: { ok: true, summary: 'Done.', log: [{ t: 'agent', agent, session }] } };
        const updated = await t.ctx.tasks.applyEvent(r, { state: 'succeeded', job: doc, error: null });
        return await t.ctx.tasks.afterEnd(updated.id);
    };
    const formPost = (form) => t.get('/settings/agents', { as: ada, method: 'POST', headers: { 'sec-fetch-site': 'same-origin' }, form });
    const prefsOf = async () => (await t.ctx.userSettings.get(ada.subject)).harness_prefs;

    try {
        await check('saving the agents form without naming skills preserves the saved switch; the checkbox can turn it off', async () => {
            await t.ctx.userSettings.save(ada.subject, { harness_prefs: { codex: { model: 'gpt-5', skills: true } } });
            // A real browser sends every agent's fields, markers included. Saving codex must not write Off to
            // the untouched agents or expand entries for them: claude-code's unchecked box (stored: nothing)
            // leaves no entry at all, and codex's switch survives a model-only edit.
            const saved = await formPost({
                p_codex_model: 'gpt-5.5', p_codex_code_mode: '', p_codex_effort: '', p_codex_instructions: '', p_codex_skills: 'on',
                'p_claude-code_skills_form': '1', 'p_claude-code_model': '', 'p_claude-code_code_mode': '', 'p_claude-code_effort': '', 'p_claude-code_instructions': '',
            });
            assert.strictEqual(saved.status, 303, saved.text.slice(0, 200));
            assert.deepStrictEqual(await prefsOf(), { codex: { model: 'gpt-5.5', skills: true } },
                'one saved agent, one entry: no Off written to untouched agents');
            // The rendered checkbox, present but unchecked, is an explicit off.
            const off = await formPost({ p_codex_skills_form: '1', p_codex_model: 'gpt-5.5' });
            assert.strictEqual(off.status, 303, off.text.slice(0, 200));
            assert.deepStrictEqual(await prefsOf(), { codex: { model: 'gpt-5.5', skills: false } });
            // And checked is on again, read back on the page.
            const on = await formPost({ p_codex_skills_form: '1', p_codex_skills: 'on', p_codex_model: 'gpt-5.5' });
            assert.strictEqual(on.status, 303, on.text.slice(0, 200));
            assert.deepStrictEqual(await prefsOf(), { codex: { model: 'gpt-5.5', skills: true } });
            const page = await t.get('/settings/agents', { as: ada });
            assert.ok(page.text.includes('name="p_codex_skills"') && page.text.includes('checked'), 'the page renders the saved switch');
        });

        await check("an ordinary job carries its agent's switch to Run", async () => {
            const before = calls.length;
            const args = parseArgs(JSON.stringify({ repo: REPO, prompt: 'fix it', permission: 'edit', agent: 'codex' }), {});
            await t.ctx.tasks.start({ subject: ada.subject, project: PROJECT, args });
            assert.strictEqual(calls.length, before + 1, 'the job was submitted');
            assert.strictEqual(calls.at(-1).args.skills, true);
        });

        let taskId = null;
        await check('conductor: the fallback turn carries the fallback agent\'s switch (off)', async () => {
            await t.ctx.userSettings.save(ada.subject, {
                conductor_fallbacks: [{ agent: 'codex', model: 'gpt-5.5' }],
                harness_prefs: { 'claude-code': { skills: true }, codex: { skills: false } },
            });
            report(93, 20);
            await refresh();
            const res = await post('/api/v1/conductor', { folder: '/home/ada/work', machine: NODE, model: 'opus', safety: 'ask' });
            assert.strictEqual(res.status, 201, res.text);
            taskId = res.json().task.id;
            const submit = calls.at(-1);
            assert.strictEqual(submit.args.agent, 'codex');
            assert.ok(submit.args.skills !== true, `codex has the switch off, got ${submit.args.skills}`);
        });

        await check('conductor: the continued turn back on Claude Code carries its switch (on)', async () => {
            await endTurn(taskId, { agent: 'codex', session: 'thr_codex_1' });
            report(12, 20);
            await refresh();
            const res = await post(`/api/v1/conductor/${taskId}/messages`, { text: 'carry on' });
            assert.strictEqual(res.status, 201, res.text);
            const submit = calls.at(-1);
            assert.strictEqual(submit.args.agent, 'claude-code');
            assert.strictEqual(submit.args.skills, true);
            assert.strictEqual(parseArgs(JSON.stringify(submit.args), {}).skills, true, 'and the runner-side parse keeps it');
        });

        await check('conductor: falling back again carries the fallback\'s switch, not the primary\'s', async () => {
            await endTurn(taskId, { agent: 'claude-code', session: 'sess_claude_2' });
            report(95, 30);
            await refresh();
            await post(`/api/v1/conductor/${taskId}/messages`, { text: 'and the third' });
            const submit = calls.at(-1);
            assert.strictEqual(submit.args.agent, 'codex');
            assert.ok(submit.args.skills !== true, `codex is off again, got ${submit.args.skills}`);
            assert.ok(parseArgs(JSON.stringify(submit.args), { CODES_SKILLS_LOADER: '1' }).skills !== true,
                'saved Off beats a runner default of CODES_SKILLS_LOADER=1 on the fallback turn too');
        });
    } finally {
        await t.close();
    }
})().then(() => done()).catch((e) => { process.stderr.write((e.stack || String(e)) + '\n'); process.exit(1); });
