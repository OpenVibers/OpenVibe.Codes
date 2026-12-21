'use strict';
// The Codes home (390x844, the owner's phone shot 12-18): the animated composer prompt walked through long coding
// examples that were cut on the one-line phone box. On a phone the examples are short enough to fit whole; the computer
// keeps the full list. The responsive list follows New session (which rebuilds the composer) and viewport changes.
const assert = require('assert');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('home-composer-prompt-chrome: skipped (no Chrome)'); process.exit(0); }
const { boot } = require('./helpers/boot');
const say = (s) => process.stdout.write(s + '\n');

/** Read the visible animated prompt after it matches this width's example list and has settled. */
async function readPrompt(p, width, phone, label) {
    return JSON.parse(await p.evaluate(`new Promise((resolve, reject) => {
        const t0 = Date.now();
        let armed = false;
        const retry = () => {
            if (Date.now() - t0 > 15000) return reject(new Error('the animated prompt never showed the ${phone ? 'short' : 'full'} list at ${label}: ' + innerWidth + ' ' + location.href));
            setTimeout(look, 50);
        };
        const measure = () => {
            const ta = document.querySelector('.ovt-composer textarea');
            const ghost = document.querySelector('.ovt-composer .ovt-ghost');
            const term = ghost && ghost.querySelector('.ovt-term');
            const line = ghost && ghost.querySelector('.ovt-line');
            if (Math.round(innerWidth) !== ${width} || !ta || !ghost || ghost.hidden || !term || !term.textContent.trim() || !line) return null;
            let examples = [];
            try { examples = JSON.parse((ta.form && ta.form.getAttribute('data-ovc-examples')) || '[]'); } catch { /* none */ }
            const hasLong = examples.includes('Fix the failing test in my repository');
            if (${phone ? "hasLong || !examples.includes('Fix a failing test')" : '!hasLong'}) return null;
            if (!examples.includes(term.textContent) || line.classList.contains('is-long')) return null;
            const cs = getComputedStyle(term);
            const gr = ghost.getBoundingClientRect();
            const tr = term.getBoundingClientRect();
            return {
                w: Math.round(innerWidth), examples, term: term.textContent, long: line.classList.contains('is-long'),
                over: term.scrollWidth - term.clientWidth, size: parseFloat(cs.fontSize), ghostW: gr.width, ghostH: gr.height,
                inside: tr.left >= gr.left - 1 && tr.right <= gr.right + 1, doc: document.documentElement.scrollWidth,
                client: document.documentElement.clientWidth,
            };
        };
        const look = () => {
            const now = measure();
            if (!now) return retry();
            if (armed) return;
            armed = true;
            setTimeout(() => {
                armed = false;
                const r = measure();
                if (!r) return retry();
                resolve(JSON.stringify(r));
            }, 180);
        };
        look();
    })`));
}

function checkPrompt(r, width, phone, label) {
    assert.strictEqual(r.w, width, `${label}: viewport width`);
    assert.ok(r.examples.length >= 3, `${label}: the prompt has examples (${r.examples.length})`);
    assert.ok(r.examples.includes(r.term), label + ': the visible prompt belongs to the selected list (' + r.term + ')');
    assert.ok(r.over <= 1 && r.inside, `${label}: the prompt fits its line (${r.term}: over ${r.over}, inside ${r.inside})`);
    assert.strictEqual(r.long, false, `${label}: the prompt does not slide under the controls`);
    assert.ok(r.ghostH <= r.size * 2.2, `${label}: the prompt stays on one line (${r.ghostH}px)`);
    assert.strictEqual(r.doc, r.client, `${label}: no horizontal overflow`);
    if (phone) {
        assert.ok(r.examples.every((x) => x.length <= 24), `${label}: phone examples are short enough to fit: ${r.examples.join(' | ')}`);
        assert.ok(r.examples.includes('Fix a failing test'), `${label}: phone example list is the short one`);
        assert.ok(!r.examples.includes('Fix the failing test in my repository'), `${label}: the long computer example is not on a phone`);
    } else {
        assert.ok(r.examples.includes('Fix the failing test in my repository'), `${label}: computer keeps the full example list`);
    }
}

(async () => {
    const t = await boot();
    let b = null;
    try {
        const ada = t.network.addUser('prompt-ada');
        const cookie = t.signIn(ada).replace(/^codes_at=/, '');
        b = await h.launch({ tmpDir: require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'codes-prompt-')) });
        const localOrigins = new Set([t.base, t.network.url, t.bot.url].map((url) => new URL(url).origin));
        for (const width of [390, 1280]) {
            const context = await b.newContext();
            const p = await h.openPage(b, context, { width, height: 844 });
            // The real session makes Frame/settings requests, including a desktop-only runs fetch.
            // Only this test's local servers may answer; public services aren't part of the fixture.
            p.on('Fetch.requestPaused', ({ requestId, request }) => {
                const url = new URL(request.url);
                const local = !/^https?:$/.test(url.protocol) || localOrigins.has(url.origin);
                const reply = local ? p.send('Fetch.continueRequest', { requestId })
                    : p.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
                reply.catch(() => {});  // target may close before an in-flight reply
            });
            await p.send('Fetch.enable', { patterns: [{ urlPattern: 'http*' }] });
            await p.send('Network.setCookie', { name: 'codes_at', value: cookie, url: t.base, path: '/' });
            await p.goto(t.base + '/', { maxMs: 20000 });
            checkPrompt(await readPrompt(p, width, width === 390, `${width} initial`), width, width === 390, `${width} initial`);
            if (width === 390) {
                // New session rebuilds the composer; the phone's short list must follow it.
                const clicked = await p.evaluate(`(() => { const b = document.querySelector('.ovse-new'); if (!b) return false; b.click(); return true; })()`);
                assert.strictEqual(clicked, true, 'New session button exists');
                checkPrompt(await readPrompt(p, 390, true, '390 after New session'), 390, true, '390 after New session');
            } else {
                // Resizing from the computer to a phone and back swaps the list with the width.
                await p.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
                checkPrompt(await readPrompt(p, 390, true, '1280 to 390'), 390, true, '1280 to 390');
                await p.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 844, deviceScaleFactor: 1, mobile: false });
                checkPrompt(await readPrompt(p, 1280, false, '390 back to 1280'), 1280, false, '390 back to 1280');
            }
            await p.close();
            await context.dispose();
        }
        say('home-composer-prompt-chrome: 390 and 1280 animated prompt fits, follows New session and resizing');
    } finally { if (b) await b.close(); await t.close(); }
})().catch((e) => { process.stderr.write(String(e.stack || e) + '\n'); process.exit(1); });
