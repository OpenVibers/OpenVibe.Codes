'use strict';
/**
 * Plan new 240: the Memory page exports and deletes by source, by project or both, behind
 * CODES_MEMORY_PRECISE_FILTERS (off by default). The store is a local stand-in for OpenVibe.AI that records every
 * call. In `new` mode it filters as OpenVibe.AI #1007 does; in `old` mode it ignores `source=` on an export and
 * `scope=` on a delete, as the store before #1007 does, so the test can see that Codes never hands over or deletes
 * more than the person named.
 */
const http = require('http');
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

const WHEN = new Date(Date.now() - 36e5).toISOString();
const note = (n, scope, sources, text) => ({
    id: 'mem_01JZ00000000000000000000' + n, text, kind: 'fact', scope, source: sources.join(','), sources,
    status: 'active', confidence: 1, seen_at: WHEN, created_at: WHEN, updated_at: WHEN,
});

async function startStore() {
    const calls = [];
    const items = [
        note('01', 'user', ['claude-code'], 'Prefers tabs.'),
        note('02', 'project:demo', ['cursor'], 'Demo deploys on Fridays.'),
        note('03', 'project:demo', ['claude-code'], 'Demo uses pnpm.'),
        note('04', 'project:web', ['cursor', 'claude-code'], 'Web runs on port 3000.'),
    ];
    const state = { mode: 'new', itemsFail: false, exportBroken: false, deleteBroken: false };
    const server = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            const url = new URL(req.url, 'http://store');
            calls.push({ method: req.method, path: url.pathname, params: url.searchParams, auth: req.headers.authorization || '' });
            const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
            if (!/^Bearer /.test(req.headers.authorization || '')) return json(401, { code: 'token.invalid' });
            const source = url.searchParams.get('source');
            const scope = url.searchParams.get('scope');
            if (req.method === 'GET' && url.pathname === '/api/v1/memory/items') {
                if (state.itemsFail) return json(503, { code: 'memory.unavailable', detail: 'down' });
                // OpenVibe.AI's list answers with at most 200 notes; its delete takes every one.
                const listed = items.slice(0, 200);
                return json(200, { items: listed, count: listed.length });
            }
            if (req.method === 'GET' && url.pathname === '/api/v1/memory/export') {
                if (state.exportBroken) { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<html>maintenance</html>'); }
                const honoursSource = state.mode === 'new';
                const picked = items.filter((i) => (!scope || i.scope === scope) && (!honoursSource || !source || i.sources.includes(source)));
                return json(200, { format: 'ai.memory-export@1', version: 1, exported_at: WHEN, items: picked.map((i) => ({
                    text: i.text, kind: i.kind, scope: i.scope, source: (honoursSource && source) || i.sources[0], status: i.status, confidence: 1,
                })) });
            }
            if (req.method === 'DELETE' && url.pathname === '/api/v1/memory/items') {
                if (!source && !scope) return json(422, { code: 'input.invalid', detail: 'name a source, a scope, or both' });
                if (state.deleteBroken) { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<html>ok</html>'); }
                const honoursScope = state.mode === 'new';
                const hit = items.filter((i) => (!source || i.sources.includes(source)) && (!honoursScope || !scope || i.scope === scope));
                const unlinked = source ? hit.filter((i) => i.sources.length > 1).length : 0;
                return json(200, { deleted: hit.length - unlinked, unlinked, restored: 0 });
            }
            return json(404, { code: 'memory.not_found', detail: 'no such route' });
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return {
        url: 'http://127.0.0.1:' + server.address().port, calls, items, state,
        close: () => new Promise((r) => server.close(r)),
        count: (method, path) => calls.filter((c) => c.method === method && c.path === path).length,
        last: (method, path) => [...calls].reverse().find((c) => c.method === method && c.path === path),
    };
}

const ownerOf = (html) => (String(html).match(/name="owner" value="([^"]+)"/) || [])[1];
const flashOf = (res) => decodeURIComponent(String(res.headers.get('location') || ''));

(async () => {
await check('with the switch off the Export tab is as before, and a source or a project is never dropped from what was asked', async () => {
    const store = await startStore();
    const h = await boot({ env: { CODES_AI_INTERNAL_URL: store.url } });
    try {
        assert.strictEqual(h.config.memoryFilters.enabled, false, 'off by default');
        const user = h.network.addUser('maria');
        const tab = await h.get('/memory?tab=export', { as: user });
        assert.strictEqual(tab.status, 200);
        assert.ok(!tab.text.includes('Only part of it'), 'no filter card');
        assert.ok(!tab.text.includes('formaction="/memory/remove"'), 'no delete from the Export tab');

        // An export by source would come back whole from today's store: it is refused before the store is asked.
        const exp = await h.get('/memory/export?source=cursor', { as: user });
        assert.strictEqual(exp.status, 303);
        assert.match(flashOf(exp), /Nothing was downloaded/);
        assert.strictEqual(store.count('GET', '/api/v1/memory/export'), 0, 'the store was not asked');

        // A project delete would take the source from every project on today's store: refused, page and post.
        const page = await h.get('/memory/remove?source=cursor&scope=project:demo', { as: user });
        assert.strictEqual(page.status, 303);
        assert.match(flashOf(page), /Nothing was deleted/);
        const legacy = await h.get('/memory/remove?source=cursor', { as: user });
        const owner = ownerOf(legacy.text);
        assert.ok(owner, 'the form names whose page it is');
        const refused = await h.get('/memory/remove', { as: user, method: 'POST', form: { source: 'cursor', scope: 'project:demo', owner, tab: 'notes' } });
        assert.strictEqual(refused.status, 303);
        assert.match(flashOf(refused), /Nothing was deleted/);
        assert.strictEqual(store.count('DELETE', '/api/v1/memory/items'), 0, 'nothing reached the store');

        // The source delete is unchanged, and a form drawn before this change (no owner field) still works.
        const old = await h.get('/memory/remove', { as: user, method: 'POST', form: { source: 'cursor', tab: 'notes' } });
        assert.strictEqual(old.status, 303);
        const call = store.last('DELETE', '/api/v1/memory/items');
        assert.strictEqual(call.params.get('source'), 'cursor');
        assert.strictEqual(call.params.has('scope'), false, 'no scope sent');
        assert.match(flashOf(old), /Deleted 1 note from Cursor\. 1 kept for another source\./);
    } finally { await h.close(); await store.close(); }
});

await check('with the switch on the Export tab picks a source and a project, and the file holds only those notes', async () => {
    const store = await startStore();
    const h = await boot({ env: { CODES_AI_INTERNAL_URL: store.url, CODES_MEMORY_PRECISE_FILTERS: '1' } });
    try {
        const user = h.network.addUser('maria');
        const tab = await h.get('/memory?tab=export', { as: user });
        assert.strictEqual(tab.status, 200);
        assert.ok(tab.text.includes('Only part of it'), 'the filter card');
        assert.ok(tab.text.includes('<form class="c4-form" method="get" action="/memory/export">'), 'a GET form, no script needed');
        for (const opt of ['<option value="cursor">Cursor</option>', '<option value="claude-code">Claude Code</option>',
            '<option value="user">You (no project)</option>', '<option value="project:demo">demo</option>', '<option value="project:web">web</option>']) {
            assert.ok(tab.text.includes(opt), opt);
        }
        assert.ok(tab.text.includes('formaction="/memory/remove"'), 'Delete opens the confirmation page');

        const file = await h.get('/memory/export?tab=export&source=cursor&scope=project:demo', { as: user });
        assert.strictEqual(file.status, 200, file.text);
        assert.match(String(file.headers.get('cache-control')), /no-store/);
        const call = store.last('GET', '/api/v1/memory/export');
        assert.strictEqual(call.params.get('source'), 'cursor');
        assert.strictEqual(call.params.get('scope'), 'project:demo');
        assert.deepStrictEqual(file.json().items.map((i) => i.text), ['Demo deploys on Fridays.']);

        const bySource = await h.get('/memory/export?source=claude-code', { as: user });
        assert.deepStrictEqual(bySource.json().items.map((i) => i.text).sort(), ['Demo uses pnpm.', 'Prefers tabs.', 'Web runs on port 3000.']);

        // A path is not a project: refused before the store is asked.
        const before = store.count('GET', '/api/v1/memory/export');
        const bad = await h.get('/memory/export?scope=' + encodeURIComponent('/home/maria/demo'), { as: user });
        assert.strictEqual(bad.status, 303);
        assert.strictEqual(store.count('GET', '/api/v1/memory/export'), before);

        // A store that ignores the source answers with every note: that file is never handed over.
        store.state.mode = 'old';
        const whole = await h.get('/memory/export?source=cursor', { as: user });
        assert.strictEqual(whole.status, 303);
        assert.match(flashOf(whole), /cannot export only part of it yet/);
        assert.ok(!whole.text.includes('Prefers tabs.'), 'no note left the page');
    } finally { await h.close(); await store.close(); }
});

await check('a delete by project shows what goes, sends both filters once, and refuses another session', async () => {
    const store = await startStore();
    const h = await boot({ env: { CODES_AI_INTERNAL_URL: store.url, CODES_MEMORY_PRECISE_FILTERS: '1' } });
    try {
        const user = h.network.addUser('maria');
        const page = await h.get('/memory/remove?tab=export&source=cursor&scope=project:demo', { as: user });
        assert.strictEqual(page.status, 200, page.text);
        assert.ok(page.text.includes('All 1 note from Cursor in demo'), 'what goes');
        assert.equal((page.text.match(/<form[^>]*method="post"/g) || []).length, 1, 'exactly one form');
        assert.ok(page.text.includes('name="scope" value="project:demo"'), 'the project travels');
        assert.ok(page.text.includes('href="/memory?tab=export">Keep them'), 'back to the Export tab');
        const owner = ownerOf(page.text);

        const gone = await h.get('/memory/remove', { as: user, method: 'POST', form: { source: 'cursor', scope: 'project:demo', owner, tab: 'export' } });
        assert.strictEqual(gone.status, 303);
        assert.match(flashOf(gone), /tab=export&ok=Deleted 1 note from Cursor in demo\./);
        const call = store.last('DELETE', '/api/v1/memory/items');
        assert.strictEqual(call.params.get('source'), 'cursor');
        assert.strictEqual(call.params.get('scope'), 'project:demo');
        assert.match(call.auth, /^Bearer /);

        // A project alone: every source in it.
        const all = await h.get('/memory/remove?scope=project:demo', { as: user });
        assert.ok(all.text.includes('All 2 notes in demo'), 'both demo notes');
        await h.get('/memory/remove', { as: user, method: 'POST', form: { scope: 'project:demo', owner, tab: 'export' } });
        const scoped = store.last('DELETE', '/api/v1/memory/items');
        assert.strictEqual(scoped.params.get('scope'), 'project:demo');
        assert.strictEqual(scoped.params.has('source'), false);

        // Naming nothing, a path, another session, a missing owner or another site never reaches the store.
        const deletes = store.count('DELETE', '/api/v1/memory/items');
        const none = await h.get('/memory/remove?tab=export', { as: user });
        assert.match(flashOf(none), /Pick a source or a project first/);
        await h.get('/memory/remove', { as: user, method: 'POST', form: { owner, tab: 'export' } });
        await h.get('/memory/remove', { as: user, method: 'POST', form: { scope: '/home/maria', owner, tab: 'export' } });
        const other = h.network.addUser('bo');
        const switched = await h.get('/memory/remove', { as: other, method: 'POST', form: { scope: 'project:demo', owner, tab: 'export' } });
        assert.match(flashOf(switched), /signed in as someone else now\. Nothing was deleted/);
        const unbound = await h.get('/memory/remove', { as: user, method: 'POST', form: { scope: 'project:demo', tab: 'export' } });
        assert.match(flashOf(unbound), /Nothing was deleted/);
        const evil = await h.get('/memory/remove', { as: user, method: 'POST', form: { scope: 'project:demo', owner }, headers: { origin: 'https://evil.example' } });
        assert.strictEqual(evil.status, 403);
        assert.strictEqual(store.count('DELETE', '/api/v1/memory/items'), deletes, 'none of them reached the store');
    } finally { await h.close(); await store.close(); }
});

await check('a store that does not answer is not an empty one: no count and no delete form', async () => {
    const store = await startStore();
    const h = await boot({ env: { CODES_AI_INTERNAL_URL: store.url, CODES_MEMORY_PRECISE_FILTERS: '1' } });
    try {
        const user = h.network.addUser('maria');
        store.state.itemsFail = true;
        const page = await h.get('/memory/remove?source=cursor&scope=project:demo', { as: user });
        assert.strictEqual(page.status, 200);
        assert.ok(page.text.includes('Nothing was deleted'), 'says so');
        assert.ok(!/<form[^>]*method="post"/.test(page.text), 'no delete form');
        assert.ok(!page.text.includes('Delete 0 notes'), 'no zero count');
        const tab = await h.get('/memory?tab=export', { as: user });
        assert.ok(!tab.text.includes('Only part of it'), 'no filter card without the store');
    } finally { await h.close(); await store.close(); }
});

await check('a store with more notes than its list holds: the page never names fewer than the delete takes', async () => {
    const store = await startStore();
    for (let n = 0; n < 230; n++) store.items.push(note(String(100 + n), 'project:big', ['cursor'], 'Big note ' + n + '.'));
    const h = await boot({ env: { CODES_AI_INTERNAL_URL: store.url, CODES_MEMORY_PRECISE_FILTERS: '1' } });
    try {
        const user = h.network.addUser('maria');
        // The store holds 230 notes in big; its list answers with 200 of them, and its delete takes all 230.
        const page = await h.get('/memory/remove?tab=export&scope=project:big', { as: user });
        assert.strictEqual(page.status, 200, page.text);
        assert.ok(!page.text.includes('All 196 notes'), 'not a count lower than what goes');
        assert.ok(!/Delete \d+ notes/.test(page.text), 'the button names no number it cannot know');
        assert.ok(page.text.includes('At least 196 notes in big'), 'a floor, said as one');
        assert.ok(page.text.includes('Delete all of them'), 'the button');
        // A list that is not full still names the exact count.
        const small = await h.get('/memory/remove?tab=export&scope=project:demo', { as: user });
        assert.ok(small.text.includes('At least 2 notes in demo'), 'every list is full here, so this one is a floor too');
    } finally { await h.close(); await store.close(); }
});

await check('a project delete drawn here never reaches the previous release as a delete of the whole source', async () => {
    const store = await startStore();
    const h = await boot({ env: { CODES_AI_INTERNAL_URL: store.url, CODES_MEMORY_PRECISE_FILTERS: '1' } });
    try {
        const user = h.network.addUser('maria');
        const page = await h.get('/memory/remove?tab=export&source=cursor&scope=project:demo', { as: user });
        assert.strictEqual(page.status, 200, page.text);
        // The release before this one reads only `source` from this form and ignores `scope` and `owner`: a form that
        // carried `source` would delete Cursor's notes in every project there after a rollback.
        const start = page.text.indexOf('<form method="post" action="/memory/remove"');
        const form = page.text.slice(start, page.text.indexOf('</form>', start));
        assert.ok(!/name="source"/.test(form), 'no field the previous release would delete by');
        assert.ok(form.includes('name="only_source" value="cursor"'), 'the source travels under its own name');
        const fields = Object.fromEntries([...form.matchAll(/name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1], m[2]]));
        const gone = await h.get('/memory/remove', { as: user, method: 'POST', form: fields });
        assert.match(flashOf(gone), /Deleted 1 note from Cursor in demo\./);
        const call = store.last('DELETE', '/api/v1/memory/items');
        assert.strictEqual(call.params.get('source'), 'cursor');
        assert.strictEqual(call.params.get('scope'), 'project:demo');
        // A source alone keeps the field every release reads.
        const legacy = await h.get('/memory/remove?source=cursor', { as: user });
        assert.ok(legacy.text.includes('name="source" value="cursor"'));
    } finally { await h.close(); await store.close(); }
});

await check('an export answered with no notes list is not handed over as an empty file', async () => {
    const store = await startStore();
    const h = await boot({ env: { CODES_AI_INTERNAL_URL: store.url, CODES_MEMORY_PRECISE_FILTERS: '1' } });
    try {
        const user = h.network.addUser('maria');
        store.state.exportBroken = true;
        for (const path of ['/memory/export?source=cursor&scope=project:demo', '/memory/export']) {
            const file = await h.get(path, { as: user });
            assert.strictEqual(file.status, 303, path + ': ' + file.text);
            assert.ok(!String(file.headers.get('content-disposition') || '').includes('attachment'), path + ': no download');
            assert.match(flashOf(file), /Nothing was downloaded/);
        }
        store.state.exportBroken = false;
        const ok = await h.get('/memory/export', { as: user });
        assert.strictEqual(ok.status, 200);
    } finally { await h.close(); await store.close(); }
});

await check('a delete the store answered without its count is never reported as "0 deleted"', async () => {
    const store = await startStore();
    const h = await boot({ env: { CODES_AI_INTERNAL_URL: store.url, CODES_MEMORY_PRECISE_FILTERS: '1' } });
    try {
        const user = h.network.addUser('maria');
        const owner = ownerOf((await h.get('/memory/remove?scope=project:demo', { as: user })).text);
        store.state.deleteBroken = true;
        for (const form of [{ scope: 'project:demo', owner, tab: 'export' }, { only_source: 'cursor', scope: 'project:demo', owner, tab: 'export' }, { source: 'cursor', tab: 'notes' }]) {
            const res = await h.get('/memory/remove', { as: user, method: 'POST', form });
            const flash = flashOf(res);
            assert.ok(!/Deleted 0/.test(flash), JSON.stringify(form) + ': ' + flash);
            assert.match(flash, /error=Your memory store did not say what it deleted/);
        }
    } finally { await h.close(); await store.close(); }
});

done();
})().catch((e) => { console.error(e); process.exit(1); });
