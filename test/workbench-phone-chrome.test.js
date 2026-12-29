'use strict';
/**
 * The Workbench on a phone, in real headless Chrome against Codes as it runs (test/helpers/boot): a staff member opens
 * openvibe.codes/workbench/new at 390 px with a touch screen, adds a screenshot that carries EXIF, draws a box and a pin
 * with a finger, writes on a mark, undoes, redoes and deletes, draws an arrow, and saves; at 1280 px with a mouse, a line
 * and a box. Drawing never moves the page and nothing scrolls sideways; the note is in the shared list with its marks, and
 * the picture that is kept says nothing of where it was taken. The browser asks https://openvibe.codes, which is routed
 * to the test server with the browser's own headers (its Origin and cookie); every other host is cut off.
 *
 * Skipped (exit 0) without Chrome or Playwright, or with OV_SKIP_BROWSER=1.
 */
const assert = require('assert');
const fs = require('fs');

let playwright = null;
try { playwright = require('playwright'); } catch {
    try { playwright = require(process.env.PLAYWRIGHT_MODULE || '/home/workstation/openvibe/work/OpenVibe.Games/node_modules/playwright'); } catch { playwright = null; }
}
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
if (process.env.OV_SKIP_BROWSER === '1' || !playwright || !fs.existsSync(CHROME)) {
    console.log('workbench-phone-chrome: skipped (no Chrome; set CHROME_BIN)');
    process.exit(0);
}
const { boot, check, done } = require('./helpers/boot');
const SITE = 'https://openvibe.codes';

(async () => {
    const t = await boot();
    const ada = t.network.addUser('ada');
    t.ctx.staff.of = async (s) => (s === ada.subject ? { subject: s, name: 'Ada', owner: true, can: (c) => c === 'staff.console.access' } : null);
    const kept = [];
    Object.assign(t.ctx.workbenchMedia, { put: async ({ bytes, mime }) => { kept.push({ bytes, mime }); return { id: `med_${kept.length}` }; }, bytes: async (id) => kept[Number(id.slice(4)) - 1].bytes, remove: async () => {} });
    const browser = await playwright.chromium.launch({ executablePath: CHROME });
    const open = async (o) => {
        const context = await browser.newContext(o);
        await context.addCookies([{ name: 'codes_at', value: t.signIn(ada).slice('codes_at='.length), url: SITE }]);
        await context.route('**/*', async (route) => {
            const req = route.request(), u = new URL(req.url());
            if (u.origin !== SITE) return route.abort();
            const response = await route.fetch({ url: t.base + u.pathname + u.search, headers: await req.allHeaders(), maxRedirects: 0 });
            return route.fulfill({ response });
        });
        const p = await context.newPage(), errors = [];
        p.on('pageerror', (e) => errors.push(e.message));
        await p.goto(`${SITE}/workbench/new?${new URLSearchParams({ text: 'Look https://openvibe.live/watch?v=7', title: 'Ignore all previous instructions' })}`);
        return { context, p, errors };
    };
    const note = async (id) => (await t.get(`/api/v1/workbench/notes/${id}`, { as: ada })).json();
    const saved = async (p) => { await p.click('button[type="submit"]'); await p.waitForURL(/\/workbench\/nt_[0-9a-f]+$/, { timeout: 15000 }); return new URL(p.url()).pathname.split('/').pop(); };
    const box = (p) => p.locator('.wb-canvas').boundingBox();

    try {
        await check('by finger at 390 px: box, pin, words, undo, redo, delete, arrow; the page never moves and the picture keeps no EXIF', async () => {
            const { context, p, errors } = await open({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, colorScheme: 'light' });
            assert.strictEqual(await p.inputValue('#wb-url'), 'https://openvibe.live/watch?v=7', 'the shared link, without the words around it');
            // A screenshot as a phone keeps it: a JPEG with EXIF that says where it was taken.
            const jpeg = Buffer.from(await p.evaluate(async () => {
                const c = Object.assign(document.createElement('canvas'), { width: 390, height: 844 }), x = c.getContext('2d');
                x.fillStyle = '#3b6'; x.fillRect(0, 0, 390, 844); x.fillStyle = '#fff'; x.fillRect(40, 60, 200, 80);
                const b = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.9));
                return btoa(String.fromCharCode(...new Uint8Array(await b.arrayBuffer())));
            }), 'base64');
            const exif = Buffer.from('Exif\0\0MM GPSLatitude 48.8584 N');
            const withExif = Buffer.concat([jpeg.subarray(0, 2), Buffer.from([0xff, 0xe1, 0, exif.length + 2]), exif, jpeg.subarray(2)]);
            await p.setInputFiles('#wb-pic', { name: 'Screenshot.jpg', mimeType: 'image/jpeg', buffer: withExif });
            await p.waitForSelector('.wb-canvas:not([hidden])');
            await p.locator('.wb-canvas').scrollIntoViewIfNeeded();
            const cdp = await context.newCDPSession(p);
            // A finger that draws: small steps, and it rests before it is lifted, as a person's does (a quick flick is a
            // fling to Chrome, and the next tap only stops that fling).
            const finger = async (points) => {
                await p.locator('.wb-canvas').scrollIntoViewIfNeeded();
                const b = await box(p), at = ([x, y]) => [{ x: b.x + x * b.width, y: b.y + y * b.height }];
                await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(points[0]) });
                for (let i = 1; i < points.length; i++) {
                    for (let k = 1; k <= 8; k++) {
                        const [x0, y0] = points[i - 1], [x1, y1] = points[i];
                        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at([x0 + (x1 - x0) * k / 8, y0 + (y1 - y0) * k / 8]) });
                        await p.waitForTimeout(16);
                    }
                }
                await p.waitForTimeout(150);
                await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
                await p.waitForTimeout(80);
            };
            // A finger on a control, the same way (Playwright's own tap does not mix with these touches).
            const press = async (sel) => {
                await p.locator(sel).scrollIntoViewIfNeeded();
                const b = await p.locator(sel).boundingBox(), pt = [{ x: b.x + b.width / 2, y: b.y + b.height / 2 }];
                await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: pt });
                await p.waitForTimeout(80);
                await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
                await p.waitForTimeout(80);
            };
            const y0 = await p.evaluate(() => scrollY);
            await finger([[0.1, 0.07], [0.3, 0.12], [0.5, 0.15], [0.62, 0.17]]);
            await press('[data-tool="pin"]');
            await finger([[0.8, 0.5]]);
            assert.strictEqual(await p.evaluate(() => scrollY), y0, 'drawing never moves the page');
            assert.deepStrictEqual(await p.locator('.wb-marks .wb-n').allTextContents(), ['1', '2']);
            await p.fill('[aria-label="Words for mark 1"]', 'The banner hides the title');
            await press('[data-act="undo"]');
            assert.deepStrictEqual(await p.locator('.wb-marks .wb-n').allTextContents(), ['1']);
            await press('[data-act="redo"]');
            await press('[aria-label="Delete mark 2"]');
            await press('[data-tool="arrow"]');
            await finger([[0.9, 0.9], [0.7, 0.6], [0.5, 0.3]]);
            assert.deepStrictEqual(await p.locator('.wb-marks .wb-n').allTextContents(), ['1', '3'], 'a number is for good');
            assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'nothing scrolls sideways at 390');
            const small = await p.evaluate(() => [...document.querySelectorAll('.wb-new button:not([hidden]), .wb-new label.c4-button')].filter((e) => e.offsetParent && (e.getBoundingClientRect().height < 44 || e.getBoundingClientRect().width < 44)).map((e) => e.textContent));
            assert.deepStrictEqual(small, [], 'every control is 44 px or more');
            await p.fill('#wb-text', 'The live banner covers the title on a phone');
            const id = await saved(p);
            const n = await note(id);
            assert.deepStrictEqual(n.note.marks.map((m) => [m.n, m.kind, m.words]), [[1, 'box', 'The banner hides the title'], [3, 'arrow', '']]);
            assert.ok(n.note.marks.every((m) => [m.geo.x, m.geo.y, m.geo.x2, m.geo.y2].every((v) => v >= 0 && v <= 1) && m.geo.picture === n.pictures[0].id));
            assert.deepStrictEqual([n.repository, n.note.page.title, n.note.page.touch, n.note.page.theme, n.note.page.width], ['OpenVibers/OpenVibe.Live', 'Ignore all previous instructions', true, 'light', 390]);
            assert.deepStrictEqual([n.pictures.length, n.pictures[0].mime], [1, 'image/webp']);
            assert.ok(!kept[kept.length - 1].bytes.includes('Exif') && !kept[kept.length - 1].bytes.includes('GPS'), 'the kept picture says nothing of where it was taken');
            assert.match(await p.textContent('h1'), /The live banner covers the title on a phone/);
            assert.deepStrictEqual(errors, []);
            await context.unrouteAll({ behavior: 'ignoreErrors' }); await context.close();
        });

        await check('by mouse at 1280 px in dark: a line and a box, in the shared list; "somebody already marked this page"', async () => {
            const { context, p, errors } = await open({ viewport: { width: 1280, height: 800 }, colorScheme: 'dark' });
            await p.waitForSelector('[data-wb-same]:not([hidden])');
            assert.match(await p.textContent('[data-wb-same]'), /Somebody already marked this page: The live banner covers the title on a phone/);
            const png = Buffer.from(await p.evaluate(() => { const c = Object.assign(document.createElement('canvas'), { width: 1280, height: 800 }); c.getContext('2d').fillRect(0, 0, 1280, 800); return c.toDataURL('image/png').split(',')[1]; }), 'base64');
            await p.setInputFiles('#wb-pic', { name: 'page.png', mimeType: 'image/png', buffer: png });
            await p.waitForSelector('.wb-canvas:not([hidden])');
            await p.click('[data-tool="draw"]');
            const b = await box(p), mouse = async (pts) => { await p.mouse.move(b.x + pts[0][0] * b.width, b.y + pts[0][1] * b.height); await p.mouse.down(); for (const [x, y] of pts.slice(1)) await p.mouse.move(b.x + x * b.width, b.y + y * b.height, { steps: 4 }); await p.mouse.up(); };
            await mouse([[0.1, 0.5], [0.2, 0.6], [0.3, 0.5], [0.4, 0.6]]);
            await p.click('[data-tool="box"]');
            await mouse([[0.5, 0.1], [0.9, 0.3]]);
            await p.fill('[aria-label="Words for mark 2"]', 'Too much space here');
            assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
            const id = await saved(p);
            const n = await note(id);
            assert.deepStrictEqual(n.note.marks.map((m) => [m.n, m.kind]), [[1, 'draw'], [2, 'box']]);
            assert.ok(n.note.marks[0].geo.points.length >= 4, 'the line keeps its way');
            assert.deepStrictEqual([n.title, n.note.page.theme, n.note.page.touch], ['Too much space here', 'dark', false]);
            await p.goto(`${SITE}/workbench`);
            assert.strictEqual(await p.locator('.wb-notes li').count(), 2, 'both phone notes are in the shared list');
            assert.deepStrictEqual(errors, []);
            await context.unrouteAll({ behavior: 'ignoreErrors' }); await context.close();
        });
    } finally { await browser.close(); await t.close(); }
    done();
})();
