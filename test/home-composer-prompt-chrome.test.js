'use strict';
// The Codes home (390x844, the owner's phone shot 12-18): the animated composer prompt walked through long coding
// examples that were cut on the one-line phone box. Since openvibe-shared 4.549.0 (#1228, "one clear start") the
// session's box carries no ghost suggestion at all: those examples are the starters under it. Checked at 390 and 1280,
// after New session (which rebuilds the composer) and after the width changes: no ghost, nothing cut or off the screen.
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
async function localBrowser(p, t) {
    const patterns = [{ urlPattern: FRAME + '/*' }, { urlPattern: t.base + MESSENGER + '*' }];
    const seen = new Map();
    let blocked = 0;
    p.on('Fetch.requestPaused', ({ requestId, request }) => {
        const url = new URL(request.url);
        const data = url.origin === FRAME ? FRAME_READS.get(url.pathname) : null;
        let reply;
        if (url.origin === t.base && url.pathname === MESSENGER) {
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
    return { seen, blocked: () => blocked };
}

/** The main session's start as drawn now: the box, any ghost suggestion in it, the starters and the page's width. */
function readStart(p) {
    return p.evaluate(`(() => {
        const ta = document.querySelector(${JSON.stringify(COMPOSER + ' textarea')});
        const session = document.querySelector('.co-session');
        const ghosts = [...(session?.querySelectorAll('.ovt-ghost') || [])]
            .filter((g) => !g.hidden && getComputedStyle(g).display !== 'none' && g.getBoundingClientRect().width > 0);
        const box = ta?.getBoundingClientRect();
        const starters = [...(session?.querySelectorAll('.ovse-starter') || [])].map((b) => {
            const r = b.getBoundingClientRect();
            return { words: b.textContent.trim(), left: r.left, right: r.right, width: r.width, height: r.height };
        });
        return {
            w: innerWidth, mounted: Boolean(ta), trending: ta?.getAttribute('data-ov-trending') ?? null,
            sibling: ta?.nextElementSibling?.className ?? null, ghosts: ghosts.length,
            terms: session?.querySelectorAll('.ovt-term').length ?? 0,
            box: box ? { left: box.left, right: box.right, width: box.width } : null, starters,
            doc: document.documentElement.scrollWidth, client: document.documentElement.clientWidth,
        };
    })()`);
}

/** The Codes home's start: one writing box with no ghost suggestion in it, and the coding starters, all on the screen. */
async function checkStart(p, width, label, network) {
    let r = null;
    try {
        await h.eventually(async () => {
            r = await readStart(p);
            assert.strictEqual(r.w, width, 'viewport width');
            assert.ok(r.mounted, 'the session composer is mounted');
            assert.ok(r.starters.length >= 3, 'the starters are drawn');
        }, { timeout: 30000 });
    } catch (error) {
        throw new Error(label + ': the start never came: ' + error.message + ' ' + JSON.stringify({
            ...r, fixtureFrameReads: Object.fromEntries(network.seen), blockedExternalRequests: network.blocked(),
        }), { cause: error });
    }
    const why = JSON.stringify(r);
    // openvibe-shared 4.549.0 (#1228, "one clear start"): the writing box carries no ghost suggestion; the examples
    // the box used to rotate through (cut on a 390 px phone, 12-18) are the starters under it, each said once.
    assert.strictEqual(r.trending, 'off', `${label}: the box asks for no ghost suggestion ${why}`);
    assert.notStrictEqual(r.sibling, 'ovt-ghost', `${label}: no ghost is bound to the box ${why}`);
    assert.deepStrictEqual([r.ghosts, r.terms], [0, 0], `${label}: no suggestion is drawn in the session ${why}`);
    assert.ok(r.box.width > 0 && r.box.left >= 0 && r.box.right <= width + 1, `${label}: the box is on the screen ${why}`);
    assert.ok(r.starters.some((s) => s.words === 'Fix the failing test in my repository'), `${label}: the coding starters ${why}`);
    for (const s of r.starters) {
        assert.ok(s.width > 0 && s.height > 0 && s.left >= -1 && s.right <= width + 1, `${label}: "${s.words}" is whole on the screen ${why}`);
    }
    assert.strictEqual(r.doc, r.client, `${label}: no horizontal overflow ${why}`);
    return r;
}

/** A starter puts its words in the box (and starts nothing); the box's own clear empties it again. */
async function pickStarter(p, label) {
    const words = 'Fix the failing test in my repository';
    const picked = await p.evaluate(`(() => {
        const b = [...document.querySelectorAll('.co-session .ovse-starter')].find((x) => x.textContent.trim() === ${JSON.stringify(words)});
        if (!b) return null;
        b.click();
        const ta = document.querySelector(${JSON.stringify(COMPOSER + ' textarea')});
        return { value: ta.value, focused: document.activeElement === ta, ghost: ta.nextElementSibling?.classList.contains('ovt-ghost') || false };
    })()`);
    assert.deepStrictEqual(picked, { value: words, focused: true, ghost: false }, label + ': the starter fills the box');
    const input = `document.querySelector(${JSON.stringify(COMPOSER + ' textarea')})`;
    await p.evaluate(`${input}.form.__ovc.clear()`);
    assert.strictEqual(await p.evaluate(`${input}.value`), '', label + ': clearing the input restores an empty composer');
    await p.evaluate(`${input}.blur()`);
}

(async () => {
    const t = await boot();
    let b = null;
    try {
        const ada = t.network.addUser('prompt-ada');
        const cookie = t.signIn(ada).replace(/^codes_at=/, '');
        for (const width of [390, 1280]) {
            // Release the preceding viewport's renderer/process memory before
            // starting a fresh browser at the other width.
            b = await h.launch({
                tmpDir: require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'codes-prompt-')),
                args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost'],
            });
            const context = await b.newContext();
            const p = await h.openPage(b, context, { width, height: 844 });
            await p.send('Page.bringToFront');
            const network = await localBrowser(p, t);
            await p.send('Network.setCookie', { name: 'codes_at', value: cookie, url: t.base, path: '/' });
            await p.goto(t.base + '/', { maxMs: 20000 });
            assert.strictEqual(p.state.doc?.status, 200, 'mounted Codes homepage response');
            await checkStart(p, width, `${width} initial`, network);
            await pickStarter(p, `${width} initial`);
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
            await checkStart(p, width, `${width} after New session`, network);
            await pickStarter(p, `${width} after New session`);
            if (width === 1280) {
                // The desktop-only startup read must also complete locally; a phone never proves it. Since
                // openvibe-shared 4.556.0 (#1246) the list is filtered by the agent pills, so its empty note says
                // "No sessions here yet." (it said "No sessions yet." before).
                await h.eventually(async () => {
                    assert.ok(network.seen.get('/api/frame/runs'), 'desktop runs read answered by the Frame fixture');
                    assert.ok(await p.evaluate("document.querySelector('.co-session .ovse-runs .ovse-note')?.textContent.startsWith('No sessions here yet.') === true"),
                        'the desktop drawer rendered the local empty runs response');
                });
                // From the computer to a phone and back, the start stays whole and without a ghost.
                await p.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
                await checkStart(p, 390, '1280 to 390', network);
                await p.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 844, deviceScaleFactor: 1, mobile: false });
                await checkStart(p, 1280, '390 back to 1280', network);
            }
            await p.close();
            await context.dispose();
            await b.close();
            b = null;
        }
        say('home-composer-prompt-chrome: at 390 and 1280 the start is one box without a ghost suggestion and whole starters, after New session and resizing');
    } finally { if (b) await b.close(); await t.close(); }
})().catch((e) => { process.stderr.write(String(e.stack || e) + '\n'); process.exit(1); });
