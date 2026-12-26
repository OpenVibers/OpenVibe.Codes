'use strict';
/**
 * Runs on, per coding agent (plan new 49): the start form lists the person's Link machines for each agent with Ready or
 * why not (installed is not signed in), OpenVibe's and shared machines with Link's status and price, and a start on a
 * machine where the chosen agent is not ready is refused on the form and on the Dock's API alike. A fleet that cannot
 * be read refuses too, instead of trusting the page's older reading, and so does a read where Bot lists the machine
 * without its fleet. The check asks about the agent the task runs (a model plan runs openvibe-ai), comes before a
 * scratch repository is made, and counts Muse Code's sign-in, which the Link does not report. The signed-in messenger
 * leaves the form in place while it offers these choices.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { boot, check, done } = require('./helpers/boot');
const machineChoice = require('../server/domain/machine-choice');
const { PRESETS } = require('../engine/model-plan');

const NODE = 'lnk_01J8Z3Q4R5S6T7V8W9X0Y1Z2AB';
const DEV = 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2AB';
const REPO = 'https://github.com/OpenVibers/OpenVibe.Codes';

(async () => {
    const submits = [];
    let jobs = 0;
    const run = {
        enabled: true,
        async submit(o) { submits.push(o); jobs += 1; return { id: `job_01J8Z3Q4R5S6T7V8W9X0Y1Z2J${jobs}`, state: 'queued' }; },
        async read(id) { return { id, state: 'queued', result: null, error: null }; },
        async cancel(id) { return { id, state: 'cancelled' }; },
        async streamUrl() { throw new Error('not used'); },
    };
    // OpenVibe Git for a scratch repository (tasks-api.js makeScratchRepo): what it makes is kept, to be counted.
    const made = [];
    const forge = {
        enabled: true, publicUrl: 'https://git.openvibe.codes', host: 'git.openvibe.codes',
        async repo() { return null; }, async repos() { return []; }, async mintToken() { return null; }, jobEnv() { return null; },
        async createRepo(actor, { name, isPrivate }) {
            made.push(name);
            const full = `${actor.username}/${name}`;
            return { full_name: full, html_url: `https://git.openvibe.codes/${full}`, clone_url: `https://git.openvibe.codes/${full}.git`, private: isPrivate };
        },
    };
    const t = await boot({ run, forge });
    const ada = t.network.addUser('ada');
    const db = t.ctx.store.db;
    t.network.addNode(ada.subject, { principal: NODE, name: 'ada-laptop', status: 'active', last_seen_at: new Date().toISOString() });
    t.bot.addMachine({
        id: DEV, node_id: NODE, name: 'ada-laptop', online: true, fleet_at: new Date().toISOString(),
        fleet: [
            { agent: 'codex', installed: true, signed_in: true, windows: [] },
            { agent: 'opencode', installed: true, signed_in: false, windows: [] },
        ],
    });
    await t.ctx.fleet.refresh(ada.subject, t.network.userToken(ada));
    // Link vouches for the machine itself (its pick is Link's; the mock Network has no pick route).
    t.ctx.machines.pick = async (token, id) => (id === NODE ? { ok: true, choice: { id: DEV } } : { ok: false, problem: { detail: 'not yours' } });
    const count = async () => Number(await db.value('SELECT count(*) FROM run_tasks'));

    try {
        await check('a machine is Ready for an agent only when that agent is signed in there with room', async () => {
            const m = { id: DEV, online: true, agents: [
                { agent: 'codex', installed: true, signed_in: true, windows: [{ name: 'week', pct: 100, resets_at: '2026-12-30T09:00:00Z' }] },
                { agent: 'opencode', installed: true, signed_in: false, windows: [] },
            ] };
            const now = Date.parse('2026-12-23T09:00:00Z');
            assert.deepStrictEqual(machineChoice.readyOn(m, 'opencode', 'OpenCode', now), { ready: false, reason: 'OpenCode is installed but not signed in here' });
            assert.deepStrictEqual(machineChoice.readyOn(m, 'codex', 'Codex', now), { ready: false, reason: 'Codex\'s plan window is full here until 12-30 09:00 UTC' });
            assert.strictEqual(machineChoice.readyOn(m, 'codex', 'Codex', Date.parse('2026-12-31T00:00:00Z')).ready, true, 'a window past its reset has freed');
            assert.strictEqual(machineChoice.readyOn(m, 'claude-code', 'Claude Code', now).reason, 'Claude Code is not installed here');
            assert.strictEqual(machineChoice.readyOn({ ...m, online: false }, 'opencode', 'OpenCode', now).reason, 'This machine is offline');
            assert.strictEqual(machineChoice.readyOn(null, 'codex', 'Codex', now).ready, false, 'no report is never Ready');
            assert.deepStrictEqual(machineChoice.readyOn(m, 'muse', 'Muse Code', now), { ready: false, reason: 'This machine does not report whether Muse Code is signed in' }, 'Muse needs a sign-in the Link does not report');
            assert.strictEqual(machineChoice.readyOn({ ...m, agents: [{ agent: 'muse', installed: true, signed_in: true, windows: [] }] }, 'muse', 'Muse Code', now).ready, true, 'a machine that reports Muse is read like the others');
            assert.ok(machineChoice.SIGNS_IN.has('muse'));
        });

        await check('the start form lists each agent\u2019s machines with Ready or why not, and OpenVibe\u2019s and shared ones with their price', async () => {
            const r = await t.get('/', { as: ada });
            assert.strictEqual(r.status, 200);
            const sel = (r.text.match(/<select name="machine"[\s\S]*?<\/select>/) || [''])[0];
            assert.ok(sel, 'the Runs on select');
            const codex = (sel.match(/<optgroup label="Codex · your machines">([\s\S]*?)<\/optgroup>/) || [])[1] || '';
            assert.match(codex, new RegExp(`<option value="${NODE}" data-ch-for="codex"[^>]*data-badge="Ready"[^>]*>ada-laptop · Ready</option>`), 'Codex is ready there, and pickable');
            const opencode = (sel.match(/<optgroup label="OpenCode · your machines">([\s\S]*?)<\/optgroup>/) || [])[1] || '';
            assert.match(opencode, /<option value="lnk_[^"]+" disabled data-ch-for="opencode"[^>]*>ada-laptop · OpenCode is installed but not signed in here<\/option>/, 'installed is not signed in');
            const claude = (sel.match(/<optgroup label="Claude Code · your machines">([\s\S]*?)<\/optgroup>/) || [])[1] || '';
            assert.match(claude, / disabled data-ch-for="claude-code"[^>]*>ada-laptop · Claude Code is not installed here</, 'an agent the machine lacks says so');
            assert.match(sel, /<optgroup label="OpenVibe’s machines"><option value="" disabled[^>]*>OpenVibe cloud machines · Coming soon: No cloud pool is accepting jobs yet\.<\/option>/, 'OpenVibe\u2019s machines, never pickable');
            assert.match(sel, /<optgroup label="Shared machines">[\s\S]*Community machines · Coming soon/, 'shared machines');
            assert.match(sel, /data-desc="Free"/, 'the price of the ready machine');
            const muse = (sel.match(/<optgroup label="Muse Code · your machines">([\s\S]*?)<\/optgroup>/) || [])[1] || '';
            assert.match(muse, / disabled data-ch-for="muse"[^>]*>ada-laptop · This machine does not report whether Muse Code is signed in</, 'Muse is not Ready on Link\u2019s word alone');
        });

        await check('the form starts on a machine where the chosen agent is ready, and refuses one where it is not signed in', async () => {
            const before = await count();
            const no = await t.get('/chat', { as: ada, form: { mode: 'code', repo: REPO, text: 'Fix the header', who: 'opencode|', machine: NODE } });
            assert.strictEqual(no.status, 303);
            const back = decodeURIComponent(String(no.headers.get('location') || ''));
            assert.ok(back.startsWith('/?error=') && back.includes('OpenCode is installed but not signed in here. Choose a machine where OpenCode is ready, or Auto.'), back);
            assert.strictEqual(await count(), before, 'no task starts');
            const yes = await t.get('/chat', { as: ada, form: { mode: 'code', repo: REPO, text: 'Fix the header', who: 'codex|', machine: NODE } });
            assert.match(String(yes.headers.get('location') || ''), /^\/tasks\/tsk_/, 'Codex is signed in there');
            const row = await db.maybe('SELECT pin, agent FROM run_tasks ORDER BY created_at DESC LIMIT 1');
            assert.deepStrictEqual([row.pin, row.agent], [DEV, 'codex']);
        });

        await check('the Dock\u2019s API makes the same check', async () => {
            const before = await count();
            const r = await t.get('/api/v1/tasks', { as: ada, json: { text: 'Fix the header', mode: 'repo', repo: REPO, harness: 'opencode', machine: NODE } });
            assert.deepStrictEqual([r.status, r.json().code], [409, 'codes.machine_not_ready'], r.text);
            assert.match(r.json().detail, /OpenCode is installed but not signed in here/);
            assert.strictEqual(await count(), before);
        });

        await check('a sign-in withdrawn after the page was drawn is caught at the start, and a fleet that cannot be read refuses', async () => {
            t.bot.state.machines[0].fleet[0].signed_in = false;   // Codex signed out on the machine since the last reading
            const before = await count();
            const out = await t.get('/chat', { as: ada, form: { mode: 'code', repo: REPO, text: 'Fix it again', who: 'codex|', machine: NODE } });
            assert.ok(decodeURIComponent(String(out.headers.get('location') || '')).includes('Codex is installed but not signed in here'));
            t.bot.state.machines[0].fleet[0].signed_in = true;
            t.bot.setDown(true);
            const down = await t.get('/chat', { as: ada, form: { mode: 'code', repo: REPO, text: 'Fix it again', who: 'codex|', machine: NODE } });
            assert.ok(decodeURIComponent(String(down.headers.get('location') || '')).includes('Codes could not check Codex on that machine just now'), 'an unread fleet is not ready');
            t.bot.setDown(false);
            assert.strictEqual(await count(), before, 'neither starts a task');
        });

        await check('Bot listing the machine without its fleet is no current evidence: the old signed-in row is not trusted', async () => {
            await t.ctx.fleet.refresh(ada.subject, t.network.userToken(ada));   // Codex signed in, stored
            const kept = t.bot.state.machines[0].fleet;
            t.bot.state.machines[0].fleet = null;   // the machine is listed, its fleet is not
            try {
                const before = await count();
                const out = await t.get('/chat', { as: ada, form: { mode: 'code', repo: REPO, text: 'Fix it once more', who: 'codex|', machine: NODE } });
                const back = decodeURIComponent(String(out.headers.get('location') || ''));
                assert.ok(back.includes('This machine did not report its agents just now. Choose a machine where Codex is ready, or Auto.'), back);
                const r = await t.get('/api/v1/tasks', { as: ada, json: { text: 'Fix it once more', mode: 'repo', repo: REPO, harness: 'codex', machine: NODE } });
                assert.deepStrictEqual([r.status, r.json().code], [409, 'codes.machine_not_ready'], r.text);
                assert.strictEqual(await count(), before, 'no task is dispatched on the older reading');
            } finally { t.bot.state.machines[0].fleet = kept; }
        });

        await check('a model plan runs openvibe-ai: a signed-out Codex does not refuse the pinned start, and the pin is kept', async () => {
            t.bot.state.machines[0].fleet[0].signed_in = false;   // Codex signed out there
            const config = t.ctx.config;
            const was = config.modelPlans.enabled;
            const select = t.ctx.modelPlans.select;
            config.modelPlans.enabled = true;
            t.ctx.modelPlans.select = async () => ({ plan: JSON.parse(JSON.stringify(PRESETS.Fast)), fallbacks: [], preset: 'Fast', source: 'task' });
            try {
                const r = await t.get('/api/v1/tasks', { as: ada, json: { text: 'Fix the footer', mode: 'repo', repo: REPO, harness: 'codex', preset: 'Fast', machine: NODE } });
                assert.strictEqual(r.status, 201, r.text);
                const row = await db.maybe('SELECT pin, agent FROM run_tasks WHERE id = $1', [r.json().id]);
                assert.deepStrictEqual([row.pin, row.agent], [DEV, 'openvibe-ai'], 'pinned, on the plan\u2019s agent');
                // The form, with the person's own plan on: the same.
                const yes = await t.get('/chat', { as: ada, form: { mode: 'code', repo: REPO, text: 'Fix the footer too', who: 'codex|', machine: NODE } });
                const id = (String(yes.headers.get('location') || '').match(/^\/tasks\/(tsk_[0-9A-Z]+)/) || [])[1];
                assert.ok(id, String(yes.headers.get('location')));
                const formRow = await db.maybe('SELECT pin, agent FROM run_tasks WHERE id = $1', [id]);
                assert.deepStrictEqual([formRow.pin, formRow.agent], [DEV, 'openvibe-ai']);
            } finally {
                config.modelPlans.enabled = was;
                t.ctx.modelPlans.select = select;
                t.bot.state.machines[0].fleet[0].signed_in = true;
            }
        });

        await check('a refused pinned scratch start makes no repository, however often it is retried', async () => {
            const before = await count();
            for (let i = 0; i < 2; i++) {
                const r = await t.get('/api/v1/tasks', { as: ada, json: { text: 'Build a landing page for my band', mode: 'make', scratch: true, harness: 'opencode', machine: NODE } });
                assert.deepStrictEqual([r.status, r.json().code], [409, 'codes.machine_not_ready'], r.text);
            }
            assert.deepStrictEqual(made, [], 'no private repository was left behind');
            assert.strictEqual(await count(), before);
            // Ready there, the scratch start goes ahead on its new repository.
            const ok = await t.get('/api/v1/tasks', { as: ada, json: { text: 'Build a landing page for my band', mode: 'make', scratch: true, harness: 'codex', machine: NODE } });
            assert.strictEqual(ok.status, 201, ok.text);
            assert.strictEqual(made.length, 1);
        });

        await check('Muse Code needs its own sign-in: a start pinned for it is refused while the machine does not report one', async () => {
            const before = await count();
            const out = await t.get('/chat', { as: ada, form: { mode: 'code', repo: REPO, text: 'Fix the header', who: 'muse|', machine: NODE } });
            const back = decodeURIComponent(String(out.headers.get('location') || ''));
            assert.ok(back.includes('This machine does not report whether Muse Code is signed in. Choose a machine where Muse Code is ready, or Auto.'), back);
            const r = await t.get('/api/v1/tasks', { as: ada, json: { text: 'Fix the header', mode: 'repo', repo: REPO, harness: 'muse', machine: NODE } });
            assert.deepStrictEqual([r.status, r.json().code], [409, 'codes.machine_not_ready'], r.text);
            assert.strictEqual(await count(), before);
        });

        await check('the signed-in messenger leaves the form in place while its Runs on offers a machine per agent', async () => {
            const page = await t.get('/', { as: ada });
            const agents = (page.text.match(/<select name="machine" data-ch-machine data-ch-agents="([^"]*)"/) || [])[1];
            assert.ok(agents && agents.includes('codex'), 'the page offers per-agent machines');
            const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'messenger.js'), 'utf8');
            // messenger.js against a stand-in page: a takeover starts by asking for a shared script or replacing the form.
            const runOn = async (list) => {
                const seen = { scripts: 0, replaced: 0 };
                const select = { getAttribute: (n) => (n === 'data-ch-agents' ? list : null) };
                const app = {
                    querySelector: (q) => (q === 'select[name="machine"][data-ch-agents]' ? select : null),
                    querySelectorAll: () => [], replaceWith() { seen.replaced += 1; },
                };
                const document = {
                    querySelector: (q) => (q === '[data-chat]' ? app : null),
                    createElement() { seen.scripts += 1; return {}; },
                    head: { appendChild() {} }, documentElement: { classList: { add() {} } },
                };
                const sandbox = { document, location: { search: '' }, URLSearchParams, history: { replaceState() {} }, setTimeout, Date, fetch: async () => ({ ok: false }) };
                sandbox.window = sandbox;
                sandbox.OpenVibeNavbar = { token: () => 'signed-in-test' };
                vm.runInNewContext(source, sandbox);
                for (let i = 0; i < 5; i++) await new Promise((ok) => setImmediate(ok));   // its promise chain, no timer
                return seen;
            };
            assert.deepStrictEqual(await runOn(agents), { scripts: 0, replaced: 0 }, 'the form with its per-agent picker stays');
            assert.ok((await runOn('')).scripts > 0, 'without per-agent machines, the messenger still takes over');
        });
    } catch (e) {
        console.error(e);
        process.exitCode = 1;
    } finally {
        await t.close();
    }
    done();
})();
