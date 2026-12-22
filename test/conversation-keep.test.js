'use strict';

// Plan 273 ("explicit archive and pin controls"): a person pins a conversation to the top of the rail or archives it
// out of the rail. Nothing is deleted: an archived conversation still opens, is listed at /tasks?archived=1 and comes
// back on Unarchive. Only the owner can do either, and only from Codes' own pages.
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const t = await boot();
    const ada = t.network.addUser('keep-ada');
    const bo = t.network.addUser('keep-bo');
    const db = t.ctx.store.db;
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
            assert.strictEqual(pinned.headers.get('location'), `/tasks/${OLD}#keep`);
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
            const row = await db.maybe('SELECT pinned_at, archived_at FROM run_tasks WHERE id = $1', [NEW]);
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
            const row = await db.maybe('SELECT pinned_at, archived_at FROM run_tasks WHERE id = $1', [OLD]);
            assert.ok(!row.pinned_at && !row.archived_at, 'nothing changed');
        });
    } finally { await t.close(); }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
