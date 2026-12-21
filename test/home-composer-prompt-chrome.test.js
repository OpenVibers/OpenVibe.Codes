'use strict';
// The Codes home (390x844, the owner's phone shot 12-18): the animated composer prompt walked through long coding
// examples that were cut on the one-line phone box. On a phone the examples are short enough to fit whole; the computer
// keeps the full list. The responsive list follows New session (which rebuilds the composer) and viewport changes.
const assert = require('assert');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('home-composer-prompt-chrome: skipped (no Chrome)'); process.exit(0); }
const { boot } = require('./helpers/boot');
const say = (s) => process.stdout.write(s + '\n');

const COMPOSER = '.co-session .ovse-compose .ovt-composer';
const FRAME = 'https://openvibe.network';
const FRAME_READS = new Map([
    ['/api/frame/runs', { runs: [], partial: [] }],
    ['/api/frame/groups', { can_start: false }],
    ['/api/frame/run-options', {
        agents: [{ id: 'codes', name: 'Codes', kind: 'codes' }],
        places: [{ kind: 'auto', name: 'Auto' }],
    }],
    ['/api/frame/resources', {}],
    ['/api/frame/choices', { groups: [] }],
]);

/** Give the hosted Frame's real startup calls inert answers before they can reach the network. */
async function localBrowser(p, t) {
    const localOrigins = new Set([t.base, t.network.url, t.bot.url].map((url) => new URL(url).origin));
    const seen = new Map();
    let blocked = 0;
    p.on('Fetch.requestPaused', ({ requestId, request }) => {
        const url = new URL(request.url);
        const data = url.origin === FRAME ? FRAME_READS.get(url.pathname) : null;
        let reply;
        if (localOrigins.has(url.origin)) reply = p.send('Fetch.continueRequest', { requestId });
        else if (data && (request.method === 'GET' || request.method === 'OPTIONS')) {
            const read = request.method === 'GET';
            reply = p.send('Fetch.fulfillRequest', {
                requestId,
                responseCode: read ? 200 : 204,
                responseHeaders: [
                    { name: 'Access-Control-Allow-Origin', value: t.base },
                    { name: 'Access-Control-Allow-Methods', value: 'GET, OPTIONS' },
                    { name: 'Access-Control-Allow-Headers', value: 'Authorization, Content-Type' },
                    { name: 'Content-Type', value: 'application/json' },
                    { name: 'Cache-Control', value: 'no-store' },
                ],
                ...(read ? { body: Buffer.from(JSON.stringify(data)).toString('base64') } : {}),
            });
            if (read) reply.then(() => seen.set(url.pathname, (seen.get(url.pathname) || 0) + 1), () => {});
        } else {
            blocked++;
            reply = p.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
        }
        reply.catch(() => {}); // a resize or closed target can cancel a paused request
    });
    await p.send('Fetch.enable', { patterns: [{ urlPattern: 'http*' }] });
    return { seen, blocked: () => blocked };
}

/** Read only the main session's prompt; keep safe state explaining a readiness failure. */
async function readPrompt(p, width, phone, label, network) {
    const observed = await p.evaluate(`new Promise(resolve => {
        const deadline = Date.now() + 15000;
        let settled = 0;
        const measure = () => {
            const ta = document.querySelector(${JSON.stringify(COMPOSER + ' textarea')});
            const sibling = ta && ta.nextElementSibling;
            const ghost = sibling?.classList.contains('ovt-ghost') ? sibling : null;
            const term = ghost?.querySelector('.ovt-term');
            const line = ghost?.querySelector('.ovt-line');
            let examples = [];
            try {
                const list = JSON.parse(ta?.form?.getAttribute('data-ovc-examples') || '[]');
                if (Array.isArray(list)) examples = list;
            } catch { /* report missing list */ }
            const t = term?.textContent.trim() || '';
            const hasLong = examples.includes('Fix the failing test in my repository');
            const selected = ${phone ? "!hasLong && examples.includes('Fix a failing test')" : 'hasLong'};
            const cs = term && getComputedStyle(term);
            const gr = ghost?.getBoundingClientRect();
            const tr = term?.getBoundingClientRect();
            const visible = Boolean(ghost && !ghost.hidden && tr?.width > 0 && tr?.height > 0
                && cs.visibility === 'visible' && cs.display !== 'none');
            const long = line?.classList.contains('is-long') ?? null;
            const reasons = [
                innerWidth !== ${width} && 'viewport', !ta && 'session composer not mounted',
                !ghost && 'ghost not bound to main textarea', !visible && 'ghost not visible',
                !selected && 'wrong list for width', !t && 'no animated term',
                t && !examples.includes(t) && 'term not from active list', long && 'term sliding under controls',
            ].filter(Boolean);
            return {
                reasons, w: innerWidth, state: document.readyState, visibility: document.visibilityState,
                session: Boolean(document.querySelector('.co-session .ovse')),
                allComposers: document.querySelectorAll('.ovt-composer').length,
                hasNavbarToken: Boolean(window.OpenVibeNavbar?.token?.()),
                hasComposer: Boolean(window.OpenVibeComposer), hasTrending: Boolean(window.OVTrending),
                examples, term: t, long, visible, over: term ? term.scrollWidth - term.clientWidth : null,
                size: cs ? parseFloat(cs.fontSize) : null, ghostW: gr?.width ?? null, ghostH: gr?.height ?? null,
                inside: Boolean(tr && gr && tr.left >= gr.left - 1 && tr.right <= gr.right + 1),
                doc: document.documentElement.scrollWidth, client: document.documentElement.clientWidth,
            };
        };
        const look = () => {
            const r = measure();
            if (r.reasons.length) settled = 0;
            else if (!settled) settled = Date.now();
            if (settled && Date.now() - settled >= 180) return resolve(r);
            if (Date.now() >= deadline) return resolve(r.reasons.length ? r : { ...r, reasons: ['prompt did not settle'] });
            setTimeout(look, 50);
        };
        look();
    })`);
    assert.deepStrictEqual(observed.reasons, [], label + ': prompt readiness ' + JSON.stringify({
        ...observed, fixtureFrameReads: Object.fromEntries(network.seen), blockedExternalRequests: network.blocked(),
    }));
    return observed;
}

// Reproduce a late layout change without changing the viewport or waiting
// for another suggestion to rotate. Focus keeps the existing hint on screen.
async function checkLateLayout(p, network) {
    const original = await p.evaluate(`(() => {
        const ta = document.querySelector(${JSON.stringify(COMPOSER + ' textarea')});
        const width = ta.style.maxWidth;
        ta.style.maxWidth = '150px';
        ta.focus({ preventScroll: true });
        window.OVTrending.update(ta);
        return width;
    })()`);
    try {
        await h.eventually(async () => {
            assert.ok(await p.evaluate(`(() => {
                const ghost = document.querySelector(${JSON.stringify(COMPOSER + ' textarea + .ovt-ghost')});
                return ghost?.getBoundingClientRect().width <= 150 && !!ghost.querySelector('.ovt-line.is-long');
            })()`), 'desktop hint overflowed while its box was smaller');
        });
    } finally {
        await p.evaluate(`document.querySelector(${JSON.stringify(COMPOSER + ' textarea')}).style.maxWidth = ${JSON.stringify(original)}`);
    }
    checkPrompt(await readPrompt(p, 1280, false, '1280 after layout grows', network), 1280, false, '1280 after layout grows');
    await acceptPrompt(p, '1280 after layout grows');
}

async function acceptPrompt(p, label) {
    const observed = await p.evaluate(`(() => {
        const ta = document.querySelector(${JSON.stringify(COMPOSER + ' textarea')});
        const term = ta.nextElementSibling.querySelector('.ovt-line:not(.is-out) .ovt-term').textContent;
        ta.focus({ preventScroll: true });
        return { term, picked: window.OVTrending.current(ta)?.query };
    })()`);
    assert.ok(observed.term, label + ': a real suggestion is displayed');
    assert.strictEqual(observed.picked, observed.term, label + ': keyboard accepts the displayed suggestion');
    for (const type of ['keyDown', 'keyUp']) {
        await p.send('Input.dispatchKeyEvent', { type, key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
    }
    const chosen = await p.evaluate(`(() => {
        const ta = document.querySelector(${JSON.stringify(COMPOSER + ' textarea')});
        const value = ta.value;
        ta.value = '';
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        ta.blur();
        return value;
    })()`);
    assert.strictEqual(chosen, observed.term, label + ': the chosen suggestion is placed in the composer');
}

function checkPrompt(r, width, phone, label) {
    assert.strictEqual(r.w, width, `${label}: viewport width`);
    assert.ok(r.examples.length >= 3, `${label}: the prompt has examples (${r.examples.length})`);
    assert.ok(r.visible && r.examples.includes(r.term), label + ': the visible prompt belongs to the selected list (' + r.term + ')');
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
        b = await h.launch({
            tmpDir: require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'codes-prompt-')),
            args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost'],
        });
        for (const width of [390, 1280]) {
            const context = await b.newContext();
            const p = await h.openPage(b, context, { width, height: 844 });
            await p.send('Page.bringToFront');
            const network = await localBrowser(p, t);
            await p.send('Network.setCookie', { name: 'codes_at', value: cookie, url: t.base, path: '/' });
            await p.goto(t.base + '/', { maxMs: 20000 });
            assert.strictEqual(p.state.doc?.status, 200, 'mounted Codes homepage response');
            checkPrompt(await readPrompt(p, width, width === 390, `${width} initial`, network), width, width === 390, `${width} initial`);
            await acceptPrompt(p, `${width} initial`);
            if (width === 390) {
                // New session rebuilds the composer; the phone's short list must follow it.
                const replaced = await p.evaluate(`(() => {
                    const session = document.querySelector('.co-session');
                    const input = session?.querySelector('.ovse-compose textarea');
                    const button = session?.querySelector('.ovse-new');
                    if (!input || !button) return false;
                    button.click();
                    return !input.isConnected;
                })()`);
                assert.strictEqual(replaced, true, 'New session replaces the main composer');
                checkPrompt(await readPrompt(p, 390, true, '390 after New session', network), 390, true, '390 after New session');
            } else {
                await checkLateLayout(p, network);
                // The desktop-only startup read must also complete locally; a phone never proves it.
                await h.eventually(async () => {
                    assert.ok(network.seen.get('/api/frame/runs'), 'desktop runs read answered by the Frame fixture');
                    assert.ok(await p.evaluate("document.querySelector('.co-session .ovse-runs .ovse-note')?.textContent.startsWith('No sessions yet.') === true"),
                        'the desktop drawer rendered the local empty runs response');
                });
                // Resizing from the computer to a phone and back swaps the list with the width.
                await p.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
                checkPrompt(await readPrompt(p, 390, true, '1280 to 390', network), 390, true, '1280 to 390');
                await p.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 844, deviceScaleFactor: 1, mobile: false });
                checkPrompt(await readPrompt(p, 1280, false, '390 back to 1280', network), 1280, false, '390 back to 1280');
            }
            await p.close();
            await context.dispose();
        }
        say('home-composer-prompt-chrome: 390 and 1280 prompts fit and are selectable after late layout changes, New session and resizing');
    } finally { if (b) await b.close(); await t.close(); }
})().catch((e) => { process.stderr.write(String(e.stack || e) + '\n'); process.exit(1); });
