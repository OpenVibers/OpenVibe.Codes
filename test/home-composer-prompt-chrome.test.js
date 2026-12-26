'use strict';
// The Codes home (390x844, the owner's phone shot 12-18): the animated composer prompt walked through long coding
// examples that were cut on the one-line phone box. On a phone the examples are short enough to fit whole; the computer
// keeps the full list. The responsive list follows New session (which rebuilds the composer) and viewport changes.
const assert = require('assert');
const { readFileSync } = require('fs');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') {
        console.error('home-composer-prompt-chrome: browser required but unavailable');
        process.exit(1);
    }
    console.log('home-composer-prompt-chrome: skipped (no Chrome)');
    process.exit(0);
}
const { boot } = require('./helpers/boot');
const say = (s) => process.stdout.write(s + '\n');

const COMPOSER = '.co-session .ovse-compose .ovt-composer';
const FRAME = 'https://openvibe.network';
const MESSENGER = '/js/messenger.js';
const PHONE_REVIEW = 'Review last commit';
// Use the shipped composer entry point once the signed-in fixture has finished
// navbar auth. Its short startup fallback belongs to the sign-in flow.
const signedInMessenger = `(() => {
    function start() {
        if (!window.OpenVibeNavbar?.token()) {
            requestAnimationFrame(start);
            return;
        }
        ${readFileSync(require.resolve('../public/js/messenger.js'), 'utf8')}
    }
    start();
})();`;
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
async function localBrowser(p, t, { holdTrendingCss = false } = {}) {
    const trendingCss = '/shared/ov-trending.css';
    const patterns = [{ urlPattern: FRAME + '/*' }, { urlPattern: t.base + MESSENGER + '*' }];
    if (holdTrendingCss) patterns.push({ urlPattern: t.base + trendingCss + '*' });
    const seen = new Map();
    let blocked = 0;
    const pausedCss = new Set();
    p.on('Fetch.requestPaused', ({ requestId, request }) => {
        const url = new URL(request.url);
        const data = url.origin === FRAME ? FRAME_READS.get(url.pathname) : null;
        let reply;
        if (url.origin === t.base && url.pathname === trendingCss) {
            if (holdTrendingCss) {
                pausedCss.add(requestId);
                return;
            }
            reply = p.send('Fetch.continueRequest', { requestId });
        } else if (url.origin === t.base && url.pathname === MESSENGER) {
            reply = p.send('Fetch.fulfillRequest', {
                requestId, responseCode: 200,
                responseHeaders: [
                    { name: 'Content-Type', value: 'text/javascript' },
                    { name: 'Cache-Control', value: 'no-store' },
                ],
                body: Buffer.from(signedInMessenger).toString('base64'),
            });
        } else if (data && (request.method === 'GET' || request.method === 'OPTIONS')) {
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
    // Chrome's resolver already rejects other external hosts. Let fixture
    // assets load without a CDP round trip for each request.
    await p.send('Fetch.enable', { patterns });
    return {
        seen, blocked: () => blocked, pendingTrendingCss: () => pausedCss.size,
        async releaseTrendingCss() {
            holdTrendingCss = false;
            const pending = [...pausedCss];
            pausedCss.clear();
            await Promise.all(pending.map(requestId => p.send('Fetch.continueRequest', { requestId })));
        },
    };
}

/** Read only the main session's prompt; keep safe state explaining a readiness failure. */
async function readPrompt(p, width, phone, label, network, { focus = false } = {}) {
    const observed = await p.evaluate(`new Promise((resolve, reject) => {
        const measure = () => {
            const ta = document.querySelector(${JSON.stringify(COMPOSER + ' textarea')});
            const sibling = ta && ta.nextElementSibling;
            const ghost = sibling?.classList.contains('ovt-ghost') ? sibling : null;
            const lines = ghost?.querySelectorAll('.ovt-line');
            const line = lines?.[lines.length - 1];
            const term = line?.querySelector('.ovt-term');
            let examples = [];
            try {
                const list = JSON.parse(ta?.form?.getAttribute('data-ovc-examples') || '[]');
                if (Array.isArray(list)) examples = list;
            } catch { /* report missing list */ }
            const t = term?.textContent.trim() || '';
            const hasLong = examples.includes('Fix the failing test in my repository');
            const selected = ${phone ? "!hasLong && examples.includes('Fix a failing test')" : 'hasLong'};
            const transitioning = line?.getAnimations().some(animation => animation.pending || animation.playState === 'running');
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
                (lines?.length > 1 || transitioning) && 'prompt is rotating',
            ].filter(Boolean);
            return {
                reasons, w: innerWidth, state: document.readyState, visibility: document.visibilityState,
                hasSessionScript: !!window.OpenVibeSession?.mount,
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
        let frame = 0;
        const cleanup = () => {
            clearTimeout(deadline);
            cancelAnimationFrame(frame);
            observer.disconnect();
            window.removeEventListener('resize', schedule);
            document.removeEventListener('load', schedule, true);
            document.removeEventListener('transitionend', schedule, true);
            document.removeEventListener('transitioncancel', schedule, true);
        };
        const read = (timedOut) => {
            try {
                const result = measure();
                if (!timedOut && result.reasons.length) return;
                cleanup();
                if (${focus} && !result.reasons.length) {
                    document.querySelector(${JSON.stringify(COMPOSER + ' textarea')}).focus({ preventScroll: true });
                }
                resolve(result);
            } catch (error) {
                cleanup();
                reject(error);
            }
        };
        function schedule() {
            if (frame) return;
            frame = requestAnimationFrame(() => {
                frame = 0;
                read(false);
            });
        }
        const observer = new MutationObserver(schedule);
        observer.observe(document.body, {
            subtree: true, childList: true, attributes: true,
            attributeFilter: ['class', 'style', 'hidden', 'data-ovc-examples'],
        });
        window.addEventListener('resize', schedule);
        document.addEventListener('load', schedule, true);
        document.addEventListener('transitionend', schedule, true);
        document.addEventListener('transitioncancel', schedule, true);
        const deadline = setTimeout(() => read(true), 45000);
        schedule();
    })`, 60000).catch((error) => {
        throw new Error(label + ': prompt readiness: ' + error.message, { cause: error });
    });
    assert.deepStrictEqual(observed.reasons, [], label + ': prompt readiness ' + JSON.stringify({
        ...observed, fixtureFrameReads: Object.fromEntries(network.seen), blockedExternalRequests: network.blocked(),
    }));
    return observed;
}

// Delay the actual Shared stylesheet independently of a box resize. Give the
// outer ghost its normal box first, but leave its real line unstyled so only
// releasing the stylesheet can fit it. Don't stub Shared's formatter or clock.
async function checkLateStyles(p, network) {
    let before;
    await h.eventually(async () => {
        assert.ok(network.pendingTrendingCss(), 'the real trending stylesheet request was intercepted');
        before = await p.evaluate(`(() => {
            const ta = document.querySelector(${JSON.stringify(COMPOSER + ' textarea')});
            const ghost = ta?.nextElementSibling;
            const css = document.getElementById('ov-trending-css');
            if (!ghost?.classList.contains('ovt-ghost') || !css || css.sheet || !window.OVTrending) return null;
            if (ghost.style.position !== 'absolute') {
                ta.focus({ preventScroll: true });
                ghost.style.position = 'absolute';
                ghost.style.display = 'block';
                ghost.style.boxSizing = 'border-box';
                // Shared (4.523.0) draws no line while its stylesheet has not given the ghost its box, and draws
                // again only on that stylesheet's load: with the box given here, ask it once to draw now.
                window.OVTrending.update(ta);
                return null;
            }
            const current = window.OVTrending.current(ta)?.query;
            if (!current) return null;
            const lines = ghost.querySelectorAll('.ovt-line');
            const line = lines[lines.length - 1];
            return { current, viewport: innerWidth, width: ghost.getBoundingClientRect().width,
                inline: line?.clientWidth === 0, long: line?.classList.contains('is-long') };
        })()`);
        assert.ok(before?.inline && before.long && before.width > 0, 'focused hint fitted before the CSS was available');
        assert.strictEqual(before.viewport, 1280, 'delay keeps the desktop viewport');
    }, { timeout: 12000 });
    await network.releaseTrendingCss();
    try {
        await h.eventually(async () => {
            const after = await p.evaluate(`(() => {
                const ta = document.querySelector(${JSON.stringify(COMPOSER + ' textarea')});
                const ghost = ta.nextElementSibling;
                const css = document.getElementById('ov-trending-css');
                const lines = ghost.querySelectorAll('.ovt-line');
                return { loaded: !!css?.sheet, current: window.OVTrending.current(ta)?.query,
                    focused: document.activeElement === ta, viewport: innerWidth,
                    width: ghost.getBoundingClientRect().width,
                    long: lines[lines.length - 1]?.classList.contains('is-long') };
            })()`);
            assert.ok(after.loaded && after.long === false, 'the actual stylesheet refits the hint');
            assert.deepStrictEqual([after.current, after.focused, after.viewport, after.width],
                [before.current, true, before.viewport, before.width], 'fixed width release preserves the focused hint');
        });
    } finally {
        await p.evaluate(`(() => {
            const ghost = document.querySelector(${JSON.stringify(COMPOSER + ' textarea + .ovt-ghost')});
            for (const name of ['position', 'display', 'box-sizing']) ghost.style.removeProperty(name);
        })()`);
    }
    await acceptPrompt(p, '1280 after real stylesheet delay', { expected: before.current });
    say('1280 delayed stylesheet refits the focused hint at fixed width');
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
                const lines = ghost?.querySelectorAll('.ovt-line');
                return ghost?.getBoundingClientRect().width <= 150 && lines?.[lines.length - 1]?.classList.contains('is-long');
            })()`), 'desktop hint overflowed while its box was smaller');
        });
    } finally {
        await p.evaluate(`document.querySelector(${JSON.stringify(COMPOSER + ' textarea')}).style.maxWidth = ${JSON.stringify(original)}`);
    }
    checkPrompt(await readPrompt(p, 1280, false, '1280 after layout grows', network), 1280, false, '1280 after layout grows');
    await acceptPrompt(p, '1280 after layout grows');
}

async function acceptPrompt(p, label, { expected, hold = false } = {}) {
    const observed = await p.evaluate(`(() => {
        const ta = document.querySelector(${JSON.stringify(COMPOSER + ' textarea')});
        ta.focus({ preventScroll: true });
        const lines = ta.nextElementSibling.querySelectorAll('.ovt-line');
        return { term: lines[lines.length - 1]?.querySelector('.ovt-term')?.textContent,
            picked: window.OVTrending.current(ta)?.query };
    })()`);
    assert.ok(observed.term, label + ': a real suggestion is displayed');
    if (expected) assert.strictEqual(observed.term, expected, label + ': focus holds this same suggestion');
    assert.strictEqual(observed.picked, observed.term, label + ': keyboard accepts the displayed suggestion');
    for (const type of ['keyDown', 'keyUp']) {
        await p.send('Input.dispatchKeyEvent', { type, key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
    }
    const input = `document.querySelector(${JSON.stringify(COMPOSER + ' textarea')})`;
    assert.strictEqual(await p.evaluate(`${input}.value`), observed.term, label + ': the chosen suggestion is placed in the composer');
    // Reset through the mounted composer's own normal clear path. Doing
    // this between accepts leaves the real keyboard action under test above.
    await p.evaluate(`${input}.form.__ovc.clear()`);
    assert.strictEqual(await p.evaluate(`${input}.value`), '', label + ': clearing the input restores an empty composer');
    if (!hold) await p.evaluate(`${input}.blur()`);
}

// Capture the incoming line at insertion, then measure in a frame after
// Shared's already-queued fit. The outgoing line must still exist. No fake
// hints, sleeps used as paint barriers or timer acceleration.
async function checkRotation(p, width, phone, label, network, expectedIncoming = null) {
    await acceptPrompt(p, label + ' before rotation');
    const pair = await p.evaluate(`new Promise((resolve, reject) => {
        const ta = document.querySelector(${JSON.stringify(COMPOSER + ' textarea')});
        const ghost = ta.nextElementSibling;
        const expected = ${JSON.stringify(expectedIncoming)};
        const observer = new MutationObserver(() => {
            const lines = ghost.querySelectorAll('.ovt-line');
            if (lines.length !== 2 || !lines[1].classList.contains('is-in') || lines[0].classList.contains('is-out')) return;
            const term = line => line.querySelector('.ovt-term').textContent;
            const outgoing = term(lines[0]), active = term(lines[1]);
            if (active === outgoing || (expected && active !== expected)) return;
            observer.disconnect();
            requestAnimationFrame(() => {
                clearTimeout(timeout);
                const incoming = lines[1];
                const term = incoming.querySelector('.ovt-term');
                const activeBox = term.getBoundingClientRect();
                const ghostBox = ghost.getBoundingClientRect();
                const overlapping = lines[0].parentElement === ghost && incoming.parentElement === ghost;
                const fits = !incoming.classList.contains('is-long') && activeBox.width > 0 && activeBox.height > 0 &&
                    activeBox.left >= ghostBox.left - 1 && activeBox.right <= ghostBox.right + 1;
                ta.focus({ preventScroll: true });
                resolve({ outgoing, active, fits, overlapping, held: window.OVTrending.current(ta)?.query,
                    activeWidth: activeBox.width, availableWidth: ghostBox.width, font: getComputedStyle(term).font });
            });
        });
        const timeout = setTimeout(() => {
            observer.disconnect();
            reject(new Error(expected ? 'no real rotation into ' + expected : 'no real overlapping hints'));
        }, expected ? 35000 : 10000);
        observer.observe(ghost, { childList: true });
    })`, expectedIncoming ? 40000 : 15000);
    assert.notStrictEqual(pair.active, pair.outgoing, label + ': crossed a real rotation');
    assert.ok(pair.overlapping, label + ': fit was measured while both real lines were present');
    assert.ok(pair.fits, label + ': fitted incoming hint stays inside its box (' + JSON.stringify(pair) + ')');
    assert.strictEqual(pair.held, pair.active, label + ': focused hint is incoming, not outgoing');
    await acceptPrompt(p, label + ' during rotation', { expected: pair.active, hold: true });
    await h.eventually(async () => {
        assert.strictEqual(await p.evaluate(`document.querySelector(${JSON.stringify(COMPOSER + ' textarea + .ovt-ghost')}).querySelectorAll('.ovt-line').length`),
            1, label + ': outgoing line has left');
    });
    // Focus uses the choice list instead of the decorative ghost. Require the
    // exact hint to remain held until the outgoing line is gone, and then
    // restore the unfocused presentation before checking visible geometry.
    const held = await p.evaluate(`(() => {
        const ta = document.querySelector(${JSON.stringify(COMPOSER + ' textarea')});
        const current = window.OVTrending.current(ta)?.query;
        const focused = document.activeElement === ta;
        ta.blur();
        return { current, focused };
    })()`);
    assert.deepStrictEqual(held, { current: pair.active, focused: true }, label + ': focus held the active hint after rotation');
    // The next rotation may begin as soon as the textbox loses focus. Capture
    // and hold the visible suggestion in the same frame before sending a key.
    const after = await readPrompt(p, width, phone, label + ' after rotation', network, { focus: true });
    checkPrompt(after, width, phone, label + ' after rotation');
    await acceptPrompt(p, label + ' after rotation', { expected: after.term });
    say(label + ': before/during/after real hint rotation passed');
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
        assert.ok(r.examples.includes(PHONE_REVIEW), `${label}: the phone lists "${PHONE_REVIEW}"`);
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
        for (const width of [390, 1280]) {
            // Release the preceding viewport's renderer/process memory before
            // starting a fresh browser at the other width. Both run the full matrix.
            b = await h.launch({
                tmpDir: require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'codes-prompt-')),
                args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost'],
            });
            const context = await b.newContext();
            const p = await h.openPage(b, context, { width, height: 844 });
            await p.send('Page.bringToFront');
            const delayCss = width === 1280;
            const network = await localBrowser(p, t, { holdTrendingCss: delayCss });
            await p.send('Network.setCookie', { name: 'codes_at', value: cookie, url: t.base, path: '/' });
            const navigation = p.goto(t.base + '/', { maxMs: 20000 });
            try {
                if (delayCss) await checkLateStyles(p, network);
                await navigation;
            } finally {
                if (network.pendingTrendingCss()) await network.releaseTrendingCss();
                await navigation.catch(() => {});
            }
            assert.strictEqual(p.state.doc?.status, 200, 'mounted Codes homepage response');
            checkPrompt(await readPrompt(p, width, width === 390, `${width} initial`, network), width, width === 390, `${width} initial`);
            await checkRotation(p, width, width === 390, `${width} initial`, network, width === 390 ? PHONE_REVIEW : null);
            // New session rebuilds the composer at either width.
            const replaced = await p.evaluate(`(() => {
                const session = document.querySelector('.co-session');
                const input = session?.querySelector('.ovse-compose textarea');
                const button = session?.querySelector('.ovse-new');
                if (!input || !button) return false;
                button.click();
                return !input.isConnected;
            })()`);
            assert.strictEqual(replaced, true, 'New session replaces the main composer');
            checkPrompt(await readPrompt(p, width, width === 390, `${width} after New session`, network), width, width === 390, `${width} after New session`);
            await checkRotation(p, width, width === 390, `${width} after New session`, network);
            if (width === 1280) {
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
                await checkRotation(p, 390, true, '1280 to 390', network);
                await p.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 844, deviceScaleFactor: 1, mobile: false });
                checkPrompt(await readPrompt(p, 1280, false, '390 back to 1280', network), 1280, false, '390 back to 1280');
                await checkRotation(p, 1280, false, '390 back to 1280', network);
            }
            await p.close();
            await context.dispose();
            await b.close();
            b = null;
        }
        say('home-composer-prompt-chrome: 390 and 1280 prompts fit and are selectable after late layout changes, New session and resizing');
    } finally { if (b) await b.close(); await t.close(); }
})().catch((e) => { process.stderr.write(String(e.stack || e) + '\n'); process.exit(1); });
