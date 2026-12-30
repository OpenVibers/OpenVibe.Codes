'use strict';
require('./helpers/hermetic-server');
// Real Codes routes and domain client, inert in-process AI fixture. Nothing can reach an outside source.
const assert = require('node:assert/strict');
const express = require('express');
const { once } = require('node:events');
const path = require('node:path');
const fs = require('node:fs');
const { createMemoryRoutes } = require('../server/http/memory');
const { createMemory } = require('../server/domain/memory');
const { formBody } = require('../server/http/upload');
const { load } = require('../server/config');

const OWNER = 'usr_' + 'C'.repeat(26);
const OTHER = 'usr_' + 'D'.repeat(26);
const HASH = 'a'.repeat(64);
const NEXT = 'b'.repeat(64);
const note = [{ index: 0, text: 'Fixture A <only text>', kind: 'fact', change: 'new' },
    { index: 1, text: 'Fixture B ' + 'longword'.repeat(40), kind: 'preference', change: 'same' }];
const discovery = (provider = 'mem0', hash = HASH, items = note) => ({ read_only: true, sources: [{ source: provider, status: 'read',
    found: items.length, new: 1, same: 1, skipped: 0, truncated: false, discovery_hash: hash, items }] });
const basePath = '/memory/services/mem0';
const asParams = (values) => new URLSearchParams(values);

(async () => {
    let current = discovery(), nextSync = null, hold = null, deferredDiscovery = null, deferredConnection = null;
    let clock = Date.now();
    let refresh = null;
    const calls = [];
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const upstream = async (url, init) => {
        const u = new URL(url);
        assert.equal(u.origin, 'https://fixture.invalid', 'inert configured source only');
        const data = init.body ? JSON.parse(init.body) : null;
        calls.push({ path: u.pathname + u.search, method: init.method, token: init.headers.Authorization, body: data, redirect: init.redirect });
        if (init.headers.Authorization === 'Bearer fixture-stale') return json({ code: 'auth.expired' }, 401);
        if (u.pathname === '/api/v1/memory/items') return json({ items: [] });
        if (u.pathname === '/api/v1/memory/services') return json({ providers: [
            { provider: 'mem0', name: 'mem0', connected: true, status: 'ok' },
            { provider: 'letta', name: 'Letta', connected: true, status: 'ok' },
            { provider: 'zep', name: 'Zep', connected: true, status: 'ok' },
        ] });
        if (u.pathname === '/api/v1/memory/discover') {
            const selected = u.searchParams.get('sources');
            if (deferredDiscovery) { const waiting = deferredDiscovery; deferredDiscovery = null; waiting.arrived(); await waiting.until; }
            return json(selected === 'mem0' ? current : discovery(selected));
        }
        if (u.pathname === '/api/v1/memory/services/mem0/sync') {
            if (hold) { hold.arrived(); await hold.until; }
            if (nextSync) return json(nextSync.body, nextSync.status);
            if (data.discovery_hash !== current.sources[0]?.discovery_hash) return json({ code: 'memory.discovery_changed' }, 409);
            return json({ provider: 'mem0', found: 2, reviewed: true, kept: data.keep.length, imported: 0, deduped: data.keep.length, skipped: 0 });
        }
        if (u.pathname === '/api/v1/memory/services/mem0') {
            if (deferredConnection) { const waiting = deferredConnection; deferredConnection = null; waiting.arrived(); await waiting.until; }
            return json(init.method === 'DELETE' ? { removed: 1 } : { service: { name: 'mem0', status: 'ok' } });
        }
        throw Error('Unexpected fixture route');
    };
    const servers = [];
    const errors = [];
    function signal() {
        let release, arrived;
        const until = new Promise(r => { release = r; });
        const started = new Promise(r => { arrived = r; });
        return { until, release, started, arrived };
    }
    async function site(enabled) {
        const config = { ai: { internalUrl: 'https://fixture.invalid' }, memory: { reviewedServiceSync: enabled } };
        const app = express();
        app.get('/css/c4.css', (_req, res) => res.type('css').send(fs.readFileSync(path.join(__dirname, '../public/css/c4.css'), 'utf8')));
        app.use(createMemoryRoutes({
            // The SDK's shape: a 401 refreshes the session once, which may name another person, and calls again.
            config, sso: { asViewer: async (req, _res, read) => {
                try { return await read('fixture-' + (req.get('cookie') === 'fixture=owner' ? 'owner' : req.get('cookie'))); } catch (err) {
                    if (err.status !== 401 || !refresh) throw err;
                    const next = refresh; refresh = null;
                    await next(req);
                    return read('fixture-' + req.fixtureWho);
                }
            } },
            memory: createMemory({ config, fetchImpl: upstream, log: { warn() {} } }),
        }, {
            page: (req, res, _title, body) => res.type('html').send('<!doctype html><html data-theme-mode="' + (req.query.theme === 'dark' ? 'dark' : 'light') + '"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/css/c4.css"><style>*{box-sizing:border-box}body{margin:0;font:16px system-ui}</style><main class="c4"><div class="c4-main">' + body + '</div></main></html>'),
            wrap: (body) => body, header: (title, sub) => '<header class="c4-title"><div><h1>' + title + '</h1><p>' + sub + '</p></div></header>',
            pill: (text) => text, flash: () => '', signIn: () => '', form: formBody(),
            viewer: (req) => ({ owner: OWNER, other: OTHER, stale: OWNER, 'fixture=owner': OWNER })[req.fixtureWho || req.get('cookie')] || null,
            sameOrigin: (req) => !req.get('origin') || req.get('origin') === 'http://' + req.get('host'),
        }));
        app.use((err, _req, res, _next) => { errors.push(err); if (!res.headersSent) res.status(500).end(); });
        const server = app.listen(0, '127.0.0.1');
        servers.push(server);
        await once(server, 'listening');
        const base = 'http://127.0.0.1:' + server.address().port;
        return { base, request: (url, { who = 'owner', form, headers = {} } = {}) => fetch(base + url, {
            method: form ? 'POST' : 'GET', redirect: 'manual', headers: { cookie: who, ...headers },
            ...(form ? { body: asParams(form) } : {}),
        }) };
    }
    const syncs = () => calls.filter(c => c.path === '/api/v1/memory/services/mem0/sync');
    const discoveries = () => calls.filter(c => c.path.startsWith('/api/v1/memory/discover'));
    const flash = r => decodeURIComponent(r.headers.get('location') || '');
    const submit = (request, token, keep = ['0'], args = {}) => request(basePath + '/sync', {
        ...args, form: [['action', 'keep'], ['review', token], ...keep.map(v => ['keep', v])],
    });
    async function review(request) {
        const r = await request(basePath + '/discover', { form: { tab: 'services' } });
        assert.equal(r.status, 200);
        assert.match(r.headers.get('cache-control') || '', /private, no-store/);
        const html = await r.text();
        assert.match(html, /Fixture A &lt;only text&gt;/);
        assert.match(html, /Fixture B/);
        assert.match(html, /New note/);
        assert.match(html, /Already in your memory/);
        assert.deepEqual([...html.matchAll(/name="keep" value="(\d+)"/g)].map(m => m[1]), ['0', '1']);
        assert.doesNotMatch(html, /name="keep"[^>]*checked/);
        assert.doesNotMatch(html, new RegExp(HASH));
        return /name="review" value="([\w-]+)"/.exec(html)[1];
    }
    try {
        const off = await site(false);
        const on = await site(true);
        const request = on.request;
        // Fail-first at exact main: an unreviewed sync was still offered and accepted.
        const offPage = await off.request('/memory?tab=services');
        assert.equal(offPage.status, 200);
        assert.doesNotMatch(await offPage.text(), /Sync now/, 'legacy unreviewed sync must not be offered');
        assert.equal(load({}).memory.reviewedServiceSync, false);
        assert.equal(syncs().length, 0);
        assert.match(flash(await off.request(basePath + '/sync', { form: { action: 'keep' } })), /not available/);
        assert.match(flash(await off.request(basePath + '/discover', { form: {} })), /not available/);
        assert.equal(discoveries().length, 0);
        assert.match(await (await request('/memory?tab=services')).text(), /Review notes/);
        assert.equal(discoveries().length, 0, 'listing connected services is not a discovery');
        assert.match(flash(await request(basePath + '/sync', { form: {} })), /no longer here/);
        const anon = await request(basePath + '/discover', { who: 'anon', form: {} });
        assert.equal(anon.status, 303);
        assert.match(flash(anon), /^\/auth\/login/);
        assert.equal((await request(basePath + '/discover', { form: {}, headers: { origin: 'https://other.invalid' } })).status, 403);
        assert.equal(discoveries().length, 0);

        let token = await review(request);
        assert.equal(syncs().length, 0);
        assert.deepEqual(discoveries().at(-1), { path: '/api/v1/memory/discover?sources=mem0', method: 'GET',
            token: 'Bearer fixture-owner', body: null, redirect: 'error' });
        assert.match(flash(await submit(request, token, ['0'], { who: 'other' })), /no longer here/);
        assert.match(flash(await request('/memory/services/letta/sync', { form: { action: 'keep', review: token, keep: '0' } })), /no longer here/);
        assert.equal(syncs().length, 0);
        const r = await submit(request, token, ['1']);
        assert.match(flash(r), /Synced 0 notes/);
        assert.deepEqual(syncs().at(-1).body, { keep: [1], discovery_hash: HASH });
        assert.equal(syncs().at(-1).token, 'Bearer fixture-owner');
        assert.equal(syncs().at(-1).redirect, 'error');
        assert.match(flash(await submit(request, token)), /no longer here/);
        assert.equal(syncs().length, 1);

        for (const values of [['x'], ['0', '2'], ['-1'], ['01'], ['1.0']]) {
            token = await review(request);
            assert.match(flash(await submit(request, token, values)), /choice could not be read/);
            assert.match(flash(await submit(request, token)), /no longer here/);
        }
        token = await review(request);
        assert.match(flash(await submit(request, token, [])), /Nothing was ticked/);
        token = await review(request);
        assert.match(flash(await request(basePath + '/sync', { form: { review: token, action: 'discard', keep: '0' } })), /Nothing was kept/);
        assert.match(flash(await submit(request, token)), /no longer here/);
        assert.equal(syncs().length, 1);

        // A newer review, a local connection edit/disconnect, or an expired review invalidates the old decision.
        const old = await review(request);
        token = await review(request);
        assert.notEqual(old, token);
        assert.match(flash(await submit(request, old)), /no longer here/);
        await request(basePath, { form: { account: 'fixture' } });
        assert.match(flash(await submit(request, token)), /no longer here/);
        token = await review(request);
        const connection = signal(); deferredConnection = connection;
        const forgetting = request(basePath + '/disconnect', { form: {} });
        await connection.started;
        assert.match(flash(await submit(request, token)), /no longer here/);
        const beforeRead = discoveries().length;
        assert.match(flash(await request(basePath + '/discover', { form: {} })), /connection is changing/);
        assert.equal(discoveries().length, beforeRead);
        connection.release();
        await forgetting;
        token = await review(request);
        const realNow = Date.now;
        try {
            clock = realNow();
            Date.now = () => clock + 30 * 60 * 1000 + 1;
            assert.match(flash(await submit(request, token)), /no longer here/);
        } finally { Date.now = realNow; }
        assert.equal(syncs().length, 1);

        // A discovery whose answer arrived after a newer one must not produce another reviewed choice.
        const waiting = signal(); deferredDiscovery = waiting;
        const early = request(basePath + '/discover', { form: {} });
        await waiting.started;
        token = await review(request);
        waiting.release();
        assert.match(flash(await early), /expired or was replaced/);
        for (const bad of [discovery('letta'), { ...discovery(), read_only: false },
            { read_only: true, sources: [{ source: 'mem0', status: 'read', items: note, truncated: false }] },
            discovery('mem0', HASH, [note[0], note[0]]),
            { read_only: true, sources: [{ source: 'mem0', status: 'not_connected' }] }]) {
            current = bad;
            const reply = await request(basePath + '/discover', { form: {} });
            assert.equal(reply.status, 303);
            assert.doesNotMatch(flash(reply), /Fixture [AB]/);
            assert.match(flash(await submit(request, token)), /no longer here/);
        }
        current = discovery();
        assert.equal(syncs().length, 1);

        // The backend owns content identity and connection checks. Codes consumes the reviewed nonce and never retries.
        token = await review(request);
        current = discovery('mem0', NEXT);
        assert.match(flash(await submit(request, token)), /changed/);
        assert.match(flash(await submit(request, token)), /no longer here/);
        current = discovery();
        token = await review(request);
        nextSync = { status: 409, body: { code: 'memory.service_disconnected' } };
        assert.match(flash(await submit(request, token)), /changed/);
        assert.match(flash(await submit(request, token)), /no longer here/);
        token = await review(request);
        nextSync = { status: 200, body: { provider: 'mem0', imported: 2, deduped: 0 } }; // legacy response is never success
        assert.match(flash(await submit(request, token)), /could not be confirmed/);
        nextSync = null;
        assert.equal(syncs().length, 4);

        token = await review(request);
        const before = syncs().length;
        const held = signal(); hold = held;
        const first = submit(request, token, ['0','0','1']);
        await held.started;
        assert.match(flash(await submit(request, token)), /already sent/);
        assert.equal(syncs().length, before + 1);
        assert.deepEqual(syncs().at(-1).body, { keep: [0, 1], discovery_hash: HASH });
        hold = null; held.release();
        assert.match(flash(await first), /Synced 0 notes/);
        current = discovery('mem0', NEXT);
        token = await review(request);
        const fresh = await submit(request, token);
        assert.match(flash(fresh), /Synced 0 notes/);
        assert.deepEqual(syncs().at(-1).body, { keep: [0], discovery_hash: NEXT });

        // review-owner-and-generation-remain-current: the owner's access token expired, and the refreshed session names
        // another person, or a newer review/connection change retired this one while the refresh waited.
        const decisions = () => syncs().filter(c => c.token !== 'Bearer fixture-stale').length;
        const reads = () => discoveries().filter(c => c.token !== 'Bearer fixture-stale').length;
        token = await review(request);
        let made = decisions();
        refresh = (req) => { req.fixtureWho = 'other'; };
        assert.match(flash(await submit(request, token, ['0'], { who: 'stale' })), /someone else/);
        assert.equal(refresh, null, 'the refresh ran');
        assert.equal(decisions(), made, 'no decision is sent with the next person\'s token');
        assert.match(flash(await submit(request, token)), /no longer here/);
        assert.equal(decisions(), made);
        let read = reads();
        refresh = (req) => { req.fixtureWho = 'other'; };
        let drifted = await request(basePath + '/discover', { who: 'stale', form: {} });
        assert.equal(drifted.status, 303);
        assert.match(flash(drifted), /someone else/);
        assert.equal(reads(), read, 'no source is read with the next person\'s token');
        refresh = async (req) => { assert.match(flash(await request(basePath, { form: { account: 'fixture' } })), /connected/); req.fixtureWho = 'owner'; };
        drifted = await request(basePath + '/discover', { who: 'stale', form: {} });
        assert.equal(drifted.status, 303);
        assert.match(flash(drifted), /changed|replaced/);
        assert.equal(reads(), read, 'a discovery retired during the refresh is not read');
        token = await review(request);
        read = reads();
        refresh = async (req) => { await review(request); req.fixtureWho = 'owner'; };
        assert.match(flash(await submit(request, token, ['0'], { who: 'stale' })), /changed/);
        assert.equal(decisions(), made, 'a review replaced during the refresh sends nothing');
        token = await review(request);
        refresh = (req) => { req.fixtureWho = 'owner'; };
        assert.match(flash(await submit(request, token, ['0'], { who: 'stale' })), /Synced 0 notes/);
        assert.equal(decisions(), made + 1, 'the same owner after a refresh still syncs once');
        assert.equal(syncs().at(-1).token, 'Bearer fixture-owner');
        refresh = (req) => { req.fixtureWho = 'owner'; };
        const again = await request(basePath + '/discover', { who: 'stale', form: {} });
        assert.equal(again.status, 200);
        assert.match(await again.text(), /Fixture A/);
        assert.equal(refresh, null);
        assert.deepEqual(errors, []);
        console.log('reviewed service sync: opt-in, distinct owner/source, unchecked selection, malformed/stale/disconnected/legacy, cancel, overlapping requests and owner/review drift across a session refresh pass');

        // A mounted synthetic page uses the production stylesheet, keyboard and touch, without any external requests.
        // Playwright is optional here, as in memory-page-chrome.test.js: without it or Chrome this part says it is skipped.
        let playwright = null;
        try { playwright = require('playwright'); } catch {
            try { playwright = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core'); } catch { playwright = null; }
        }
        const chrome = process.env.CHROME_BIN || '/usr/bin/google-chrome';
        if (process.env.OV_SKIP_BROWSER === '1' || !playwright || !fs.existsSync(chrome)) {
            console.log('mounted review: skipped (no Playwright or Chrome; set CHROME_BIN and PLAYWRIGHT_MODULE)');
        } else {
            const { chromium } = playwright;
            const browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox'] });
            try {
                for (const width of [390, 1280]) for (const theme of ['light', 'dark']) {
                    const ctx = await browser.newContext({ viewport: { width, height: 900 }, hasTouch: width === 390 });
                    try {
                        await ctx.route('**/*', route => route.request().url().startsWith(on.base + '/') ? route.continue() : route.abort());
                        await ctx.addCookies([{ name: 'fixture', value: 'owner', url: on.base }]);
                        const page = await ctx.newPage();
                        await page.goto(on.base + '/memory?tab=services');
                        await page.locator('button', { hasText: 'Review notes' }).first().click();
                        await page.waitForSelector('.c4-service-review');
                        await page.locator('html').evaluate((el, t) => { el.dataset.themeMode = t; }, theme);
                        const boxes = page.locator('.c4-service-review label.c4-check');
                        assert.equal(await boxes.count(), 2);
                        assert.equal(await page.locator('input[name=keep]:checked').count(), 0);
                        assert.ok(await boxes.evaluateAll(els => els.every(el => el.getBoundingClientRect().height >= 44)));
                        assert.ok(await page.locator('.c4-service-review button').evaluateAll(els => els.every(el => el.getBoundingClientRect().height >= 44)));
                        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
                        const input = page.locator('input[name=keep]').first();
                        await input.focus();
                        await page.keyboard.press('Space');
                        assert.ok(await input.isChecked());
                        if (width === 390) { await boxes.nth(1).tap(); assert.ok(await page.locator('input[name=keep]').nth(1).isChecked()); }
                        await page.getByRole('button', { name: 'Cancel, keep nothing' }).click();
                        await page.waitForURL('**/memory?tab=services**');
                    } finally { await ctx.close(); }
                }
            } finally { await browser.close(); }
            console.log('mounted review: 390/1280 dark/light, keyboard/touch, 44px and no overflow');
        }
    } finally {
        for (const server of servers) { server.closeAllConnections(); await new Promise(r => server.close(r)); }
    }
})().catch(err => { console.error(err); process.exitCode = 1; });
