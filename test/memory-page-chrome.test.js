'use strict';
/**
 * The Memory page in a real headless Chrome (12-09, UI note #275): for a new person it throws no page error (c4.js
 * read a task's panels from a null root and stopped), and at 390 px every Memory tab is inside the page.
 * Skipped (exit 0) without Chrome, or with OV_SKIP_BROWSER=1.
 */
const assert = require('assert');
const fs = require('fs');
const { boot, check, done } = require('./helpers/boot');

let playwright = null;
try { playwright = require('playwright'); } catch {
    try { playwright = require(process.env.PLAYWRIGHT_MODULE || '/home/workstation/openvibe/work/OpenVibe.Games/node_modules/playwright'); } catch { playwright = null; }
}
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
if (process.env.OV_SKIP_BROWSER === '1' || !playwright || !fs.existsSync(CHROME)) {
    console.log('memory-page-chrome: skipped (no Chrome; set CHROME_BIN)');
    process.exit(0);
}

(async () => {
    const t = await boot({});
    const ada = t.network.addUser('ada');
    const [name, ...rest] = t.signIn(ada).split('=');
    let browser;
    try {
        browser = await playwright.chromium.launch({ executablePath: CHROME });
        const ctx = await browser.newContext({ viewport: { width: 390, height: 900 } });
        await ctx.addCookies([{ name, value: rest.join('='), url: t.base }]);
        const page = await ctx.newPage();
        const errors = [];
        page.on('pageerror', (e) => errors.push(String(e)));
        await check('a new person\'s Memory page throws nothing, and its tabs are all in view at 390 px', async () => {
            const r = await page.goto(`${t.base}/memory`, { waitUntil: 'load' });
            assert.strictEqual(r.status(), 200);
            await page.waitForTimeout(500);
            assert.deepStrictEqual(errors, [], 'no page error');
            const cut = await page.evaluate(() => [...document.querySelectorAll('.c4-tabs a')].filter((a) => a.getBoundingClientRect().right > innerWidth + 1).length);
            assert.strictEqual(cut, 0, 'no tab past the edge');
            assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways scroll');
        });
    } finally {
        if (browser) await browser.close();
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
