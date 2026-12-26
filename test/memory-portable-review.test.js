'use strict';
// The Memory page's portable import, reviewed before anything is written (plan item 240). The real routes, page and
// AI HTTP client run against a local stand-in for OpenVibe.AI that records every call; no Codes database is needed.
const assert = require('node:assert/strict');
const http = require('node:http');
const { once, EventEmitter } = require('node:events');
const express = require('express');
const { createMemoryRoutes } = require('../server/http/memory');
const { createMemory } = require('../server/domain/memory');
const { formBody } = require('../server/http/upload');
const { check, done } = require('./helpers/boot');

const OWNER = 'usr_' + 'C'.repeat(26);
const OTHER = 'usr_' + 'D'.repeat(26);
const HASH = 'a'.repeat(64);
const REVISION = 'b'.repeat(64);
const FILE = {
    format: 'openvibe.memory-export@1', version: 1, exported_at: '2026-12-01T00:00:00.000Z',
    items: [
        { text: 'Prefer short synthetic answers.', kind: 'preference', scope: 'user', source: 'claude-code' },
        { text: 'Deploys run on Fridays.', kind: 'fact', scope: 'project:demo', source: 'cursor', source_ref: { path: 'AGENTS.md', heading: 'Deploys' } },
        { text: 'Use tabs.', kind: 'project_rule', scope: 'user', source: 'claude-code' },
        { text: '' },
    ],
};
// A file of many items (the store takes up to 10 000), every one new, so every one starts ticked.
const MANY = 1200;
const BIG_FILE = { ...FILE, items: Array.from({ length: MANY }, (_, i) => ({ text: 'Note ' + i + '.', kind: 'fact', scope: 'user', source: 'claude-code' })) };
const BIG_PREVIEW = {
    format: 'openvibe.memory-export@1', version: 1, preview: true, file_hash: 'e'.repeat(64), store_revision: REVISION,
    counts: { new: MANY, same: 0, conflict: 0, skip: 0 },
    items: BIG_FILE.items.map((item, index) => ({ index, change: 'new', ...item, source_ref: null })),
};
const PREVIEW = {
    format: 'openvibe.memory-export@1', version: 1, preview: true, file_hash: HASH, store_revision: REVISION,
    counts: { new: 1, same: 1, conflict: 1, skip: 1 },
    items: [
        { index: 0, change: 'new', text: 'Prefer short synthetic answers.', kind: 'preference', scope: 'user', source: 'claude-code', source_ref: null },
        { index: 1, change: 'conflict', text: 'Deploys run on Fridays.', kind: 'fact', scope: 'project:demo', source: 'cursor',
            source_ref: { path: 'AGENTS.md', heading: 'Deploys' }, alternatives: [],
            existing: { id: 'mem_' + '1'.repeat(26), text: 'Deploys never run on Fridays.', kind: 'fact', status: 'active' },
            stored: [{ id: 'mem_' + '1'.repeat(26), text: 'Deploys never run on Fridays.', kind: 'fact', status: 'active' }] },
        { index: 2, change: 'same', text: 'Use tabs.', kind: 'project_rule', scope: 'user', source: 'claude-code', source_ref: null, existing: { id: 'mem_' + '2'.repeat(26) } },
        { index: 3, change: 'skip', reason: 'empty' },
    ],
};

(async () => {
    const calls = [];
    let nextImport = [200, { imported: 2, created: 1, deduped: 0, skipped: 1, left: 1, conflicts: 1 }];
    // A held answer: the import waits until the test releases it (a slow store), and says when it has arrived.
    let hold = null;
    const arrivals = new EventEmitter();
    const ai = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
        calls.push({ method: req.method, path: req.url, auth: req.headers.authorization, body });
        const reply = (status, out) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(out)); };
        if (req.method === 'POST' && req.url === '/api/v1/memory/import:preview') return reply(200, body.items.length === MANY ? BIG_PREVIEW : PREVIEW);
        if (req.method === 'POST' && req.url === '/api/v1/memory/import') {
            arrivals.emit('import');
            if (hold) await hold;
            if (nextImport[0] === 'html') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<html>a proxy page</html>'); }
            return reply(...nextImport);
        }
        return reply(404, { code: 'memory.not_found' });
    });
    ai.listen(0, '127.0.0.1');
    await once(ai, 'listening');
    const servers = [];
    const errors = [];
    try {
        async function site(portableReview) {
            const config = { ai: { internalUrl: 'http://127.0.0.1:' + ai.address().port }, memory: { portableReview } };
            const app = express();
            app.use(createMemoryRoutes({
                config,
                sso: { asViewer: (req, _res, read) => read('token-' + req.get('cookie')) },
                memory: createMemory({ config, log: { warn() {} } }),
            }, {
                page: (_req, res, _title, body) => res.type('html').send(body),
                wrap: (body) => body, header: (title, subtitle) => '<h1>' + title + '</h1><p>' + subtitle + '</p>',
                pill: (text) => text, flash: () => '', signIn: () => '',
                form: formBody(),  // the site's own form parser (server/http/c4.js)
                // 'owner-again' is the owner's second click: it says when it has reached the route.
                viewer: (req) => {
                    if (req.get('cookie') === 'owner-again') arrivals.emit('again');
                    return ({ owner: OWNER, 'owner-again': OWNER, other: OTHER })[req.get('cookie')] || null;
                },
                sameOrigin: (req) => !req.get('origin') || req.get('origin') === 'http://' + req.get('host'),
            }));
            app.use((err, _req, res, _next) => { errors.push(err); if (!res.headersSent) res.status(500).end(); });
            const server = app.listen(0, '127.0.0.1');
            servers.push(server);
            await once(server, 'listening');
            const base = 'http://127.0.0.1:' + server.address().port;
            return (path, { who = 'owner', form } = {}) => fetch(base + path, {
                method: form ? 'POST' : 'GET', redirect: 'manual', headers: { cookie: who },
                ...(form ? { body: new URLSearchParams(form) } : {}),
            });
        }
        const flash = (r) => decodeURIComponent(r.headers.get('location') || '');
        const imports = () => calls.filter((c) => c.path === '/api/v1/memory/import');
        const previews = () => calls.filter((c) => c.path === '/api/v1/memory/import:preview');
        const upload = (request, who) => request('/memory/import', { who, form: { tab: 'export', document: JSON.stringify(FILE) } });

        await check('with the switch off, the portable file is written at once as before', async () => {
            calls.length = 0;
            const request = await site(false);
            const r = await upload(request);
            assert.equal(r.status, 303);
            assert.equal(previews().length, 0);
            assert.equal(imports().length, 1);
            assert.deepEqual(imports()[0].body, FILE);
        });

        const request = await site(true);
        let reviewPath;
        await check('with the switch on, the file is previewed and nothing is written', async () => {
            calls.length = 0;
            const r = await upload(request);
            assert.equal(r.status, 303);
            reviewPath = r.headers.get('location') || '';
            assert.match(reviewPath, /^\/memory\/import\/portable\/[\w-]+$/);
            assert.equal(previews().length, 1);
            assert.deepEqual(previews()[0].body, FILE);
            assert.equal(previews()[0].auth, 'Bearer token-owner');
            assert.equal(imports().length, 0);
        });

        await check('the review has one tick per item and shows a conflict side by side', async () => {
            const r = await request(reviewPath);
            assert.equal(r.status, 200);
            assert.match(r.headers.get('cache-control') || '', /no-store/);
            const html = await r.text();
            assert.deepEqual([...html.matchAll(/name="keep" value="(\d+)"/g)].map((m) => m[1]).sort(), ['0', '1', '2']);
            assert.match(html, /value="0" checked/);
            assert.match(html, /value="2" checked/);
            assert.doesNotMatch(html, /value="1" checked/, 'a conflict starts unticked');
            assert.match(html, /class="c4-conflict-pair"><span class="c4-conflict-side"><small>In your memory<\/small><span>Deploys never run on Fridays\.<\/span><\/span><span class="c4-conflict-side"><small>In the file<\/small><span>Deploys run on Fridays\.<\/span>/);
            assert.match(html, /name="file_hash" value="a{64}"/);
            assert.doesNotMatch(html, new RegExp(REVISION), 'the store revision stays on the server');
            assert.match(html, /1 left out because they were empty or only a secret/);
            assert.match(html, /<button[^>]*>Keep selected/);
        });

        await check('another person never sees the review', async () => {
            const r = await request(reviewPath, { who: 'other' });
            assert.equal(r.status, 303);
            assert.match(flash(r), /no longer here/);
        });

        await check('a session that names no person is sent to sign in, and the store is never called', async () => {
            // A verified token without a subject is a session whose viewer() is empty but which still holds a token.
            calls.length = 0;
            errors.length = 0;
            let r = await upload(request, 'nosubject');
            assert.equal(r.status, 303);
            assert.match(r.headers.get('location') || '', /^\/auth\/login/);
            r = await request(reviewPath, { who: 'nosubject', form: { file_hash: HASH, keep: '0' } });
            assert.equal(r.status, 303);
            assert.match(r.headers.get('location') || '', /^\/auth\/login/);
            assert.equal(calls.length, 0, 'nothing reached the store');
            assert.deepEqual(errors.map((e) => e.code || e.message), [], 'the route stopped at the sign-in redirect');
            assert.equal((await request(reviewPath)).status, 200, 'the owner\'s review is still there');
        });

        await check('a different fingerprint is refused and writes nothing', async () => {
            calls.length = 0;
            const r = await request(reviewPath, { form: { file_hash: 'c'.repeat(64), keep: '0' } });
            assert.equal(r.status, 303);
            assert.match(flash(r), /not the file you reviewed/);
            assert.equal(imports().length, 0);
            assert.equal((await request(reviewPath)).status, 303, 'the review is gone');
        });

        await check('Keep selected sends the file, the ticked items and the fingerprint', async () => {
            reviewPath = (await upload(request)).headers.get('location');
            calls.length = 0;
            const form = new URLSearchParams([['file_hash', HASH], ['keep', '1'], ['keep', '0'], ['keep', '3'], ['keep', '99']]);
            const r = await request(reviewPath, { form });
            assert.equal(r.status, 303);
            assert.equal(imports().length, 1);
            assert.deepEqual(imports()[0].body, { ...FILE, keep: [0, 1], file_hash: HASH, store_revision: REVISION });
            assert.match(flash(r), /Kept 2 notes \(1 new, 0 already there, 1 left out\)\. 1 to settle under Disagree\./);
            assert.equal((await request(reviewPath)).status, 303, 'a kept review is gone');
        });

        await check('an outage keeps the review for a retry; a moved store ends it', async () => {
            reviewPath = (await upload(request)).headers.get('location');
            nextImport = [503, { code: 'memory.unavailable' }];
            let r = await request(reviewPath, { form: { file_hash: HASH, keep: '0' } });
            assert.match(flash(r), /not available right now/);
            assert.equal((await request(reviewPath)).status, 200);
            nextImport = [409, { code: 'memory.store_changed' }];
            r = await request(reviewPath, { form: { file_hash: HASH, keep: '0' } });
            assert.match(flash(r), /memory changed since the review/);
            assert.equal((await request(reviewPath)).status, 303);
        });

        await check('the same Keep selected sent again answers what the first kept, and the store is called once', async () => {
            nextImport = [200, { imported: 2, created: 1, deduped: 0, skipped: 1, left: 1, conflicts: 1 }];
            const kept = /Kept 2 notes \(1 new, 0 already there, 1 left out\)\. 1 to settle under Disagree\./;
            // A resubmit after the first answer was lost: the review is done, so the answer is what it kept.
            reviewPath = (await upload(request)).headers.get('location');
            calls.length = 0;
            assert.match(flash(await request(reviewPath, { form: { file_hash: HASH, keep: '0' } })), kept);
            const again = await request(reviewPath, { form: { file_hash: HASH, keep: '0' } });
            assert.equal(again.status, 303);
            assert.match(flash(again), kept, 'not "import the file again" for a file that was kept');
            assert.match(flash(await request(reviewPath, { form: { file_hash: HASH, action: 'discard' } })), kept);
            assert.match(flash(await request(reviewPath)), kept, 'the review page answers what was kept');
            assert.equal(imports().length, 1, 'one approval, one write');
            assert.match(flash(await request(reviewPath, { who: 'other', form: { file_hash: HASH, keep: '0' } })), /no longer here/, 'never to another person');
            // A double click: the second arrives while the store is still writing the first.
            reviewPath = (await upload(request)).headers.get('location');
            calls.length = 0;
            let release;
            hold = new Promise((resolve) => { release = resolve; });
            const arrived = once(arrivals, 'import');
            const first = request(reviewPath, { form: { file_hash: HASH, keep: '0' } });
            await arrived;
            const inRoute = once(arrivals, 'again');
            const second = request(reviewPath, { who: 'owner-again', form: { file_hash: HASH, keep: '0' } });
            await inRoute;
            await new Promise(setImmediate);  // the second click's route has run up to where it waits; then the store answers
            release();
            hold = null;
            const answers = await Promise.all([first, second]);
            assert.deepEqual(answers.map((r) => r.status), [303, 303]);
            for (const r of answers) assert.match(flash(r), kept);
            assert.equal(imports().length, 1, 'the second click did not reach the store');
        });

        await check('a 200 that is not the store\'s receipt is not "0 kept": the review stays for a retry', async () => {
            reviewPath = (await upload(request)).headers.get('location');
            calls.length = 0;
            nextImport = ['html'];
            let r = await request(reviewPath, { form: { file_hash: HASH, keep: '0' } });
            assert.match(flash(r), /not available right now/);
            assert.doesNotMatch(flash(r), /Kept/);
            assert.equal((await request(reviewPath)).status, 200, 'the review is still there');
            // The same answer to the one-shot import (the switch off) is not "Imported 0 notes" either.
            r = await upload(await site(false));
            assert.match(flash(r), /not available right now/);
            assert.doesNotMatch(flash(r), /Imported/);
            nextImport = [200, { imported: 2, created: 1, deduped: 0, skipped: 1, left: 1, conflicts: 1 }];
            r = await request(reviewPath, { form: { file_hash: HASH, keep: '0' } });
            assert.match(flash(r), /Kept 2 notes/, 'the retry keeps it');
        });

        await check('Keep selected keeps a large file whose items are all ticked', async () => {
            const r0 = await request('/memory/import', { form: { tab: 'export', document: JSON.stringify(BIG_FILE) } });
            reviewPath = r0.headers.get('location');
            const html = await (await request(reviewPath)).text();
            const ticked = [...html.matchAll(/name="keep" value="(\d+)" checked/g)].map((m) => m[1]);
            assert.equal(ticked.length, MANY);
            calls.length = 0;
            nextImport = [200, { imported: MANY, created: MANY, deduped: 0, skipped: 0, left: 0, conflicts: 0 }];
            const form = new URLSearchParams([['tab', 'export'], ['file_hash', BIG_PREVIEW.file_hash], ...ticked.map((i) => ['keep', i])]);
            const r = await request(reviewPath, { form });
            assert.equal(r.status, 303);
            assert.equal(imports().length, 1);
            assert.equal(imports()[0].body.keep.length, MANY);
            assert.match(flash(r), new RegExp('Kept ' + MANY + ' notes'));
        });

        await check('Discard all writes nothing', async () => {
            reviewPath = (await upload(request)).headers.get('location');
            calls.length = 0;
            const r = await request(reviewPath, { form: { file_hash: HASH, keep: '0', action: 'discard' } });
            assert.match(flash(r), /Nothing was kept/);
            assert.equal(imports().length, 0);
            assert.equal((await request(reviewPath)).status, 303);
        });
    } finally {
        for (const server of servers) await new Promise((resolve) => server.close(resolve));
        await new Promise((resolve) => ai.close(resolve));
    }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
