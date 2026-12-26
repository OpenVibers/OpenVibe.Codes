'use strict';
/**
 * Settings → Coding agents saves only what a tab changed, and two saves at once both land (item 68 review on 3a15d199).
 * - A stale tab that changes only Repository skills (to Inherit, On or Off) keeps the code mode, model, reasoning and
 *   standing instructions another tab or the API saved after it was opened.
 * - A fresh tab patches only the fields it changed; a line-end-only difference is no change; clearing one field
 *   clears only that one.
 * - A legacy post (a page rendered before the baselines) sets what it sends and keeps the rest, skills included.
 * - A form save and an API save to different agents that overlap both land, whichever starts first, for Inherit, On
 *   and Off: the read and the write are one transaction on the person's locked row.
 *   node test/agent-settings-patch.test.js
 */
const assert = require('assert');
const { AsyncLocalStorage } = require('node:async_hooks');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const t = await boot();
    const ada = t.network.addUser('agentpatch-ada');
    const prefsOf = async () => (await t.ctx.userSettings.get(ada.subject)).harness_prefs;
    const formPost = (form) => t.get('/settings/agents', { as: ada, method: 'POST', headers: { 'sec-fetch-site': 'same-origin' }, form });
    const saveForm = async (form) => {
        const res = await formPost(form);
        assert.strictEqual(res.status, 303, res.text.slice(0, 200));
        assert.match(res.headers.get('location'), /ok=Agents%20saved/);
    };
    const apiPut = (harness_prefs) => t.get('/api/v1/me/settings', { as: ada, method: 'PUT', headers: { 'sec-fetch-site': 'same-origin' }, json: { harness_prefs } });
    const saveApi = async (harness_prefs) => {
        const res = await apiPut(harness_prefs);
        assert.strictEqual(res.status, 200, res.text.slice(0, 200));
    };
    const unescape = (v) => v.replace(/&quot;/g, '"').replace(/&#39;/g, '\'').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    /** The form a browser would send from the page as rendered now. */
    const readForm = async () => {
        const page = await t.get('/settings/agents', { as: ada });
        assert.strictEqual(page.status, 200, page.text.slice(0, 200));
        const html = page.text.match(/<form[^>]*action="\/settings\/agents"[^>]*>([\s\S]*?)<\/form>/)[1];
        const form = {};
        for (const [, attrs] of html.matchAll(/<input\b([^>]+)>/g)) {
            const key = attrs.match(/\bname="([^"]+)"/)?.[1];
            if (key) form[key] = unescape(attrs.match(/\bvalue="([^"]*)"/)?.[1] ?? '');
        }
        for (const [, key, entries] of html.matchAll(/<select\b[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
            const options = [...entries.matchAll(/<option\b[^>]*value="([^"]*)"([^>]*)>/g)];
            form[key] = (options.find((o) => /\bselected\b/.test(o[2])) || options[0])[1];
        }
        for (const [, key, value] of html.matchAll(/<textarea\b[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/textarea>/g)) form[key] = unescape(value);
        return form;
    };
    const skillsOf = (choice) => (choice === 'on' ? { skills: true } : choice === 'off' ? { skills: false } : {});
    const NEWER = { code_mode: 'beside', model: 'gpt-5.5', effort: 'high', instructions: 'Newer words.' };

    /**
     * Runs two saves so that they overlap: the first one's read of the settings row waits until the second has
     * entered save. Without a lock both read the same row and the later write drops the earlier one's change.
     */
    async function overlap(first, second) {
        const settings = t.ctx.userSettings;
        const db = t.ctx.store.db;
        const save = settings.save;
        const maybe = db.maybe;
        const which = new AsyncLocalStorage();
        let entered = 0;
        let held = false;
        let firstIn;
        let secondIn;
        const firstEntered = new Promise((r) => { firstIn = r; });
        const secondEntered = new Promise((r) => { secondIn = r; });
        settings.save = function wrapped(...a) {
            entered++;
            const n = entered;
            if (n === 1) firstIn(); else if (n === 2) secondIn();
            return which.run(n, () => save.apply(this, a));
        };
        db.maybe = async function gated(text, ...rest) {
            if (!held && which.getStore() === 1 && /FROM codes_user_settings/.test(String(text))) { held = true; await secondEntered; }
            return maybe.call(this, text, ...rest);
        };
        try {
            const a = first();
            await firstEntered;
            const b = second();
            return await Promise.all([a, b]);
        } finally {
            settings.save = save;
            db.maybe = maybe;
        }
    }

    try {
        for (const choice of ['inherit', 'on', 'off']) {
            await check(`a stale tab that changes only Repository skills to ${choice} keeps the newer model, reasoning, code mode and instructions`, async () => {
                await saveApi({ codex: null });
                await saveApi({ codex: { code_mode: 'off', model: 'gpt-5', effort: 'low', instructions: 'Old words.', ...(choice === 'inherit' ? { skills: true } : {}) } });
                const stale = await readForm();
                assert.strictEqual(stale.p_codex_model, 'gpt-5');
                await saveApi({ codex: NEWER });
                stale.p_codex_skills = choice;
                await saveForm(stale);
                assert.deepStrictEqual((await prefsOf()).codex, { ...NEWER, ...skillsOf(choice) });
            });
        }

        await check('a fresh tab patches only the fields it changed', async () => {
            await saveApi({ codex: null, 'claude-code': null });
            await saveApi({ codex: { ...NEWER, skills: false }, 'claude-code': { model: 'opus', instructions: 'Line one.\nLine two.' } });
            const fresh = await readForm();
            fresh.p_codex_effort = 'max';
            fresh['p_claude-code_instructions'] = 'Line one.\r\nLine two.\r\n';
            await saveForm(fresh);
            assert.deepStrictEqual(await prefsOf(), {
                codex: { ...NEWER, effort: 'max', skills: false },
                'claude-code': { model: 'opus', instructions: 'Line one.\nLine two.' },
            }, 'only codex reasoning changed; a line-end-only difference is no change');
            const again = await readForm();
            again.p_codex_model = '';
            await saveForm(again);
            assert.deepStrictEqual((await prefsOf()).codex, { code_mode: 'beside', effort: 'max', instructions: 'Newer words.', skills: false }, 'clearing the model clears only the model');
        });

        await check('a legacy post without baselines sets what it sends and keeps the rest, skills included', async () => {
            await saveApi({ codex: null });
            await saveApi({ codex: { ...NEWER, skills: true } });
            await saveForm({ p_codex_model: 'gpt-6', p_codex_skills: 'off' });
            assert.deepStrictEqual((await prefsOf()).codex, { ...NEWER, model: 'gpt-6', skills: true });
            await saveForm({ p_codex_code_mode: '', p_codex_model: 'gpt-6', p_codex_effort: '', p_codex_instructions: '' });
            assert.deepStrictEqual((await prefsOf()).codex, { model: 'gpt-6', skills: true }, 'a whole legacy form clears what it sends empty, never skills');
        });

        for (const order of [['form', 'api'], ['api', 'form']]) {
            for (const choice of ['inherit', 'on', 'off']) {
                await check(`overlapping ${order.join(' then ')} saves to different agents both land (form: ${choice})`, async () => {
                    await saveApi({ codex: null, 'claude-code': null });
                    if (choice === 'inherit') await saveApi({ codex: { skills: true } });
                    const form = await readForm();
                    form.p_codex_skills = choice;
                    const apiSkills = choice !== 'on';
                    const run = {
                        form: async () => { const r = await formPost(form); assert.strictEqual(r.status, 303); assert.match(r.headers.get('location'), /ok=Agents%20saved/); },
                        api: async () => { const r = await apiPut({ 'claude-code': { model: 'opus', skills: apiSkills } }); assert.strictEqual(r.status, 200, r.text.slice(0, 200)); },
                    };
                    await overlap(run[order[0]], run[order[1]]);
                    const map = await prefsOf();
                    assert.deepStrictEqual(map['claude-code'], { model: 'opus', skills: apiSkills }, 'the API choice landed');
                    if (choice === 'inherit') assert.ok(!map.codex, 'the form\'s Inherit landed');
                    else assert.deepStrictEqual(map.codex, skillsOf(choice), 'the form\'s choice landed');
                });
            }
        }

        await check('two overlapping form saves from two tabs to different agents both land', async () => {
            await saveApi({ codex: null, 'claude-code': null });
            const one = await readForm();
            const two = await readForm();
            one.p_codex_skills = 'off';
            two['p_claude-code_skills'] = 'on';
            await overlap(() => saveForm(one), () => saveForm(two));
            const map = await prefsOf();
            assert.deepStrictEqual([map.codex, map['claude-code']], [{ skills: false }, { skills: true }]);
        });

        await check('the field-level patch and the conductor\'s in-place apply are both in the prefs module', async () => {
            const prefs = require('../server/domain/harness-prefs');
            assert.strictEqual(typeof prefs.patchFields, 'function');
            assert.strictEqual(typeof prefs.applyPrefsInPlace, 'function');
            assert.ok(prefs.FIELDS.includes('skills'));
            // A field patch keeps what it does not name, and its result is what the in-place apply carries.
            const next = prefs.patchFields({ codex: { code_mode: 'off', model: 'o4', skills: false } }, { codex: { model: 'o5' } });
            assert.deepStrictEqual(next.codex, { code_mode: 'off', model: 'o5', skills: false });
            const args = { agent: 'codex', prompt: 'x', code_mode: true };
            const same = prefs.applyPrefsInPlace(args, { code_mode: true, harness_prefs: next });
            assert.strictEqual(same, args, 'the same object is changed');
            assert.ok(!('code_mode' in args), 'a preset code mode is removed when the agent\'s own choice is off');
            assert.strictEqual(args.model, 'o5');
            assert.strictEqual(args.skills, false, 'the saved Off is carried');
        });
    } catch (e) {
        console.error(e);
        process.exitCode = 1;
    } finally {
        await t.close();
    }
    done();
})();
