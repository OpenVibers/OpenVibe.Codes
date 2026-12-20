'use strict';
// The Memory page (OpenVibe Memory M2b): the person's own notes, in Codes' kit. The store here is a stand-in for
// OpenVibe.AI's memory store: it records every call, so a test can see which route the page used and whose token
// it carried.
const http = require('http');
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

const id = (n) => 'mem_' + String(n).padStart(26, '0');
const IMPORT_ID = 'mimp_01JZ0000000000000000000M0P';
const WHEN = new Date(Date.now() - 36e5).toISOString();

/** One multipart form, the way the import page posts an export zip (or a pasted answer). */
function multipartBody(fields, file) {
    const boundary = '----codes-memory-test';
    const parts = [];
    for (const [name, value] of Object.entries(fields || {})) {
        parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
    }
    if (file) {
        parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: application/zip\r\n\r\n`);
        parts.push(file.data);
        parts.push('\r\n');
    }
    parts.push(`--${boundary}--\r\n`);
    return { boundary, body: Buffer.concat(parts.map((p) => Buffer.isBuffer(p) ? p : Buffer.from(p, 'utf8'))) };
}

/** A stand-in for the store: 40 notes, one merged pair, 2 conflicts, 3 suggestions and 3 reads. */
async function startStore() {
    const calls = [];
    const items = [];
    for (let i = 0; i < 40; i++) {
        items.push({
            id: id(i + 1), text: 'Note number ' + (i + 1) + ' about how the person works',
            kind: i % 3 === 0 ? 'preference' : 'fact', scope: i % 5 === 0 ? 'project:demo' : 'user',
            source: ['claude-code', 'cursor', 'agents', 'gemini'][i % 4], sources: ['claude-code', 'cursor', 'agents', 'gemini'][i % 4],
            status: 'active', confidence: 0.9, seen_at: WHEN, created_at: WHEN, updated_at: WHEN,
            merged_into: null, conflict_with: null,
        });
    }
    // One note that swallowed another one (the store keeps the swallowed note archived).
    items[0].sources = ['claude-code', 'cursor'];
    items.push({
        id: id(90), text: 'The note that was merged into another one', kind: 'fact', scope: 'user',
        source: 'cursor', sources: ['cursor'], status: 'archived', confidence: 0.8,
        seen_at: WHEN, created_at: WHEN, updated_at: WHEN, merged_into: id(1), conflict_with: null,
    });
    // Two pairs that disagree.
    for (let p = 0; p < 2; p++) {
        const a = id(100 + p * 2);
        const b = id(101 + p * 2);
        items.push({
            id: a, text: 'The person prefers tabs ' + (p + 1), kind: 'preference', scope: 'user',
            source: 'claude-code', sources: ['claude-code'], status: 'conflict', confidence: 0.7,
            seen_at: WHEN, created_at: WHEN, updated_at: WHEN, merged_into: null, conflict_with: b,
        });
        items.push({
            id: b, text: 'The person prefers spaces ' + (p + 1), kind: 'preference', scope: 'user',
            source: 'cursor', sources: ['cursor'], status: 'conflict', confidence: 0.7,
            seen_at: WHEN, created_at: WHEN, updated_at: WHEN, merged_into: null, conflict_with: a,
        });
    }
    // Three suggestions.
    for (let s = 0; s < 3; s++) {
        items.push({
            id: id(120 + s), text: 'A suggested note ' + (s + 1), kind: 'fact', scope: 'user',
            source: ['actor', 'vibe', 'know'][s], sources: [['actor', 'vibe', 'know'][s]], status: 'suggested', confidence: 0.6,
            seen_at: WHEN, created_at: WHEN, updated_at: WHEN, merged_into: null, conflict_with: null,
        });
    }
    const reads = [
        { id: 'rd_1', actor: 'svc:actor', purpose: 'task-9', scopes: ['user'], count: 3, created_at: WHEN },
        { id: 'rd_2', actor: 'svc:codes', purpose: 'the memory page', scopes: ['user'], count: 12, created_at: WHEN },
        { id: 'rd_3', actor: 'svc:vibe', purpose: 'a question', scopes: ['project:demo'], count: 1, created_at: WHEN },
    ];
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            const url = new URL(req.url, 'http://store');
            let parsed = null;
            try { parsed = raw ? JSON.parse(raw) : null; } catch { parsed = null; }
            const call = { method: req.method, path: url.pathname, query: url.search, auth: req.headers.authorization || '', headers: req.headers, body: parsed, raw };
            calls.push(call);
            const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
            if (!/^Bearer /.test(call.auth)) return json(401, { code: 'auth.denied', detail: 'no token' });
            if (call.method === 'GET' && url.pathname === '/api/v1/memory/items') return json(200, { items, count: items.length });
            if (call.method === 'GET' && url.pathname === '/api/v1/memory/profile') return json(200, { profile: { scope: url.searchParams.get('scope') || 'user', text: 'The person works in short bursts and prefers tabs.', built_at: WHEN } });
            if (call.method === 'GET' && url.pathname === '/api/v1/memory/reads') return json(200, { reads, count: reads.length });
            if (call.method === 'PATCH' && url.pathname.startsWith('/api/v1/memory/items/')) return json(200, { item: { id: url.pathname.split('/').pop(), ...(call.body || {}) } });
            if (call.method === 'DELETE' && url.pathname.startsWith('/api/v1/memory/items/')) return json(200, { deleted: 1 });
            if (call.method === 'DELETE' && url.pathname === '/api/v1/memory/items') return json(200, { deleted: 41 });
            if (call.method === 'POST' && url.pathname.endsWith('/split')) return json(200, { items: [], count: 2, split: 2 });
            if (call.method === 'POST' && url.pathname.endsWith('/settle')) return json(200, { kept: { id: 'kept' }, archived: { id: 'archived' } });
            // Memory M3: the walkthroughs, the preview draft and the commit.
            if (call.method === 'GET' && url.pathname === '/api/v1/memory/import/providers') {
                return json(200, {
                    providers: [
                        { id: 'chatgpt', name: 'ChatGPT', what: 'Your chats.', url: 'https://chatgpt.com/', steps: ['Export data'], arrives: 'A zip.', time: 'Minutes.' },
                        { id: 'claude-ai', name: 'Claude', what: 'Claude memory.', url: 'https://claude.ai/', steps: ['Export data'], arrives: 'A zip.', time: 'Minutes.' },
                        { id: 'gemini-apps', name: 'Gemini', what: 'Takeout.', url: 'https://takeout.google.com/', steps: ['My Activity'], arrives: 'A zip.', time: 'Hours.' },
                    ],
                    prompt: 'List everything you remember about me as short bullet points.',
                });
            }
            if (call.method === 'POST' && url.pathname === '/api/v1/memory/import/preview') {
                return json(200, {
                    import: {
                        id: 'mimp_01JZ0000000000000000000M0P', provider: 'chatgpt',
                        summary: { conversations: 2, messages: 5, secrets_removed: 1, skipped: 0, note: '' },
                        items: [
                            { key: 'k1', text: 'I prefer short answers.', kind: 'preference', source: 'chatgpt', seen_at: WHEN, source_ref: { path: 'conversations.json', heading: 'How I work' } },
                            { key: 'k2', text: 'I deploy on Thursdays.', kind: 'fact', source: 'chatgpt', seen_at: WHEN },
                        ],
                        expires_at: new Date(Date.now() + 72e5).toISOString(),
                    },
                });
            }
            if (call.method === 'POST' && url.pathname.endsWith('/commit')) return json(200, { kept: 2, created: 2, deduped: 0, left_out: 1 });
            if (call.method === 'DELETE' && url.pathname.startsWith('/api/v1/memory/import/')) return json(200, { discarded: 2 });
            return json(404, { code: 'memory.not_found', detail: 'no such route' });
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return {
        url: 'http://127.0.0.1:' + server.address().port, calls, items, reads,
        close: () => new Promise((r) => server.close(r)),
        last: (method, part) => [...calls].reverse().find((c) => c.method === method && c.path.includes(part)),
    };
}

(async () => {
await check('a signed-out visitor is asked to sign in, and sees no note', async () => {
    const h = await boot();
    try {
        const res = await h.get('/memory');
        assert.equal(res.status, 200);
        assert.ok(res.text.includes('Sign in to see your work'), 'the sign-in card');
        assert.ok(!res.text.includes('Note number'), 'no note');
    } finally { await h.close(); }
});

await check('every tab renders its own view, and the bar counts the others', async () => {
    const store = await startStore();
    const h = await boot({ env: { CODES_AI_INTERNAL_URL: store.url } });
    try {
        const user = h.network.addUser('maria');
        const notes = await h.get('/memory?tab=notes', { as: user });
        assert.equal(notes.status, 200);
        assert.ok(notes.text.includes('Note number 1 about how the person works'), 'a note');
        assert.ok(notes.text.includes('Notes (40)'), 'the notes count');
        assert.ok(notes.text.includes('Disagree (2)'), 'the conflicts count');
        assert.ok(notes.text.includes('Suggested (3)'), 'the suggestions count');
        assert.ok(notes.text.includes('name="q"'), 'the search field');
        assert.ok(notes.text.includes('scope=user'), 'the scope chips');
        assert.ok(notes.text.includes('Claude Code'), 'a source name');

        const disagree = await h.get('/memory?tab=disagree', { as: user });
        assert.ok(disagree.text.includes('These two disagree'), 'the conflict card');
        assert.ok(disagree.text.includes('Keep this one'), 'the keep button');
        assert.ok(!disagree.text.includes('Note number 1 about how the person works'), 'only the open tab is built');

        const suggested = await h.get('/memory?tab=suggested', { as: user });
        assert.ok(suggested.text.includes('A suggested note 1'), 'a suggestion');
        assert.ok(suggested.text.includes('Suggested by Actor'), 'the agent name');
        assert.ok(suggested.text.includes('Accept') && suggested.text.includes('Decline'), 'the buttons');

        const profile = await h.get('/memory?tab=profile', { as: user });
        assert.ok(profile.text.includes('The person works in short bursts'), 'the summary');
        assert.ok(profile.text.includes('Built from'), 'the count of notes');
        assert.ok(profile.text.includes('at most once an hour'), 'the rebuild note');

        const reads = await h.get('/memory?tab=reads', { as: user });
        assert.ok(reads.text.includes('Actor read 3 notes'), 'a read');
        assert.ok(reads.text.includes('for task-9'), 'the purpose');
        assert.ok(!reads.text.includes('Note number'), 'the reads carry no text');
    } finally { await h.close(); await store.close(); }
});

await check('the sources are quiet, the panels repeat no heading, and the menu opens in place', async () => {
    const store = await startStore();
    const h = await boot({ env: { CODES_AI_INTERNAL_URL: store.url } });
    try {
        const user = h.network.addUser('maria');
        const notes = await h.get('/memory?tab=notes', { as: user });
        // The Remove on a source row is a quiet link, not a bordered pill.
        assert.ok(notes.text.includes('class="c4-quiet-link" href="/memory/remove?source=claude-code"'), 'a quiet Remove link');
        assert.ok(!notes.text.includes('c4-opill c4-opill-quiet" href="/memory/remove'), 'and no bordered pill');
        // A phone shows three sources and the rest behind a details the person opens; a desktop shows them all.
        assert.ok(notes.text.includes('Show all 7 sources'), 'the fold');
        assert.ok(notes.text.includes('<details class="c4-more">'), 'a plain details, no JavaScript');
        // The tab already says "Notes (40)": the panel repeats no heading.
        assert.ok(!notes.text.includes('<h2>Notes</h2>'), 'no repeated heading in the notes panel');
        const suggested = await h.get('/memory?tab=suggested', { as: user });
        assert.ok(!suggested.text.includes('<h2>Suggested</h2>'), 'no repeated heading in the suggested panel');
        const reads = await h.get('/memory?tab=reads', { as: user });
        assert.ok(!reads.text.includes('<h2>Who read it</h2>'), 'no repeated heading in the reads panel');
        // The search field keeps a label, but only for a screen reader.
        assert.ok(notes.text.includes('class="c4-sr-only" for="memory-search"'), 'a visually hidden label');
        // The menu is part of the note's own row: the panel follows the text inside the same note.
        const note = notes.text.slice(notes.text.indexOf('class="c4-note"'), notes.text.indexOf('class="c4-note"') + 2000);
        assert.ok(note.indexOf('c4-note-text') < note.indexOf('class="c4-menu"'), 'the text comes first');
        assert.ok(note.indexOf('class="c4-menu"') < note.indexOf('c4-menu-body'), 'then the menu');
        // Delete is the danger style, and it is last.
        assert.ok(note.includes('c4-opill-danger'), 'the danger button');
        assert.ok(note.indexOf('c4-opill-danger') > note.indexOf('c4-opill-quiet'), 'and it is last');
        // The remove page's delete is the danger style too, and "Keep them" is quiet.
        const remove = await h.get('/memory/remove?source=claude-code', { as: user });
        assert.ok(remove.text.includes('c4-button c4-button-danger'), 'the danger button');
        assert.ok(remove.text.includes('c4-opill c4-opill-quiet" href="/memory?tab=notes"'), 'the quiet way back');
    } finally { await h.close(); await store.close(); }
});

await check('the page never carries the person token, and no note text reaches the logs', async () => {
    const store = await startStore();
    const h = await boot({ env: { CODES_AI_INTERNAL_URL: store.url } });
    try {
        const user = h.network.addUser('maria');
        const cookie = h.signIn(user);
        const token = cookie.split('=')[1];
        const res = await h.get('/memory?tab=notes', { cookie });
        assert.ok(!res.text.includes(token), 'no token in the page');
        assert.ok(!res.text.includes('Bearer '), 'no bearer in the page');
        assert.ok(!h.logs().includes('Note number 1 about'), 'no note text in the logs');
        assert.ok(!h.logs().includes(token), 'no token in the logs');
    } finally { await h.close(); await store.close(); }
});

await check('every form calls the right store route with the person own token, and answers with a flash', async () => {
    const store = await startStore();
    const h = await boot({ env: { CODES_AI_INTERNAL_URL: store.url } });
    try {
        const user = h.network.addUser('maria');
        const cookie = h.signIn(user);
        const token = cookie.split('=')[1];
        const note = id(1);

        const edit = await h.get('/memory/items/' + note + '/edit', { cookie, method: 'POST', form: { text: 'A new text', kind: 'decision', tab: 'notes' } });
        assert.equal(edit.status, 303);
        assert.ok(edit.headers.get('location').includes('/memory?tab=notes'), 'back to the tab');
        const patched = store.last('PATCH', note);
        assert.ok(patched, 'the store was asked to patch');
        assert.equal(patched.path, '/api/v1/memory/items/' + note);
        assert.equal(patched.auth, 'Bearer ' + token, 'the person own token');
        assert.equal(patched.body.text, 'A new text');
        assert.equal(patched.body.kind, 'decision');

        const archive = await h.get('/memory/items/' + note + '/archive', { cookie, method: 'POST', form: { tab: 'notes' } });
        assert.equal(archive.status, 303);
        assert.equal(store.last('PATCH', note).body.status, 'archived');

        const split = await h.get('/memory/items/' + note + '/split', { cookie, method: 'POST', form: { tab: 'notes' } });
        assert.equal(split.status, 303);
        assert.ok(store.last('POST', '/split'), 'the store was asked to split');

        const del = await h.get('/memory/items/' + note + '/delete', { cookie, method: 'POST', form: { tab: 'notes' } });
        assert.equal(del.status, 303);
        assert.equal(store.last('DELETE', note).method, 'DELETE');

        const accept = await h.get('/memory/items/' + id(120) + '/accept', { cookie, method: 'POST', form: { tab: 'suggested' } });
        assert.equal(accept.status, 303);
        assert.ok(accept.headers.get('location').includes('tab=suggested'), 'back to the suggestions');
        assert.equal(store.last('PATCH', id(120)).body.status, 'active');

        const decline = await h.get('/memory/items/' + id(121) + '/decline', { cookie, method: 'POST', form: { tab: 'suggested' } });
        assert.equal(decline.status, 303);
        assert.equal(store.last('PATCH', id(121)).body.status, 'archived');

        const settle = await h.get('/memory/conflicts/' + id(100) + '/settle', { cookie, method: 'POST', form: { keep: id(101), tab: 'disagree' } });
        assert.equal(settle.status, 303);
        const settled = store.last('POST', '/settle');
        assert.equal(settled.path, '/api/v1/memory/items/' + id(100) + '/settle');
        assert.equal(settled.body.keep, id(101));
        assert.equal(settled.auth, 'Bearer ' + token);

        // The flash says what happened, and the page it goes back to is the tab it came from.
        const back = await h.get('/memory?tab=suggested&ok=' + encodeURIComponent('The note is kept.'), { cookie });
        assert.ok(back.text.includes('The note is kept.'), 'the flash');
    } finally { await h.close(); await store.close(); }
});

await check('the remove page says what goes, and the one form takes it away', async () => {
    const store = await startStore();
    const h = await boot({ env: { CODES_AI_INTERNAL_URL: store.url } });
    try {
        const user = h.network.addUser('maria');
        const cookie = h.signIn(user);
        const token = cookie.split('=')[1];
        const page = await h.get('/memory/remove?source=claude-code', { cookie });
        assert.equal(page.status, 200);
        assert.ok(page.text.includes('notes from Claude Code'), 'what goes');
        assert.ok(page.text.includes('Your files on your computer are not touched'), 'what does not');
        assert.equal((page.text.match(/<form[^>]*method="post"/g) || []).length, 1, 'exactly one form');
        assert.ok(page.text.includes('action="/memory/remove"'), 'the form');

        const done = await h.get('/memory/remove', { cookie, method: 'POST', form: { source: 'claude-code', tab: 'notes' } });
        assert.equal(done.status, 303);
        const call = store.last('DELETE', '/api/v1/memory/items');
        assert.ok(call, 'the store was asked to delete');
        assert.ok(call.query.includes('source=claude-code'), 'by source');
        assert.equal(call.auth, 'Bearer ' + token);
    } finally { await h.close(); await store.close(); }
});

await check('an empty store shows the empty state and how to fill it', async () => {
    const store = await startStore();
    store.items.length = 0;
    const h = await boot({ env: { CODES_AI_INTERNAL_URL: store.url } });
    try {
        const user = h.network.addUser('maria');
        const res = await h.get('/memory', { as: user });
        assert.equal(res.status, 200);
        assert.ok(res.text.includes('Nothing here yet'), 'the empty line');
        assert.ok(res.text.includes('openvibe-link memory upload'), 'the command');
        assert.ok(res.text.includes('docs/memory.md'), 'the docs');
    } finally { await h.close(); await store.close(); }
});

await check('a cross-site post is refused, and a note id that is not a note never reaches the store', async () => {
    const store = await startStore();
    const h = await boot({ env: { CODES_AI_INTERNAL_URL: store.url } });
    try {
        const user = h.network.addUser('maria');
        const cross = await h.get('/memory/items/' + id(1) + '/archive', { as: user, method: 'POST', form: { tab: 'notes' }, headers: { origin: 'https://evil.example' } });
        assert.equal(cross.status, 403);
        assert.equal(store.calls.length, 0, 'the store was never asked');

        const odd = await h.get('/memory/items/not-a-note/delete', { as: user, method: 'POST', form: { tab: 'notes' } });
        assert.equal(odd.status, 303);
        assert.equal(store.calls.length, 0, 'the store was never asked');
    } finally { await h.close(); await store.close(); }
});

await check('the Import tab walks through the three assistants and offers the paste prompt', async () => {
    const store = await startStore();
    const h = await boot({ env: { CODES_AI_INTERNAL_URL: store.url } });
    try {
        const user = h.network.addUser('maria');
        const res = await h.get('/memory?tab=import', { as: user });
        assert.equal(res.status, 200);
        assert.ok(res.text.includes('ChatGPT') && res.text.includes('Claude') && res.text.includes('Gemini'), 'the three cards');
        assert.ok(res.text.includes('Show the prompt to paste'), 'the extraction prompt');
        assert.ok(res.text.includes('List everything you remember about me'), 'the prompt text');
        assert.ok(res.text.includes('name="file"') && res.text.includes('enctype="multipart/form-data"'), 'the zip form');
        assert.ok(res.text.includes('data-memory-zip-picker') && res.text.includes('data-memory-zip-progress'), 'zip preview uses the shared picker and progress');
        assert.ok(res.text.includes('Preview the answer'), 'the paste form');
        assert.ok(res.text.includes('nothing is kept until you tick it'), 'the consent line');
        assert.ok(!res.text.includes('Note number 1'), 'no note text on the import tab');
    } finally { await h.close(); await store.close(); }
});

await check('an export preview shows every candidate with its own tick, and the page never carries the token', async () => {
    const store = await startStore();
    const h = await boot({ env: { CODES_AI_INTERNAL_URL: store.url } });
    try {
        const user = h.network.addUser('maria');
        const cookie = h.signIn(user);
        const token = cookie.split('=')[1];
        const { boundary, body } = multipartBody({ provider: 'chatgpt' }, { name: 'export.zip', data: Buffer.from('PK-synthetic') });
        const posted = await h.get('/memory/import/preview', {
            cookie, method: 'POST', body, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        });
        // Post/redirect/get: the page's script navigates to xhr.responseURL, so the POST must land on a GET-able URL.
        assert.equal(posted.status, 303, 'the preview POST redirects instead of rendering at a POST-only URL');
        const previewUrl = posted.headers.get('location') || '';
        assert.match(previewUrl, /^\/memory\/import\/preview\/[A-Za-z0-9_-]+$/, 'the redirect target is the one-time preview page');
        const res = await h.get(previewUrl, { cookie });
        assert.equal(res.status, 200);
        assert.ok(res.text.includes('I prefer short answers.'), 'the first candidate');
        assert.ok(res.text.includes('I deploy on Thursdays.'), 'the second candidate');
        assert.ok(res.text.includes('name="keep" value="k1" checked'), 'ticked by default');
        assert.ok(res.text.includes('action="/memory/import/' + IMPORT_ID + '/commit"'), 'the commit form');
        assert.ok(res.text.includes('1 secret was removed'), 'the redaction count');
        assert.ok(res.text.includes('Discard all'), 'the way out');
        assert.ok(!res.text.includes(token), 'no person token in the page');
        assert.ok(!h.logs().includes('I prefer short answers.'), 'no candidate text in the logs');
        assert.ok(!h.logs().includes(token), 'no token in the logs');
        const call = store.last('POST', '/api/v1/memory/import/preview');
        assert.ok(call, 'the store parsed the export');
        assert.equal(call.auth, 'Bearer ' + token);
        assert.ok(call.headers['content-type'].startsWith('multipart/form-data; boundary='), 'the form is forwarded untouched');
        assert.ok(Buffer.from(call.raw, 'latin1').includes(Buffer.from('PK-synthetic')), 'the bytes reached the store');
        // The picker's XHR follows the 303 itself (consuming nothing): navigation, refresh and back must
        // all land on the same preview without another upload, until it expires.
        const again = await h.get(previewUrl, { cookie });
        assert.equal(again.status, 200, 'a refresh shows the same preview again');
        assert.ok(again.text.includes('I prefer short answers.'), 'the refreshed preview still carries the candidates');
        // Another person holding the link gets nothing, and their visit does not spend the owner's preview.
        const stranger = h.network.addUser('mallory');
        const foreign = await h.get(previewUrl, { cookie: h.signIn(stranger) });
        assert.equal(foreign.status, 303, 'only the uploader sees the preview');
        assert.ok((foreign.headers.get('location') || '').includes('tab=import'));
        const stillThere = await h.get(previewUrl, { cookie });
        assert.equal(stillThere.status, 200, 'the foreign visit did not spend the preview');
        // Keeping the selection ends the preview: the old link then shows no notes and no stale controls.
        const kept = await h.get('/memory/import/' + IMPORT_ID + '/commit', { cookie, method: 'POST', form: { keep: ['k1'], tab: 'import' } });
        assert.equal(kept.status, 303);
        const afterKeep = await h.get(previewUrl, { cookie });
        assert.equal(afterKeep.status, 303, 'the preview is gone once kept');
        assert.ok((afterKeep.headers.get('location') || '').includes('tab=import'));
        assert.ok(!afterKeep.text.includes('I prefer short answers.'), 'no candidate text after keeping');
        // The pasted-answer path previews through the same redirect.
        const paste = multipartBody({ provider: 'claude-ai', text: '- I prefer British spelling. [preference]' });
        const pastePosted = await h.get('/memory/import/preview', {
            cookie, method: 'POST', body: paste.body, headers: { 'content-type': `multipart/form-data; boundary=${paste.boundary}` },
        });
        assert.equal(pastePosted.status, 303, 'a pasted preview redirects the same way');
        const pastePage = await h.get(pastePosted.headers.get('location') || '', { cookie });
        assert.equal(pastePage.status, 200, 'the pasted preview page shows');
        assert.ok(pastePage.text.includes('Keep selected'), 'with its Keep selected form');
    } finally { await h.close(); await store.close(); }
});

await check('the commit keeps the ticked notes and the flash says what happened', async () => {
    const store = await startStore();
    const h = await boot({ env: { CODES_AI_INTERNAL_URL: store.url } });
    try {
        const user = h.network.addUser('maria');
        const cookie = h.signIn(user);
        const res = await h.get('/memory/import/' + IMPORT_ID + '/commit', {
            cookie, method: 'POST', form: { keep: ['k1', 'k2'], action: 'keep', tab: 'import' },
        });
        assert.equal(res.status, 303);
        assert.ok(res.headers.get('location').includes('tab=import'));
        assert.ok(decodeURIComponent(res.headers.get('location')).includes('Kept 2 notes'), 'the count');
        const call = store.last('POST', '/api/v1/memory/import/' + IMPORT_ID + '/commit');
        assert.deepStrictEqual(call.body.keep, ['k1', 'k2'], 'only the ticked keys');
        assert.equal(call.auth, 'Bearer ' + cookie.split('=')[1]);
    } finally { await h.close(); await store.close(); }
});

await check('Discard all throws the draft away, and a cross-site upload is refused before the store sees it', async () => {
    const store = await startStore();
    const h = await boot({ env: { CODES_AI_INTERNAL_URL: store.url } });
    try {
        const user = h.network.addUser('maria');
        const cookie = h.signIn(user);
        const discard = await h.get('/memory/import/' + IMPORT_ID + '/commit', {
            cookie, method: 'POST', form: { action: 'discard', tab: 'import' },
        });
        assert.equal(discard.status, 303);
        assert.ok(decodeURIComponent(discard.headers.get('location')).includes('Nothing was kept'), 'the flash');
        assert.ok(store.last('DELETE', '/api/v1/memory/import/' + IMPORT_ID), 'the draft is deleted');

        const before = store.calls.length;
        const cross = await h.get('/memory/import/preview', {
            cookie, method: 'POST', body: Buffer.from('PK'), headers: { origin: 'https://evil.example', 'content-type': 'application/zip' },
        });
        assert.equal(cross.status, 403);
        assert.equal(store.calls.length, before, 'the store was never asked');
    } finally { await h.close(); await store.close(); }
});

done();
})().catch((e) => { console.error(e); process.exit(1); });
