'use strict';

// "Run here" (plan 307): a link that names one of the person's machines (and maybe an agent) opens the start form with
// them picked, the task it starts is pinned to that machine, and the conversation shows one receipt of the hand-over:
// the machine, the agent, and whether the machine took it. A machine that cannot take work, or is not theirs, is said
// in words and Auto stays picked.
//   ov test test/chat-run-here.test.js
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const t = await boot();
    const ada = t.network.addUser('runhere-ada');
    const bo = t.network.addUser('runhere-bo');
    const db = t.ctx.store.db;
    const STUDIO = 'dev_01ARZ3NDEKTSV4RRFFQ69G5FD1', ATTIC = 'dev_01ARZ3NDEKTSV4RRFFQ69G5FD2', BOS = 'dev_01ARZ3NDEKTSV4RRFFQ69G5FD3';
    const seen = new Date().toISOString();
    const studio = t.network.addNode(ada.subject, { principal: STUDIO, name: 'Studio', status: 'active', last_seen_at: seen });
    t.network.addNode(ada.subject, { principal: ATTIC, name: 'Attic', status: 'active', last_seen_at: null });
    t.network.addNode(bo.subject, { principal: BOS, name: 'Bo laptop', status: 'active', last_seen_at: seen });
    // Studio's own report (main's per-agent rule, plan new 49): Codex is signed in there, OpenCode is installed only.
    t.bot.addMachine({ id: STUDIO, node_id: 'lnk_01ARZ3NDEKTSV4RRFFQ69G5FD1', name: 'Studio', online: true, fleet_at: seen, fleet: [
        { agent: 'codex', installed: true, signed_in: true, windows: [] },
        { agent: 'opencode', installed: true, signed_in: false, windows: [] },
    ] });
    await t.ctx.fleet.refresh(ada.subject, t.network.userToken(ada));
    const REPO = 'https://github.com/OpenVibers/OpenVibe.Live';
    const count = async () => (await db.maybe('SELECT count(*)::int AS n FROM run_tasks WHERE subject = $1', [ada.subject])).n;
    const receiptOf = (html) => (/<li class="ovt-divider"><span>(?:<svg[\s\S]*?<\/svg>)?(Handed to [^<]*)<\/span><\/li>/.exec(html) || [])[1] || null;
    try {
        await check('a Run here link picks that machine and that agent, for the person\u2019s own code', async () => {
            const page = await t.get(`/?machine=${STUDIO}&agent=codex`, { as: ada });
            assert.strictEqual(page.status, 200);
            assert.match(page.text, new RegExp(`<option value="${STUDIO}" selected data-ch-for="codex"`), 'the machine is picked in Codex\u2019s own rows, the ones the form shows for Codex');
            assert.strictEqual((page.text.match(/<option value="dev_[^"]*" selected/g) || []).length, 1, 'one machine row is picked');
            assert.match(page.text, /<option value="codex\|[^"]*" selected/, 'the agent is picked');
            assert.match(page.text, /value="code" form="ch-start" checked/, 'it opens on the person\u2019s own code');
            assert.match(page.text, /Runs on <b>Studio<\/b> with <b>Codex<\/b> <em class="ch-on">online<\/em>/, 'the line under the box says where and who');
        });

        await check('a machine that cannot take work, or is not theirs, keeps Auto and says why', async () => {
            const off = await t.get(`/?machine=${ATTIC}`, { as: ada });
            assert.doesNotMatch(off.text, /<option value="dev_[^"]*" selected/, 'an offline machine is not picked');
            assert.match(off.text, /Attic can\u2019t take a task now \(This machine is offline\), so Auto picks one of your ready machines/);
            const theirs = await t.get(`/?machine=${BOS}`, { as: ada });
            assert.doesNotMatch(theirs.text, /<option value="dev_[^"]*" selected/);
            assert.ok(!theirs.text.includes('Bo laptop'), 'another person\u2019s machine is never named');
            assert.match(theirs.text, /That machine is not one of your Link machines, so Auto picks one of your ready machines/);
            const odd = await t.get(`/?machine=${STUDIO}&agent=not-an-agent`, { as: ada });
            assert.match(odd.text, new RegExp(`<option value="${STUDIO}" selected`), 'the machine is still picked');
            assert.match(odd.text, /Runs on <b>Studio<\/b> <em/, 'an agent Codes does not know is not named');
        });

        await check('a Run here link for an agent not signed in on that machine keeps Auto, says why, and its start is refused', async () => {
            const page = await t.get(`/?machine=${STUDIO}&agent=opencode`, { as: ada });
            assert.strictEqual(page.status, 200);
            assert.doesNotMatch(page.text, /<option value="dev_[^"]*" selected/, 'the machine is not picked for OpenCode');
            assert.match(page.text, /<option value="opencode\|[^"]*" selected/, 'the agent is still picked');
            assert.match(page.text, /Studio can\u2019t take OpenCode now \(OpenCode is installed but not signed in here\), so Auto picks one of your ready machines/);
            const before = await count();
            const made = await t.get('/chat', { as: ada, form: { mode: 'code', repo: REPO, text: 'Fix it', agent: 'opencode', machine: STUDIO } });
            assert.match(decodeURIComponent(made.headers.get('location')), /OpenCode is installed but not signed in here/, 'main\u2019s check refuses it at the start');
            assert.strictEqual(await count(), before, 'nothing started');
        });

        await check('the start pins the task to that machine, and its conversation shows one receipt of the hand-over', async () => {
            const made = await t.get('/chat', { as: ada, form: { mode: 'code', repo: REPO, text: 'Make the footer quieter', agent: 'codex', machine: STUDIO } });
            assert.strictEqual(made.status, 303, made.text.slice(0, 200));
            const id = made.headers.get('location').split('/').pop();
            const row = await db.maybe('SELECT pin, agent FROM run_tasks WHERE id = $1', [id]);
            assert.deepStrictEqual([row.pin, row.agent], [STUDIO, 'codex'], 'handed to Codex on Studio');
            await db.exec("UPDATE run_tasks SET state = 'queued', started_at = NULL WHERE id = $1", [id]);
            let page = await t.get(`/tasks/${id}`, { as: ada });
            assert.strictEqual(receiptOf(page.text), 'Handed to Studio for Codex \u00b7 waiting for Studio');
            assert.strictEqual((page.text.match(/Handed to /g) || []).length, 1, 'one receipt');
            await db.exec("UPDATE run_tasks SET state = 'placed' WHERE id = $1", [id]);
            page = await t.get(`/tasks/${id}`, { as: ada });
            assert.strictEqual(receiptOf(page.text), 'Handed to Studio for Codex \u00b7 sent to Studio');
            await db.exec("UPDATE run_tasks SET state = 'running', started_at = now() WHERE id = $1", [id]);
            page = await t.get(`/tasks/${id}`, { as: ada });
            assert.strictEqual(receiptOf(page.text), 'Handed to Studio for Codex \u00b7 Studio took it');
            // Ended after it started: it was still taken.
            await db.exec("UPDATE run_tasks SET state = 'failed' WHERE id = $1", [id]);
            page = await t.get(`/tasks/${id}`, { as: ada });
            assert.strictEqual(receiptOf(page.text), 'Handed to Studio for Codex \u00b7 Studio took it');
            await db.exec("UPDATE run_tasks SET state = 'expired', started_at = NULL WHERE id = $1", [id]);
            page = await t.get(`/tasks/${id}`, { as: ada });
            assert.strictEqual(receiptOf(page.text), 'Handed to Studio for Codex \u00b7 Studio did not take it in time');
            await db.exec("UPDATE run_tasks SET state = 'cancelled' WHERE id = $1", [id]);
            page = await t.get(`/tasks/${id}`, { as: ada });
            assert.strictEqual(receiptOf(page.text), 'Handed to Studio for Codex \u00b7 Studio did not start it');
        });

        await check('pinning it to the list keeps its machine: the receipt heads the conversation, the Pin answer ends it', async () => {
            const made = await t.get('/chat', { as: ada, form: { mode: 'code', repo: REPO, text: 'Keep this one', agent: 'codex', machine: STUDIO } });
            const id = made.headers.get('location').split('/').pop();
            const pinned = await t.get(`/tasks/${id}/pin`, { as: ada, form: { pin: '1' } });
            assert.strictEqual(pinned.headers.get('location'), `/tasks/${id}?kept=pinned#kept`);
            const row = await db.maybe('SELECT pin, pinned_at FROM run_tasks WHERE id = $1', [id]);
            assert.strictEqual(row.pin, STUDIO, 'the list pin is not the machine pin');
            assert.ok(row.pinned_at, 'pinned to the list');
            const page = await t.get(`/tasks/${id}?kept=pinned`, { as: ada });
            assert.strictEqual(page.status, 200);
            assert.match(receiptOf(page.text) || '', /^Handed to Studio for Codex \u00b7 /, 'the receipt is still there');
            assert.strictEqual((page.text.match(/Handed to /g) || []).length, 1, 'one receipt');
            const at = page.text.indexOf('Handed to '), said = page.text.indexOf('id="kept"');
            assert.ok(said > at, 'the receipt comes first and the Pin answer last');
        });

        await check('a machine that cannot take it is refused at the start, and no task is made', async () => {
            const before = await count();
            const off = await t.get('/chat', { as: ada, form: { mode: 'code', repo: REPO, text: 'Fix it', agent: 'codex', machine: ATTIC } });
            assert.strictEqual(off.status, 303);
            assert.match(decodeURIComponent(off.headers.get('location')), /Attic is offline/);
            const theirs = await t.get('/chat', { as: ada, form: { mode: 'code', repo: REPO, text: 'Fix it', agent: 'codex', machine: BOS } });
            assert.match(decodeURIComponent(theirs.headers.get('location')), /not one of yours/);
            assert.strictEqual(await count(), before, 'nothing started');
        });

        await check('a machine that goes offline after the page was drawn is refused at the start', async () => {
            const page = await t.get(`/?machine=${STUDIO}`, { as: ada });
            assert.match(page.text, new RegExp(`<option value="${STUDIO}" selected`));
            studio.last_seen_at = null;
            const before = await count();
            const late = await t.get('/chat', { as: ada, form: { mode: 'code', repo: REPO, text: 'Fix it', agent: 'codex', machine: STUDIO } });
            assert.match(decodeURIComponent(late.headers.get('location')), /Studio is offline/, 'checked again at the start');
            assert.strictEqual(await count(), before, 'nothing started');
            studio.last_seen_at = seen;
        });

        await check('a machine list that fails, answers late or answers something else is said as unknown, never as "not yours"', async () => {
            const made = await t.get('/chat', { as: ada, form: { mode: 'code', repo: REPO, text: 'Name it later', agent: 'codex', machine: STUDIO } });
            const id = made.headers.get('location').split('/').pop();
            const real = t.ctx.machines.compute;
            try {
                // The last: Link answers 200 with no list of machines in it (a shape this release does not know).
                for (const broken of [async () => { throw new Error('Network is down'); }, () => new Promise((r) => setTimeout(r, 2500, { ok: true, sources: [], candidates: [] })),
                    async () => ({ ok: true, sources: 'none', candidates: { items: [] } })]) {
                    t.ctx.machines.compute = broken;
                    const page = await t.get(`/?machine=${STUDIO}`, { as: ada });
                    assert.strictEqual(page.status, 200, 'the form still opens');
                    assert.doesNotMatch(page.text, /<option value="dev_[^"]*" selected/);
                    assert.match(page.text, /Codes could not check that machine just now, so Auto picks one of your ready machines/);
                    assert.doesNotMatch(page.text, /not one of your Link machines/);
                    const task = await t.get(`/tasks/${id}`, { as: ada });
                    assert.strictEqual(task.status, 200, 'the conversation still opens');
                    assert.match(receiptOf(task.text) || '', /^Handed to your machine for Codex \u00b7 /, 'the receipt does not guess a name');
                }
            } finally { t.ctx.machines.compute = real; }
        });

        await check('a task left to Auto, like every task from before, has no receipt', async () => {
            const made = await t.get('/chat', { as: ada, form: { mode: 'code', repo: REPO, text: 'Anywhere is fine', agent: 'codex' } });
            const id = made.headers.get('location').split('/').pop();
            assert.strictEqual((await db.maybe('SELECT pin FROM run_tasks WHERE id = $1', [id])).pin, null);
            const page = await t.get(`/tasks/${id}`, { as: ada });
            assert.strictEqual(page.status, 200);
            assert.ok(!page.text.includes('Handed to '), 'no receipt without a picked machine');
        });
    } finally { await t.close(); }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
