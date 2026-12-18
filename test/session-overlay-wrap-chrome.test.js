'use strict';
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('session-overlay-wrap-chrome: skipped (no Chrome)'); process.exit(0); }
const title = 'Run coding agents such as Claude Code and Codex in one conversation, using your existing account or API key.';
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'chat.css'), 'utf8');
// The production overlay gets its look from openvibe-shared's ov-session.js, which injects this sheet into the page.
const session = fs.readFileSync(require.resolve('openvibe-shared/ov-session'), 'utf8');
const from = session.indexOf('const css = `'), to = session.indexOf('`;\n        const st = document.createElement', from);
assert.ok(from > 0 && to > from, 'the Shared overlay sheet is found');
const sharedCss = session.slice(from + 13, to);
assert.ok(sharedCss.includes('.ovse-yai-t b'), 'the Shared sheet styles the overlay row');
const page = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/ov-session.css"><link rel="stylesheet" href="/chat.css"></head><body style="margin:0"><h1 class="c4-hero">${title}</h1><div class="ovse is-drawer" style="height:844px"><aside class="ovse-drawer"><div class="ovse-yai"><section class="ovse-yai-sec"><h3 class="ovse-yai-h"><span>Your AI</span></h3><button class="ovse-yai-r" type="button"><span class="ovse-yai-tile"></span><span class="ovse-yai-t"><b>${title}</b><small>the session overlay label</small></span><svg class="ovse-yai-go" aria-hidden="true"></svg></button></section></div></aside></div></body></html>`;
const server = http.createServer((req, res) => {
    if (req.url === '/chat.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(css); }
    if (req.url === '/ov-session.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(sharedCss); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(page);
});
(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codes-label-'));
    const b = await h.launch({ tmpDir: tmp });
    try {
        for (const width of [390, 1280]) {
            const p = await h.openPage(b, await b.newContext(), { width, height: 844 });
            await p.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 8000 });
            const r = await p.evaluate(`(() => { const b=document.querySelector('.ovse-yai-r .ovse-yai-t b'), h=document.querySelector('.c4-hero'), cs=getComputedStyle(b); const br=b.getBoundingClientRect(), hr=h.getBoundingClientRect(); return { label:{w:br.width,h:br.height,sw:b.scrollWidth,cw:b.clientWidth,line:parseFloat(cs.lineHeight),size:cs.fontSize,ws:cs.whiteSpace}, hero:{text:h.textContent,w:hr.width,sw:h.scrollWidth,cw:h.clientWidth}, doc:document.documentElement.scrollWidth, client:document.documentElement.clientWidth }; })()`);
            assert.strictEqual(r.label.size, '14.5px', `${width}: the Shared overlay sheet is loaded`);
            assert.ok(r.label.w > 0 && r.label.h >= r.label.line, `${width}: overlay label has a line`);
            assert.ok(r.label.sw <= r.label.cw + 1, `${width}: overlay label is not clipped`);
            if (width === 390) assert.ok(r.label.h > r.label.line * 1.5, `${width}: the long label wraps`);
            assert.match(r.hero.text, /Run coding agents such as Claude Code and Codex/);
            assert.ok(r.hero.sw <= r.hero.cw + 1, `${width}: hero headline is not clipped`);
            assert.strictEqual(r.doc, r.client, `${width}: no horizontal overflow`);
            await p.close();
        }
        console.log('session-overlay-wrap-chrome: 390 and 1280 label/headline fit');
    } finally { await b.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
