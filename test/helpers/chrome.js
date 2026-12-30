'use strict';
/**
 * The few things Codes' real-Chrome tests do on top of openvibe-shared/browser-harness: decide whether a browser runs
 * (OV_SKIP_BROWSER=1 skips on purpose, OV_REQUIRE_BROWSER=1 makes a missing Chrome an error, else no Chrome skips), start
 * one that reaches nothing but this machine, and act as a person does, with real input events over the DevTools
 * protocol (mouse, finger, typing, picking a file), never a script's element.click().
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');

const say = (s) => fs.writeSync(1, s + '\n'); // test/helpers/boot captures console.log

/** Exits now when no browser is to run: 0 for a skip, 1 when a browser is required and there is none. */
function needChrome(name) {
    if (process.env.OV_SKIP_BROWSER === '1') { say(`${name}: skipped (OV_SKIP_BROWSER=1)`); process.exit(0); }
    if (h.findChrome()) return;
    if (process.env.OV_REQUIRE_BROWSER === '1') { fs.writeSync(2, `${name}: a browser is required (OV_REQUIRE_BROWSER=1) and no Chrome was found (set CHROME_BIN)\n`); process.exit(1); }
    say(`${name}: skipped (no Chrome; set CHROME_BIN)`);
    process.exit(0);
}

/** Headless Chrome in a temporary profile; every host but this machine fails to resolve. close() removes the profile. */
async function start() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codes-chrome-'));
    const b = await h.launch({ tmpDir, args: ['--no-proxy-server', '--disable-dev-shm-usage', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost'] });
    const close = b.close;
    b.close = async () => { await close(); fs.rmSync(tmpDir, { recursive: true, force: true }); };
    return b;
}

const q = (sel) => `document.querySelector(${JSON.stringify(sel)})`;
/** The middle of the element, brought into view first (CSS pixels in the viewport); throws while it is not there. */
async function middle(p, sel) {
    const r = await p.evaluate(`(() => { const e = ${q(sel)}; if (!e) return null; e.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        const b = e.getBoundingClientRect(); return b.width && b.height ? { x: b.left + b.width / 2, y: b.top + b.height / 2 } : null; })()`);
    if (!r) throw new Error(`${sel}: not on the page`);
    return r;
}
const mouseAt = async (p, x, y, type, extra = {}) => p.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra });
/** A mouse click on the element, once it is there. */
async function click(p, sel, { timeout = 8000 } = {}) {
    const { x, y } = await h.eventually(() => middle(p, sel), { timeout });
    await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
    await mouseAt(p, x, y, 'mousePressed');
    await mouseAt(p, x, y, 'mouseReleased');
}
// Touches carry their own time (seconds), never earlier than the last one on that page: a finger's pace is told to
// Chrome by the events, not by sleeping (a quick flick would be a fling, and the next tap would only stop it).
const clocks = new WeakMap();
function touch(p, type, points, afterMs = 16) {
    const at = Math.max(Date.now() / 1000, (clocks.get(p) || 0) + afterMs / 1000);
    clocks.set(p, at);
    return p.send('Input.dispatchTouchEvent', { type, touchPoints: points.map(([x, y]) => ({ x, y })), timestamp: at });
}
/** A finger on the element: down, a moment (80 ms), up. */
async function tap(p, sel, { timeout = 8000 } = {}) {
    const { x, y } = await h.eventually(() => middle(p, sel), { timeout });
    await touch(p, 'touchStart', [[x, y]]);
    await touch(p, 'touchEnd', [], 80);
}
/** A finger that draws through the points (viewport CSS pixels): small steps 16 ms apart, resting 150 ms before it lifts. */
async function stroke(p, points) {
    await touch(p, 'touchStart', [points[0]]);
    for (let i = 1; i < points.length; i++) {
        const [x0, y0] = points[i - 1], [x1, y1] = points[i];
        for (let k = 1; k <= 8; k++) await touch(p, 'touchMove', [[x0 + (x1 - x0) * k / 8, y0 + (y1 - y0) * k / 8]]);
    }
    await touch(p, 'touchEnd', [], 150);
}
/** A mouse that draws through the points: pressed at the first, moved in four steps to each next one, released. */
async function drag(p, points) {
    const [[x, y]] = points;
    await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
    await mouseAt(p, x, y, 'mousePressed');
    for (let i = 1; i < points.length; i++) {
        const [x0, y0] = points[i - 1], [x1, y1] = points[i];
        for (let k = 1; k <= 4; k++) await mouseAt(p, x0 + (x1 - x0) * k / 4, y0 + (y1 - y0) * k / 4, 'mouseMoved');
    }
    const [xe, ye] = points[points.length - 1];
    await mouseAt(p, xe, ye, 'mouseReleased');
}
/** The element's box in the viewport (CSS pixels), scrolled into view only when it is not in view already. */
async function box(p, sel) {
    const r = await p.evaluate(`(() => { const e = ${q(sel)}; if (!e) return null; e.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        const b = e.getBoundingClientRect(); return { x: b.left, y: b.top, width: b.width, height: b.height }; })()`);
    if (!r) throw new Error(`${sel}: not on the page`);
    return r;
}
/** Clicks (or with { touch: true } taps) into a field, selects what is in it and types the words over it (input events fire). */
async function type(p, sel, text, { touch: finger = false } = {}) {
    await (finger ? tap : click)(p, sel);
    await p.evaluate(`${q(sel)}.select()`);
    await p.send('Input.insertText', { text });
}
/** Picks files for an <input type=file>, as the file chooser does (a change event follows). */
async function pickFiles(p, sel, files) {
    const { root } = await p.send('DOM.getDocument', { depth: 0 });
    const { nodeId } = await p.send('DOM.querySelector', { nodeId: root.nodeId, selector: sel });
    if (!nodeId) throw new Error(`${sel}: no such file input`);
    await p.send('DOM.setFileInputFiles', { nodeId, files });
}
/** Writes { name, bytes } to a temporary folder of its own and answers the path (DOM.setFileInputFiles takes paths). */
const made = [];
process.on('exit', () => { for (const dir of made) fs.rmSync(dir, { recursive: true, force: true }); });
function tempFile(name, bytes) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codes-file-'));
    made.push(dir);
    const file = path.join(dir, name);
    fs.writeFileSync(file, bytes);
    return file;
}
/** Waits for the expression to be truthy in the page and answers its value. */
async function until(p, expression, { timeout = 15000, why = expression } = {}) {
    return h.eventually(async () => {
        const v = await p.evaluate(expression);
        if (!v) throw new Error(`never became true: ${why}`);
        return v;
    }, { timeout });
}
/**
 * Answers every request of the page for `site` (an origin, e.g. https://openvibe.codes) from `base` (the test server),
 * with the browser's own method, headers (its Origin and cookie) and body, redirects passed back to the browser; any
 * other host fails as if it were down. The page keeps `site` as its origin, so the CSP and same-origin checks are the
 * site's own.
 */
async function serveAs(p, site, base) {
    p.on('Fetch.requestPaused', async ({ requestId, request, networkId }) => {
        try {
            const u = new URL(request.url);
            if (u.origin !== site) { await p.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }); return; }
            let body;
            if (request.hasPostData) {
                const posted = await p.send('Network.getRequestPostData', { requestId: networkId });
                body = Buffer.from(posted.postData, posted.base64Encoded ? 'base64' : 'utf8');
            }
            const res = await fetch(base + u.pathname + u.search, { method: request.method, headers: request.headers, body, redirect: 'manual' });
            const responseHeaders = [];
            res.headers.forEach((value, name) => { if (name !== 'set-cookie') responseHeaders.push({ name, value }); });
            for (const value of res.headers.getSetCookie()) responseHeaders.push({ name: 'set-cookie', value });
            const bytes = Buffer.from(await res.arrayBuffer());
            await p.send('Fetch.fulfillRequest', { requestId, responseCode: res.status, responseHeaders, body: bytes.toString('base64') });
        } catch { await p.send('Fetch.failRequest', { requestId, errorReason: 'Failed' }).catch(() => {}); } // a closed page cancels it
    });
    await p.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
}
/** The uncaught exceptions the page threw (a page error; console.error and failed loads are p.state.errors too). */
const thrown = (p) => p.state.errors.filter((e) => e.source === 'exception').map((e) => e.text);
const setCookie = (p, name, value, url) => p.send('Network.setCookie', { name, value, url, path: '/' });

module.exports = { needChrome, start, click, tap, stroke, drag, box, type, serveAs, pickFiles, tempFile, until, thrown, setCookie, middle, say };
