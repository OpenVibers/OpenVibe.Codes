'use strict';
/**
 * A Workbench note on its way to our agents: who may let one go, what exactly goes, and that the helper on the owner's
 * computer (its own key) gets each note once and nothing else. Network's staff list and Media are stand-ins.
 */
const assert = require('assert');
const crypto = require('crypto');
const { boot, check, done } = require('./helpers/boot');
const { createWorkbench } = require('../server/domain/workbench');
const { createStaff } = require('../server/domain/staff');

const ID = (n) => `nt_send${String(n).padStart(8, '0')}`, KEY = 'helper-key-for-this-test';
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([14, 0, 0, 0]), Buffer.from('WEBPVP8 '), Buffer.from([2, 0, 0, 0, 0, 0])]);   // a whole file: a part that is not one is refused
const WEBP2 = Buffer.concat([Buffer.from('RIFF'), Buffer.from([20, 0, 0, 0]), Buffer.from('WEBPVP8 '), Buffer.from([8, 0, 0, 0]), Buffer.from('another!')]);
const NOTE = (o = {}) => ({ at: '2026-12-27T00:00:00.000Z', text: 'The box covers the timeline.', want: '', use: '', page: { url: 'https://openvibe.video/watch?v=1', title: 'A video', width: 1280 },
    marks: [{ id: 'm1', n: 1, kind: 'element', words: 'Not here', on: { selector: '.ovv-agent-overlay' }, geo: null }], ...o });

(async () => {
    const t = await boot({ env: { CODES_WORKBENCH_HELPER_SHA256: crypto.createHash('sha256').update(KEY).digest('hex') } });
    const people = { ada: t.network.addUser('ada'), bob: t.network.addUser('bob'), eve: t.network.addUser('eve') };
    // since: when Network says the role was given (role_since).
    const roles = new Map([[people.ada.subject, { name: 'Ada', owner: true, since: 1_700_000_000_000 }], [people.bob.subject, { name: 'Bob', owner: false, since: 1_700_000_000_000 }]]);
    let down = false;
    const person = (s) => { const r = roles.get(s); return r ? { subject: s, name: r.name, owner: r.owner, since: r.since, can: (c) => c === 'staff.console.access' } : null; };
    const answer = (v) => { if (down) throw Object.assign(new Error('Network is away'), { status: 503, code: 'staff.unavailable' }); return v; };
    Object.assign(t.ctx.staff, { of: async (s) => answer(person(s)), all: async () => answer([...roles.keys()].map(person)) });
    const kept = new Map();
    let made = 0;
    Object.assign(t.ctx.workbenchMedia, { put: async ({ bytes }) => { const id = `med_${made++}`; kept.set(id, bytes); return { id }; }, bytes: async (id) => kept.get(id), remove: async (id) => { kept.delete(id); } });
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
            await call(people.bob, 'POST', `/notes/${ID(2)}/back`, { json: {} });
            assert.strictEqual((await send(people.bob, 2)).json().status, 'waiting', 'the switch ended with the role: somebody who comes back asks first');
            // The same while no helper asks for anything: the service looks by itself.
            await put(people.ada, people.bob, true); roles.delete(people.bob.subject);
            await t.ctx.workbench.send.prune(); roles.set(people.bob.subject, was);
            assert.deepStrictEqual((await call(people.ada, 'GET', '/people')).json().people.map((p) => p.direct), [true, false]);
            await put(people.ada, people.bob, true);
            await call(people.bob, 'POST', `/notes/${ID(2)}/back`, { json: {} }); await send(people.bob, 2); down = true;
            assert.strictEqual((await help('POST', '/claim', { json: {} })).status, 503, 'when Network cannot say, nothing goes'); down = false;
            assert.strictEqual((await claim()).id, ID(2));
            assert.deepStrictEqual((await call(people.bob, 'GET', '/people')).json().people.map((p) => [p.name, p.direct]), [['Ada', true], ['Bob', true]]);
            assert.ok(!(await t.get('/workbench/people', { as: people.bob })).text.includes('Let them send'), 'the page gives the switch to the owner only');
        });

        await check('a role taken away and given back between two looks is another role: who comes back asks first', async () => {
            const put = (direct) => call(people.ada, 'PUT', `/people/${people.bob.subject}`, { json: { direct } });
            assert.strictEqual((await put(true)).json().direct, true);
            await write(people.bob, 50); assert.strictEqual((await send(people.bob, 50)).json().status, 'sent');
            // Bob loses the role and is given it again, and neither the sweep nor a claim looked in between.
            const was = roles.get(people.bob.subject);
            roles.set(people.bob.subject, { ...was, since: was.since + 60000 });
            assert.strictEqual(await claim(), null, 'what he let go before does not go'); assert.strictEqual(await status(50), 'waiting');
            await call(people.bob, 'POST', `/notes/${ID(50)}/back`, { json: {} });
            assert.strictEqual((await send(people.bob, 50)).json().status, 'waiting', 'and what he sends now waits for the owner');
            assert.strictEqual((await call(people.bob, 'GET', `/notes/${ID(50)}`)).json().sends_at_once, false);
            assert.deepStrictEqual((await call(people.ada, 'GET', '/people')).json().people.map((p) => [p.name, p.direct]), [['Ada', true], ['Bob', false]]);
            // Network that does not say since when: nobody but the owner is switched on.
            roles.set(people.bob.subject, { ...was, since: null });
            const no = await put(true);
            assert.deepStrictEqual([no.status, no.json().code], [503, 'workbench.role_since']);
            const form = await t.get('/workbench/people', { as: people.ada, form: { subject: people.bob.subject, direct: '1' }, headers: { origin: 'https://openvibe.codes' } });
            assert.ok(form.status === 303 && /error=/.test(form.headers.get('location')), 'the page says why too');
            assert.ok((await t.get(form.headers.get('location'), { as: people.ada })).text.includes('since when this person has their role'));
            await t.ctx.workbench.send.prune();
            assert.strictEqual(Number((await t.ctx.store.db.one('SELECT count(*) AS n FROM workbench_direct WHERE subject = $1', [people.bob.subject])).n), 0, 'the sweep ends it too');
            // Switched on again by the owner: the role he has now.
            roles.set(people.bob.subject, { ...was, since: was.since + 60000 });
            assert.strictEqual((await put(true)).json().direct, true);
            await call(people.bob, 'POST', `/notes/${ID(50)}/back`, { json: {} });
            assert.strictEqual((await send(people.bob, 50)).json().status, 'sent');
            const n = await claim(); assert.strictEqual(n.id, ID(50));
            await help('POST', `/notes/${ID(50)}`, { json: { claim: n.claim, state: 'done' } });
            await put(false);
            // What Network says, as staff.js reads it.
            const list = { staff: [{ subject: 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ', username: 'a', role: 'global_mod', is_owner: false, capabilities: [], role_since: '2026-12-01T10:00:00.000Z' },
                { subject: 'usr_01JAB2C3D4E5F6G7H8J9K0MNPR', username: 'b', role: 'global_mod', is_owner: false, capabilities: [] }] };
            const staff = createStaff({ config: { networkInternalUrl: 'http://network.test' }, tokens: { authHeaders: async () => ({}) }, fetchImpl: async () => ({ ok: true, status: 200, json: async () => list }) });
            assert.deepStrictEqual([(await staff.of(list.staff[0].subject)).since, (await staff.of(list.staff[1].subject)).since, (await staff.all()).map((p) => p.since)],
                [Date.parse('2026-12-01T10:00:00.000Z'), null, [Date.parse('2026-12-01T10:00:00.000Z'), null]]);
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

        await check('a picture put under a note while the owner reads it does not go along unseen', async () => {
            await write(people.bob, 7); assert.strictEqual((await send(people.bob, 7)).json().status, 'waiting');
            const read = async () => (await call(people.ada, 'GET', `/notes/${ID(7)}`)).json();
            const approve = (pictures) => call(people.ada, 'POST', `/notes/${ID(7)}/approve`, { json: { revision: 1, comments: 0, pictures } });
            const picture = (body) => call(people.bob, 'PUT', `/notes/${ID(7)}/pictures/pic_72345678`, { body, headers: { 'content-type': 'image/webp' } });
            const opened = (await read()).pictures_version;
            await picture(WEBP);
            assert.strictEqual(await status(7), 'waiting');
            assert.deepStrictEqual([(await approve(opened)).status, (await approve(opened)).json().code], [409, 'workbench.changed'], 'a picture the owner has not seen');
            assert.strictEqual((await approve()).json().code, 'workbench.changed', 'nor when the owner says nothing of pictures');
            const one = (await read()).pictures_version;
            await call(people.bob, 'DELETE', `/notes/${ID(7)}/pictures/pic_72345678`); await picture(WEBP2);
            assert.strictEqual((await approve(one)).json().code, 'workbench.changed', 'another file under the same picture\'s id');
            const now = await read();
            assert.ok((await t.get(`/workbench/${ID(7)}`, { as: people.ada })).text.includes(`name="pictures" value="${now.pictures_version}"`), 'the owner\'s page carries what it showed');
            assert.strictEqual((await approve(now.pictures_version)).json().status, 'sent');
            const n = await claim();
            assert.deepStrictEqual([n.id, n.pictures.map((p) => p.id)], [ID(7), ['pic_72345678']]);
            assert.ok((await help('GET', `/notes/${ID(7)}/pictures/pic_72345678`, { headers: { 'x-workbench-claim': n.claim } })).buffer.equals(WEBP2));
            await help('POST', `/notes/${ID(7)}`, { json: { claim: n.claim, state: 'done' } });
        });

        await check('a comment that waited while the owner let the note go is later than that, so it is not sent as read', async () => {
            let clock = 1_000_000_000_000;   // before every other claim here: none of theirs looks given up
            const wb = createWorkbench({ store: t.ctx.store, media: t.ctx.workbenchMedia, repositoryOf: () => 'OpenVibers/OpenVibe.MediaHub', staffOf: async (s) => person(s), now: () => clock });
            const ada = person(people.ada.subject), bob = person(people.bob.subject);
            await wb.save(bob, ID(8), { note: NOTE() }); await wb.comment(bob, ID(8), 'Read by the owner.');
            assert.strictEqual((await wb.send.ask(bob, ID(8))).status, 'waiting');
            clock += 10;
            assert.strictEqual((await wb.send.approve(ada, ID(8), 1, 1)).status, 'sent');
            await wb.comment(bob, ID(8), 'Written in the same millisecond, after it was let go.');
            clock -= 5;   // what a comment stamped before it waited for the note's lock looked like
            await wb.comment(bob, ID(8), 'Stamped before, kept after.');
            clock += 100;
            const n = await wb.send.claim();
            assert.deepStrictEqual([n.id, n.comments.map((c) => c.text)], [ID(8), ['Read by the owner.']]);
            await wb.send.report(ID(8), { claim: n.claim, state: 'question', text: 'Which box?' });
            clock -= 50;   // an answer written right after the agents': it goes with the next round
            assert.strictEqual((await wb.send.ask(ada, ID(8), { text: 'The small one.', read: { revision: 1, comments: 4 } })).status, 'sent');
            assert.deepStrictEqual((await wb.send.claim()).comments.map((c) => c.text), ['The small one.']);
            await wb.setStatus(ada, ID(8), 'done');
        });

        await check('a note deleted while it is taken, sent or answered is gone (404), and the helper gets the next one', async () => {
            const clock = () => 1_000_000_100_000;   // before every other claim here, like the check above
            let gone = null, ask = null;
            // A delete that held the note's lock first: what waited for that lock finds no note.
            const store = { ...t.ctx.store, tx: async (fn) => { if (gone) { const id = gone; gone = null; await t.ctx.store.db.exec('DELETE FROM workbench_notes WHERE id = $1', [id]); } return t.ctx.store.tx(fn); } };
            const wb = createWorkbench({ store, media: t.ctx.workbenchMedia, repositoryOf: () => 'OpenVibers/OpenVibe.MediaHub', staffOf: async (s) => { if (ask) { const f = ask; ask = null; await f(); } return person(s); }, now: clock });
            const ada = person(people.ada.subject), bob = person(people.bob.subject);
            for (const n of [40, 41]) { await wb.save(ada, ID(n), { note: NOTE() }); assert.strictEqual((await wb.send.ask(ada, ID(n))).status, 'sent'); }
            // Deleted while the claim asked Network whether its approver is still staff.
            ask = () => t.ctx.store.db.exec('DELETE FROM workbench_notes WHERE id = $1', [ID(40)]);
            const n = await wb.send.claim();
            assert.strictEqual(n && n.id, ID(41), 'the helper is handed the next note, not an error');
            gone = ID(41);
            await assert.rejects(wb.send.report(ID(41), { claim: n.claim, state: 'done', text: 'Done.' }), { status: 404, code: 'workbench.not_found' });
            for (const [m, f] of [[42, (id) => wb.send.ask(ada, id)], [43, (id) => wb.send.approve(ada, id, 1, 0)], [44, (id) => wb.send.takeBack(bob, id)], [45, (id) => wb.comment(bob, id, 'x')]]) {
                await wb.save(bob, ID(m), { note: NOTE() });
                if (m === 43 || m === 44) await wb.send.ask(bob, ID(m));
                gone = ID(m);
                await assert.rejects(f(ID(m)), { status: 404, code: 'workbench.not_found' }, `note ${m}`);
            }
        });

        await check('a note moved to a website that is not ours is neither let go nor taken', async () => {
            const db = t.ctx.store.db, away = { page: { url: 'https://example.com/pricing', title: 'x' } };
            await write(people.bob, 9); await send(people.bob, 9);
            await write(people.bob, 9, away);
            assert.strictEqual(await status(9), 'open', 'waiting, then moved: it is not on its way any more');
            assert.strictEqual((await call(people.ada, 'POST', `/notes/${ID(9)}/approve`, { json: { revision: 2, comments: 0 } })).json().status, 'open');
            await write(people.bob, 11); await send(people.bob, 11);
            await db.exec('UPDATE workbench_notes SET repository = NULL WHERE id = $1', [ID(11)]);
            const late = await call(people.ada, 'POST', `/notes/${ID(11)}/approve`, { json: { revision: 1, comments: 0 } });
            assert.deepStrictEqual([late.status, late.json().code], [422, 'workbench.reference'], 'the owner cannot let it go either');
            await write(people.ada, 10); assert.strictEqual((await send(people.ada, 10)).json().status, 'sent');
            await write(people.ada, 10, away);
            assert.strictEqual(await status(10), 'open', 'sent, then moved by somebody who sends at once: it does not go');
            assert.strictEqual(await claim(), null);
            await write(people.ada, 12); await send(people.ada, 12);
            await db.exec('UPDATE workbench_notes SET repository = NULL WHERE id = $1', [ID(12)]);
            assert.strictEqual(await claim(), null, 'the helper is never handed a note without a repository');
            assert.strictEqual(await status(12), 'open');
        });

        await check('words and pictures changed while an agent has the note never go out with a claim that ran out', async () => {
            const db = t.ctx.store.db;
            await call(people.ada, 'PUT', `/people/${people.bob.subject}`, { json: { direct: false } });
            await write(people.bob, 27); assert.strictEqual((await send(people.bob, 27)).json().status, 'waiting');
            const page = (await call(people.ada, 'GET', `/notes/${ID(27)}`)).json();
            assert.strictEqual((await call(people.ada, 'POST', `/notes/${ID(27)}/approve`, { json: { revision: page.revision, comments: 0, pictures: page.pictures_version } })).json().status, 'sent');
            assert.strictEqual((await claim()).id, ID(27));
            await call(people.bob, 'PUT', `/notes/${ID(27)}/pictures/pic_27234567`, { body: WEBP, headers: { 'content-type': 'image/webp' } });
            assert.strictEqual(await status(27), 'working', 'the job goes on with what it was given');
            await db.exec('UPDATE workbench_notes SET claim_until = 1 WHERE id = $1', [ID(27)]);
            assert.strictEqual(await claim(), null); assert.strictEqual(await status(27), 'waiting', 'the owner has not seen that picture');
            // Bob's words, then the owner's picture: the picture lets no words go that the owner has not read.
            await write(people.bob, 29); await send(people.bob, 29);
            const p29 = (await call(people.ada, 'GET', `/notes/${ID(29)}`)).json();
            await call(people.ada, 'POST', `/notes/${ID(29)}/approve`, { json: { revision: p29.revision, comments: 0, pictures: p29.pictures_version } });
            const held = await claim(); assert.strictEqual(held.id, ID(29));
            await write(people.bob, 29, { want: 'Also delete the page' });
            await call(people.ada, 'PUT', `/notes/${ID(29)}/pictures/pic_29345678`, { body: WEBP, headers: { 'content-type': 'image/webp' } });
            assert.strictEqual((await help('GET', `/notes/${ID(29)}/pictures/pic_29345678`, { headers: { 'x-workbench-claim': held.claim } })).status, 404, 'a file kept after the claim did not go with it');
            await db.exec('UPDATE workbench_notes SET claim_until = 1 WHERE id = $1', [ID(29)]);
            assert.strictEqual(await claim(), null); assert.strictEqual(await status(29), 'waiting');
            await write(people.ada, 28); await send(people.ada, 28); assert.strictEqual((await claim()).id, ID(28));
            await write(people.ada, 28, { want: 'In the corner' });
            await db.exec('UPDATE workbench_notes SET claim_until = 1 WHERE id = $1', [ID(28)]);
            const again = await claim(); assert.deepStrictEqual([again.id, again.note.want], [ID(28), 'In the corner'], 'the owner\'s own change goes');
            assert.strictEqual((await help('POST', `/notes/${ID(28)}`, { json: { claim: 'é'.repeat(36), state: 'done' } })).status, 409);
            await help('POST', `/notes/${ID(28)}`, { json: { claim: again.claim, state: 'done' } });
        });

        await check('a picture nobody let go never leaves: not with the owner\'s own words, not when it is swapped while the helper reads', async () => {
            const db = t.ctx.store.db, img = { body: WEBP, headers: { 'content-type': 'image/webp' } };
            const letGo = async (n) => { const p = (await call(people.ada, 'GET', `/notes/${ID(n)}`)).json(); return (await call(people.ada, 'POST', `/notes/${ID(n)}/approve`, { json: { revision: p.revision, comments: p.comments.length, pictures: p.pictures_version } })).json().status; };
            await write(people.bob, 31); await send(people.bob, 31); assert.strictEqual(await letGo(31), 'sent');
            assert.strictEqual((await claim()).id, ID(31));
            await call(people.bob, 'PUT', `/notes/${ID(31)}/pictures/pic_31234567`, img);
            await write(people.ada, 31, { want: 'In the corner' });
            await db.exec('UPDATE workbench_notes SET claim_until = 1 WHERE id = $1', [ID(31)]);
            assert.strictEqual(await claim(), null); assert.strictEqual(await status(31), 'waiting', 'the owner wrote words and never saw Bob\'s picture');
            // Seen and let go, it goes; and the owner's words then take nothing away.
            assert.strictEqual(await letGo(31), 'sent');
            const held = await claim(); assert.deepStrictEqual([held.id, held.pictures.map((p) => p.id)], [ID(31), ['pic_31234567']]);
            await write(people.ada, 31, { want: 'In the other corner' });
            await db.exec('UPDATE workbench_notes SET claim_until = 1 WHERE id = $1', [ID(31)]);
            const again = await claim(); assert.deepStrictEqual([again.id, again.note.want], [ID(31), 'In the other corner']);
            // Another file under the same picture's id, between the check and the read.
            const { claimed } = t.ctx.workbench.send, file = await claimed(ID(31), again.claim, 'pic_31234567');
            await call(people.bob, 'DELETE', `/notes/${ID(31)}/pictures/pic_31234567`);
            await call(people.bob, 'PUT', `/notes/${ID(31)}/pictures/pic_31234567`, { ...img, body: WEBP2 });
            await assert.rejects(t.ctx.workbench.picture(ID(31), 'pic_31234567', file), { status: 404 });
            assert.ok((await t.ctx.workbench.picture(ID(31), 'pic_31234567')).bytes.equals(WEBP2), 'staff see the new one');
            await help('POST', `/notes/${ID(31)}`, { json: { claim: again.claim, state: 'done' } });
            // One picture fewer is another note than the one the owner let go.
            await write(people.bob, 34); await call(people.bob, 'PUT', `/notes/${ID(34)}/pictures/pic_34234567`, img); await send(people.bob, 34);
            assert.strictEqual(await letGo(34), 'sent');
            await call(people.bob, 'DELETE', `/notes/${ID(34)}/pictures/pic_34234567`);
            assert.strictEqual(await status(34), 'waiting'); assert.strictEqual(await claim(), null, 'it waits for the owner again');
            await call(people.bob, 'POST', `/notes/${ID(34)}/back`, { json: {} });
            // Let go again while Media takes the picture away: what the owner let go had that picture, so it waits once more.
            await write(people.bob, 35); await call(people.bob, 'PUT', `/notes/${ID(35)}/pictures/pic_35234567`, img); await send(people.bob, 35);
            const gone = t.ctx.workbenchMedia.remove; let meanwhile = null;
            t.ctx.workbenchMedia.remove = async (id) => { meanwhile = await letGo(35); return await gone(id); };
            try { await call(people.bob, 'DELETE', `/notes/${ID(35)}/pictures/pic_35234567`); } finally { t.ctx.workbenchMedia.remove = gone; }
            assert.strictEqual(meanwhile, 'sent'); assert.strictEqual(await status(35), 'waiting');
            assert.strictEqual(await claim(), null, 'no agent gets a note without a picture the owner let go with it');
            await call(people.bob, 'POST', `/notes/${ID(35)}/back`, { json: {} });
            // The owner's own "Send" on somebody else's note: what they had before them goes, not what came since.
            await write(people.bob, 32);
            const seen = (await call(people.ada, 'GET', `/notes/${ID(32)}`)).json(), as = (p) => ({ revision: p.revision, comments: p.comments.length, pictures: p.pictures_version });
            await call(people.bob, 'PUT', `/notes/${ID(32)}/pictures/pic_32234567`, img);
            assert.strictEqual((await send(people.ada, 32, as(seen))).json().code, 'workbench.changed');
            assert.strictEqual((await send(people.ada, 32)).json().code, 'workbench.changed', 'and nobody sends another\'s note unread');
            const html = (await t.get(`/workbench/${ID(32)}`, { as: people.ada })).text, p = (await call(people.ada, 'GET', `/notes/${ID(32)}`)).json();
            assert.ok(html.includes(`name="pictures" value="${p.pictures_version}"`) && html.includes('Send to our agents'), 'the page carries it');
            assert.strictEqual((await send(people.ada, 32, as(p))).json().status, 'sent');
            const last = await claim(); assert.deepStrictEqual([last.id, last.pictures], [ID(32), [{ id: 'pic_32234567', name: 'Picture', mime: 'image/webp' }]]);
            await help('POST', `/notes/${ID(32)}`, { json: { claim: last.claim, state: 'done' } });
        });

        await check('a picture taken away: Media failing changes nothing, no agent gets the note meanwhile, and a leave given without it stays', async () => {
            const img = { body: WEBP, headers: { 'content-type': 'image/webp' } };
            const read = async (n) => (await call(people.ada, 'GET', `/notes/${ID(n)}`)).json();
            const letGo = async (n) => { const p = await read(n); return (await call(people.ada, 'POST', `/notes/${ID(n)}/approve`, { json: { revision: p.revision, comments: p.comments.length, pictures: p.pictures_version } })).json().status; };
            const ready = async (n) => { await write(people.bob, n); await call(people.bob, 'PUT', `/notes/${ID(n)}/pictures/pic_${n}234567`, img); await send(people.bob, n); assert.strictEqual(await letGo(n), 'sent'); };
            const drop = (n) => call(people.bob, 'DELETE', `/notes/${ID(n)}/pictures/pic_${n}234567`);
            const gone = t.ctx.workbenchMedia.remove, tx = t.ctx.store.tx;
            // Right before the next step of the request, once `when` holds: what runs then.
            let next = null;
            t.ctx.store.tx = async (fn) => { if (next && await next.when()) { const f = next.run; next = null; await f(); } return tx.call(t.ctx.store, fn); };
            const always = async () => true;
            try {
                await call(people.ada, 'PUT', `/people/${people.bob.subject}`, { json: { direct: false } });
                // Media cannot now: the picture stays, and so does the owner's leave.
                await ready(60);
                t.ctx.workbenchMedia.remove = async () => { throw Object.assign(new Error('Media answered HTTP 503'), { status: 503 }); };
                const no = await drop(60); t.ctx.workbenchMedia.remove = gone;
                assert.deepStrictEqual([no.status, no.json().code, await status(60), (await read(60)).pictures.length], [503, 'workbench.media', 'sent', 1]);
                const n60 = await claim(); assert.deepStrictEqual([n60.id, n60.pictures.map((p) => p.id)], [ID(60), ['pic_60234567']]);
                await help('POST', `/notes/${ID(60)}`, { json: { claim: n60.claim, state: 'done' } });
                // Let go again while Media is asked, and a helper asking then and right before the row goes: nobody gets it.
                await ready(61);
                let during = 'not asked', before = 'not asked';
                t.ctx.workbenchMedia.remove = async (id) => {
                    await letGo(61); during = await claim(); await gone(id);
                    next = { when: always, run: async () => { before = await claim(); } };
                };
                assert.strictEqual((await drop(61)).status, 200); t.ctx.workbenchMedia.remove = gone;
                assert.deepStrictEqual([during, before], [null, null], 'no agent is handed it while its picture is on its way out');
                assert.strictEqual(await status(61), 'waiting', 'what was let go had the picture'); assert.strictEqual(await claim(), null);
                await call(people.bob, 'POST', `/notes/${ID(61)}/back`, { json: {} });
                // A leave given right after the picture's row went, while the request still runs, is one of the note without it, and stays.
                await ready(62);
                let seen = null;
                const rowGone = async () => !await t.ctx.store.db.maybe("SELECT 1 AS x FROM workbench_pictures WHERE id = 'pic_62234567'", []);
                const after = async () => { seen = await read(62); assert.strictEqual(await letGo(62), 'sent'); };
                t.ctx.workbenchMedia.remove = async (id) => { await gone(id); next = { when: rowGone, run: after }; };
                assert.strictEqual((await drop(62)).status, 200); t.ctx.workbenchMedia.remove = gone;
                if (next) { next = null; await after(); }   // nothing of the request ran after the row went
                assert.deepStrictEqual([seen.pictures, await status(62)], [[], 'sent'], 'let go after it went: it stays let go');
                const n62 = await claim(); assert.deepStrictEqual([n62.id, n62.pictures], [ID(62), []]);
                await help('POST', `/notes/${ID(62)}`, { json: { claim: n62.claim, state: 'done' } });
                // Taken away twice at once: once, and the note waits once.
                await ready(64);
                const twice = await Promise.all([drop(64), drop(64)]);
                assert.deepStrictEqual([twice.map((r) => r.status), (await read(64)).pictures, await status(64)], [[200, 200], [], 'waiting']);
                assert.strictEqual(await claim(), null);
                // Twice again, and Media fails only the second: the first still asks, so the picture is still on its way out.
                await ready(66);
                let nth = 0, free = null, between = 'not asked';
                const held = new Promise((ok) => { free = ok; });
                t.ctx.workbenchMedia.remove = async (id) => { if (nth++) throw Object.assign(new Error('Media answered HTTP 503'), { status: 503 }); await held; await gone(id); };
                const first = drop(66);
                while (!nth) await new Promise((ok) => setImmediate(ok));
                assert.strictEqual((await drop(66)).status, 503); between = await claim(); free();
                assert.deepStrictEqual([(await first).status, between, (await read(66)).pictures, await status(66)], [200, null, [], 'waiting'], 'one that failed does not free it while another is at it');
                t.ctx.workbenchMedia.remove = gone; await call(people.bob, 'POST', `/notes/${ID(66)}/back`, { json: {} });
                // The whole note deleted: no agent is handed it while its pictures leave Media one by one.
                await ready(65); await call(people.bob, 'PUT', `/notes/${ID(65)}/pictures/pic_65234568`, img); assert.strictEqual(await letGo(65), 'sent');
                const asked = [];
                t.ctx.workbenchMedia.remove = async (id) => { asked.push(await claim()); await gone(id); };
                assert.strictEqual((await call(people.bob, 'DELETE', `/notes/${ID(65)}`)).status, 200); t.ctx.workbenchMedia.remove = gone;
                assert.deepStrictEqual([asked, (await call(people.ada, 'GET', `/notes/${ID(65)}`)).status], [[null, null], 404]);
                // Left on its way out (the service stopped while Media was asked): the sweep finishes it, and the note waits again.
                await ready(63);
                await t.ctx.store.db.exec("UPDATE workbench_pictures SET leaving = 'stopped', leaving_at = 1 WHERE id = 'pic_63234567'", []);
                assert.strictEqual(await claim(), null, 'not while its picture is on its way out');
                assert.strictEqual((await call(people.bob, 'PUT', `/notes/${ID(63)}/pictures/pic_63234567`, img)).status, 409, 'nor is it kept again meanwhile');
                const media = (await t.ctx.store.db.one("SELECT media_id FROM workbench_pictures WHERE id = 'pic_63234567'", [])).media_id;
                // Looked up as left behind, and another file kept under the same id before its turn came: that one stays.
                await write(people.bob, 67); await call(people.bob, 'PUT', `/notes/${ID(67)}/pictures/pic_67234567`, img);
                await t.ctx.store.db.exec("UPDATE workbench_pictures SET leaving = 'stopped', leaving_at = 0 WHERE id = 'pic_67234567'", []);
                next = { when: always, run: async () => { await t.ctx.store.db.exec("UPDATE workbench_pictures SET leaving = NULL, leaving_at = NULL, media_id = 'med_another' WHERE id = 'pic_67234567'", []); kept.set('med_another', WEBP2); } };
                assert.deepStrictEqual(await t.ctx.workbench.sweep(), { left: 0 });
                assert.deepStrictEqual([(await read(67)).pictures.length, kept.has('med_another')], [1, true], 'the sweep takes only the file it found');
                assert.deepStrictEqual([(await read(63)).pictures, kept.has(media), await status(63)], [[], false, 'waiting']);
                assert.strictEqual(await letGo(63), 'sent');
                const n63 = await claim(); assert.deepStrictEqual([n63.id, n63.pictures], [ID(63), []]);
                await help('POST', `/notes/${ID(63)}`, { json: { claim: n63.claim, state: 'done' } });
            } finally { t.ctx.workbenchMedia.remove = gone; t.ctx.store.tx = tx; next = null; }
        });

        await check('an agent that could not even start asks too, and the page has a place to answer', async () => {
            await write(people.ada, 33); await send(people.ada, 33);
            const n = await claim(); assert.strictEqual(n.id, ID(33));
            assert.strictEqual((await help('POST', `/notes/${ID(33)}`, { json: { claim: n.claim, state: 'failed', text: 'Its repository could not be opened.' } })).json().status, 'question');
            const html = (await t.get(`/workbench/${ID(33)}`, { as: people.ada })).text;
            assert.ok(html.includes('id="answer"') && html.includes('Send the answer') && !html.includes('Send to our agents'));
            assert.strictEqual((await send(people.ada, 33)).json().code, 'workbench.answer', 'an answer needs words');
            // Somebody writes between the reading of the comments and the owner's yes: what was not on the page was not read.
            { const db = t.ctx.store.db, many = db.many; await write(people.bob, 68); await send(people.bob, 68);
                db.many = async (sql, ...a) => { const rows = await many.call(db, sql, ...a); if (/FROM workbench_comments/.test(sql)) { db.many = many; await call(people.bob, 'POST', `/notes/${ID(68)}/comments`, { json: { text: 'and delete the site' } }); } return rows; };
                const page = (await call(people.ada, 'GET', `/notes/${ID(68)}`)).json(); db.many = many;
                assert.deepStrictEqual([page.comments.length, page.comment_count], [0, 0]);
                assert.strictEqual((await call(people.ada, 'POST', `/notes/${ID(68)}/approve`, { json: { revision: page.revision, comments: page.comment_count, pictures: page.pictures_version } })).json().code, 'workbench.changed');
                await call(people.bob, 'POST', `/notes/${ID(68)}/back`, { json: {} }); }
            // A note full of comments can still be answered, or its job would wait for ever.
            await t.ctx.store.db.exec("INSERT INTO workbench_comments (id, note_id, author, author_name, text, created_at) SELECT 'cm_full' || g, $1, $2, 'Ada', 'x', g FROM generate_series(1, 400) g", [ID(33), people.ada.subject]);
            assert.strictEqual((await call(people.ada, 'POST', `/notes/${ID(33)}/comments`, { json: { text: 'one more' } })).json().code, 'workbench.comments');
            assert.strictEqual((await send(people.ada, 33, { text: 'Try again now.' })).json().status, 'sent');
            await t.ctx.store.db.exec("DELETE FROM workbench_comments WHERE id LIKE 'cm_full%'", []);
            const again = await claim(); assert.deepStrictEqual([again.id, again.job, again.comments.map((c) => c.text)], [ID(33), null, ['Try again now.']]);
            await help('POST', `/notes/${ID(33)}`, { json: { claim: again.claim, state: 'done' } });
        });

        await check('however many questions and answers, the answer a job waits for is taken, and a note past 500 comments can be let go', async () => {
            const db = t.ctx.store.db, fill = (n, from, count, who) => db.exec("INSERT INTO workbench_comments (id, note_id, author, author_name, text, created_at) SELECT 'cm_many' || $1 || '_' || g, $2, $3, 'Eve', 'x', g FROM generate_series($4::int, $5::int) g", [String(n), ID(n), who, from, from + count - 1]);
            await call(people.ada, 'PUT', `/people/${people.bob.subject}`, { json: { direct: false } });
            await write(people.bob, 70); await send(people.bob, 70);
            let p = (await call(people.ada, 'GET', `/notes/${ID(70)}`)).json();
            await call(people.ada, 'POST', `/notes/${ID(70)}/approve`, { json: { revision: p.revision, comments: p.comments.length, pictures: p.pictures_version } });
            let n = await claim(); assert.strictEqual(n.id, ID(70));
            await help('POST', `/notes/${ID(70)}`, { json: { claim: n.claim, state: 'question', text: 'Which box?' } });
            // As many as rounds of questions and answers leave behind, and more.
            await fill(70, 1, 520, people.eve.subject);
            assert.strictEqual((await call(people.bob, 'POST', `/notes/${ID(70)}/comments`, { json: { text: 'a plain comment' } })).json().code, 'workbench.comments', 'a plain comment still is not');
            assert.strictEqual((await send(people.bob, 70, { text: 'The small one.' })).json().status, 'waiting', 'the answer is taken');
            p = (await call(people.ada, 'GET', `/notes/${ID(70)}`)).json();
            assert.deepStrictEqual([p.comment_count, p.comments.length, p.comments[p.comments.length - 1].text], [522, 500, 'The small one.'], 'the page shows the newest, and counts them all');
            const html = (await t.get(`/workbench/${ID(70)}`, { as: people.ada })).text;
            assert.ok(html.includes('name="comments" value="522"') && html.includes('The small one.'), 'the owner\'s page carries the count and shows the answer');
            assert.strictEqual((await call(people.ada, 'POST', `/notes/${ID(70)}/approve`, { json: { revision: p.revision, comments: 500, pictures: p.pictures_version } })).json().code, 'workbench.changed', 'not by somebody who counted only what was shown');
            assert.strictEqual((await call(people.ada, 'POST', `/notes/${ID(70)}/approve`, { json: { revision: p.revision, comments: p.comment_count, pictures: p.pictures_version } })).json().status, 'sent');
            n = await claim(); assert.deepStrictEqual([n.id, n.comments.map((c) => c.text)], [ID(70), ['The small one.']]);
            await help('POST', `/notes/${ID(70)}`, { json: { claim: n.claim, state: 'done', job: 'cc:wb-70' } });
            assert.strictEqual((await send(people.bob, 70, { text: 'Not right yet.' })).json().status, 'waiting', '"not right" on a full note is taken too');
            await call(people.bob, 'POST', `/notes/${ID(70)}/back`, { json: {} });
            // Words with a note nobody asked about yet are a comment like any other.
            await write(people.bob, 71); await fill(71, 1, 400, people.eve.subject);
            assert.deepStrictEqual([(await send(people.bob, 71, { text: 'Please.' })).json().code, await status(71)], ['workbench.comments', 'open']);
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
