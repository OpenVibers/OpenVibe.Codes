'use strict';
/**
 * The "not on the list" gate in a real headless Chrome (openvibe-shared 4.123.0's [data-ov-share-gate]): the task
 * page carries markup only, ov-share.js draws the gate when it loads, signed out it offers Sign in, and a signed-in
 * person who is not on the list is offered Ask for access — with no console error and no CSP refusal.
 *
 * Skipped (exit 0) without Chrome, or with OV_SKIP_BROWSER=1; OV_REQUIRE_BROWSER=1 makes a missing Chrome an error. The
 * page is served by this repo's own app on a temporary database, so the CSP headers the browser sees are Codes'.
 */
const assert = require('assert');
const h = require('openvibe-shared/browser-harness');
const c = require('./helpers/chrome');
c.needChrome('share-gate-chrome');
const { boot, check, done } = require('./helpers/boot');

const REFUSED = /Content Security Policy|Refused to (?:load|execute|apply)|Uncaught SyntaxError/i;

(async () => {
    const run = {
        enabled: true,
        async submit() { return { id: 'job_01J8Z3Q4R5S6T7V8W9X0Y1Z2J1', state: 'queued' }; },
        async read(jobId) { return { id: jobId, state: 'queued', result: null, error: null }; },
        async cancel(jobId) { return { id: jobId, state: 'cancelled' }; },
        async streamUrl() { return 'http://127.0.0.1:1/stream'; },
    };
    const t = await boot({ run });
    const ada = t.network.addUser('ada');
    const cy = t.network.addUser('cy');
    const post = (p, as, form) => t.get(p, { as, form, method: 'POST' });
    const cookieOf = (user) => {
        const [name, ...rest] = t.signIn(user).split('=');
        return [name, rest.join('=')];
    };

    let browser;
    const pages = [];
    // Every console error, page error and browser log entry (a CSP refusal is one) of every page this test opened.
    const errors = () => pages.flatMap((p) => p.state.errors.map((e) => e.text));
    const settled = async (p) => {
        await c.until(p, "document.querySelector('#share-gate .ov-share-gate')", { timeout: 8000, why: 'the gate is drawn' });
        return await p.evaluate("document.querySelector('#share-gate').textContent.replace(/\\s+/g, ' ').trim()");
    };
    const open = async (as) => {
        const ctx = await browser.newContext();
        const p = await h.openPage(browser, ctx);
        pages.push(p);
        if (as) await c.setCookie(p, ...cookieOf(as), t.base);
        await p.goto(`${t.base}/run/tasks/${taskId}`);
        return { p, ctx };
    };

    let taskId;
    try {
        await check('a task shared with Specific people, with nobody on the list yet', async () => {
            const made = await post('/run/project', ada, { name: 'My code', prompt: 'Fix the typo', repo: 'https://github.com/OpenVibers/OpenVibe.Codes' });
            assert.strictEqual(made.status, 303, made.text);
            const page = await t.get(made.headers.get('location'), { as: ada });
            const project = /<option value="(prj_[0-9A-Z]{26})"/.exec(page.text)[1];
            const started = await post('/run', ada, { repo: 'https://github.com/OpenVibers/OpenVibe.Codes', prompt: 'Fix the typo in README', project });
            assert.strictEqual(started.status, 303, started.text);
            taskId = /\/run\/tasks\/(tsk_[0-9A-Z]{26})$/.exec(started.headers.get('location'))[1];
            await t.ctx.sharing.shares.setAudience(
                { subject: { type: 'user', id: ada.subject } },
                { service: 'codes', kind: 'task', id: taskId }, 'people',
            );
        });

        await check('headless Chrome: the gate draws itself, signed out, with Sign in', async () => {
            browser = await c.start();
            const { p, ctx } = await open(null);
            assert.strictEqual(p.state.doc && p.state.doc.status, 404, 'the gate answers 404, never the task');
            const text = await settled(p);
            assert.ok(/Sign in/.test(text), `signed out the gate offers Sign in, got: ${text}`);
            const href = await p.evaluate("document.querySelector('#share-gate .ov-share-gate a').getAttribute('href')");
            assert.match(href, /^\/auth\/login\?next=/);
            await ctx.dispose();
        });

        await check('headless Chrome: signed in as somebody not on the list, Ask for access', async () => {
            const { p, ctx } = await open(cy);
            const text = await settled(p);
            assert.ok(/Ask for access/.test(text), `a stranger is offered Ask for access, got: ${text}`);
            assert.ok(/@cy/.test(text), 'the gate names the account it is signed in as');
            await ctx.dispose();
        });

        await check('headless Chrome: no console error and no CSP refusal on the gate page', async () => {
            const refused = errors().filter((e) => REFUSED.test(e));
            assert.deepStrictEqual(refused, [], `the gate page was refused: ${refused.join(' | ')}`);
        });
    } finally {
        if (browser) await browser.close().catch(() => {});
        await t.close();
        done();
    }
})();
