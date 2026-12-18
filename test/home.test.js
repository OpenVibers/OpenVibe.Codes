'use strict';
/**
 * The home page's own sections (server/http/home.js): OpenVibe Git from its public API (left out when it never
 * answered), the quick start with the release-tag install line and the public router, and a FAQ that its FAQPage JSON-LD
 * repeats word for word. The git reader keeps only public repositories with a plain owner/name.
 */
const assert = require('assert');
const http = require('http');
const home = require('../server/http/home');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    await check('the git reader: public repositories, newest first as OpenVibe Git answers', async () => {
        const srv = http.createServer((req, res) => {
            assert.match(req.url, /^\/api\/v1\/repos\?limit=8&sort=pushed$/);
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ repositories: [
                { full_name: 'OpenVibers/OpenVibe.Codes', visibility: 'public', pushed_at: '2026-10-22T10:00:00Z', language: 'JavaScript' },
                { full_name: 'OpenVibers/secret', visibility: 'private' },
                { full_name: 'bad name/<x>', visibility: 'public' },
            ] }));
        });
        await new Promise((r) => srv.listen(0, '127.0.0.1', r));
        try {
            const reader = home.createGitReader({ internalUrl: `http://127.0.0.1:${srv.address().port}`, publicUrl: 'https://git.openvibe.codes' });
            const v = await reader.refresh();
            assert.strictEqual(v.total, null);
            assert.deepStrictEqual(v.repos.map((r) => r.url), ['https://git.openvibe.codes/OpenVibers/OpenVibe.Codes']);
        } finally { srv.close(); }
        const down = home.createGitReader({ internalUrl: 'http://127.0.0.1:9', timeoutMs: 500 });
        assert.strictEqual(await down.refresh(), null, 'a Git that does not answer gives no list');
        assert.strictEqual(home.ago('2026-10-22T10:00:00Z', Date.parse('2026-10-22T12:00:00Z')), '2 h ago');
    });

    const t = await boot();
    try {
        await check('a visitor gets the front door: the product shown, the composer, never empty panels', async () => {
            const r = await t.get('/');
            assert.strictEqual(r.status, 200);
            assert.match(r.text, /Run coding agents such as Claude Code and Codex/);
            assert.match(r.text, /in one conversation, using your existing account or API key/);
            assert.match(r.text, /What should an agent do\?/);
            assert.ok(r.text.includes('class="c4-demo"') && r.text.includes('Codex took over'), 'a hand-over shown');
            assert.ok(r.text.includes('id="how"') && r.text.includes('id="yours"') && r.text.includes('id="conductor"'), 'how it works, yours, the conductor');
            assert.ok(!r.text.includes('Needs you') && !r.text.includes('Recent tasks'), 'no empty panels for a visitor');
            const blocks = [...r.text.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
            assert.ok(blocks.some((b) => b['@type'] === 'WebSite'), 'the home keeps its website metadata');
            assert.strictEqual((r.text.match(/<h1[\s>]/g) || []).length, 1, 'one h1');
        });
        await check('a signed-in person gets the chat, not the front door', async () => {
            const r = await t.get('/', { as: t.network.addUser('rosa') });
            assert.strictEqual(r.status, 200);
            assert.match(r.text, /What should we make/);
            assert.ok(!r.text.includes('class="c4-demo"'), 'no front door once signed in');
        });
    } finally { await t.close(); }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
