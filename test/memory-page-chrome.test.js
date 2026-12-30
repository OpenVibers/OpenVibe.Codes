'use strict';
/**
 * The Memory page in a real headless Chrome (12-09, UI note #275): for a new person it throws no page error (c4.js
 * read a task's panels from a null root and stopped), and at 390 px every Memory tab is inside the page.
 * Skipped (exit 0) without Chrome, or with OV_SKIP_BROWSER=1; OV_REQUIRE_BROWSER=1 makes a missing Chrome an error.
 */
const assert = require('assert');
const h = require('openvibe-shared/browser-harness');
const c = require('./helpers/chrome');
c.needChrome('memory-page-chrome');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const t = await boot({});
    const ada = t.network.addUser('ada');
    const [name, ...rest] = t.signIn(ada).split('=');
    let browser;
    try {
        browser = await c.start();
        const p = await h.openPage(browser, await browser.newContext(), { width: 390, height: 900 });
        await c.setCookie(p, name, rest.join('='), t.base);
        await check('a new person\'s Memory page throws nothing, and its tabs are all in view at 390 px', async () => {
            await p.goto(`${t.base}/memory`);
            assert.strictEqual(p.state.doc && p.state.doc.status, 200);
            await c.until(p, "document.readyState === 'complete' && document.querySelectorAll('.c4-tabs a').length > 0", { why: 'the Memory tabs are drawn' });
            assert.deepStrictEqual(c.thrown(p), [], 'no page error');
            const cut = await p.evaluate("[...document.querySelectorAll('.c4-tabs a')].filter((a) => a.getBoundingClientRect().right > innerWidth + 1).length");
            assert.strictEqual(cut, 0, 'no tab past the edge');
            assert.ok(await p.evaluate('document.documentElement.scrollWidth <= innerWidth'), 'no sideways scroll');
        });
    } finally {
        if (browser) await browser.close();
        await t.close();
    }
    done();
})().catch((e) => { process.stderr.write(String(e.stack || e) + '\n'); process.exit(1); });
