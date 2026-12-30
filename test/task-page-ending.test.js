'use strict';
// When a live task ends, the page says how it ended (plan new 270: "UI still Working after task Done", "Composer remained
// Working"). The stream's end is only a cue: the server's page (or the task API) is read again, and the head's state, the
// rail's dot, the panel and the composer follow it. A turn the server still has open is read again later, never shown as
// finished; a page that moved on is left alone. Run against the real public/js/chat.js, public/js/c4.js and, for
// /run/tasks/:id, the server's own page, its stream and public/js/run.js.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { parseHTML, DOMParser } = require('linkedom');
const thread = require('openvibe-shared/thread');
const kit = require('openvibe-shared/kit');
const { boot, check, done } = require('./helpers/boot');

const CHAT = fs.readFileSync(path.join(__dirname, '../public/js/chat.js'), 'utf8');
const C4 = fs.readFileSync(path.join(__dirname, '../public/js/c4.js'), 'utf8');
const RUN = fs.readFileSync(path.join(__dirname, '../public/js/run.js'), 'utf8');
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
    FakeEventSource.prototype.serverCloses = function () { this.readyState = 0; this.fire('error'); };   // the browser reconnects
    const fetched = [];
    const fetchStub = (url) => {
        fetched.push(String(url));
        const a = answers.shift();
        if (!a) return Promise.reject(new Error('no answer left'));
        // An answer may be held back (a promise the test resolves later): a slow server.
        return Promise.resolve(a).then((body) => ({ ok: true, text: async () => body, json: async () => JSON.parse(body) }));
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

/**
 * The run page (/run/tasks/:id) in a browser: the server's own markup, public/js/run.js, an EventSource the test feeds
 * with the frames the server's stream sent, and a fetch that asks the server (or the answer a test holds). Nothing is
 * written on linkedom's window (it writes through to Node's own globals, which the server under test uses): run.js
 * reads a window of its own.
 */
function runBrowser(pageHtml, answer) {
    const body = /<body[^>]*>([\s\S]*)<\/body>/.exec(pageHtml)[1].replace(/<script[\s\S]*?<\/script>/g, '');
    const { document } = parseHTML(`<!doctype html><html><body>${body}</body></html>`);
    const streams = [];
    class FakeEventSource {
        constructor(url) { this.url = url; this.on = {}; this.closed = false; this.readyState = 1; this.onerror = null; streams.push(this); }
        addEventListener(type, fn) { (this.on[type] = this.on[type] || []).push(fn); }
        close() { this.closed = true; this.readyState = 2; }
        /** The frames the server sent, in order, as the browser hands them to the page. */
        play(frames) { for (const f of frames) { if (this.closed) break; (this.on[f.event] || []).forEach((fn) => fn({ data: f.data })); } }
    }
    const fetched = [];
    const timers = [];
    const reloads = [];
    const pending = [];
    const clock = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
    const win = {
        EventSource: FakeEventSource, DOMParser,
        location: { reload() { reloads.push(1); } },
        fetch: (url, o) => {
            fetched.push(String(url));
            const p = Promise.resolve(answer(String(url), o)).then((text) => ({ ok: true, text: async () => text }));
            pending.push(p.catch(() => {}));
            return p;
        },
        addEventListener() {},
    };
    new Function('window', 'document', 'setTimeout', 'fetch', 'EventSource', 'DOMParser', RUN)(win, document, clock, win.fetch, FakeEventSource, DOMParser);
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    /** Run the timers due now, then wait for the reads they made (a real server takes a while) and what follows them. */
    const tick = async () => {
        const due = timers.splice(0);
        for (const t of due) t.fn();
        while (pending.length) await pending.shift();
        for (let i = 0; i < 4; i++) await settle();
        return due.map((t) => t.ms);
    };
    return { document, streams, fetched, timers, reloads, tick };
}

/** An SSE body as frames: { event, data }. */
const framesOf = (text) => text.split(/\n\n/).map((block) => {
    const event = (/^event: (.*)$/m.exec(block) || [])[1];
    const data = block.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6)).join('\n');
    return event ? { event, data } : null;
}).filter(Boolean);

const text = (doc, sel) => (doc.querySelector(sel) ? doc.querySelector(sel).textContent.trim() : null);

(async () => {
    // First, before any page below swaps the clock (linkedom's window writes its timers through to the global one).
    await check('the real stream the pages read: a task that ends closes it, with no "end" event', async () => {
        let n = 0;
        const run = {
            enabled: true,
            async submit() { n++; return { id: `job_01J8Z3Q4R5S6T7V8W9X0Y1Z2J${String(n).padStart(2, '0')}`, state: 'queued' }; },
            async read(jobId) { return { id: jobId, state: 'queued' }; },
            async cancel(jobId) { return { id: jobId, state: 'cancelled' }; },
            async streamUrl() { throw new Error('not used'); },
        };
        const t = await boot({ run });
        try {
            const db = t.ctx.store.db;
            const ada = t.network.addUser('ada');
            const actor = t.network.mintService('svc:actor', 'openvibe.codes', ['codes.task.start', 'codes.task.read']);
            // Ada ran a task before, so Codes knows her project.
            await db.exec(`INSERT INTO run_tasks (id, subject, project_id, job_id, repo, prompt, state, created_at, updated_at)
                VALUES ('tsk_01J8Z3Q4R5S6T7V8W9X0Y1Z2T1', $1, 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1', 'job_01J8Z3Q4R5S6T7V8W9X0Y1Z2J00', 'https://github.com/a/b', 'by hand', 'succeeded', 1, 2)`, [ada.subject]);
            const h = { Authorization: `Bearer ${actor}`, 'X-OV-Subject': ada.subject };
            // Node's http, not fetch: the pages below swap the global clock, which a kept-alive fetch socket would use.
            const ask = (method, p, body) => new Promise((resolve, reject) => {
                const req = http.request(`${t.base}${p}`, { method, agent: false, headers: { ...h, Accept: body ? 'application/json' : 'text/event-stream', ...(body ? { 'Content-Type': 'application/json' } : {}) } }, (res) => {
                    let text = '';
                    res.setEncoding('utf8');
                    res.on('data', (c) => { text += c; });
                    res.on('end', () => resolve({ status: res.statusCode, text }));
                });
                req.setTimeout(15000, () => req.destroy(new Error('the stream did not end')));
                req.on('error', reject);
                req.end(body ? JSON.stringify(body) : undefined);
            });
            const started = await ask('POST', '/api/v1/tasks', { repo: 'https://github.com/octocat/Hello-World', prompt: 'Fix the footer.', idempotency_key: 'act_end1' });
            const id = JSON.parse(started.text).task.id;
            const row = await db.one('SELECT * FROM run_tasks WHERE id = $1', [id]);
            await t.ctx.tasks.applyEvent(row, { state: 'succeeded', job: { id: row.job_id, state: 'succeeded', result: { ok: true, summary: 'done', files: [], log: [{ t: 'done', ok: true, text: 'done' }] }, error: null } });
            await t.ctx.tasks.afterEnd(id);
            const res = await ask('GET', `/api/v1/tasks/${id}/events`);   // it returns: the server closed the stream
            assert.strictEqual(res.status, 200);
            assert.ok(/event: attempt/.test(res.text), res.text.slice(0, 300));
            assert.ok(!/^event: end$/m.test(res.text), 'no "end" event: the close is the only end a page sees');
        } finally { await t.close(); }
    });
    // Also before any page below swaps the clock: the run page reads the real server while its script runs.
    await check('/run/tasks/:id: its stream ends, so the page reads the task again; the pill says Finished and Cancel goes', async () => {
        // A stand-in OpenVibe.Run: the job's stream (a line, running, its end), and the job as Run has it after.
        const sse = http.createServer((req, res) => {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write('event: output\nid: 1\ndata: {"type":"output","seq":1,"chunk":"{\\"t\\":\\"step\\",\\"text\\":\\"Cloning\\"}\\n"}\n\n');
            res.write('event: state\nid: 2\ndata: {"type":"state","seq":2,"state":"running"}\n\n');
            res.end('event: end\nid: 3\ndata: {"type":"end","seq":3,"state":"succeeded"}\n\n');
        });
        await new Promise((ok) => sse.listen(0, '127.0.0.1', ok));
        let jobState = 'running';
        const run = {
            enabled: true,
            async submit() { return { id: 'job_01J8Z3Q4R5S6T7V8W9X0Y1Z2R1', state: 'queued' }; },
            async read(jobId) { return { id: jobId, state: jobState, result: jobState === 'succeeded' ? { ok: true, summary: 'Fixed the footer', files: [], log: [{ t: 'done', ok: true, text: 'done' }] } : null, error: null }; },
            async cancel(jobId) { return { id: jobId, state: 'cancelled' }; },
            async streamUrl() { return `http://127.0.0.1:${sse.address().port}/stream`; },
        };
        const t = await boot({ run });
        try {
            const db = t.ctx.store.db;
            const ada = t.network.addUser('ada');
            const bo = t.network.addUser('bo');
            const actor = t.network.mintService('svc:actor', 'openvibe.codes', ['codes.task.start', 'codes.task.read']);
            await db.exec(`INSERT INTO run_tasks (id, subject, project_id, job_id, repo, prompt, state, created_at, updated_at)
                VALUES ('tsk_01J8Z3Q4R5S6T7V8W9X0Y1Z2T2', $1, 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P2', 'job_01J8Z3Q4R5S6T7V8W9X0Y1Z2J00', 'https://github.com/a/b', 'by hand', 'succeeded', 1, 2)`, [ada.subject]);
            // Node's http, not fetch, and a fresh socket each time (as above).
            const ask = (method, p, headers, body) => new Promise((resolve, reject) => {
                const req = http.request(`${t.base}${p}`, { method, agent: false, headers }, (res) => {
                    let out = '';
                    res.setEncoding('utf8');
                    res.on('data', (c) => { out += c; });
                    res.on('end', () => resolve({ status: res.statusCode, text: out }));
                });
                req.setTimeout(15000, () => req.destroy(new Error('no answer')));
                req.on('error', reject);
                req.end(body);
            });
            const as = (user, accept) => ({ cookie: t.signIn(user), Accept: accept });
            const started = await ask('POST', '/api/v1/tasks', { Authorization: `Bearer ${actor}`, 'X-OV-Subject': ada.subject, Accept: 'application/json', 'Content-Type': 'application/json' },
                JSON.stringify({ repo: 'https://github.com/octocat/Hello-World', prompt: 'Fix the footer.', idempotency_key: 'act_run1' }));
            const id = JSON.parse(started.text).task.id;
            const pagePath = `/run/tasks/${id}`;
            const live = await ask('GET', pagePath, as(ada, 'text/html'));
            assert.strictEqual(live.status, 200);
            assert.ok(live.text.includes(`data-events="${pagePath}/events"`) && live.text.includes(`action="${pagePath}/cancel"`), 'the owner watches it live, with Cancel');
            // Bo is nobody to this task: the page the script reads again answers him what it always did.
            assert.strictEqual((await ask('GET', pagePath, as(bo, 'text/html'))).status, 404);

            const b = runBrowser(live.text, (url) => ask('GET', url, as(ada, 'text/html')).then((r) => (r.status === 200 ? r.text : '')));
            assert.strictEqual(b.streams.length, 1);
            assert.strictEqual(b.streams[0].url, `${pagePath}/events`, 'the page follows its own stream');
            const cancel = b.document.querySelector(`form[action="${pagePath}/cancel"]`);
            assert.ok(cancel && !cancel.hidden);
            // The stream the page reads, from the server: Run's frames go through, and once it closes Codes has the result.
            jobState = 'succeeded';
            const events = await ask('GET', `${pagePath}/events`, as(ada, 'text/event-stream'));
            assert.strictEqual(events.status, 200);
            const frames = framesOf(events.text);
            assert.deepStrictEqual(frames.map((f) => f.event), ['output', 'state', 'end']);
            b.streams[0].play(frames);
            const pill = b.document.querySelector('.run-pill[data-state]');
            assert.strictEqual(pill.textContent, 'Running', 'live: the job says it runs');
            assert.ok(b.streams[0].closed, 'the stream closes at its end');
            assert.ok((await b.tick()).includes(400), 'and the task is read a moment later');
            assert.deepStrictEqual(b.fetched, [pagePath], 'its own page, as its viewer');
            assert.strictEqual(pill.textContent, 'Finished', 'the pill says how it ended');
            assert.ok(pill.classList.contains('run-pill-succeeded') && !pill.classList.contains('run-pill-running'), pill.className);
            assert.ok(cancel.hidden, 'a finished task has nothing to cancel');
            assert.strictEqual(b.reloads.length, 0);
            assert.ok(!b.timers.length, 'nothing more is read');

            // The same end read before Codes has written the result: still live on the server, so nothing claims it is
            // over; it is read again, and once the server has it the page follows.
            const c = runBrowser(live.text, (() => { let n = 0; return (url) => (n++ === 0 ? live.text : ask('GET', url, as(ada, 'text/html')).then((r) => r.text)); })());
            c.streams[0].play(frames);
            await c.tick();
            assert.strictEqual(c.document.querySelector('.run-pill[data-state]').textContent, 'Running');
            assert.ok(!c.document.querySelector('form[action$="/cancel"]').hidden, 'still live on the server: Cancel stays');
            assert.deepStrictEqual(c.timers.map((x) => x.ms), [900], 'read again later');
            await c.tick();
            assert.strictEqual(c.document.querySelector('.run-pill[data-state]').textContent, 'Finished');
            assert.ok(c.document.querySelector('form[action$="/cancel"]').hidden);

            // A hand-over: the job ended but another attempt runs. The page is drawn again (it joins that job's stream).
            const attempts = Number((/data-attempts="(\d+)"/.exec(live.text) || [])[1]);
            assert.ok(attempts >= 1, 'the live page lists its attempts');
            const handed = live.text.replace(`data-attempts="${attempts}"`, `data-attempts="${attempts + 1}"`);
            const h = runBrowser(live.text, () => handed);
            h.streams[0].play(frames);
            await h.tick();
            assert.strictEqual(h.reloads.length, 1, 'a newer attempt runs: the page is drawn again');
            assert.ok(!h.timers.length);

            // Still live after every read: the page is drawn again, never shown as finished.
            const s = runBrowser(live.text, () => live.text);
            s.streams[0].play(frames);
            const waits = [];
            for (let i = 0; i < 7 && !s.reloads.length; i++) waits.push(...await s.tick());
            assert.deepStrictEqual(waits, [400, 900, 1800, 3600, 7200]);
            assert.strictEqual(s.reloads.length, 1);
            assert.ok(!s.document.querySelector('form[action$="/cancel"]').hidden);

            // A read the server refuses (signed out meanwhile, a 404) draws the page again; it never shows another page.
            const f = runBrowser(live.text, () => '');
            f.streams[0].play(frames);
            await f.tick();
            assert.strictEqual(f.reloads.length, 1);
            assert.strictEqual(f.document.querySelector('.run-pill[data-state]').textContent, 'Running');
        } finally { await t.close(); await new Promise((ok) => sse.close(ok)); }
    });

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

    await check('a hand-over: the turn ended but a newer one runs, so the page is drawn again (it joins that stream), never Working with nothing live', async () => {
        const handed = TASK_PAGE('t1', { live: true }).replace(/<li class="ovt-turn[^>]*data-turn="a1"[\s\S]*?<\/li>\s*(?=<\/ol>|<li class="ovt-turn|<\/ul>)/, () => {
            const two = thread.turn({ id: 'a2', open: true, state: 'running', you: {}, reply: '', attrs: { 'data-attempt': 2 } });
            return thread.turn({ id: 'a1', open: false, you: { text: 'Fix the footer' }, reply: '<div class="ovt-answer" data-ovt-answer><p>Handed over.</p></div>', attrs: { 'data-attempt': 1 } }) + two;
        });
        assert.ok(/data-turn="a2"[^>]*data-open|data-open[^>]*data-turn="a2"/.test(handed) && !/data-turn="a1"[^>]*data-open|data-open[^>]*data-turn="a1"/.test(handed), 'the server draws a1 finished and a2 open');
        const b = browser(TASK_PAGE('t1', { live: true }), [handed]);
        b.run(KIT); b.run(CHAT);
        b.timers.splice(0);
        b.streams[0].fire('attempt', { type: 'attempt_ended', attempt_n: 1, state: 'failed' });
        await b.tick();
        assert.strictEqual(b.reloads.length, 1, 'the page is drawn again, with the newer turn and its stream');
    });

    const C4_DETAIL = '<section class="c4-card c4-task-detail" data-task-api="/api/v1/tasks/t1" data-retry-url="/run" data-switch-url="/run">'
        + '<div class="c4-task-heading"><h1 class="c4-brief">Fix the footer</h1><span class="c4-status c4-running">Running</span></div>'
        + '<button class="c4-progress-toggle" type="button"><span data-progress-title>Working on your task</span></button>'
        + '<section id="live" class="c4-panel"><div id="live-content" data-c4-stream="/api/v1/tasks/t1/events" data-live="true"><p data-live-label>Connecting to the live task…</p><ol data-c4-attempts></ol><pre data-task-log hidden></pre></div></section>'
        + '<div class="c4-actions"><form method="post" action="/run/tasks/t1/cancel"><button class="c4-button">Stop task</button></form></div></section>';
    const task = (state, attempts = []) => JSON.stringify({ id: 't1', state, attempts });

    await check('the C4 task detail (public/js/c4.js): the server closing the stream (its only end) reads the task again, so the chip says Done and Stop goes', async () => {
        const b = browser(C4_DETAIL, [task('running'), task('succeeded', [{ n: 1, agent: 'claude-code', state: 'done' }])]);
        b.run(C4);
        await b.settle(); await b.settle();
        const chip = b.document.querySelector('.c4-status');
        assert.strictEqual(chip.textContent, 'Running', 'on load: the task as the server has it');
        assert.ok(!b.document.querySelector('form[action$="/cancel"]').hidden);
        b.streams[0].serverCloses();
        await b.settle(); await b.settle();
        assert.strictEqual(b.fetched.length, 2, 'the close reads the task again');
        assert.strictEqual(chip.textContent, 'Done');
        assert.ok(chip.classList.contains('c4-succeeded') && !chip.classList.contains('c4-running'), 'with the finished tone');
        assert.ok(b.document.querySelector('form[action$="/cancel"]').hidden, 'a finished task has nothing to stop');
        assert.strictEqual(text(b.document, '[data-live-label]'), 'This task has finished.');
        assert.strictEqual(text(b.document, '[data-progress-title]'), 'Task finished');
        assert.ok(b.streams[0].closed, 'and it stops reconnecting to a task that has ended');
    });

    await check('the C4 task detail: an answer that comes late never lands over a newer one', async () => {
        let slow;
        const held = new Promise((resolve) => { slow = resolve; });
        const b = browser(C4_DETAIL, [held, task('succeeded'), task('succeeded')]);
        b.run(C4);
        // The read on load is slow; the stream ends meanwhile.
        b.streams[0].fire('end');
        b.streams[0].serverCloses();
        await b.settle(); await b.settle();
        assert.strictEqual(b.fetched.length, 1, 'one read at a time');
        slow(task('running'));
        await b.settle(); await b.settle(); await b.settle(); await b.settle();
        assert.strictEqual(b.fetched.length, 2, 'then the one the end asked for');
        assert.strictEqual(b.document.querySelector('.c4-status').textContent, 'Done', 'the newest answer stands');
        assert.ok(b.document.querySelector('form[action$="/cancel"]').hidden);
    });

    await check('the C4 task detail: a hand-over that runs again brings Stop back, and the open stream is kept for it', async () => {
        const b = browser(C4_DETAIL, [task('running'), task('failed'), task('running')]);
        b.run(C4);
        await b.settle(); await b.settle();
        b.streams[0].fire('attempt', { type: 'attempt_ended', attempt_n: 1, state: 'failed' });
        await b.settle(); await b.settle();
        assert.ok(b.document.querySelector('form[action$="/cancel"]').hidden, 'between attempts: nothing runs');
        assert.ok(!b.streams[0].closed, 'the server is still deciding: the stream stays open');
        b.streams[0].fire('attempt', { type: 'attempt_started', attempt_n: 2 });
        await b.settle(); await b.settle();
        assert.strictEqual(b.document.querySelector('.c4-status').textContent, 'Running');
        assert.ok(!b.document.querySelector('form[action$="/cancel"]').hidden, 'Stop is back');
    });

    done();
})().catch((e) => { console.error(e); process.exit(1); });
