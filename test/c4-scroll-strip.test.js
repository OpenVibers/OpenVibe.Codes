'use strict';
/**
 * Shared scrollbars on Codes (plan-chat-overhaul §4 per-site rollout): the tab strips on a task's
 * details, Knowledge and Memory carry data-ov-scroll="strip", so the Shared navbar loads
 * ov-scroll.js and gives them floating ‹ › buttons with native scrolling untouched. The server
 * markup is the switch; without the script the strips stay plain scrollers.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const t = await boot();
    const ada = t.network.addUser('c4-scroll-ada');
    const id = 'tsk_01ARZ3NDEKTSV4RRFFQ69G5FAV';
    try {
        await t.ctx.store.db.exec(`INSERT INTO run_tasks (id, subject, project_id, repo, ref, prompt, agent, state, result, error, created_at, updated_at)
            VALUES ($1,$2,'prj_01ARZ3NDEKTSV4RRFFQ69G5FAW','https://github.com/OpenVibers/OpenVibe.Codes','main','Fix the full brief and keep the workspace readable on a phone','codex','failed','{"cost":0.42}'::jsonb,'The machine stopped.',$3,$3)`, [id, ada.subject, Date.now()]);
        await check('Knowledge and Memory tab strips opt into the shared scrollbar strip', async () => {
            for (const [p, label] of [['/knowledge', 'Knowledge'], ['/memory', 'Memory']]) {
                const r = await t.get(p, { as: ada });
                assert.strictEqual(r.status, 200, `${p}: ${r.text.slice(0, 200)}`);
                assert.match(r.text, new RegExp(`<nav class="c4-tabs" aria-label="${label}" data-ov-scroll="strip">`), `${p}: strip attribute`);
                assert.match(r.text, /navbar\.js/, `${p}: Shared navbar loads ov-scroll where a page asks`);
            }
            const c4 = fs.readFileSync(path.join(__dirname, '..', 'server/http/c4.js'), 'utf8');
            assert.match(c4, /<nav class="c4-tabs" aria-label="Task details" data-ov-scroll="strip">/, 'the task-detail tabs carry the same strip attribute');
        });
        await check('the tab strips keep their own horizontal scrolling and phone wrapping', async () => {
            const css = fs.readFileSync(path.join(__dirname, '..', 'public/css/c4.css'), 'utf8');
            assert.ok(css.includes('.c4-tabs{display:flex;gap:5px;border-bottom:1px solid var(--c4-line);margin:16px 0 0;overflow-x:auto}'), 'desktop tabs scroll sideways');
            assert.ok(css.includes('@media(max-width:640px){.c4-tabs a{padding-left:8px;padding-right:8px}.c4-tabs{flex-wrap:wrap;overflow:visible}}'), 'phone tabs wrap every tab into view');
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
