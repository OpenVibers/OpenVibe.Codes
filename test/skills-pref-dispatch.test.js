'use strict';
/**
 * Item 68 FIX round: the skills preference through its real paths.
 * - Real current and stale settings forms distinguish inherited defaults, On and explicit Off.
 * - Only the current owner note/message selects a repository skill, even when the runnable prompt has generated text.
 * - An ordinary job carries the agent's switch to Run.
 * - Conductor turns carry the switch of the agent actually taking the turn: the fallback when Claude Code is
 *   near its limit, Claude Code when the window frees (continued turn), and the fallback again after — each
 *   turn's own agent pref, on or off.
 */
const assert = require('assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseArgs, agentPrompt } = require('../harness/job');
const { applyPrefs } = require('../server/domain/harness-prefs');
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

    const readForm = async () => {
        const page = await t.get('/settings/agents', { as: ada });
        assert.strictEqual(page.status, 200, page.text.slice(0, 200));
        const html = page.text.match(/<form[^>]*action="\/settings\/agents"[^>]*>([\s\S]*?)<\/form>/)[1];
        const form = {};
        for (const [, attrs] of html.matchAll(/<input\b([^>]+)>/g)) {
            const key = attrs.match(/\bname="([^"]+)"/)?.[1];
            if (!key || (/\btype="checkbox"/.test(attrs) && !/\bchecked\b/.test(attrs))) continue;
            form[key] = attrs.match(/\bvalue="([^"]*)"/)?.[1] ?? (/\btype="checkbox"/.test(attrs) ? 'on' : '');
        }
        for (const [, key, entries] of html.matchAll(/<select\b[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
            const options = [...entries.matchAll(/<option\b[^>]*value="([^"]*)"([^>]*)>/g)];
            form[key] = (options.find((o) => /\bselected\b/.test(o[2])) || options[0])[1];
        }
        for (const [, key, value] of html.matchAll(/<textarea\b[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/textarea>/g)) {
            form[key] = value;
        }
        return form;
    };
    const setChoice = (form, id, choice) => {
        const key = 'p_' + id + '_skills';
        if (Object.hasOwn(form, key + '_original')) form[key] = choice;
        else if (choice === 'on') form[key] = 'on';
        else delete form[key]; // Old rendered checkbox had neither an Off nor an Inherit value.
        return form;
    };
    const saveForm = async (form) => {
        const res = await formPost(form);
        assert.strictEqual(res.status, 303, res.text.slice(0, 200));
        assert.match(res.headers.get('location'), /ok=Agents%20saved/);
    };
    const saveApi = async (harness_prefs) => {
        const res = await t.get('/api/v1/me/settings', { as: ada, method: 'PUT', headers: { 'sec-fetch-site': 'same-origin' }, json: { harness_prefs } });
        assert.ok([200, 204].includes(res.status), res.text);
    };
    const parsed = (wire, on = true) => parseArgs(JSON.stringify(wire), { CODES_SKILLS_LOADER: on ? '1' : '' });
    const effective = (agent, harness_prefs, skills) => parsed(applyPrefs({
        repo: REPO, prompt: 'Read the release notes.', permission: 'edit', agent,
        ...(skills === undefined ? {} : { skills }),
    }, { harness_prefs })).skills;

    const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'codes-skill-fixture-'));
    for (const [name, when, body] of [
        ['startup-procedure', 'conductor', 'FIXTURE_STARTUP_PROCEDURE'],
        ['owner-procedure', 'observe violets', 'FIXTURE_OWNER_PROCEDURE'],
        ['attachment-procedure', 'look at the attached files', 'FIXTURE_ATTACHMENT_PROCEDURE'],
    ]) {
        const dir = path.join(checkout, '.agents', 'skills', name);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'SKILL.md'),
            `---\nname: ${name}\ndescription: Harmless fixture notes\nwhen_to_use: ${when}\n---\n${body}\n`);
    }
    const promptOf = (wire = calls.at(-1).args) => agentPrompt(parsed(wire), checkout);
    const start = async (note) => {
        const res = await post('/api/v1/conductor', { folder: checkout, machine: NODE, model: 'opus', safety: 'ask', ...(note === undefined ? {} : { note }) });
        assert.strictEqual(res.status, 201, res.text);
        return res.json().task.id;
    };

    try {
        await check('a whole current settings form saves one deliberate change and does not materialize untouched defaults', async () => {
            const form = await readForm();
            const forms = Object.keys(form).filter((k) => /_skills_(?:form|original)$/.test(k));
            assert.ok(forms.length >= 35, 'the browser sends every rendered agent');
            await saveForm({ ...setChoice(form, 'codex', 'on'), p_codex_model: 'gpt-5.5' });
            assert.deepStrictEqual(await prefsOf(), { codex: { model: 'gpt-5.5', skills: true } });
            await saveForm({ p_codex_model: 'gpt-5' });
            assert.deepStrictEqual(await prefsOf(), { codex: { model: 'gpt-5', skills: true } });
        });

        await check('saving one model from a stale whole form does not reverse another tab’s On or Off', async () => {
            await saveApi({ 'claude-code': { skills: true }, opencode: null });
            const older = await readForm();
            await saveApi({ 'claude-code': { skills: false }, opencode: { skills: true } });
            await saveForm({ ...older, p_codex_model: 'gpt-5.5' });
            assert.deepStrictEqual(await prefsOf(), {
                codex: { model: 'gpt-5.5', skills: true }, 'claude-code': { skills: false }, opencode: { skills: true },
            });
        });

        await check('a still-open old checkbox form cannot overwrite the current skills choice', async () => {
            await saveApi({ 'claude-code': { skills: false } });
            const previous = await prefsOf();
            await saveForm({ p_codex_model: 'gpt-5.5', 'p_claude-code_skills_form': '1', 'p_claude-code_skills': 'on' });
            assert.deepStrictEqual(await prefsOf(), previous);
        });

        await check('the rendered control can select explicit Off from unset, On, then Inherit without changing the model', async () => {
            await saveApi({ 'claude-other': { model: 'opus' } });
            let map = await prefsOf();
            assert.strictEqual(effective('claude-other', map), true, 'unset inherits the runner default');
            await saveForm(setChoice(await readForm(), 'claude-other', 'off'));
            map = await prefsOf();
            assert.deepStrictEqual(map['claude-other'], { model: 'opus', skills: false });
            assert.strictEqual(effective('claude-other', map), false, 'saved Off beats runner On');
            assert.strictEqual(effective('claude-other', map, true), true, 'explicit job On beats saved Off');
            await saveForm(setChoice(await readForm(), 'claude-other', 'on'));
            map = await prefsOf();
            assert.strictEqual(map['claude-other'].skills, true);
            assert.strictEqual(effective('claude-other', map, false), false, 'explicit job Off beats saved On');
            await saveForm(setChoice(await readForm(), 'claude-other', 'inherit'));
            map = await prefsOf();
            assert.deepStrictEqual(map['claude-other'], { model: 'opus' });
            assert.strictEqual(effective('claude-other', map), true);
            assert.strictEqual(parsed(applyPrefs({ repo: REPO, prompt: 'Read notes', agent: 'claude-other' }, { harness_prefs: map }), false).skills, undefined);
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

        await check('conductor startup without owner words keeps the generated brief but never uses it for skills', async () => {
            await saveApi({ 'claude-code': { skills: true }, codex: { skills: true } });
            report(10, 20);
            await refresh();
            await start();
            const wire = calls.at(-1).args;
            assert.match(wire.prompt, /conductor/i, 'the real setup is still delivered in the worker brief');
            assert.strictEqual(parsed(wire).skills, true);
            assert.ok(!promptOf(wire).includes('FIXTURE_STARTUP_PROCEDURE'), 'generated setup is not an owner request');
            assert.ok(!promptOf(wire).includes('FIXTURE_OWNER_PROCEDURE'));
        });

        await check('an owner note selects only its skill at startup on the primary and fallback', async () => {
            for (const [pct, expected] of [[10, 'claude-code'], [95, 'codex']]) {
                report(pct, 20);
                await refresh();
                await start('   Observe violets.  ');
                const wire = calls.at(-1).args;
                assert.strictEqual(wire.agent, expected);
                assert.match(wire.prompt, /conductor/i);
                const prompt = promptOf(wire);
                assert.ok(prompt.includes('FIXTURE_OWNER_PROCEDURE'), 'the current owner note does match');
                assert.ok(!prompt.includes('FIXTURE_STARTUP_PROCEDURE'), 'the surrounding setup does not match');
            }
        });

        await check('continued turns ignore earlier words on fallback, and actual new owner text still matches', async () => {
            report(10, 20);
            await refresh();
            const id = await start();
            await endTurn(id, { agent: 'claude-code', session: 'fixture-claude-resume' });
            const prior = await post('/api/v1/conductor/' + id + '/messages', { text: 'Observe violets.' });
            assert.strictEqual(prior.status, 201, prior.text);
            assert.ok(promptOf().includes('FIXTURE_OWNER_PROCEDURE'));
            await endTurn(id, { agent: 'claude-code', session: 'fixture-claude-resume' });
            report(95, 20);
            await refresh();
            const res = await post('/api/v1/conductor/' + id + '/messages', { text: 'Read the current release notes.' });
            assert.strictEqual(res.status, 201, res.text);
            assert.strictEqual(calls.at(-1).args.agent, 'codex');
            assert.match(calls.at(-1).args.prompt, /Observe violets/i, 'the fallback brief still catches up on real earlier words');
            assert.ok(!promptOf().includes('FIXTURE_OWNER_PROCEDURE'));
            await endTurn(id, { agent: 'codex', session: 'fixture-codex-resume' });
            const again = await post('/api/v1/conductor/' + id + '/messages', { text: 'Observe violets.' });
            assert.strictEqual(again.status, 201, again.text);
            assert.ok(promptOf().includes('FIXTURE_OWNER_PROCEDURE'));
        });

        await check('an attachment-only turn does not select skills from the placeholder', async () => {
            report(10, 20);
            await refresh();
            const id = await start();
            await endTurn(id, { agent: 'claude-code', session: 'fixture-attachment-resume' });
            const res = await post('/api/v1/conductor/' + id + '/messages', { attachments: [{
                name: 'fixture.png', mime: 'image/png',
                data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j7woAAAAASUVORK5CYII=',
            }] });
            assert.strictEqual(res.status, 201, res.text);
            const wire = calls.at(-1).args;
            assert.match(wire.prompt, /look at the attached files/i, 'the generated placeholder is still the brief');
            assert.ok(!promptOf(wire).includes('FIXTURE_ATTACHMENT_PROCEDURE'));
        });

        await check('a legacy conductor job without owner provenance never scans the generated prompt', () => {
            const legacy = { ...calls.at(-1).args, prompt: 'Run the conductor with the regular setup.' };
            delete legacy.message_prompt;
            assert.ok(!promptOf(legacy).includes('FIXTURE_STARTUP_PROCEDURE'));
        });
    } finally {
        fs.rmSync(checkout, { recursive: true, force: true });
        await t.close();
    }
})().then(() => done()).catch((e) => { process.stderr.write((e.stack || String(e)) + '\n'); process.exit(1); });
