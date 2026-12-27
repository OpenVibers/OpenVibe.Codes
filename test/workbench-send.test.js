'use strict';
/**
 * A Workbench note on its way to our agents: who may let one go, what exactly goes, and that the helper on the owner's
 * computer (its own key) gets each note once and nothing else. Network's staff list and Media are stand-ins.
 */
const assert = require('assert');
const crypto = require('crypto');
const { boot, check, done } = require('./helpers/boot');

const ID = (n) => `nt_send${String(n).padStart(8, '0')}`, KEY = 'helper-key-for-this-test';
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([4, 0, 0, 0]), Buffer.from('WEBPVP8 ')]);
const NOTE = (o = {}) => ({ at: '2026-12-27T00:00:00.000Z', text: 'The box covers the timeline.', want: '', use: '', page: { url: 'https://openvibe.video/watch?v=1', title: 'A video', width: 1280 },
    marks: [{ id: 'm1', n: 1, kind: 'element', words: 'Not here', on: { selector: '.ovv-agent-overlay' }, geo: null }], ...o });

(async () => {
    const t = await boot({ env: { CODES_WORKBENCH_HELPER_SHA256: crypto.createHash('sha256').update(KEY).digest('hex') } });
    const people = { ada: t.network.addUser('ada'), bob: t.network.addUser('bob'), eve: t.network.addUser('eve') };
    const roles = new Map([[people.ada.subject, { name: 'Ada', owner: true }], [people.bob.subject, { name: 'Bob', owner: false }]]);
    let down = false;
    const person = (s) => { const r = roles.get(s); return r ? { subject: s, name: r.name, owner: r.owner, can: (c) => c === 'staff.console.access' } : null; };
    const answer = (v) => { if (down) throw Object.assign(new Error('Network is away'), { status: 503, code: 'staff.unavailable' }); return v; };
    Object.assign(t.ctx.staff, { of: async (s) => answer(person(s)), all: async () => answer([...roles.keys()].map(person)) });
    const kept = new Map();
    Object.assign(t.ctx.workbenchMedia, { put: async ({ bytes }) => { const id = `med_${kept.size}`; kept.set(id, bytes); return { id }; }, bytes: async (id) => kept.get(id), remove: async (id) => { kept.delete(id); } });
    const call = (u, method, path, o = {}) => t.get(`/api/v1/workbench${path}`, { method, bearer: t.network.dockToken(u, { scope: 'dock workbench' }), ...o });
    const help = (method, path, o = {}) => t.get(`/api/v1/workbench/helper${path}`, { method, bearer: KEY, ...o });
    const claim = async () => (await help('POST', '/claim', { json: {} })).json().note;
    const write = async (u, n, o) => { const r = await call(u, 'PUT', `/notes/${ID(n)}`, { json: { note: NOTE(o) } }); assert.ok(r.status < 300, r.text); };
    const send = (u, n, json = {}) => call(u, 'POST', `/notes/${ID(n)}/send`, { json });
    const status = async (n) => (await call(people.ada, 'GET', `/notes/${ID(n)}`)).json().status;

    try {
        await check('the owner\'s note goes at once, the helper gets it once, and the answer comes back onto it', async () => {
            await write(people.ada, 1);
            assert.strictEqual(await claim(), null, 'nothing goes that nobody sent');
            await call(people.ada, 'PUT', `/notes/${ID(1)}/pictures/pic_12345678`, { body: WEBP, headers: { 'content-type': 'image/webp' } });
            assert.deepStrictEqual((await send(people.ada, 1)).json(), { id: ID(1), status: 'sent' });
            assert.strictEqual((await send(people.ada, 1)).json().status, 'sent', 'pressed twice is sent once');
            const [a, b] = await Promise.all([claim(), claim()]), n = a || b;
            assert.ok(n && !(a && b), 'two helpers asking at once: one of them gets it');
            assert.deepStrictEqual([n.id, n.repository, n.run, n.job, n.note.text, n.pictures.map((p) => p.id)], [ID(1), 'OpenVibers/OpenVibe.MediaHub', 1, null, 'The box covers the timeline.', ['pic_12345678']]);
            assert.strictEqual(await status(1), 'working');
            const pic = await help('GET', `/notes/${ID(1)}/pictures/pic_12345678`, { headers: { 'x-workbench-claim': n.claim } });
            assert.ok(pic.status === 200 && pic.buffer.equals(WEBP));
            assert.strictEqual((await help('GET', `/notes/${ID(1)}/pictures/pic_12345678`)).status, 409, 'not without the claim');
            const say = (o) => help('POST', `/notes/${ID(1)}`, { json: { claim: n.claim, ...o } });
            assert.strictEqual((await say({ state: 'working', job: 'cc:wb-1' })).status, 200);
            assert.strictEqual((await say({ state: 'done', job: 'cc:wb-1', pull_request: 'https://github.com/OpenVibers/OpenVibe.MediaHub/pull/9', text: 'Moved it to the corner. <b>x</b>' })).json().status, 'done');
            assert.strictEqual((await say({ state: 'done', text: 'again' })).status, 409, 'its claim ended with its answer');
            const now = (await call(people.ada, 'GET', `/notes/${ID(1)}`)).json();
            assert.deepStrictEqual([now.status, now.pull_request, now.comments.map((c) => `${c.author.name}: ${c.text}`)], ['done', 'https://github.com/OpenVibers/OpenVibe.MediaHub/pull/9', ['Our agents: Moved it to the corner. <b>x</b>']]);
            const page = (await t.get(`/workbench/${ID(1)}`, { as: people.ada })).text;
            assert.ok(page.includes('Moved it to the corner. &lt;b&gt;x') && page.includes('Not right?') && page.includes('/OpenVibe.MediaHub/pull/9'));
        });

        await check('"not right" goes back to the same job with the words, and needs words', async () => {
            assert.strictEqual((await send(people.ada, 1)).json().code, 'workbench.answer');
            assert.strictEqual((await send(people.ada, 1, { text: 'It still covers the time.' })).json().status, 'sent');
            const n = await claim();
            assert.deepStrictEqual([n.job, n.run, n.comments], ['cc:wb-1', 2, [{ name: 'Ada', text: 'It still covers the time.' }]]);
            await help('POST', `/notes/${ID(1)}`, { json: { claim: n.claim, state: 'question', text: 'Which corner?' } });
            assert.strictEqual(await status(1), 'question');
        });

        await check('somebody else on staff asks; it goes when the owner lets it go, with the words the owner read', async () => {
            await write(people.bob, 2);
            assert.strictEqual((await send(people.bob, 2)).json().status, 'waiting');
            assert.strictEqual(await claim(), null);
            assert.strictEqual((await call(people.bob, 'POST', `/notes/${ID(2)}/approve`, { json: { revision: 1, comments: 0 } })).json().code, 'workbench.owner_only');
            await write(people.bob, 2, { want: 'And delete the player' });
            const late = await call(people.ada, 'POST', `/notes/${ID(2)}/approve`, { json: { revision: 1, comments: 0 } });
            assert.deepStrictEqual([late.status, late.json().code], [409, 'workbench.changed'], 'not words the owner has not seen');
            assert.strictEqual((await call(people.ada, 'POST', `/notes/${ID(2)}/approve`, { json: { revision: 2, comments: 0 } })).json().status, 'sent');
            await write(people.bob, 2, { want: 'And delete the site' });
            assert.strictEqual(await status(2), 'waiting', 'changed after it was let go: it waits again');
            assert.strictEqual(await claim(), null);
            assert.strictEqual((await call(people.ada, 'POST', `/notes/${ID(2)}/approve`, { json: { revision: 3, comments: 0 } })).json().status, 'sent');
            await call(people.bob, 'PUT', `/notes/${ID(2)}/pictures/pic_22345678`, { body: WEBP, headers: { 'content-type': 'image/webp' } });
            assert.strictEqual(await status(2), 'waiting', 'a picture put there afterwards too');
            assert.strictEqual((await call(people.bob, 'POST', `/notes/${ID(2)}/back`, { json: {} })).json().status, 'open');
            assert.strictEqual((await send(people.bob, 1, { text: 'x' })).status, 403, 'nobody sends somebody else\'s note');
        });

        await check('only the owner lets somebody send without asking, and it ends with the switch and with the role', async () => {
            const put = (u, who, direct) => call(u, 'PUT', `/people/${who.subject}`, { json: { direct } });
            assert.strictEqual((await put(people.bob, people.bob, true)).json().code, 'workbench.owner_only');
            assert.strictEqual((await put(people.ada, people.eve, true)).status, 404, 'nobody who is not staff');
            assert.strictEqual((await put(people.ada, people.bob, 'yes')).status, 422);
            assert.strictEqual((await put(people.ada, people.bob, true)).json().direct, true);
            assert.strictEqual((await send(people.bob, 2)).json().status, 'sent');
            await put(people.ada, people.bob, false);
            assert.strictEqual(await claim(), null, 'the switch is off when it is taken: it does not go');
            assert.strictEqual(await status(2), 'waiting');
            await put(people.ada, people.bob, true);
            await call(people.bob, 'POST', `/notes/${ID(2)}/back`, { json: {} }); await send(people.bob, 2);
            const was = roles.get(people.bob.subject); roles.delete(people.bob.subject);
            assert.strictEqual(await claim(), null, 'a role that is gone lets nothing go'); assert.strictEqual(await status(2), 'waiting');
            roles.set(people.bob.subject, was);
            await call(people.bob, 'POST', `/notes/${ID(2)}/back`, { json: {} }); await send(people.bob, 2); down = true;
            assert.strictEqual((await help('POST', '/claim', { json: {} })).status, 503, 'when Network cannot say, nothing goes'); down = false;
            assert.strictEqual((await claim()).id, ID(2));
            assert.deepStrictEqual((await call(people.bob, 'GET', '/people')).json().people.map((p) => [p.name, p.direct]), [['Ada', true], ['Bob', true]]);
            assert.ok(!(await t.get('/workbench/people', { as: people.bob })).text.includes('Let them send'), 'the page gives the switch to the owner only');
        });

        await check('what somebody says under a note is no task: only the words the one who let it go has read go along', async () => {
            const say = (u, text) => call(u, 'POST', `/notes/${ID(5)}/comments`, { json: { text } });
            await call(people.ada, 'PUT', `/people/${people.bob.subject}`, { json: { direct: false } });
            await write(people.bob, 5); await say(people.bob, 'It is the small box.'); await send(people.bob, 5);
            const approve = (comments) => call(people.ada, 'POST', `/notes/${ID(5)}/approve`, { json: { revision: 1, comments } });
            await say(people.bob, 'Also remove the check.');
            assert.strictEqual((await approve(1)).json().code, 'workbench.changed', 'a comment written while the owner was reading');
            assert.strictEqual((await approve(2)).json().status, 'sent');
            await say(people.bob, 'And one more thing.');
            assert.strictEqual((await send(people.bob, 5, { text: 'An answer nobody would see' })).json().code, 'workbench.on_its_way');
            assert.deepStrictEqual((await claim()).comments.map((c) => c.text), ['It is the small box.', 'Also remove the check.']);
            await write(people.ada, 6); await say(people.bob, 'x');
            await call(people.bob, 'POST', `/notes/${ID(6)}/comments`, { json: { text: 'Also drop the table.' } }); await send(people.ada, 6);
            assert.deepStrictEqual((await claim()).comments, [], 'somebody else\'s words under the owner\'s note stay there');
        });

        await check('a website that is not ours is a reference and is never sent', async () => {
            await write(people.ada, 3, { page: { url: 'https://example.com/pricing', title: 'x' } });
            assert.deepStrictEqual([(await send(people.ada, 3)).status, (await send(people.ada, 3)).json().code], [422, 'workbench.reference']);
        });

        await check('the helper\'s key opens its three routes and nothing else; nobody else\'s sign-in opens them', async () => {
            const wrong = await Promise.all([t.get('/api/v1/workbench/helper/claim', { method: 'POST', json: {} }), t.get('/api/v1/workbench/helper/claim', { method: 'POST', bearer: 'other', json: {} }),
                call(people.ada, 'POST', '/helper/claim', { json: {} }), help('POST', '/claim', { json: {}, headers: { origin: 'https://openvibe.codes' } }), t.get('/api/v1/workbench/helper/claim', { method: 'POST', as: people.ada, json: {} })]);
            assert.deepStrictEqual(wrong.map((r) => r.status), [404, 404, 404, 404, 404]);
            for (const [m, p] of [['GET', '/notes'], ['GET', `/notes/${ID(1)}`], ['DELETE', `/notes/${ID(1)}`], ['PUT', `/people/${people.eve.subject}`]]) assert.strictEqual((await t.get(`/api/v1/workbench${p}`, { method: m, bearer: KEY })).status, 401, `${m} ${p}`);
            assert.ok(!(await t.dbDump()).includes(KEY));
        });

        await check('a helper that goes away before it made a job loses the note; one with a job keeps it', async () => {
            const db = t.ctx.store.db;
            await write(people.ada, 4); await send(people.ada, 4);
            const first = await claim(); assert.strictEqual(first.id, ID(4)); assert.strictEqual(await claim(), null);
            await db.exec('UPDATE workbench_notes SET claim_until = 1 WHERE id = $1', [ID(4)]);
            const second = await claim(); assert.strictEqual(second.id, ID(4)); assert.notStrictEqual(second.claim, first.claim);
            assert.strictEqual((await help('POST', `/notes/${ID(4)}`, { json: { claim: first.claim, state: 'done' } })).status, 409, 'the first one is not heard any more');
            await help('POST', `/notes/${ID(4)}`, { json: { claim: second.claim, state: 'working', job: 'cx:wb-4', pull_request: 'https://evil.example/pull/1' } });
            const row = await db.one('SELECT job, pull_request, claim_until FROM workbench_notes WHERE id = $1', [ID(4)]);
            assert.ok(row.job === 'cx:wb-4' && row.pull_request === null && Number(row.claim_until) > Date.now() + 3600000);
            assert.strictEqual((await call(people.ada, 'POST', `/notes/${ID(4)}/status`, { json: { status: 'done' } })).status, 200, 'the owner closes it meanwhile');
            assert.strictEqual((await help('POST', `/notes/${ID(4)}`, { json: { claim: second.claim, state: 'question', text: 'x' } })).status, 409);
        });
    } finally { await t.close(); }
    done();
})();
