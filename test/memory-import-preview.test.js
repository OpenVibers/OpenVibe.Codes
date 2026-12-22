'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const express = require('express');
const { createMemoryRoutes } = require('../server/http/memory');
const { createMemory } = require('../server/domain/memory');
const { check, done } = require('./helpers/boot');
const ID = 'mimp_' + 'A'.repeat(26);
const OTHER_ID = 'mimp_' + 'B'.repeat(26);
const NOTE = 'Prefer short synthetic answers.';
const API = '/api/v1/memory/import/';

(async () => {
    let nextDraft, nextResult, called;
    const ai = http.createServer(async (req, res) => {
        const body = [];
        for await (const chunk of req) body.push(chunk);
        const reply = (status, out) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(out)); };
        if (req.method === 'POST' && req.url === API + 'preview') return reply(200, { import: nextDraft });
        if (req.method === 'POST' && req.url === API + ID + '/commit') {
            called = { action: 'keep', body: JSON.parse(Buffer.concat(body).toString('utf8')) };
            return reply(...nextResult);
        }
        if (req.method === 'DELETE' && req.url === API + ID) {
            called = { action: 'discard' };
            return reply(...nextResult);
        }
        return reply(404, { code: 'memory.not_found' });
    });
    ai.listen(0, '127.0.0.1');
    await once(ai, 'listening');
    let codes;
    try {
        // The real preview/Keep/Discard routes, body renderer and AI HTTP client. Only the surrounding
        // site shell, signed-in fixture and AI upstream are simulated; no Codes database is needed.
        const cookie = 'fixture_session=import-preview';
        const ctx = {
            sso: { asViewer: (_req, _res, read) => read('fixture-session') },
            memory: createMemory({ config: { ai: { internalUrl: 'http://127.0.0.1:' + ai.address().port } }, log: { warn() {} } }),
        };
        const app = express();
        app.use(createMemoryRoutes(ctx, {
            page: (_req, res, _title, body) => res.type('html').send(body),
            wrap: (body) => body, header: (title, subtitle) => '<h1>' + title + '</h1><p>' + subtitle + '</p>',
            pill: (text) => text, flash: () => '',
            form: express.urlencoded({ extended: false }),
            viewer: (req) => req.get('cookie') === cookie ? 'usr_' + 'C'.repeat(26) : null,
            sameOrigin: (req) => !req.get('origin') || req.get('origin') === 'http://' + req.get('host'),
        }));
        codes = app.listen(0, '127.0.0.1');
        await once(codes, 'listening');
        const base = 'http://127.0.0.1:' + codes.address().port;
        const request = (path, options = {}) => fetch(base + path, { ...options, headers: { cookie }, redirect: 'manual' });
        const draft = (id = ID, expires_at = new Date(Date.now() + 600_000).toISOString()) => ({
            id, expires_at, provider: 'grok', summary: { conversations: 1, note: '' },
            items: [{ key: 'k1', text: NOTE, source: 'grok', kind: 'preference' },
                { key: 'k2', text: 'Leave this synthetic note behind.', source: 'grok', kind: 'fact' }],
        });
        async function postPreview(value) {
            nextDraft = value;
            const body = new FormData();
            body.set('provider', 'grok');
            body.set('text', '- I prefer synthetic examples.');
            const response = await request('/memory/import/preview', { method: 'POST', body });
            assert.equal(response.status, 303);
            await response.text();
            return response.headers.get('location') || '';
        }
        async function show(path) {
            const r = await request(path);
            assert.equal(r.status, 200);
            assert.match(r.headers.get('cache-control') || '', /\bno-store\b/);
            assert.match(await r.text(), /Prefer short synthetic answers\.[\s\S]*<button[^>]*>Keep selected/);
        }
        async function gone(path) {
            const r = await request(path);
            assert.equal(r.status, 303, 'the old link no longer renders a preview');
            assert.match(r.headers.get('location') || '', /^\/memory\?tab=import/);
            assert.ok(!(await r.text()).includes(NOTE));
        }
        const postAction = (action) => request('/memory/import/' + ID + '/commit', {
            method: 'POST', body: new URLSearchParams(action === 'discard' ? { action: 'discard', tab: 'import' } : { keep: 'k1', tab: 'import' }),
        });
        const success = (action) => action === 'keep' ? [200, { kept: 1, created: 1, left_out: 1 }] : [200, { discarded: 2 }];
        await check('preview is reloadable through the AI expiry instant but never after it', async () => {
            const realNow = Date.now;
            let now = realNow();
            const expires = now + 5000;
            Date.now = () => now;
            try {
                const path = await postPreview(draft(ID, new Date(expires).toISOString()));
                assert.match(path, /^\/memory\/import\/preview\//);
                await show(path);
                now = expires - 1; await show(path);
                now = expires; await show(path);
                now = expires + 1; await gone(path);
            } finally { Date.now = realNow; }
        });
        await check('already-expired or unknown expiry never creates a preview link', async () => {
            const missing = draft();
            delete missing.expires_at;
            for (const bad of [missing, draft(null), draft(ID, null), draft(ID, 'not a date'), draft(ID, new Date(Date.now() - 5000).toISOString())]) {
                assert.match(await postPreview(bad), /^\/memory\?tab=import/);
            }
        });
        await check('the documented no-draft response still renders No notes found', async () => {
            const path = await postPreview({ id: null, expires_at: null, provider: 'grok', summary: { note: '' }, items: [] });
            assert.match(path, /^\/memory\/import\/preview\//);
            const r = await request(path);
            assert.equal(r.status, 200);
            const page = await r.text();
            assert.match(page, /No notes found/);
            assert.doesNotMatch(page, /<button[^>]*>Keep selected/);
        });
        for (const action of ['keep', 'discard']) {
            for (const [label, result, retry] of [
                ['success', success(action)], ['explicit expiry', [410, { code: 'import.expired' }]],
                ['explicit absence', [404, { code: 'import.not_found' }]], ['temporary outage', [503, { code: 'memory.unavailable' }], true],
                ['non-authoritative 404', [404, { code: 'memory.unavailable' }], true],
            ]) {
                await check(action + ': ' + label, async () => {
                    const unrelated = await postPreview(draft(OTHER_ID));
                    const first = await postPreview(draft());
                    const second = await postPreview(draft());
                    assert.notEqual(first, second);
                    await show(first); await show(second);
                    nextResult = result;
                    const answer = await postAction(action);
                    assert.equal(answer.status, 303);
                    await answer.text();
                    assert.deepEqual(called, action === 'keep' ? { action, body: { keep: ['k1'] } } : { action });
                    if (retry) {
                        await show(first); await show(second);
                        nextResult = success(action);
                        const retried = await postAction(action);
                        assert.equal(retried.status, 303);
                        await retried.text();
                    }
                    await gone(first); await gone(second); await show(unrelated);
                });
            }
        }
    } finally {
        if (codes) await new Promise((resolve) => codes.close(resolve));
        await new Promise((resolve) => ai.close(resolve));
    }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
