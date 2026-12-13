'use strict';
/**
 * Bringing a session here shows the network's upload meter while the packed file goes up (12-13: a 40 MB session
 * was sent with no sign of life). Real headless Chrome, the real public/js/import.js and openvibe-shared's
 * ov-upload.js, a stand-in server for POST /api/v1/sessions/imports: a dropped file is packed, sent with its name,
 * the meter ends "done", and a refusal ends "failed" with the server's words.
 *
 * Skipped (exit 0) without Chrome or Playwright, or with OV_SKIP_BROWSER=1.
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const zlib = require('zlib');

let playwright = null;
try { playwright = require('playwright'); } catch {
    try { playwright = require(process.env.PLAYWRIGHT_MODULE || '/home/workstation/openvibe/work/OpenVibe.Games/node_modules/playwright'); } catch { playwright = null; }
}
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
if (process.env.OV_SKIP_BROWSER === '1' || !playwright || !fs.existsSync(CHROME)) {
    console.log('import-meter-chrome: skipped (no Chrome; set CHROME_BIN)');
    process.exit(0);
}

const importJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'import.js'), 'utf8');
const uploadJs = fs.readFileSync(require.resolve('openvibe-shared/ov-upload'), 'utf8');
const page = `<!doctype html><html><head><meta charset="utf-8"><title>t</title></head><body>
<div class="c4-imp-drop" data-imp-drop><input type="file" id="f"><p data-imp-status role="status"></p></div>
<script src="/ov-upload.js"></script><script src="/import.js"></script></body></html>`;

(async () => {
    const got = [];
    let refuse = false;
    const server = http.createServer((req, res) => {
        if (req.url === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(page); }
        if (req.url === '/import.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(importJs); }
        if (req.url === '/ov-upload.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(uploadJs); }
        if (req.url === '/api/v1/sessions/imports' && req.method === 'POST') {
            const parts = [];
            req.on('data', (c) => parts.push(c));
            req.on('end', () => {
                got.push({ name: req.headers['x-ov-filename'], type: req.headers['content-type'], body: Buffer.concat(parts) });
                if (refuse) { res.writeHead(422, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ title: 'Not a session file' })); }
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ import: { id: 'imp_1', title: 'My session' }, continue_url: '/conductor?import=imp_1' }));
            });
            return;
        }
        res.writeHead(404); res.end();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await playwright.chromium.launch({ executablePath: CHROME });
    try {
        const p = await browser.newPage();
        const errors = [];
        p.on('pageerror', (e) => errors.push(e.message));
        // The page reloads itself after a good import; keep it on the first load.
        await p.addInitScript(() => { window.setTimeout = ((orig) => (fn, ms, ...a) => orig(fn, ms >= 2000 ? 1e9 : ms, ...a))(window.setTimeout); });
        await p.goto(base + '/');
        const drop = async (name, text) => p.evaluate(([n, t]) => {
            const input = document.getElementById('f');
            const dt = new DataTransfer();
            dt.items.add(new File([t], n, { type: 'application/json' }));
            input.files = dt.files;
            input.dispatchEvent(new Event('change'));
        }, [name, text]);

        await drop('my session.json', JSON.stringify({ messages: ['hello', 'world'] }));
        await p.waitForFunction(() => document.querySelector('.ov-progress') && document.querySelector('.ov-progress').dataset.state === 'done', null, { timeout: 15000 });
        assert.strictEqual(got.length, 1);
        assert.strictEqual(got[0].name, 'my session.json');
        assert.strictEqual(got[0].type, 'application/octet-stream');
        assert.deepStrictEqual(JSON.parse(zlib.gunzipSync(got[0].body).toString()), { messages: ['hello', 'world'] }, 'the file went packed, whole');
        assert.match(await p.textContent('[data-imp-status]'), /Imported "My session"/);
        assert.match(await p.textContent('.ov-progress'), /Imported\./);

        refuse = true;
        await drop('notes.txt', 'plain words');
        await p.waitForFunction(() => document.querySelector('.ov-progress').dataset.state === 'failed', null, { timeout: 15000 });
        assert.match(await p.textContent('.ov-progress'), /Not a session file/);
        assert.strictEqual((await p.$$('.ov-progress')).length, 1, 'one meter, reused');
        assert.deepStrictEqual(errors, []);
        console.log('import-meter-chrome: packed, sent with its name, the meter says done, and a refusal says why');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
