'use strict';
/**
 * A task's pictures are private Media objects, signed when the session is read. Media allows Codes 120 reads a minute
 * for every reader at once, so Codes keeps a signed URL per person and object while half its life is left, shares a
 * lookup two readers make at once, and treats a 429 as busy (the picture stays, marked to ask again), not as missing.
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
    const reset = () => { downloads.length = 0; busy = 0; missing = new Set(); tokenAsks.length = 0; tokenAnswer = 'ok'; reject401 = 0; broken = []; };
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

    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    done();
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
