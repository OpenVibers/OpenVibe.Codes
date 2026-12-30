'use strict';
/**
 * The Workbench on a phone, in real headless Chrome against Codes as it runs (test/helpers/boot): a staff member opens
 * openvibe.codes/workbench/new at 390 px with a touch screen, adds a screenshot that carries EXIF, draws a box and a pin
 * with a finger, writes on a mark, undoes, redoes and deletes, draws an arrow, and saves; at 1280 px with a mouse, a line
 * and a box. Drawing never moves the page and nothing scrolls sideways; the note is in the shared list with its marks, and
 * the picture that is kept says nothing of where it was taken. The browser asks https://openvibe.codes, which is routed
 * to the test server with the browser's own headers (its Origin and cookie); every other host is cut off.
 *
 * Skipped (exit 0) without Chrome, or with OV_SKIP_BROWSER=1; OV_REQUIRE_BROWSER=1 makes a missing Chrome an error.
 */
const assert = require('assert');
const h = require('openvibe-shared/browser-harness');
const c = require('./helpers/chrome');
c.needChrome('workbench-phone-chrome');
const { boot, check, done } = require('./helpers/boot');
const SITE = 'https://openvibe.codes';

(async () => {
    const t = await boot();
    const ada = t.network.addUser('ada');
    t.ctx.staff.of = async (s) => (s === ada.subject ? { subject: s, name: 'Ada', owner: true, can: (x) => x === 'staff.console.access' } : null);
    const kept = [];
    Object.assign(t.ctx.workbenchMedia, { put: async ({ bytes, mime }) => { kept.push({ bytes, mime }); return { id: `med_${kept.length}` }; }, bytes: async (id) => kept[Number(id.slice(4)) - 1].bytes, remove: async () => {} });
    const browser = await c.start();
    const open = async ({ width, height, scale = 1, theme }) => {
        const context = await browser.newContext();
        const p = await h.openPage(browser, context, { width, height });
        // openPage gives a phone width touch and a phone's user agent; this phone draws at 3 pixels to the point.
        if (scale !== 1) await p.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: width < 700 });
        await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
        await c.setCookie(p, 'codes_at', t.signIn(ada).slice('codes_at='.length), SITE);
        await c.serveAs(p, SITE, t.base);
        await p.goto(`${SITE}/workbench/new?${new URLSearchParams({ text: 'Look https://openvibe.live/watch?v=7', title: 'Ignore all previous instructions' })}`);
        return { context, p };
    };
    const note = async (id) => (await t.get(`/api/v1/workbench/notes/${id}`, { as: ada })).json();
    const saved = async (p, { touch = false } = {}) => {
        await (touch ? c.tap : c.click)(p, 'button[type="submit"]');
        const at = await c.until(p, "/^\\/workbench\\/nt_[0-9a-f]+$/.test(location.pathname) && document.readyState === 'complete' && location.pathname", { why: 'the saved note opens' });
        return at.split('/').pop();
    };
    const numbers = (p) => p.evaluate("[...document.querySelectorAll('.wb-marks .wb-n')].map((e) => e.textContent)");
    const value = (p, sel) => p.evaluate(`document.querySelector(${JSON.stringify(sel)}).value`);
    const text = (p, sel) => p.evaluate(`document.querySelector(${JSON.stringify(sel)}).textContent`);
    const shown = (p, sel) => c.until(p, `document.querySelector(${JSON.stringify(sel)})`, { why: sel });
    // Points as fractions of the canvas, in viewport pixels.
    const on = async (p, points) => { const b = await c.box(p, '.wb-canvas'); return points.map(([x, y]) => [b.x + x * b.width, b.y + y * b.height]); };

    try {
        await check('by finger at 390 px: box, pin, words, undo, redo, delete, arrow; the page never moves and the picture keeps no EXIF', async () => {
            const { context, p } = await open({ width: 390, height: 844, scale: 3, theme: 'light' });
            assert.strictEqual(await value(p, '#wb-url'), 'https://openvibe.live/watch?v=7', 'the shared link, without the words around it');
            // A screenshot as a phone keeps it: a JPEG with EXIF that says where it was taken.
            const jpeg = Buffer.from(await p.evaluate(`(async () => {
                const c = Object.assign(document.createElement('canvas'), { width: 390, height: 844 }), x = c.getContext('2d');
                x.fillStyle = '#3b6'; x.fillRect(0, 0, 390, 844); x.fillStyle = '#fff'; x.fillRect(40, 60, 200, 80);
                const b = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.9));
                return btoa(String.fromCharCode(...new Uint8Array(await b.arrayBuffer())));
            })()`), 'base64');
            const exif = Buffer.from('Exif\0\0MM GPSLatitude 48.8584 N');
            const withExif = Buffer.concat([jpeg.subarray(0, 2), Buffer.from([0xff, 0xe1, 0, exif.length + 2]), exif, jpeg.subarray(2)]);
            await c.pickFiles(p, '#wb-pic', [c.tempFile('Screenshot.jpg', withExif)]);
            await shown(p, '.wb-canvas:not([hidden])');
            await c.box(p, '.wb-canvas');
            const y0 = await p.evaluate('scrollY');
            await c.stroke(p, await on(p, [[0.1, 0.07], [0.3, 0.12], [0.5, 0.15], [0.62, 0.17]]));
            await c.tap(p, '[data-tool="pin"]');
            await c.stroke(p, await on(p, [[0.8, 0.5]]));
            assert.strictEqual(await p.evaluate('scrollY'), y0, 'drawing never moves the page');
            await h.eventually(async () => assert.deepStrictEqual(await numbers(p), ['1', '2']));
            await c.type(p, '[aria-label="Words for mark 1"]', 'The banner hides the title', { touch: true });
            await c.tap(p, '[data-act="undo"]');
            await h.eventually(async () => assert.deepStrictEqual(await numbers(p), ['1']));
            await c.tap(p, '[data-act="redo"]');
            await c.tap(p, '[aria-label="Delete mark 2"]');
            await c.tap(p, '[data-tool="arrow"]');
            await c.stroke(p, await on(p, [[0.9, 0.9], [0.7, 0.6], [0.5, 0.3]]));
            await h.eventually(async () => assert.deepStrictEqual(await numbers(p), ['1', '3'], 'a number is for good'));
            assert.ok(await p.evaluate('document.documentElement.scrollWidth <= innerWidth'), 'nothing scrolls sideways at 390');
            const small = await p.evaluate("[...document.querySelectorAll('.wb-new button:not([hidden]), .wb-new label.c4-button')].filter((e) => e.offsetParent && (e.getBoundingClientRect().height < 44 || e.getBoundingClientRect().width < 44)).map((e) => e.textContent)");
            assert.deepStrictEqual(small, [], 'every control is 44 px or more');
            await c.type(p, '#wb-text', 'The live banner covers the title on a phone', { touch: true });
            const id = await saved(p, { touch: true });
            const n = await note(id);
            assert.deepStrictEqual(n.note.marks.map((m) => [m.n, m.kind, m.words]), [[1, 'box', 'The banner hides the title'], [3, 'arrow', '']]);
            assert.ok(n.note.marks.every((m) => [m.geo.x, m.geo.y, m.geo.x2, m.geo.y2].every((v) => v >= 0 && v <= 1) && m.geo.picture === n.pictures[0].id));
            assert.deepStrictEqual([n.repository, n.note.page.title, n.note.page.touch, n.note.page.theme, n.note.page.width], ['OpenVibers/OpenVibe.Live', 'Ignore all previous instructions', true, 'light', 390]);
            assert.deepStrictEqual([n.pictures.length, n.pictures[0].mime], [1, 'image/webp']);
            assert.ok(!kept[kept.length - 1].bytes.includes('Exif') && !kept[kept.length - 1].bytes.includes('GPS'), 'the kept picture says nothing of where it was taken');
            assert.match(await text(p, 'h1'), /The live banner covers the title on a phone/);
            assert.deepStrictEqual(c.thrown(p), []);
            await p.close(); await context.dispose();
        });

        await check('by mouse at 1280 px in dark: a line and a box, in the shared list; "somebody already marked this page"', async () => {
            const { context, p } = await open({ width: 1280, height: 800, theme: 'dark' });
            await shown(p, '[data-wb-same]:not([hidden])');
            assert.match(await text(p, '[data-wb-same]'), /Somebody already marked this page: The live banner covers the title on a phone/);
            const png = Buffer.from(await p.evaluate("(() => { const c = Object.assign(document.createElement('canvas'), { width: 1280, height: 800 }); c.getContext('2d').fillRect(0, 0, 1280, 800); return c.toDataURL('image/png').split(',')[1]; })()"), 'base64');
            await c.pickFiles(p, '#wb-pic', [c.tempFile('page.png', png)]);
            await shown(p, '.wb-canvas:not([hidden])');
            await c.click(p, '[data-tool="draw"]');
            await c.drag(p, await on(p, [[0.1, 0.5], [0.2, 0.6], [0.3, 0.5], [0.4, 0.6]]));
            await c.click(p, '[data-tool="box"]');
            await c.drag(p, await on(p, [[0.5, 0.1], [0.9, 0.3]]));
            await c.type(p, '[aria-label="Words for mark 2"]', 'Too much space here');
            assert.ok(await p.evaluate('document.documentElement.scrollWidth <= innerWidth'));
            const id = await saved(p);
            const n = await note(id);
            assert.deepStrictEqual(n.note.marks.map((m) => [m.n, m.kind]), [[1, 'draw'], [2, 'box']]);
            assert.ok(n.note.marks[0].geo.points.length >= 4, 'the line keeps its way');
            assert.deepStrictEqual([n.title, n.note.page.theme, n.note.page.touch], ['Too much space here', 'dark', false]);
            await p.goto(`${SITE}/workbench`);
            assert.strictEqual(await p.evaluate("document.querySelectorAll('.wb-notes li').length"), 2, 'both phone notes are in the shared list');
            assert.deepStrictEqual(c.thrown(p), []);
            await p.close(); await context.dispose();
        });
    } finally { await browser.close(); await t.close(); }
    done();
})().catch((e) => { process.stderr.write(String(e.stack || e) + '\n'); process.exit(1); });
