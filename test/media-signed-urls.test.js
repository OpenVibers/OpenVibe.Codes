'use strict';
/**
 * A task's pictures are private Media objects, signed when the session is read. Media allows Codes 120 reads a minute
 * for every reader at once, so Codes keeps a signed URL per person and object while half its life is left, shares a
 * lookup two readers make at once, and treats a 429, or one picture Media is not ready with, as busy (the picture
 * stays, marked to ask again), not as missing.
 * The fake Media here behaves like Media: every URL is signed with its own expiry, and it can answer 429 with
 * Retry-After.
 */
const assert = require('assert');
const http = require('http');
const { check, done } = require('./helpers/boot');
const { createMedia } = require('../server/media');

(async () => {
    const downloads = [];
    let busy = 0;          // answer this many downloads with 429
    let missing = new Set();
    let broken = [];       // the next downloads answer this way: 'cut' (the answer stops halfway), 'stall' (headers, then
                           // nothing), 'page' (200 with an HTML page)
    const tokenAsks = [];
    let tokenAnswer = 'ok';  // Network's token endpoint: 'ok', '503', 'drop' or 'bad' (a refused client)
    let reject401 = 0;       // answer this many downloads with 401 (Codes' token no longer taken)
    const modes = new Map(); // object id → how Media answers its download: 'not-ready' (409), 'refused' (403), 'huge'
                             // (a 200 larger than a signed URL) or 'body:<text>' (a 200 with that body)
    const server = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        if (req.method === 'POST' && u.pathname === '/oauth/token') {
            tokenAsks.push(tokenAnswer);
            if (tokenAnswer === 'drop') return req.socket.destroy();
            if (tokenAnswer === '503') { res.writeHead(503, { 'content-type': 'application/json' }); return res.end('{"error":"temporarily_unavailable"}'); }
            if (tokenAnswer === 'bad') { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"error":"invalid_client"}'); }
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ access_token: `tok${tokenAsks.length}`, token_type: 'Bearer', expires_in: 300 }));
        }
        const m = /^\/api\/v2\/codes\/objects\/([^/]+)\/download$/.exec(u.pathname);
        if (req.method !== 'GET' || !m) { res.writeHead(404); return res.end(); }
        downloads.push({ id: m[1], ttl: u.searchParams.get('ttl'), subject: req.headers['x-ov-subject'] });
        const mode = modes.get(m[1]);
        if (mode === 'not-ready') { res.writeHead(409, { 'content-type': 'application/problem+json', 'retry-after': '4' }); return res.end('{"code":"media.object.not_ready","status":409}'); }
        if (mode === 'refused') { res.writeHead(403, { 'content-type': 'application/problem+json' }); return res.end('{"code":"forbidden","status":403}'); }
        if (mode === 'huge') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ url: `https://openvibe.media/o/${m[1]}?sig=s`, pad: 'x'.repeat(200 * 1024) })); }
        if (typeof mode === 'string' && mode.startsWith('body:')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(mode.slice(5)); }
        const how = broken.shift();
        if (how === 'cut') { res.writeHead(200, { 'content-type': 'application/json', 'content-length': '400' }); res.write('{"url":"https://openvibe.me'); return setImmediate(() => req.socket.destroy()); }
        if (how === 'stall') { res.writeHead(200, { 'content-type': 'application/json', 'content-length': '400' }); return res.write('{'); }
        if (how === 'page') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<html><body>Please sign in</body></html>'); }
        setTimeout(() => {
            if (reject401 > 0) {
                reject401--;
                res.writeHead(401, { 'content-type': 'application/problem+json' });
                return res.end(JSON.stringify({ code: 'token.invalid', status: 401 }));
            }
            if (busy > 0) {
                busy--;
                res.writeHead(429, { 'content-type': 'application/problem+json', 'retry-after': '7' });
                return res.end(JSON.stringify({ code: 'rate_limited', status: 429, retry_after_seconds: 7 }));
            }
            if (missing.has(m[1])) { res.writeHead(404, { 'content-type': 'application/json' }); return res.end('{"error":"No such object"}'); }
            const ttl = Math.min(3600, Math.max(30, Number(u.searchParams.get('ttl')) || 300));
            const exp = Math.floor(clock / 1000) + ttl;
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ url: `https://openvibe.media/o/${m[1]}?exp=${exp}&sig=s${downloads.length}`, expires_at: new Date(exp * 1000).toISOString(), public: false }));
        }, 30);
    });
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    let clock = Date.UTC(2026, 11, 22, 9, 0, 0);
    const config = { media: { url: `http://127.0.0.1:${server.address().port}`, app: 'codes', ttl: 600 } };
    const tokens = { authHeaders: async () => ({ authorization: 'Bearer svc' }) };
    const fresh = () => createMedia({ config, tokens, now: () => clock });
    const reset = () => { downloads.length = 0; busy = 0; missing = new Set(); tokenAsks.length = 0; tokenAnswer = 'ok'; reject401 = 0; broken = []; modes.clear(); };
    // The real token client (openvibe-sdk/auth), asking the fake Network on the same server for Codes' Media token.
    const withNetwork = () => createMedia({
        config: { ...config, oauth: { clientId: 'codes', clientSecret: 'test-secret' }, networkInternalUrl: config.media.url },
        now: () => clock,
    });

    await check('two readers asking at once share one lookup, with the configured life', async () => {
        reset();
        const media = fresh();
        const [a, b] = await Promise.all([media.signed('obj_a', 'sub_ada'), media.signed('obj_a', 'sub_ada')]);
        assert.strictEqual(downloads.length, 1, 'one call to Media');
        assert.strictEqual(downloads[0].ttl, '600', 'asked for the configured life, never longer');
        assert.strictEqual(a.url, b.url, 'both readers get the same URL');
    });

    await check('a signed URL is kept while half its life is left, then asked for again', async () => {
        reset();
        const media = fresh();
        const first = await media.signed('obj_a', 'sub_ada');
        clock += 299 * 1000;
        assert.strictEqual((await media.signed('obj_a', 'sub_ada')).url, first.url, 'kept within half its life');
        assert.strictEqual(downloads.length, 1, 'no second call');
        clock += 2 * 1000;
        const next = await media.signed('obj_a', 'sub_ada');
        assert.strictEqual(downloads.length, 2, 'past half its life, Media is asked again');
        assert.notStrictEqual(next.url, first.url, 'and the reader gets the new URL');
    });

    await check('a kept URL is only for the same person and object', async () => {
        reset();
        const media = fresh();
        await media.signed('obj_a', 'sub_ada');
        await media.signed('obj_a', 'sub_bo');
        await media.signed('obj_b', 'sub_ada');
        assert.deepStrictEqual(downloads.map((d) => [d.id, d.subject]), [['obj_a', 'sub_ada'], ['obj_a', 'sub_bo'], ['obj_b', 'sub_ada']]);
    });

    await check('Media busy keeps the picture marked to ask again, and stops the rest of the wave', async () => {
        reset();
        const media = fresh();
        busy = 1;
        const list = [{ media: 'obj_a', name: 'a.png', kind: 'image' }, { media: 'obj_b', name: 'b.png', kind: 'image' }];
        const out = await media.signAttachments(list, 'sub_ada');
        assert.strictEqual(downloads.length, 1, 'one refusal, no more lookups while Media is busy');
        assert.strictEqual(out.length, 2, 'no picture is dropped as missing');
        for (const a of out) {
            assert.strictEqual(a.busy, true, 'marked busy');
            assert.strictEqual(a.url, '', 'with no URL yet');
            assert.ok(a.retry_after >= 1 && a.retry_after <= 7, 'and Media\'s own wait');
            assert.ok(a.media, 'the object id stays');
        }
        clock += 7 * 1000;
        const again = await media.signAttachments(list, 'sub_ada');
        assert.ok(again.every((a) => a.url.startsWith('https://openvibe.media/o/') && !a.busy), 'after the wait both are signed');
        assert.strictEqual(downloads.length, 3);
    });

    await check('a missing object is still left out, not marked busy', async () => {
        reset();
        const media = fresh();
        missing.add('obj_gone');
        const out = await media.signAttachments([{ media: 'obj_gone', name: 'g.png' }, { media: 'obj_a', name: 'a.png' }], 'sub_ada');
        assert.deepStrictEqual(out.map((a) => a.media), ['obj_a'], 'the gone picture is dropped, the other signed');
        assert.ok(!out[0].busy);
        await media.signed('obj_b', 'sub_ada');
        assert.strictEqual(downloads.length, 3, 'a 404 does not hold back the next lookup');
    });

    await check('an answer cut off halfway is Media busy, not a missing picture', async () => {
        reset();
        const media = fresh();
        broken = ['cut'];
        const [a] = await media.signAttachments([{ media: 'obj_a', name: 'a.png' }], 'sub_ada');
        assert.ok(a, 'the picture stays on its line');
        assert.strictEqual(a.busy, true, 'marked busy');
        assert.strictEqual(a.url, '');
        clock += a.retry_after * 1000;
        assert.ok((await media.signed('obj_a', 'sub_ada')).url.startsWith('https://openvibe.media/o/'), 'signed once Media answers');
    });

    await check('a success that is not JSON says nothing about the object: busy, not missing', async () => {
        reset();
        const media = fresh();
        broken = ['page'];
        const [a] = await media.signAttachments([{ media: 'obj_a', name: 'a.png' }], 'sub_ada');
        assert.ok(a && a.busy === true && a.url === '', 'the picture stays, marked busy');
    });

    await check('headers then nothing: the time limit covers the body, and the readers sharing the lookup are freed', async () => {
        reset();
        const media = createMedia({ config, tokens, now: () => clock, timeoutMs: 150 });
        broken = ['stall'];
        const ended = Symbol('still waiting');
        let hold;
        const guard = new Promise((ok) => { hold = setTimeout(() => ok(ended), 5000); });
        const both = Promise.all([
            media.signAttachments([{ media: 'obj_a', name: 'a.png' }], 'sub_ada'),
            media.signAttachments([{ media: 'obj_a', name: 'a.png' }], 'sub_ada'),
        ]);
        const got = await Promise.race([both, guard]);
        clearTimeout(hold);
        assert.notStrictEqual(got, ended, 'the reads end at the time limit, not when the connection gives up');
        assert.strictEqual(downloads.length, 1, 'the two readers shared one lookup');
        for (const [a] of got) assert.ok(a && a.busy === true && a.url === '', 'each reader keeps the picture, marked busy');
        clock += got[0][0].retry_after * 1000;
        assert.ok((await media.signed('obj_a', 'sub_ada')).url.startsWith('https://openvibe.media/o/'), 'the next lookup is not stuck behind the stalled one');
    });


    for (const [how, what] of [['503', 'answers 503'], ['drop', 'drops the connection']]) {
        await check(`Network ${what} for Codes' Media token: the pictures are busy, not missing, and Network is not asked again meanwhile`, async () => {
            reset();
            const media = withNetwork();
            tokenAnswer = how;
            const list = [{ media: 'obj_a', name: 'a.png', kind: 'image' }, { media: 'obj_b', name: 'b.png', kind: 'image' }];
            const out = await media.signAttachments(list, 'sub_ada');
            assert.strictEqual(out.length, 2, 'no picture is dropped as missing');
            for (const a of out) {
                assert.strictEqual(a.busy, true, 'marked busy');
                assert.strictEqual(a.url, '');
                assert.ok(a.retry_after >= 1 && a.retry_after <= 60);
            }
            assert.strictEqual(tokenAsks.length, 1, 'one ask of Network for the whole wave');
            assert.strictEqual(downloads.length, 0);
            tokenAnswer = 'ok';
            clock += 5 * 1000;
            const again = await media.signAttachments(list, 'sub_ada');
            assert.ok(again.every((a) => a.url.startsWith('https://openvibe.media/o/') && !a.busy), 'once Network answers, both are signed');
        });
    }

    await check('Network refusing Codes\' client (invalid_client) is not busy: nothing to wait for', async () => {
        reset();
        const media = withNetwork();
        tokenAnswer = 'bad';
        const out = await media.signAttachments([{ media: 'obj_a', name: 'a.png' }], 'sub_ada');
        assert.deepStrictEqual(out, [], 'left out, as before');
    });

    await check('Media no longer taking Codes\' token (401): a new token is fetched and the picture is signed, not dropped', async () => {
        reset();
        const media = withNetwork();
        reject401 = 1;
        const out = await media.signAttachments([{ media: 'obj_a', name: 'a.png' }], 'sub_ada');
        assert.strictEqual(out.length, 1, 'the picture stays');
        assert.ok(out[0].url.startsWith('https://openvibe.media/o/obj_a'), 'signed with the new token');
        assert.strictEqual(downloads.length, 2, 'asked once more, once');
        assert.strictEqual(tokenAsks.length, 2, 'with a new token');
        reject401 = 2;
        const twice = await media.signAttachments([{ media: 'obj_b', name: 'b.png' }], 'sub_ada');
        assert.deepStrictEqual(twice, [], 'a 401 again with the new token is a refusal: left out');
        assert.strictEqual(downloads.length, 4, 'and never more than one ask again');
    });

    await check('a picture Media is not ready with (409) stays, waits alone, and holds back no other picture', async () => {
        reset();
        const media = fresh();
        modes.set('obj_wait', 'not-ready');
        const list = [{ media: 'obj_wait', name: 'w.png', kind: 'image' }, { media: 'obj_a', name: 'a.png', kind: 'image' }];
        const out = await media.signAttachments(list, 'sub_ada');
        assert.strictEqual(out.length, 2, 'not ready is not missing');
        assert.deepStrictEqual([out[0].media, out[0].busy, out[0].url, out[0].retry_after], ['obj_wait', true, '', 4], 'kept, with Media\'s own wait');
        assert.ok(out[1].url.startsWith('https://openvibe.media/o/obj_a') && !out[1].busy, 'the other picture is signed in the same wave');
        await assert.rejects(media.signed('obj_wait', 'sub_ada'), (e) => e.busy === true);
        assert.strictEqual(downloads.length, 2, 'that object is not asked again before its wait');
        await media.signed('obj_b', 'sub_ada');
        assert.strictEqual(downloads.length, 3, 'and every other object still is');
        clock += 4 * 1000;
        modes.delete('obj_wait');
        assert.ok((await media.signed('obj_wait', 'sub_ada')).url.includes('obj_wait'), 'after its wait it is signed');
    });

    await check('a 200 that is no usable signed URL keeps the picture, marked busy, and is never handed out', async () => {
        const answers = ['{}', '[]', '{"url":42}', '{"url":""}', '{"url":"javascript:alert(1)"}', '{"url":"data:image/png;base64,AA"}',
            '{"url":"https://u:p@openvibe.media/o/x"}', '{"url":"not a url"}',
            JSON.stringify({ url: 'https://openvibe.media/o/x?sig=s', expires_at: 'soon' }),
            JSON.stringify({ url: 'https://openvibe.media/o/x?sig=s', expires_at: new Date(clock - 1000).toISOString() })];
        for (const body of answers) {
            reset();
            modes.set('obj_bad', `body:${body}`);
            const out = await fresh().signAttachments([{ media: 'obj_bad', name: 'b.png', kind: 'image' }], 'sub_ada');
            assert.strictEqual(out.length, 1, `kept on ${body}`);
            assert.deepStrictEqual([out[0].busy, out[0].url], [true, ''], `marked busy with no URL on ${body}`);
        }
        reset();
        modes.set('obj_bad', 'body:{}');
        const media = fresh();
        await media.signAttachments([{ media: 'obj_bad', name: 'b.png' }], 'sub_ada');
        assert.ok((await media.signed('obj_a', 'sub_ada')).url.includes('obj_a'), 'one odd answer holds back no other picture');
        await assert.rejects(media.bytes('obj_bad', 'sub_ada'), (e) => e.busy === true && e.status !== 404, 'the Workbench\'s path says try again, not gone');
    });

    await check('an answer larger than a signed URL is not read whole: busy, not missing', async () => {
        reset();
        modes.set('obj_big', 'huge');
        const out = await fresh().signAttachments([{ media: 'obj_big', name: 'b.png' }], 'sub_ada');
        assert.deepStrictEqual([out.length, out[0].busy, out[0].url], [1, true, '']);
    });

    await check('Media refusing one picture (403) leaves it out and holds back nothing', async () => {
        reset();
        const media = fresh();
        modes.set('obj_no', 'refused');
        const out = await media.signAttachments([{ media: 'obj_no', name: 'n.png' }, { media: 'obj_a', name: 'a.png' }], 'sub_ada');
        assert.deepStrictEqual(out.map((a) => a.media), ['obj_a'], 'nothing to wait for');
        assert.ok(!out[0].busy);
    });

    await check('a busy mark a stored line carried is never passed on', async () => {
        reset();
        const out = await fresh().signAttachments([{ media: 'obj_a', name: 'a.png', size: 9, busy: true, retry_after: 999 }], 'sub_ada');
        assert.ok(out[0].url.startsWith('https://openvibe.media/o/obj_a'));
        assert.ok(!('busy' in out[0]) && !('retry_after' in out[0]), 'only this answer marks a picture busy');
        assert.strictEqual(out[0].size, 9, 'the rest of the attachment stays');
    });

    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    done();
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
