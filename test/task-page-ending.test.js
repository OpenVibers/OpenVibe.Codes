'use strict';
// When a live task ends, the page says how it ended (plan new 270: "UI still Working after task Done", "Composer remained
// Working"). The stream's end is only a cue: the server's page (or the task API) is read again, and the head's state, the
// rail's dot, the panel and the composer follow it. A turn the server still has open is read again later, never shown as
// finished; a page that moved on is left alone. Run against the real public/js/chat.js and public/js/c4.js.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { parseHTML, DOMParser } = require('linkedom');
const thread = require('openvibe-shared/thread');
const kit = require('openvibe-shared/kit');
const { check, done } = require('./helpers/boot');

const CHAT = fs.readFileSync(path.join(__dirname, '../public/js/chat.js'), 'utf8');
const C4 = fs.readFileSync(path.join(__dirname, '../public/js/c4.js'), 'utf8');
const KIT = fs.readFileSync(path.join(path.dirname(require.resolve('openvibe-shared/package.json')), 'ov-thread.js'), 'utf8');

/** The task page as chat.js finds it: the same kit pieces server/http/chat.js draws it with. */
const TASK_PAGE = (taskId, { live }) => {
    const rail = kit.sidebar({ id: 'ch-rail', label: 'Codes', sections: [{ title: 'Today', items: [
        { href: `/tasks/${taskId}`, label: 'Fix the footer', here: true, dot: live ? 'busy' : null, meta: live ? '' : 'now' },
        { href: '/tasks/other', label: 'Another task', meta: '3m' },
    ] }] });
    const state = live ? '<span class="ch-state is-busy" data-ch-state><span class="ch-dot is-busy"></span>Working</span>'
        : '<span class="ch-state is-ok" data-ch-state>Done</span>';
    return `<div class="ch" data-chat${live ? ` data-ch-stream="/api/v1/tasks/${taskId}/events?last_event_id=0"` : ''}>${thread.page({
        sidebar: rail,
        head: thread.head({ title: 'Fix the footer', sidebar: 'ch-rail', actions: state, panel: 'ch-side', panelLabel: 'What it did' }),
        turns: [thread.turn({ id: 'a1', open: live, state: live ? 'running' : null, you: { text: 'Fix the footer' }, reply: live ? '' : '<div class="ovt-answer" data-ovt-answer><p>Fixed.</p></div>', attrs: { 'data-attempt': 1 } })],
        panel: thread.panel({ id: 'ch-side', title: 'What it did', sections: [{ title: 'Agents', rows: [{ title: 'Claude Code', sub: live ? 'running' : 'done' }] }] }),
        composer: thread.composer({ action: `/tasks/${taskId}/continue`, placeholder: live ? 'Wait for this turn, or stop it' : 'Ask for a change, or tell it what to do next', busy: live, stopAction: live ? `/tasks/${taskId}/stop` : null }),
    })}</div>`;
};

/** A browser around one page: a stub EventSource, a stub fetch and a clock the test moves. */
function browser(html, answers) {
    const { window, document, CustomEvent } = parseHTML(`<!doctype html><html><body><main id="main">${html}</main></body></html>`);
    const streams = [];
    class FakeEventSource {
        constructor(url) { this.url = url; this.on = {}; this.closed = false; this.readyState = 1; streams.push(this); }
        addEventListener(type, fn) { (this.on[type] = this.on[type] || []).push(fn); }
        close() { this.closed = true; this.readyState = 2; }
        fire(type, data) { (this.on[type] || []).forEach((fn) => fn({ data: data == null ? '' : JSON.stringify(data) })); }
    }
    FakeEventSource.CLOSED = 2;
    const fetched = [];
    const fetchStub = (url) => {
        fetched.push(String(url));
        const a = answers.shift();
        if (!a) return Promise.reject(new Error('no answer left'));
        return Promise.resolve({ ok: true, text: async () => a, json: async () => JSON.parse(a) });
    };
    const timers = [];
    const clock = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
    const reloads = [];
    const loc = { href: 'https://openvibe.codes/tasks/t1', hash: '', reload() { reloads.push(1); } };
    window.EventSource = FakeEventSource;
    window.matchMedia = () => ({ matches: false });
    window.setInterval = () => 0;
    window.clearInterval = () => {};
    window.setTimeout = clock;
    Object.defineProperty(window, 'location', { value: loc, configurable: true });
    const run = (src) => new Function('window', 'document', 'location', 'setTimeout', 'matchMedia', 'navigator', 'fetch', 'DOMParser', 'EventSource', src)(
        window, document, loc, clock, window.matchMedia, {}, fetchStub, DOMParser, FakeEventSource);
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    /** Run the timers due now (and the replies they wait for), as the browser would after their delay. */
    const tick = async () => { const due = timers.splice(0); for (const t of due) t.fn(); await settle(); await settle(); return due.map((t) => t.ms); };
    return { window, document, CustomEvent, streams, fetched, timers, reloads, run, tick, settle };
}

const text = (doc, sel) => (doc.querySelector(sel) ? doc.querySelector(sel).textContent.trim() : null);

(async () => {
    await check('a turn the server has finished: the head, the rail, the panel and the composer all stop saying Working', async () => {
        const b = browser(TASK_PAGE('t1', { live: true }), [TASK_PAGE('t1', { live: true }), TASK_PAGE('t1', { live: false })]);
        b.run(KIT); b.run(CHAT);
        const d = b.document;
        assert.strictEqual(b.streams.length, 1, 'the live turn streams');
        b.timers.splice(0);   // the kit's own motion on load
        b.streams[0].fire('end');
        assert.ok(b.streams[0].closed, 'the stream closes at its end');
        // The first read: the server still has the turn open (its row is not written yet). Nothing claims it is over.
        assert.ok((await b.tick()).includes(400));
        assert.deepStrictEqual(b.fetched, ['https://openvibe.codes/tasks/t1']);
        assert.strictEqual(text(d, '[data-ch-state]'), 'Working', 'still open on the server: the head says so');
        assert.ok(d.querySelector('[data-ovt-composer]').classList.contains('is-busy'), 'and the composer still waits');
        assert.ok(d.querySelector('[data-turn="a1"]').hasAttribute('data-open'), 'the turn is not drawn as finished');
        assert.deepStrictEqual(b.timers.map((t) => t.ms), [900], 'it is read again later');
        // The second read: the server's row has ended.
        assert.ok((await b.tick()).includes(900));
        assert.strictEqual(b.fetched.length, 2);
        assert.strictEqual(text(d, '[data-ch-state]'), 'Done', 'the head says Done');
        assert.ok(d.querySelector('[data-ch-state]').classList.contains('is-ok') && !d.querySelector('[data-ch-state] .ch-dot'), 'with its tone, no busy dot');
        const here = d.querySelector('.ovk-sidebar-item[aria-current="page"]');
        assert.ok(!here.querySelector('.is-busy') && /now/.test(here.textContent), 'the rail\u2019s row for this task is no longer busy');
        assert.ok(!d.querySelector('[data-turn="a1"]').hasAttribute('data-open'), 'the turn is the finished one');
        assert.strictEqual(text(d, '[data-ovt-panel] .ovt-panel-sec small'), 'done', 'the panel says how the agent ended');
        assert.ok(d.querySelector('[data-ovt-panel-close]'), 'and keeps its close button');
        const form = d.querySelector('[data-ovt-composer]');
        assert.ok(!form.classList.contains('is-busy') && !form.hidden, 'the composer is free');
        assert.ok(d.querySelector('[data-ovt-stop]').hidden, 'Stop goes');
        assert.strictEqual(d.querySelector('[data-ovt-text]').getAttribute('placeholder'), 'Ask for a change, or tell it what to do next');
        assert.strictEqual(b.reloads.length, 0);
        assert.ok(!b.timers.some((t) => t.ms >= 900), 'nothing more is read');
        assert.strictEqual(b.fetched.length, 2);
    });

    await check('a stopped task: the server draws no composer, so the page hides its own', async () => {
        const stopped = TASK_PAGE('t1', { live: false }).replace(/<form class="ovt-composer[\s\S]*?<\/form>/, '').replace('>Done<', '>Stopped<');
        const b = browser(TASK_PAGE('t1', { live: true }), [stopped]);
        b.run(KIT); b.run(CHAT);
        b.streams[0].fire('end');
        await b.tick();
        assert.strictEqual(text(b.document, '[data-ch-state]'), 'Stopped');
        assert.ok(b.document.querySelector('[data-ovt-composer]').hidden, 'no box to type into a stopped task');
    });

    await check('a turn still open after every read reloads the page (which joins the stream again), never shows Done', async () => {
        const open = TASK_PAGE('t1', { live: true });
        const b = browser(open, [open, open, open, open, open]);
        b.run(KIT); b.run(CHAT);
        b.timers.splice(0);
        b.streams[0].fire('end');
        const waits = [];
        for (let i = 0; i < 6 && !b.reloads.length; i++) waits.push(...await b.tick());
        assert.deepStrictEqual(waits, [400, 900, 1800, 3600, 7200], 'it waits longer each time');
        assert.strictEqual(b.reloads.length, 1, 'then reloads');
        assert.strictEqual(text(b.document, '[data-ch-state]'), 'Working');
    });

    await check('a reply that comes after the page moved on changes nothing on the new page, and asks no more', async () => {
        const b = browser(TASK_PAGE('t1', { live: true }), [TASK_PAGE('t1', { live: false })]);
        b.run(KIT); b.run(CHAT);
        b.streams[0].fire('end');
        // Boost moves to another task (its first turn is a1 too) while the read is on its way.
        const due = b.timers.splice(0);
        b.document.dispatchEvent(new b.CustomEvent('ov:boost:before'));
        b.document.getElementById('main').innerHTML = TASK_PAGE('t2', { live: false }).replace('<p>Fixed.</p>', '<p>The other task.</p>');
        b.document.dispatchEvent(new b.CustomEvent('ov:boost:load'));
        due.forEach((t) => t.fn());
        await b.settle(); await b.settle();
        assert.strictEqual(b.fetched.length, 0, 'the old page reads nothing once it is gone');
        assert.strictEqual(text(b.document, '[data-turn="a1"] [data-ovt-answer]'), 'The other task.', 'the new page keeps its own turn');
        assert.strictEqual(b.reloads.length, 0);
    });

    await check('the run page: the stream\u2019s end reads the task again, so the chip says Done and Stop goes', async () => {
        const detail = '<section class="c4-card c4-task-detail" data-task-api="/api/v1/tasks/t1" data-retry-url="/run" data-switch-url="/run">'
            + '<div class="c4-task-heading"><h1 class="c4-brief">Fix the footer</h1><span class="c4-status c4-running">Running</span></div>'
            + '<section id="live" class="c4-panel"><div id="live-content" data-c4-stream="/api/v1/tasks/t1/events" data-live="true"><p data-live-label>Connecting to the live task…</p><ol data-c4-attempts></ol><pre data-task-log hidden></pre></div></section>'
            + '<div class="c4-actions"><form method="post" action="/run/tasks/t1/cancel"><button class="c4-button">Stop task</button></form></div></section>';
        const b = browser(detail, [JSON.stringify({ id: 't1', state: 'running', attempts: [] }), JSON.stringify({ id: 't1', state: 'succeeded', attempts: [{ n: 1, agent: 'claude-code', state: 'done' }] })]);
        b.run(C4);
        await b.settle(); await b.settle();
        const chip = b.document.querySelector('.c4-status');
        assert.strictEqual(chip.textContent, 'Running', 'on load: the task as the server has it');
        assert.ok(!b.document.querySelector('form[action$="/cancel"]').hidden);
        b.streams[0].fire('end');
        await b.settle(); await b.settle();
        assert.strictEqual(b.fetched.length, 2, 'the end reads the task again');
        assert.strictEqual(chip.textContent, 'Done');
        assert.ok(chip.classList.contains('c4-succeeded') && !chip.classList.contains('c4-running'), 'with the finished tone');
        assert.ok(b.document.querySelector('form[action$="/cancel"]').hidden, 'a finished task has nothing to stop');
        assert.strictEqual(text(b.document, '[data-live-label]'), 'This task has finished.');
    });
    done();
})().catch((e) => { console.error(e); process.exit(1); });
