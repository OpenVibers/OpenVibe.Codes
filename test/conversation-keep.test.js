'use strict';

// Plan 273 ("explicit archive and pin controls"): a person pins a conversation to the top of the rail or archives it
// out of the rail. Nothing is deleted: an archived conversation still opens, is listed at /tasks?archived=1 and comes
// back on Unarchive, or when the owner writes to it and the write is taken. Only the owner can do either, and only
// from Codes' own pages; the latest press wins, and a phone without JavaScript reaches the buttons and sees the answer.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot, check, done } = require('./helpers/boot');

const NODE = 'lnk_01J8Z3Q4R5S6T7V8W9X0Y1Z2N2';

(async () => {
    // Run, as far as Codes sees it: every job is queued, and a test can act while a submit is on its way (pending).
    let counter = 0;
    let duringSubmit = null;
    const run = {
        enabled: true,
        async submit() {
            counter++;
            if (duringSubmit) { const hook = duringSubmit; duringSubmit = null; await hook(); }
            return { id: `job_01J8Z3Q4R5S6T7V8W9X0Y1Z2K${String(counter).padStart(2, '0')}`, state: 'queued' };
        },
        async read(jobId) { return { id: jobId, state: 'running' }; },
        async cancel() { return { state: 'cancelled' }; },
        async streamUrl() { throw new Error('no stream in this test'); },
    };
    const t = await boot({ run });
    const ada = t.network.addUser('keep-ada');
    const bo = t.network.addUser('keep-bo');
    const cy = t.network.addUser('keep-cy');
    const db = t.ctx.store.db;
    // The app's clock, one second a reading: "before" and "after" never tie in a test (every press keeps its time).
    let tick = Date.now();
    t.ctx.store.iso = () => new Date(tick += 1000).toISOString();
    const now = Date.now();
    const P = 'prj_01ARZ3NDEKTSV4RRFFQ69G5FAW';
    const OLD = 'tsk_01ARZ3NDEKTSV4RRFFQ69G5KA1', NEW = 'tsk_01ARZ3NDEKTSV4RRFFQ69G5KA2';
    const rail = (html) => {
        const at = html.indexOf('id="ch-rail"');
        assert.ok(at > -1, 'the page has the rail');
        return html.slice(at, html.indexOf('</aside>', at));
    };
    const section = (html, title) => {
        const at = html.indexOf(`<h2 class="ovk-sidebar-h">${title}</h2>`);
        return at < 0 ? '' : html.slice(at, html.indexOf('</section>', at));
    };
    const keptOf = async (id) => db.maybe('SELECT pinned_at, archived_at FROM run_tasks WHERE id = $1', [id]);
    /** A finished coding task of the person's, with one ended attempt: ready to be carried on. */
    const finished = async (id, subject, prompt, { via = null } = {}) => {
        await db.exec(`INSERT INTO run_tasks (id, subject, project_id, repo, ref, prompt, agent, state, result, via, created_at, updated_at)
            VALUES ($1, $2, $3, 'https://github.com/OpenVibers/OpenVibe.Live', 'main', $4, 'claude-code', 'succeeded', '{}'::jsonb, $5, $6, $6)`,
        [id, subject, P, prompt, via, now - 3600_000]);
        await db.exec(`INSERT INTO codes_attempts (id, task_id, n, agent, state, kind, created_at)
            VALUES ($1, $2, 1, 'claude-code', 'done', 'first', now() - interval '50 minutes')`, [`att_${id.slice(4)}`, id]);
    };
    try {
        await db.exec(`INSERT INTO run_tasks (id, subject, project_id, repo, ref, prompt, agent, state, result, created_at, updated_at) VALUES
            ($1, $3, $4, 'https://github.com/OpenVibers/OpenVibe.Live', 'main', 'Tidy the older footer', 'claude-code', 'succeeded', '{}'::jsonb, $5, $5),
            ($2, $3, $4, 'https://github.com/OpenVibers/OpenVibe.Live', 'main', 'Make the newer header quiet', 'codex', 'succeeded', '{}'::jsonb, $6, $6)`,
        [OLD, NEW, ada.subject, P, now - 3 * 3600_000, now - 60_000]);

        await check('Pin moves a conversation to the top of the rail, Unpin puts it back', async () => {
            const before = rail((await t.get('/', { as: ada })).text);
            assert.strictEqual(section(before, 'Pinned'), '', 'nothing is pinned yet');
            const pinned = await t.get(`/tasks/${OLD}/pin`, { as: ada, form: { pin: '1' } });
            assert.strictEqual(pinned.status, 303);
            assert.strictEqual(pinned.headers.get('location'), `/tasks/${OLD}?kept=pinned#kept`);
            const after = rail((await t.get('/', { as: ada })).text);
            const top = section(after, 'Pinned');
            assert.ok(top.includes('Tidy the older footer') && !top.includes('Make the newer header quiet'), 'only the pinned one is under Pinned');
            assert.ok(after.indexOf('Tidy the older footer') < after.indexOf('Make the newer header quiet'), 'above the newer one');
            const page = await t.get(`/tasks/${OLD}`, { as: ada });
            assert.ok(page.text.includes('Pinned to the top of your list.') && page.text.includes('<span>Unpin</span>'), 'its panel says so and offers Unpin');
            await t.get(`/tasks/${OLD}/pin`, { as: ada, form: { pin: '0' } });
            assert.strictEqual(section(rail((await t.get('/', { as: ada })).text), 'Pinned'), '', 'unpinned');
        });

        await check('Archive takes it out of the rail, not off Codes; Unarchive brings it back', async () => {
            await t.get(`/tasks/${NEW}/pin`, { as: ada, form: { pin: '1' } });
            const gone = await t.get(`/tasks/${NEW}/archive`, { as: ada, form: { archive: '1' } });
            assert.strictEqual(gone.status, 303);
            const row = await keptOf(NEW);
            assert.ok(row.archived_at && !row.pinned_at, 'archived, and the pin is taken off');
            const list = rail((await t.get('/', { as: ada })).text);
            assert.ok(!list.includes('Make the newer header quiet'), 'not in the rail');
            assert.ok(list.includes('Tidy the older footer'), 'the other one stays');
            assert.ok(list.includes('href="/tasks?archived=1"') && list.includes('1 archived'), 'the rail says how many are archived and where');
            const open = await t.get(`/tasks/${NEW}`, { as: ada });
            assert.strictEqual(open.status, 200, 'it still opens by its address');
            assert.ok(open.text.includes('Nothing was deleted') && open.text.includes('<span>Unarchive</span>'), 'its panel says so and offers Unarchive');
            const archived = await t.get('/tasks?archived=1', { as: ada });
            assert.strictEqual(archived.status, 200);
            const main = archived.text.slice(archived.text.indexOf('</aside>', archived.text.indexOf('id="ch-rail"')));
            assert.ok(main.includes('Make the newer header quiet') && !main.includes('Tidy the older footer'), 'the archived list holds only archived ones');
            assert.ok(main.includes('Out of your list, not deleted.'), 'and says what archived means');
            await t.get(`/tasks/${NEW}/archive`, { as: ada, form: { archive: '0' } });
            const back = rail((await t.get('/', { as: ada })).text);
            assert.ok(back.includes('Make the newer header quiet') && !back.includes('?archived=1'), 'back in the rail');
        });

        await check('only the owner pins or archives, and only from Codes itself', async () => {
            const theirs = await t.get(`/tasks/${OLD}/archive`, { as: bo, form: { archive: '1' } });
            assert.strictEqual(theirs.status, 404, 'another person gets nothing');
            const cross = await t.get(`/tasks/${OLD}/pin`, { as: ada, form: { pin: '1' }, headers: { origin: 'https://evil.example' } });
            assert.strictEqual(cross.status, 403, 'a cross-site post is refused');
            const anon = await t.get(`/tasks/${OLD}/pin`, { form: { pin: '1' } });
            assert.strictEqual(anon.status, 303, 'a visitor is sent to sign in');
            const row = await keptOf(OLD);
            assert.ok(!row.pinned_at && !row.archived_at, 'nothing changed');
        });

        // paging-and-title: a pin older than the rail's page still heads it; every archived one is found by a search,
        // a renamed one by its title; clearing the search stays in the archive.
        await check('paging-and-title', async () => {
            const PIN = 'tsk_01ARZ3NDEKTSV4RRFFQ69G5KC1', GONE = 'tsk_01ARZ3NDEKTSV4RRFFQ69G5KC2';
            await db.exec(`INSERT INTO run_tasks (id, subject, project_id, repo, ref, prompt, title, agent, state, result, created_at, updated_at) VALUES
                ($1, $3, $4, 'https://github.com/OpenVibers/OpenVibe.Live', 'main', 'An old brief kept on top', NULL, 'codex', 'succeeded', '{}'::jsonb, $5, $5),
                ($2, $3, $4, 'https://github.com/OpenVibers/OpenVibe.Live', 'main', 'first words of a long brief', 'Lighthouse audit of the shop', 'codex', 'succeeded', '{}'::jsonb, $5, $5)`,
            [PIN, GONE, cy.subject, P, now - 30 * 86400_000]);
            // 130 newer conversations: more than the rail's 120, and more than the archive's page of 100.
            await db.exec(`INSERT INTO run_tasks (id, subject, project_id, repo, ref, prompt, agent, state, result, created_at, updated_at)
                SELECT 'tsk_' || lpad(g::text, 26, '0'), $1, $2, 'https://github.com/OpenVibers/OpenVibe.Live', 'main', 'Newer work ' || g, 'codex', 'succeeded', '{}'::jsonb, $3::bigint + g, $3::bigint + g
                  FROM generate_series(1, 130) AS g`, [cy.subject, P, now - 86400_000]);
            assert.strictEqual((await t.get(`/tasks/${PIN}/pin`, { as: cy, form: { pin: '1' } })).status, 303);
            const top = section(rail((await t.get('/', { as: cy })).text), 'Pinned');
            assert.ok(top.includes('An old brief kept on top'), 'a pin older than the rail&rsquo;s 120 latest still heads the rail');

            assert.strictEqual((await t.get(`/tasks/${GONE}/archive`, { as: cy, form: { archive: '1' } })).status, 303);
            await db.exec(`UPDATE run_tasks SET archived_at = now() WHERE subject = $1 AND id LIKE 'tsk_000%'`, [cy.subject]);
            const found = await t.get(`/tasks?archived=1&q=${encodeURIComponent('Lighthouse')}`, { as: cy });
            assert.strictEqual(found.status, 200);
            assert.ok(found.text.includes('Lighthouse audit of the shop'), 'an archived one older than the page is found, by its new title, and listed by it');
            const all = await t.get('/tasks?archived=1', { as: cy });
            assert.ok(all.text.includes('The latest 100 are shown: search to find an older one.'), 'a full page says how to reach the rest');
            const none = await t.get('/tasks?archived=1&q=nothing-matches-this', { as: cy });
            assert.ok(none.text.includes('No matching tasks'), 'nothing matches');
            const main = none.text.slice(none.text.indexOf('</aside>', none.text.indexOf('id="ch-rail"')));
            assert.ok(main.includes('href="/tasks?archived=1"') && main.includes('Clear search'), 'Clear search stays in the archive');
            assert.ok(!/href="\/tasks"/.test(main), 'no link of the archive page drops the filter');
            assert.ok(main.includes('<input type="hidden" name="archived" value="1">'), 'a new search stays in the archive');
            // The search runs in the database: a NUL in the words (no text to PostgreSQL) answers like any other word.
            for (const q of ['%00', 'Light%00house', '%00%00']) {
                const odd = await t.get(`/tasks?archived=1&q=${q}`, { as: cy });
                assert.strictEqual(odd.status, 200, `?q=${q}: ${odd.status}`);
                const plain = await t.get(`/tasks?q=${q}`, { as: cy });
                assert.strictEqual(plain.status, 200, `/tasks?q=${q}: ${plain.status}`);
            }
            assert.ok((await t.get('/tasks?archived=1&q=Light%00house', { as: cy })).text.includes('Lighthouse audit of the shop'), 'the rest of the words still search');
        });

        // both-orders-and-writers: the latest press wins (a stale Pin or Archive from an older tab included), and only a
        // write that is taken, from the owner, brings an archived conversation back: not a refusal, not a press that
        // started nothing, not a service, and not when the owner archived it after writing.
        await check('both-orders-and-writers', async () => {
            const S = 'tsk_01ARZ3NDEKTSV4RRFFQ69G5KD1';
            await finished(S, ada.subject, 'Stale tabs');
            // An older tab still shows Pin after the conversation was archived: the latest press wins.
            await t.get(`/tasks/${S}/archive`, { as: ada, form: { archive: '1' } });
            await t.get(`/tasks/${S}/pin`, { as: ada, form: { pin: '1' } });
            let row = await keptOf(S);
            assert.ok(row.pinned_at && !row.archived_at, 'a later Pin brings it back, pinned');
            assert.ok(section(rail((await t.get('/', { as: ada })).text), 'Pinned').includes('Stale tabs'), 'and it heads the rail');
            // The other order: an older tab still shows Archive after the conversation was pinned.
            await t.get(`/tasks/${S}/archive`, { as: ada, form: { archive: '1' } });
            row = await keptOf(S);
            assert.ok(row.archived_at && !row.pinned_at, 'a later Archive takes it out, pin and all');

            // Archived, then written to: the write is taken (a new attempt) and brings it back.
            const ok = await t.get(`/tasks/${S}/continue`, { as: ada, form: { text: 'One more thing', who: '' } });
            assert.strictEqual(ok.status, 303, ok.text.slice(0, 200));
            assert.ok(!/error=/.test(ok.headers.get('location')), ok.headers.get('location'));
            assert.strictEqual((await keptOf(S)).archived_at, null, 'an accepted write reopens it');

            // A press that starts nothing (an attempt is already live) does not reopen it.
            await t.get(`/tasks/${S}/archive`, { as: ada, form: { archive: '1' } });
            const noop = await t.get(`/tasks/${S}/continue`, { as: ada, form: { text: 'Again', who: '' } });
            assert.strictEqual(noop.status, 303);
            assert.ok((await keptOf(S)).archived_at, 'a no-op press leaves it archived');

            // A refusal does not reopen it.
            const R = 'tsk_01ARZ3NDEKTSV4RRFFQ69G5KD2';
            await finished(R, ada.subject, 'Stopped on purpose');
            await db.exec("UPDATE run_tasks SET outcome = 'stopped' WHERE id = $1", [R]);
            await t.get(`/tasks/${R}/archive`, { as: ada, form: { archive: '1' } });
            const refused = await t.get(`/tasks/${R}/continue`, { as: ada, form: { text: 'Go on', who: '' } });
            assert.match(refused.headers.get('location'), /error=/);
            assert.ok((await keptOf(R)).archived_at, 'a refused write leaves it archived');

            // Pending: the owner writes, then archives while the write is on its way; the later Archive wins.
            const W = 'tsk_01ARZ3NDEKTSV4RRFFQ69G5KD3';
            await finished(W, ada.subject, 'Archive while it starts');
            duringSubmit = async () => { await t.get(`/tasks/${W}/archive`, { as: ada, form: { archive: '1' } }); };
            await t.get(`/tasks/${W}/continue`, { as: ada, form: { text: 'Carry on', who: '' } });
            assert.strictEqual(duringSubmit, null, 'the archive came while the write was pending');
            assert.ok((await keptOf(W)).archived_at, 'archived after the write was sent: it stays archived');

            // The other order with a stale page: archived, written to, and archived again while the write is pending.
            const V = 'tsk_01ARZ3NDEKTSV4RRFFQ69G5KD4';
            await finished(V, ada.subject, 'Archive again while it starts');
            await t.get(`/tasks/${V}/archive`, { as: ada, form: { archive: '1' } });
            duringSubmit = async () => {
                await t.get(`/tasks/${V}/archive`, { as: ada, form: { archive: '0' } });
                await t.get(`/tasks/${V}/archive`, { as: ada, form: { archive: '1' } });
            };
            await t.get(`/tasks/${V}/continue`, { as: ada, form: { text: 'Carry on', who: '' } });
            assert.ok((await keptOf(V)).archived_at, 'the archive pressed after the write wins over the write');

            // The JSON writers the composer uses: the owner's own message is taken (queued behind the live attempt) and
            // reopens it; a service writing for the person is taken too but never reopens it.
            await t.get(`/tasks/${S}/archive`, { as: ada, form: { archive: '1' } });
            const svc = t.network.mintService('svc:actor', 'openvibe.codes', ['codes.task.start', 'codes.task.read']);
            const SV = 'tsk_01ARZ3NDEKTSV4RRFFQ69G5KD5';
            await finished(SV, ada.subject, 'Started by a service', { via: 'service:actor' });
            await db.exec("INSERT INTO codes_attempts (id, task_id, n, agent, state, kind) VALUES ('att_01ARZ3NDEKTSV4RRFFQ69G5KD9', $1, 2, 'claude-code', 'running', 'manual')", [SV]);
            await t.get(`/tasks/${SV}/archive`, { as: ada, form: { archive: '1' } });
            const bySvc = await t.get(`/api/v1/tasks/${SV}/message`, { bearer: svc, headers: { 'X-OV-Subject': ada.subject }, json: { text: 'From the service' } });
            assert.strictEqual(bySvc.status, 202, bySvc.text);
            assert.ok((await keptOf(SV)).archived_at, 'a service&rsquo;s write never reopens it');
            const byOwner = await t.get(`/api/v1/tasks/${S}/message`, { bearer: t.network.userToken(ada), json: { text: 'From me' } });
            assert.strictEqual(byOwner.status, 202, byOwner.text);
            assert.strictEqual((await keptOf(S)).archived_at, null, 'the owner&rsquo;s own message through the API reopens it');

            // The orchestrator: the owner's message is taken (it waits for the running turn) and reopens it.
            t.network.addNode(ada.subject, { principal: NODE, node_id: 'node_ada', name: 'ada-laptop', status: 'active', last_seen_at: new Date().toISOString() });
            t.bot.addMachine({ id: 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2N2', node_id: NODE, name: 'ada-laptop', online: true });
            const made = await t.get('/api/v1/conductor', { as: ada, json: { folder: '/home/ada/openvibe', machine: NODE, safety: 'ask' } });
            assert.strictEqual(made.status, 201, made.text);
            const C = made.json().task.id;
            await t.get(`/tasks/${C}/archive`, { as: ada, form: { archive: '1' } });
            const said = await t.get(`/tasks/${C}/messages`, { as: ada, form: { text: 'Next, the footer' } });
            assert.strictEqual(said.status, 303);
            assert.ok(!/error=/.test(said.headers.get('location')), said.headers.get('location'));
            assert.strictEqual((await keptOf(C)).archived_at, null, 'a message to the orchestrator reopens it');
            await t.get(`/tasks/${C}/archive`, { as: ada, form: { archive: '1' } });
            const empty = await t.get(`/tasks/${C}/messages`, { as: ada, form: { text: '   ' } });
            assert.match(empty.headers.get('location'), /error=/);
            assert.ok((await keptOf(C)).archived_at, 'a refused message leaves it archived');
        });

        // drawer-on-off: with JavaScript the panel's button opens the drawer with Pin and Archive; without it (a 390 px
        // phone) a link in the head opens the drawer at #keep, a link closes it, and the answer to a press is said in
        // the conversation, where the phone sees it, with the way back.
        await check('drawer-on-off', async () => {
            const page = (await t.get(`/tasks/${OLD}`, { as: ada })).text;
            const head = page.slice(page.indexOf('<header class="ovt-head"'), page.indexOf('</header>', page.indexOf('<header class="ovt-head"')));
            assert.ok(head.includes('data-ovt-panel-open aria-controls="ch-side"'), 'JavaScript on: the panel&rsquo;s button');
            assert.ok(/<noscript><a class="ovt-btn ch-keep-go" href="#keep"/.test(head), 'JavaScript off: a link in the head opens the drawer at Pin and Archive');
            const side = page.slice(page.indexOf('<aside class="ovt-panel" id="ch-side"'));
            assert.ok(side.includes('id="keep"') && side.includes(`action="/tasks/${OLD}/pin"`) && side.includes(`action="/tasks/${OLD}/archive"`), 'the buttons are in the drawer, as forms');
            assert.ok(side.includes('<noscript><a class="ch-keep-close" href="#">Close</a></noscript>'), 'and a link closes it');
            const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'chat.css'), 'utf8');
            assert.ok(/@media \(max-width:1179px\) \{ \.ch \.ovt-panel:has\(#keep:target\) \{ translate: 0 0; visibility: visible;/.test(css), 'the drawer opens by its address on a phone');

            const pressed = await t.get(`/tasks/${OLD}/archive`, { as: ada, form: { archive: '1' } });
            const at = pressed.headers.get('location');
            assert.strictEqual(at, `/tasks/${OLD}?kept=archived#kept`, 'the answer is a place in the conversation, not the closed drawer');
            const answer = (await t.get(at.replace(/#.*$/, ''), { as: ada })).text;
            const turn = answer.slice(answer.indexOf('id="kept"') - 200, answer.indexOf('</li>', answer.indexOf('id="kept"')));
            assert.ok(answer.indexOf('id="kept"') > -1 && answer.indexOf('id="kept"') < answer.indexOf('<aside class="ovt-panel"'), 'said in the thread, outside the drawer');
            assert.ok(turn.includes('role="status"') && turn.includes('Archived: it is out of your list, nothing was deleted.'), 'what happened, read out');
            assert.ok(turn.includes(`action="/tasks/${OLD}/archive"`) && turn.includes('name="archive" value="0"') && turn.includes('Unarchive'), 'with the way back, without JavaScript');
            const back = await t.get(`/tasks/${OLD}/archive`, { as: ada, form: { archive: '0' } });
            assert.strictEqual(back.headers.get('location'), `/tasks/${OLD}?kept=unarchived#kept`);
            assert.ok(!(await t.get(`/tasks/${OLD}`, { as: ada })).text.includes('id="kept"'), 'a plain visit says nothing');
        });

        // kept-is-only-the-four: the answer's address names one of four answers; any other word, a name every object
        // inherits included, opens the conversation as a plain visit, never an error page.
        await check('kept-is-only-the-four', async () => {
            for (const word of ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'nonsense']) {
                const page = await t.get(`/tasks/${OLD}?kept=${word}`, { as: ada });
                assert.strictEqual(page.status, 200, `?kept=${word}: ${page.status}`);
                assert.ok(!page.text.includes('id="kept"'), `?kept=${word} says nothing`);
            }
        });

        // archived-row-is-here: on the archived list the rail marks its Archived row as the current page.
        await check('archived-row-is-here', async () => {
            await t.get(`/tasks/${OLD}/archive`, { as: ada, form: { archive: '1' } });
            const list = rail((await t.get('/tasks?archived=1', { as: ada })).text);
            assert.ok(/<a class="ovk-sidebar-item[^"]* is-here" href="\/tasks\?archived=1" aria-current="page"/.test(list), 'the Archived row is the current page');
            const plain = rail((await t.get('/tasks', { as: ada })).text);
            assert.ok(!/href="\/tasks\?archived=1" aria-current/.test(plain), 'and not on the plain task list');
            await t.get(`/tasks/${OLD}/archive`, { as: ada, form: { archive: '0' } });
        });
    } finally { await t.close(); }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
