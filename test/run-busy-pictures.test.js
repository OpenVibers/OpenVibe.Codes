'use strict';
/**
 * A task picture Media was too busy to sign (plan new 117) reaches the page as { busy: true, retry_after, url: '' },
 * and the session view leaves it out. public/js/run.js reads session.json again once that wait has passed and draws
 * the session again when the picture came back, so it shows without a reload. run.js runs here in a vm with a
 * stand-in page, session view, fetch and clock.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { check, done } = require('./helpers/boot');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'run.js'), 'utf8');
const TASK = 'tsk_01J8Z3Q4R5S6T7V8W9X0Y1Z2T55';
const SIGNED = 'https://openvibe.media/o/obj_1?exp=99&sig=abc';

const busyLine = (wait) => ({ t: 'tool_result', id: 'tool-1', ok: true, output: '', attachments: [{ media: 'obj_1', name: 'shot.png', kind: 'image', url: '', busy: true, retry_after: wait }] });
const signedLine = () => ({ t: 'tool_result', id: 'tool-1', ok: true, output: '', attachments: [{ media: 'obj_1', name: 'shot.png', kind: 'image', url: SIGNED }] });
const page = (bodies, extra = {}) => ({ task_id: TASK, after: 0, lines: bodies.map((body, i) => ({ seq: i + 1, body })), next_after: bodies.length, has_more: false, complete: true, ...extra });

/** Load run.js on a page with one finished task (data-session) or one live task (data-events). */
function load({ lines = [], live = false, answers = [] } = {}) {
    const timers = [];
    const fetched = [];
    const mounts = [];
    const sources = [];
    const attrs = { 'data-run-id': TASK, 'data-title': 'Task', 'data-state': 'succeeded', 'data-owner': '1' };
    if (live) attrs['data-events'] = `/run/tasks/${TASK}/events`;
    const into = { isConnected: true };
    const section = {
        isConnected: true, dataset: {}, hidden: false,
        getAttribute: (k) => (k in attrs ? attrs[k] : null),
        hasAttribute: (k) => k in attrs,
        querySelector: (sel) => {
            if (sel === '[data-session-log]') return { textContent: JSON.stringify(lines) };
            if (sel === '[data-session-view]') return into;
            if (sel === '[data-log]') return { parentNode: { replaceChild() {} } };
            return null;
        },
    };
    const document = {
        querySelector: () => null,
        createElement: () => ({ isConnected: true }),
        querySelectorAll: (sel) => {
            if (sel === '[data-session]' && !live) return [section];
            if (sel === '[data-events]' && live) return [section];
            return [];
        },
    };
    const json = (status, body) => Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) });
    const ctx = {
        document,
        console,
        setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
        fetch: (url) => {
            fetched.push(url);
            if (url.startsWith('/api/v1/runs/')) return json(404, null);
            const next = answers.shift();
            return next ? json(200, next) : json(503, null);
        },
        addEventListener() {},
        location: { reload() { throw new Error('the page must not reload'); } },
        OpenVibeAgentSession: {
            mount(host, opts) {
                const v = { host, opts, lines: [], state: null, destroyed: false };
                mounts.push(v);
                return { push: (x) => v.lines.push(x), pushAll: (list) => list.forEach((x) => v.lines.push(x)), status: (s) => { v.state = s; }, destroy: () => { v.destroyed = true; } };
            },
        },
    };
    if (live) {
        ctx.EventSource = function EventSource(url) {
            const handlers = {};
            this.url = url;
            this.readyState = 1;
            this.addEventListener = (type, fn) => { handlers[type] = fn; };
            this.close = () => { this.readyState = 2; };
            this.emit = (type, data) => handlers[type] && handlers[type]({ data: JSON.stringify(data) });
            sources.push(this);
        };
    }
    ctx.window = ctx;
    vm.createContext(ctx);
    vm.runInContext(SOURCE, ctx, { filename: 'run.js' });
    const settle = () => new Promise((r) => setImmediate(r));
    const tick = async () => { const t = timers.shift(); assert.ok(t, 'a wait was set'); t.fn(); for (let i = 0; i < 10; i++) await settle(); return t; };
    return { timers, fetched, mounts, sources, section, settle, tick };
}

const pictures = (view) => view.lines.flatMap((l) => (l && l.attachments) || []).filter((a) => a.url).map((a) => a.url);
const sessionReads = (fetched) => fetched.filter((u) => u.includes('/session.json'));

(async () => {
    await check('a finished task with a busy picture reads session.json again after Media\'s wait, and draws the picture', async () => {
        const p = load({ lines: [{ t: 'text', text: 'looked at the page' }, busyLine(7)], answers: [page([{ t: 'text', text: 'looked at the page' }, signedLine()])] });
        await p.settle();
        assert.strictEqual(p.mounts.length, 1, 'the session is drawn once at first');
        assert.deepStrictEqual(pictures(p.mounts[0]), [], 'without the busy picture');
        assert.strictEqual(sessionReads(p.fetched).length, 0, 'nothing is read before the wait');
        assert.strictEqual(p.timers.length, 1, 'one wait is set');
        assert.strictEqual(p.timers[0].ms, 7000, 'it is Media\'s own retry_after');
        await p.tick();
        assert.deepStrictEqual(sessionReads(p.fetched), [`/run/tasks/${TASK}/session.json?after=0`], 'the session is read once more');
        assert.strictEqual(p.mounts.length, 2, 'and drawn again');
        assert.ok(p.mounts[0].destroyed, 'in place of the first view');
        assert.deepStrictEqual(pictures(p.mounts[1]), [SIGNED], 'now with the picture');
        assert.strictEqual(p.mounts[1].lines.length, 2, 'and every line, once');
        assert.strictEqual(p.mounts[1].state, 'succeeded', 'and the task\'s state');
        assert.strictEqual(p.timers.length, 0, 'and no further read');
    });

    await check('a session with no busy picture is never read again', async () => {
        const p = load({ lines: [signedLine()] });
        await p.settle();
        assert.strictEqual(p.timers.length, 0);
        assert.strictEqual(sessionReads(p.fetched).length, 0);
    });

    await check('a picture still busy is asked for again, at most three times, and the view is left alone meanwhile', async () => {
        const p = load({ lines: [busyLine(2)], answers: [page([busyLine(500)]), page([busyLine(3)]), page([busyLine(3)]), page([signedLine()])] });
        await p.settle();
        await p.tick();
        assert.strictEqual(p.mounts.length, 1, 'still busy: nothing is redrawn');
        assert.strictEqual(p.timers[0].ms, 60000, 'a long wait is held to a minute');
        await p.tick();
        await p.tick();
        assert.strictEqual(sessionReads(p.fetched).length, 3, 'three reads');
        assert.strictEqual(p.timers.length, 0, 'and then it stops');
        assert.strictEqual(p.mounts.length, 1);
    });

    await check('a long session is read whole, page by page', async () => {
        const p = load({ lines: [busyLine(1)], answers: [page([{ t: 'text', text: 'one' }], { has_more: true, next_after: 1 }), page([signedLine()])] });
        await p.settle();
        await p.tick();
        assert.deepStrictEqual(sessionReads(p.fetched), [`/run/tasks/${TASK}/session.json?after=0`, `/run/tasks/${TASK}/session.json?after=1`]);
        assert.strictEqual(p.mounts[1].lines.length, 2, 'both pages are drawn');
        assert.deepStrictEqual(pictures(p.mounts[1]), [SIGNED]);
    });

    await check('when the AG-UI view took over, the session is not drawn over it', async () => {
        const p = load({ lines: [busyLine(1)], answers: [page([signedLine()])] });
        await p.settle();
        p.section.dataset.agentUi = '1';
        await p.tick();
        assert.strictEqual(sessionReads(p.fetched).length, 0, 'not read');
        assert.strictEqual(p.mounts.length, 1, 'not redrawn');
    });

    await check('a live task that ends with a busy picture shows it after the wait, without a reload', async () => {
        const p = load({ live: true, answers: [page([busyLine(4)]), page([signedLine()])] });
        await p.settle();
        assert.strictEqual(p.sources.length, 1, 'the live stream is open');
        p.sources[0].emit('state', { state: 'succeeded' });
        p.sources[0].emit('end', {});
        for (let i = 0; i < 10; i++) await p.settle();
        assert.strictEqual(sessionReads(p.fetched).length, 1, 'the end reads the session');
        assert.strictEqual(p.timers.length, 1, 'and the busy picture sets a wait');
        assert.strictEqual(p.timers[0].ms, 4000);
        await p.tick();
        assert.strictEqual(sessionReads(p.fetched).length, 2, 'read again after it');
        const last = p.mounts[p.mounts.length - 1];
        assert.ok(p.mounts[0].destroyed, 'the live view is replaced');
        assert.deepStrictEqual(pictures(last), [SIGNED], 'by the session with the picture');
        assert.strictEqual(last.state, 'succeeded');
    });

    await check('a session longer than twenty pages is never redrawn from its first twenty', async () => {
        // 21 pages: the busy picture sits on the last one, so the first twenty hold no busy picture at all.
        const pages = [];
        for (let i = 0; i < 20; i++) pages.push(page([{ t: 'text', text: `page ${i + 1}` }], { has_more: true, next_after: i + 1 }));
        pages.push(page([signedLine()], { next_after: 21 }));
        const p = load({ lines: [...pages.slice(0, 20).map((x) => x.lines[0].body), busyLine(1)], answers: pages });
        await p.settle();
        await p.tick();
        assert.strictEqual(sessionReads(p.fetched).length, 20, 'twenty pages are read');
        assert.strictEqual(p.mounts.length, 1, 'and the whole session stays as the page drew it');
        assert.ok(!p.mounts[0].destroyed);
        assert.strictEqual(p.mounts[0].lines.length, 21, 'every line of it');
        assert.strictEqual(p.timers.length, 0, 'and nothing more is read');
    });

    await check('pages that stop moving on are not a whole session', async () => {
        const p = load({ lines: [{ t: 'text', text: 'one' }, { t: 'text', text: 'two' }, busyLine(1)], answers: [page([{ t: 'text', text: 'one' }], { has_more: true, next_after: 0 })] });
        await p.settle();
        await p.tick();
        assert.strictEqual(sessionReads(p.fetched).length, 1);
        assert.strictEqual(p.mounts.length, 1, 'not redrawn with one line of three');
        assert.ok(!p.mounts[0].destroyed);
    });

    await check('the redraw has the lines the page drew, not the stream\'s state and end lines', async () => {
        const lines = [{ t: 'text', text: 'looked at the page' }, busyLine(1)];
        const answer = { task_id: TASK, after: 0, has_more: false, next_after: 750000, complete: true, lines: [
            { seq: 250000, kind: 'state', body: { t: 'state', state: 'running' } },
            { seq: 250001, kind: 'text', body: { t: 'text', text: 'looked at the page' } },
            { seq: 250002, kind: 'tool_result', body: signedLine() },
            { seq: 500000, kind: 'state', body: { t: 'state', state: 'succeeded' } },
            { seq: 750000, kind: 'end', body: { t: 'end', state: 'succeeded' } },
        ] };
        const p = load({ lines, answers: [answer] });
        await p.settle();
        await p.tick();
        assert.strictEqual(p.mounts.length, 2, 'the picture came back: drawn again');
        assert.deepStrictEqual(p.mounts[1].lines, [lines[0], signedLine()], 'with the page\'s own lines and no end row');
        assert.strictEqual(p.mounts[1].state, 'succeeded');
    });

    done();
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
