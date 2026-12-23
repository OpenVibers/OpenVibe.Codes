'use strict';
/**
 * public/js/run.js on a stand-in task page, in a vm: a stand-in section, session view, EventSource, fetch and clock
 * (no Chrome). Timers never fire on their own; tick() runs the next one and waits for what it started, real HTTP
 * included.
 *
 *   loadRunPage({ task, lines, live, answers, serve })
 *     lines    the page's own data-session-log (a finished task), or live: true for a running task (data-events)
 *     answers  session.json answers, in order; past them a 503
 *     serve    (url) → a fetch Response, or undefined for `answers`: a session.json read through the real server
 *   → { timers, fetched, mounts, sources, section, settle, flush, tick }
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'run.js'), 'utf8');

function loadRunPage({ task, lines = [], live = false, answers = [], serve = null } = {}) {
    const timers = [];
    const fetched = [];
    const pending = [];
    const mounts = [];
    const sources = [];
    const attrs = { 'data-run-id': task, 'data-title': 'Task', 'data-state': 'succeeded', 'data-owner': '1' };
    if (live) attrs['data-events'] = `/run/tasks/${task}/events`;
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
            const served = serve ? serve(url) : undefined;
            if (served) { pending.push(served.catch(() => null)); return served; }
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
    // Until nothing new is in flight: every served read has answered, and what it started has run.
    const flush = async () => {
        for (;;) {
            const n = pending.length;
            await Promise.all(pending);
            for (let i = 0; i < 10; i++) await settle();
            if (pending.length === n) return;
        }
    };
    const tick = async () => { const t = timers.shift(); assert.ok(t, 'a wait was set'); t.fn(); await flush(); return t; };
    return { timers, fetched, mounts, sources, section, settle, flush, tick };
}

module.exports = { loadRunPage };
