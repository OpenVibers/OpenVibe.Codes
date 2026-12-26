'use strict';
/**
 * The task bridge's queue (/bridge, plan new 268: "Explicit blocked/unverified views"): off with the bridge (404);
 * signed out only the sign-in; signed in, the owner's own tasks with blocked and unverified ones each on their own,
 * with their summary and run evidence, never hidden behind a page of newer finished tasks; never an instruction, a
 * path or a claim; another person sees none of it; the stylesheet uses theme tokens only and folds for a phone.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { boot, check, done } = require('./helpers/boot');

const SECRET = 'bridge-page-test-secret-'.repeat(2);
const ON = { CODES_TASK_BRIDGE_ENABLED: '1', CODES_TASK_BRIDGE_SECRET: SECRET };
const main = (html) => (/<main class="c4-main">([\s\S]*?)<\/main>/.exec(html) || [])[1] || '';
/** The part of the page in one card, by its heading id. */
const card = (body, id) => (new RegExp(`<section class="c4-card br-card" aria-labelledby="${id}">([\\s\\S]*?)</section>`).exec(body) || [])[1] || '';

(async () => {
    {
        const off = await boot({});
        const ada = off.network.addUser('ada');
        try {
            await check('off by default: /bridge is not found, signed in or not', async () => {
                assert.equal((await off.get('/bridge', { as: ada })).status, 404);
                assert.equal((await off.get('/bridge')).status, 404);
            });
        } finally { await off.close(); }
    }

    const t = await boot({ env: ON });
    const ada = t.network.addUser('ada');
    const bo = t.network.addUser('bo');
    const bridge = t.ctx.taskBridge;
    const db = t.ctx.store.db;
    let n = 0;
    /** Queue one, claim it and report a result, the way a worker does. */
    const finish = async (subject, role, status, summary, evidence) => {
        n += 1;
        const { task } = await bridge.add(subject, { kind: 'build', role, instruction: `SECRET-INSTRUCTION-${n}`, allowed_paths: [`private/path-${n}/`] });
        const lease = (await bridge.claim(subject, { max: 1, request_id: `claim-${n}` })).leases.find((l) => l.id === task.id);
        await bridge.submit(subject, task.id, { claim: lease.claim, revision: lease.revision, status, summary, evidence, request_id: `result-${n}` });
        return { task, lease };
    };
    try {
        await check('signed out: the sign-in and no tasks, no-store, never indexed, disallowed for crawlers', async () => {
            const r = await t.get('/bridge');
            assert.equal(r.status, 200);
            assert.equal(r.headers.get('cache-control'), 'no-store');
            assert.match(r.text, /href="\/auth\/login\?next=%2Fbridge"/);
            assert.doesNotMatch(r.text, /Needs a check|Waiting and working/);
            assert.match(r.text, /<meta name="robots" content="noindex, nofollow"/);
            assert.match((await t.get('/robots.txt')).text, /Disallow: \/bridge\n/);
        });

        await check('signed in with nothing yet: every list says it is empty', async () => {
            const body = main((await t.get('/bridge', { as: ada })).text);
            assert.match(body, /Nothing is blocked\./);
            assert.match(body, /Nothing needs a check\./);
            assert.match(body, /Nothing is waiting\./);
            assert.match(body, /<dt>Working<\/dt><dd>0 of 6<\/dd>/);
        });

        const blocked = await finish(ada.subject, 'Fix <the> login', 'blocked', 'The tests need a database I cannot reach.', { model: 'deepseek-v4', effort: 'high', run_ref: 'run_blocked_ref_1' });
        const unverified = await finish(ada.subject, 'Add a cache', 'unverified', 'Built it, but no test covers the expiry.', { model: 'claude-opus', run_ref: 'run_unverified_ref_2' });
        const working = await bridge.add(ada.subject, { kind: 'review', role: 'Review the docs', instruction: 'SECRET-INSTRUCTION-OPEN' });
        const lease = (await bridge.claim(ada.subject, { max: 1, request_id: 'claim-open' })).leases[0];
        await bridge.progress(ada.subject, working.task.id, { claim: lease.claim, revision: lease.revision, note: 'Read half of them', request_id: 'progress-open' });
        await bridge.add(ada.subject, { kind: 'build', role: 'Waiting one', instruction: 'SECRET-INSTRUCTION-QUEUED' });
        // 60 completed tasks, all newer than the blocked and unverified ones: a page of history (50) would hide both.
        const later = Date.now() + 60_000;
        for (let i = 0; i < 60; i += 1) {
            await db.exec(`INSERT INTO codes_bridge_tasks (id, subject, kind, role, instruction, state, revision, result, created_at, updated_at)
                VALUES ($1,$2,'build',$3,'x','completed',1,$4,$5,$5)`, [t.ctx.store.newId('brt'), ada.subject, `Done ${i}`,
                JSON.stringify({ status: 'completed', summary: null, evidence: { model: 'm', effort: null, run_ref: `r${i}` }, revision: 1, at: new Date(later + i).toISOString() }), later + i]);
        }

        await check('blocked and unverified each on their own, with summary and evidence, not hidden by newer finished tasks', async () => {
            assert.ok(!(await bridge.list(ada.subject)).history.some((h) => h.id === blocked.task.id), 'the API\'s first history page would not show it');
            const r = await t.get('/bridge', { as: ada });
            assert.equal(r.status, 200, r.text.slice(0, 300));
            assert.equal(r.headers.get('cache-control'), 'no-store');
            const body = main(r.text);
            const b = card(body, 'br-blocked-h');
            assert.match(b, new RegExp(`id="${blocked.task.id}"`));
            assert.match(b, /Fix &lt;the&gt; login/, 'the role is escaped');
            assert.match(b, /The tests need a database I cannot reach\./);
            assert.match(b, /<dt>Model<\/dt><dd>deepseek-v4<\/dd>/);
            assert.match(b, /<dt>Effort<\/dt><dd>high<\/dd>/);
            assert.match(b, /<dt>Run<\/dt><dd><code>run_blocked_ref_1<\/code><\/dd>/);
            assert.match(b, new RegExp(`<dt>Revision</dt><dd>${blocked.lease.revision}</dd>`));
            assert.doesNotMatch(b, new RegExp(unverified.task.id));
            const u = card(body, 'br-unverified-h');
            assert.match(u, new RegExp(`id="${unverified.task.id}"`));
            assert.match(u, /Built it, but no test covers the expiry\./);
            assert.match(u, /<code>run_unverified_ref_2<\/code>/);
            assert.doesNotMatch(u, /<dt>Effort<\/dt>/, 'no effort was sent, so none is shown');
            assert.doesNotMatch(u, new RegExp(blocked.task.id));
            assert.match(body, /<dt>Blocked<\/dt><dd>1<\/dd>/);
            assert.match(body, /<dt>Needs a check<\/dt><dd>1<\/dd>/);
        });

        await check('open tasks: waiting, and working with its lease and progress; done is the newest page with a count', async () => {
            const body = main((await t.get('/bridge', { as: ada })).text);
            const o = card(body, 'br-open-h');
            assert.match(o, new RegExp(`id="${working.task.id}"[\\s\\S]*?Working[\\s\\S]*?lease until \\d\\d:\\d\\d UTC[\\s\\S]*?Read half of them`));
            assert.match(o, /Waiting one[\s\S]*?>Waiting</);
            assert.match(body, /<dt>Working<\/dt><dd>1 of 6<\/dd>/);
            const d = card(body, 'br-done-h');
            assert.match(d, /Done 59/);
            assert.doesNotMatch(d, /Done 9</, 'only the newest 50');
            assert.match(d, /Showing the newest 50 of 60\./);
        });

        await check('never an instruction, a path or a claim, and nothing to press', async () => {
            const html = (await t.get('/bridge', { as: ada })).text;
            assert.doesNotMatch(html, /SECRET-INSTRUCTION|private\/path-/);
            for (const c of [blocked.lease.claim, unverified.lease.claim, lease.claim]) assert.ok(!html.includes(c), 'no claim');
            assert.doesNotMatch(main(html), /<form|method="post"/, 'read only');
        });

        await check('another person sees only their own: none of ada\'s', async () => {
            const body = main((await t.get('/bridge', { as: bo })).text);
            assert.match(body, /Nothing is blocked\./);
            assert.match(body, /<dt>Done<\/dt><dd>0<\/dd>/);
            for (const id of [blocked.task.id, unverified.task.id, working.task.id]) assert.ok(!body.includes(id));
        });

        await check('the stylesheet: theme tokens only, folds to two tiles on a phone, long text wraps', async () => {
            const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'bridge.css'), 'utf8');
            assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i, 'no literal colours: c4.css sets the tokens for dark and light');
            assert.match(css, /@media\(max-width:760px\)\{\.br-stats\{grid-template-columns:repeat\(2,minmax\(0,1fr\)\)\}/);
            assert.match(css, /\.br-evidence code\{[^}]*overflow-wrap:anywhere/);
            const r = await t.get('/css/bridge.css');
            assert.equal(r.status, 200);
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
