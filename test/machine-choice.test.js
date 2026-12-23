'use strict';
/**
 * Runs on, per coding agent (plan new 49): the start form lists the person's Link machines for each agent with Ready or
 * why not (installed is not signed in), OpenVibe's and shared machines with Link's status and price, and a start on a
 * machine where the chosen agent is not ready is refused on the form and on the Dock's API alike. A fleet that cannot
 * be read refuses too, instead of trusting the page's older reading.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const machineChoice = require('../server/domain/machine-choice');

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
    const t = await boot({ run });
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
    } catch (e) {
        console.error(e);
        process.exitCode = 1;
    } finally {
        await t.close();
    }
    done();
})();
