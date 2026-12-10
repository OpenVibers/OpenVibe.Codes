'use strict';
/**
 * Codex signs in on a Link machine with a device code (12-10, Codex's walk of /setup: "starts Codex setup then returns
 * The sign-in ended without signing in, with no usable authorization step"). Plain `codex login` waits for the browser
 * to come back to localhost:1455 on the machine itself, which a person approving from their own computer never reaches.
 * The machine now runs `codex login --device-auth`, and the page shows the link and the one-time code to type there
 * (never the "paste the code" form, which is Claude Code's way), in real Chrome, with the machine's real output.
 *
 * Skipped (exit 0) without Chrome, or with OV_SKIP_BROWSER=1.
 *   node test/codex-device-sign-in-chrome.test.js
 */
const assert = require('assert');
const fs = require('fs');
const { LOGIN_ARGS } = require('../harness/provision');
const { boot, check, done } = require('./helpers/boot');

assert.deepStrictEqual(LOGIN_ARGS.codex, ['login', '--device-auth'], 'the machine runs the device-code sign-in');
assert.deepStrictEqual(LOGIN_ARGS['claude-code'], ['auth', 'login'], 'Claude Code keeps its own');

let playwright = null;
try { playwright = require('playwright'); } catch {
    try { playwright = require(process.env.PLAYWRIGHT_MODULE || '/home/workstation/openvibe/work/OpenVibe.Games/node_modules/playwright'); } catch { playwright = null; }
}
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
if (process.env.OV_SKIP_BROWSER === '1' || !playwright || !fs.existsSync(CHROME)) {
    console.log('codex-device-sign-in-chrome: skipped (no Chrome; set CHROME_BIN)');
    process.exit(0);
}

const NODE = 'lnk_01J8Z3Q4R5S6T7V8W9X0Y1Z2D1';
const DEVICE = 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2D1';
// What codex-cli 0.175.0 prints for `codex login --device-auth` (colours included), in two chunks as a job streams it.
const FIRST = 'Signing Codex in on this machine…\n\u001b[1mWelcome to Codex\u001b[0m [v0.175.0]\nOpenAI\'s command-line coding agent\n\n'
    + 'Follow these steps to sign in with ChatGPT using device code authorization:\n\n1. Open this link in your browser and sign in to your account\n'
    + '   \u001b[94mhttps://auth.openai.com/codex/device\u001b[0m\n\n';
const SECOND = '2. Enter this one-time code \u001b[90m(expires in 15 minutes)\u001b[0m\n   \u001b[94mQ7RK-3MXZP\u001b[0m\n\n'
    + 'Continue only if you started this login in Codex. If a website or another person gave you this code, cancel.\n';
const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

(async () => {
    const t = await boot({});
    const ada = t.network.addUser('ada');
    let browser;
    try {
        await check('a paired machine with Codex installed, not signed in, offers Sign in here', async () => {
            t.network.addNode(ada.subject, { principal: NODE, node_id: 'node_ada', name: 'ada-laptop', status: 'active', last_seen_at: new Date().toISOString() });
            t.bot.addMachine({ id: DEVICE, node_id: NODE, name: 'ada-laptop', online: true, fleet_at: new Date().toISOString(), fleet: [
                { agent: 'codex', installed: true, signed_in: false, windows: [] },
            ] });
            const res = await t.get('/setup', { as: ada });
            assert.match(res.text, /data-c4-signin="codex"/);
            assert.match(res.text, /<p class="c4-signin-device" data-c4-signin-device hidden><span>Type this code there<\/span><code data-c4-device-code><\/code><button type="button" class="c4-setup-copy" data-c4-copy>Copy<\/button><\/p>/);
        });

        await check('Chrome: the link and the code to type there, no paste-back form', async () => {
            browser = await playwright.chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
            const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
            const [name, ...rest] = t.signIn(ada).split('=');
            await ctx.addCookies([{ name, value: rest.join('='), url: t.base }]);
            const page = await ctx.newPage();
            const errors = [];
            page.on('pageerror', (e) => errors.push(String(e)));
            let started = null;
            await page.route('**/api/v1/me/agents/codex/sign-in', (route) => { started = route.request().postDataJSON(); route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ job_id: 'job_device' }) }); });
            await page.route('**/api/v1/me/agents/sign-in/job_device/events', (route) => route.fulfill({
                status: 200, headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
                body: sse('state', { state: 'running' }) + sse('output', { chunk: FIRST }) + sse('output', { chunk: SECOND }),
            }));
            await page.goto(`${t.base}/setup#agent-codex`, { waitUntil: 'load', timeout: 15000 });
            await page.click('[data-c4-signin="codex"] [data-c4-signin-start]');
            const box = '[data-c4-signin="codex"]';
            await page.waitForSelector(`${box} [data-c4-signin-device]:not([hidden])`, { timeout: 8000 });
            const seen = await page.$eval(box, (b) => ({
                href: b.querySelector('[data-c4-signin-link]').getAttribute('href'),
                link: !b.querySelector('[data-c4-signin-link]').hidden,
                code: b.querySelector('[data-c4-device-code]').textContent,
                paste: !b.querySelector('[data-c4-signin-code]').hidden,
                step: b.querySelector('.c4-signin-steps [data-step="code"]').textContent,
                say: b.querySelector('.c4-signin-say').textContent,
                wide: document.documentElement.scrollWidth,
            }));
            assert.deepStrictEqual(started, { machine: NODE }, 'on her machine, by the id Codes knows it by');
            assert.strictEqual(seen.href, 'https://auth.openai.com/codex/device', 'the device page, without the colour codes');
            assert.ok(seen.link, 'the link shows');
            assert.strictEqual(seen.code, 'Q7RK-3MXZP', 'the one-time code, from the second chunk');
            assert.strictEqual(seen.paste, false, 'nothing to paste back: the machine waits for the approval');
            assert.strictEqual(seen.step, 'Type the code shown here');
            assert.match(seen.say, /type the code below there/);
            assert.strictEqual(seen.wide, 390, 'the code fits a phone');
            assert.deepStrictEqual(errors, []);
        });
    } finally {
        if (browser) await browser.close().catch(() => {});
        await t.close();
        done();
    }
})();
