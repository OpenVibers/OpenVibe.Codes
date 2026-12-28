'use strict';
/**
 * The task bridge (plan new 268): off by default (404); owner-scoped; notices carry only ids and kinds; at most 6 live
 * leases; a body only to a live claim; progress renews the lease; a result needs the exact revision and run evidence;
 * a lease that ran out returns the task to the queue and its old claim stops counting; every request is idempotent and
 * no claim is ever stored. Admission is atomic at the open-task cap; the owner's view never hides an open task behind
 * history and counts every state; a retried or late claim answers the same receipt, also after a restart, and never
 * extends a lease; a revision is an integer; the budgets count the verified owner, not the address.
 */
const assert = require('node:assert/strict');
const { boot, check, done } = require('./helpers/boot');
const { createStore } = require('../server/db');
const { testDb } = require('./helpers/db');
const http = require('node:http');
const express = require('express');
const { createTaskBridge, MAX_LEASES, LEASE_MS } = require('../server/domain/task-bridge');
const { createTaskBridgeApi } = require('../server/http/task-bridge-api');

const ADA = 'usr_01JADA0000000000000000000A';
const BO = 'usr_01JB000000000000000000000B';
const CY = 'usr_01JC000000000000000000000C';
const DI = 'usr_01JD000000000000000000000D';
const EVE = 'usr_01JE000000000000000000000E';
const SECRET = 'bridge-test-secret-'.repeat(3);
const ON = { CODES_TASK_BRIDGE_ENABLED: '1', CODES_TASK_BRIDGE_SECRET: SECRET };

(async () => {
    // The domain on its own clock: leases run out.
    const testdb = await testDb();
    let NOW = Date.parse('2026-12-22T09:00:00Z');
    const store = createStore(testdb.db, { now: () => NOW });
    const bridge = createTaskBridge({ store, now: () => NOW, secret: SECRET });
    const LIMITS_NOW = Date.parse('2026-12-22T09:00:30Z');
    const off = await boot({});
    const t = await boot({ env: ON, actorLimits: true, limitsNow: () => LIMITS_NOW });
    try {
        await check('a lease that runs out puts the task back; its old claim and revision stop counting', async () => {
            const { task } = await bridge.add(ADA, { kind: 'build', role: 'builder', instruction: 'Add a test', allowed_paths: ['server/'] });
            const first = (await bridge.claim(ADA, { request_id: 'c1' })).leases[0];
            assert.equal(first.revision, 1);
            NOW += LEASE_MS - 1000;
            await bridge.progress(ADA, task.id, { claim: first.claim, revision: 1, note: 'halfway', request_id: 'p1' });
            NOW += LEASE_MS - 1000;
            assert.equal((await bridge.body(ADA, task.id, first.claim)).instruction, 'Add a test', 'progress renewed the lease');
            NOW += LEASE_MS;
            assert.equal((await bridge.list(ADA)).pending[0].state, 'queued');
            await assert.rejects(bridge.body(ADA, task.id, first.claim), { code: 'bridge.claim_lost' });
            const second = (await bridge.claim(ADA, { request_id: 'c2' })).leases[0];
            assert.equal(second.revision, 2);
            await assert.rejects(bridge.submit(ADA, task.id, { claim: second.claim, revision: 1, status: 'completed', evidence: { model: 'm', run_ref: 'r' }, request_id: 's0' }), { code: 'bridge.revision' });
            const dump = JSON.stringify(await testdb.db.many('SELECT * FROM codes_bridge_tasks')) + JSON.stringify(await testdb.db.many('SELECT * FROM codes_bridge_requests'));
            assert.ok(!dump.includes(first.claim) && !dump.includes(second.claim), 'no claim is stored');
            const bo = await bridge.list(BO);
            assert.equal(bo.pending.length + bo.history.length, 0, 'another person sees nothing');
        });

        await check('concurrent-and-paged-pending: admission at the cap is atomic; an open task is never hidden behind history', async () => {
            // Two ordinary admissions at 199 open tasks: exactly one gets in.
            const fill = Array.from({ length: 199 }, () => store.newId('brt'));
            await testdb.db.exec(`INSERT INTO codes_bridge_tasks (id, subject, kind, role, instruction, created_at, updated_at)
                SELECT x, $1, 'build', 'builder', 'filler', $2, $2 FROM unnest($3::text[]) AS x`, [CY, NOW, fill]);
            const both = await Promise.allSettled([0, 1].map((i) => bridge.add(CY, { kind: 'build', role: 'builder', instruction: `race ${i}` })));
            assert.deepEqual(both.map((x) => x.status).sort(), ['fulfilled', 'rejected'], 'one admitted, one refused');
            assert.equal(both.find((x) => x.status === 'rejected').reason.code, 'bridge.full');
            assert.equal(Number(await testdb.db.value("SELECT count(*) FROM codes_bridge_tasks WHERE subject = $1 AND state IN ('queued', 'claimed')", [CY])), 200);
            // An older queued task behind 120 newer finished ones: listed, counted, and the history pages to the end.
            const old = (await bridge.add(DI, { kind: 'build', role: 'builder', instruction: 'the oldest' })).task;
            const done = Array.from({ length: 120 }, (_, i) => [store.newId('brt'), NOW + 1000 + i]);
            await testdb.db.exec(`INSERT INTO codes_bridge_tasks (id, subject, kind, role, instruction, state, revision, created_at, updated_at)
                SELECT x.id, $1, 'build', 'builder', 'history', 'completed', 1, x.at, x.at FROM unnest($2::text[], $3::bigint[]) AS x(id, at)`, [DI, done.map((d) => d[0]), done.map((d) => d[1])]);
            await testdb.db.exec(`INSERT INTO codes_bridge_tasks (id, subject, kind, role, instruction, state, revision, created_at, updated_at)
                SELECT x, $1, 'build', 'builder', 'history', 'blocked', 1, $2, $2 FROM unnest($3::text[]) AS x`, [DI, NOW + 5000, Array.from({ length: 90 }, () => store.newId('brt'))]);
            let view = await bridge.list(DI);
            assert.deepEqual(view.pending.map((x) => x.id), [old.id], 'the open task is listed');
            assert.deepEqual(view.counts, { queued: 1, claimed: 0, completed: 120, unverified: 0, blocked: 90 }, 'counts over every task');
            const seen = new Set(view.history.map((x) => x.id));
            while (view.next) {
                view = await bridge.list(DI, { before: view.next });
                for (const x of view.history) { assert.ok(!seen.has(x.id), 'no task on two pages'); seen.add(x.id); }
            }
            assert.equal(seen.size, 210, 'every finished task on some page');
            await assert.rejects(bridge.list(DI, { before: 'nope' }), { code: 'bridge.invalid' });
            assert.equal((await bridge.notices(CY)).notices.length, 200, 'every queued task is noticed');
        });

        await check('claim-replay: a retried or late claim answers the same receipt, after a restart too, and never extends a lease', async () => {
            const a = (await bridge.add(EVE, { kind: 'build', role: 'builder', instruction: 'one' })).task;
            NOW += 1;
            await bridge.add(EVE, { kind: 'review', role: 'reviewer', instruction: 'two' });
            const first = await bridge.claim(EVE, { request_id: 'eve-1' });
            const t0 = NOW;
            assert.equal(first.leases.length, 2);
            const again = await bridge.claim(EVE, { request_id: 'eve-1' });
            const receipt = (x) => x.leases.map(({ id, kind, revision, claim, lease_expires_at }) => ({ id, kind, revision, claim, lease_expires_at }));
            assert.equal(again.replayed, true);
            assert.deepEqual(receipt(again), receipt(first), 'the same claims, revisions and lease times');
            assert.deepEqual(again.leases.map((l) => l.live), [true, true]);
            assert.equal((await bridge.body(EVE, a.id, first.leases[0].claim)).instruction, 'one', 'the first (late) answer still holds');
            // A restart: a new bridge on the same database and secret answers the same receipt, and its claims work.
            const restarted = createTaskBridge({ store, now: () => NOW, secret: SECRET });
            assert.deepEqual(receipt(await restarted.claim(EVE, { request_id: 'eve-1' })), receipt(first));
            NOW += 5000;
            await restarted.progress(EVE, a.id, { claim: first.leases[0].claim, revision: first.leases[0].revision, request_id: 'eve-p1' });
            // A retry does not renew: the second task's lease runs out on time.
            NOW = t0 + LEASE_MS - 1000;
            await bridge.claim(EVE, { request_id: 'eve-1' });
            NOW = t0 + LEASE_MS + 1000;
            const late = await bridge.claim(EVE, { request_id: 'eve-1' });
            assert.deepEqual(receipt(late), receipt(first), 'after expiry: still the same receipt');
            assert.deepEqual(late.leases.map((l) => l.live), [true, false], 'the renewed one lives, the other ran out');
            const next = await bridge.claim(EVE, { request_id: 'eve-2' });
            assert.deepEqual(next.leases.map((l) => [l.id, l.revision]), [[first.leases[1].id, 2]]);
            assert.notEqual(next.leases[0].claim, first.leases[1].claim);
            assert.deepEqual((await bridge.claim(EVE, { request_id: 'eve-1' })).leases.map((l) => [l.revision, l.live]), [[1, true], [1, false]], 'a replay never hands out the new revision');
            await assert.rejects(bridge.submit(EVE, first.leases[1].id, { claim: first.leases[1].claim, revision: 1, status: 'completed', evidence: { model: 'm', run_ref: 'r' }, request_id: 'eve-s1' }), { code: 'bridge.claim_lost' });
            await assert.rejects(createTaskBridge({ store, now: () => NOW }).claim(EVE, { request_id: 'eve-3' }), { code: 'bridge.unconfigured' });
        });

        await check('a revision is the integer the claim was issued at: null, a string or true is refused', async () => {
            const l = (await bridge.claim(EVE, { request_id: 'eve-typed' })).leases;
            assert.equal(l.length, 0);
            const [lease] = (await bridge.claim(EVE, { request_id: 'eve-2' })).leases;
            const evidence = { model: 'm', run_ref: 'r' };
            for (const [i, revision] of [null, '2', true, 2.5, undefined].entries()) {
                await assert.rejects(bridge.submit(EVE, lease.id, { claim: lease.claim, revision, status: 'completed', evidence, request_id: `eve-t${i}` }), { code: 'bridge.invalid' }, String(revision));
                await assert.rejects(bridge.progress(EVE, lease.id, { claim: lease.claim, revision, request_id: `eve-q${i}` }), { code: 'bridge.invalid' }, String(revision));
            }
            assert.deepEqual(await bridge.submit(EVE, lease.id, { claim: lease.claim, revision: 2, status: 'completed', evidence, request_id: 'eve-t9' }), { id: lease.id, state: 'completed', revision: 2 });
        });

        await check('allowed_paths are relative: no .. behind whitespace or a backslash, no /, ~ or drive, no lone surrogate', async () => {
            for (const p of [' ../etc', '\t..', 'server/.. ', '..\\..\\x', 'a\\..', '/etc', '\\\\host\\share', '~/.ssh', 'C:\\x', 'c:x', 'a/.../b', 'a\u0000b']) {
                await assert.rejects(bridge.add(ADA, { kind: 'build', role: 'r', instruction: 'x', allowed_paths: [p] }), { code: 'bridge.invalid' }, JSON.stringify(p));
            }
            const { task } = await bridge.add(ADA, { kind: 'build', role: 'r', instruction: 'x', allowed_paths: [' server/ ', 'a/..b', '.github/x', 'docs/./y'] });
            assert.deepEqual((await testdb.db.one('SELECT allowed_paths FROM codes_bridge_tasks WHERE id = $1', [task.id])).allowed_paths, ['server/', 'a/..b', '.github/x', 'docs/./y']);
            await assert.rejects(bridge.add(ADA, { kind: ['build'], role: 'r', instruction: 'x' }), { code: 'bridge.invalid' }, 'a kind is a string');
            // A lone surrogate is refused (422), never a 500 from jsonb on every retry.
            for (const p of ['src/\ud800', '\udc00x', 'a/\udfff/b']) {
                await assert.rejects(bridge.add(ADA, { kind: 'build', role: 'r', instruction: 'x', allowed_paths: ['ok/', p] }), { code: 'bridge.invalid' }, JSON.stringify(p));
            }
            const paired = await bridge.add(ADA, { kind: 'build', role: 'r', instruction: 'x', allowed_paths: ['docs/\ud83d\ude00/'] });
            assert.deepEqual((await testdb.db.one('SELECT allowed_paths FROM codes_bridge_tasks WHERE id = $1', [paired.task.id])).allowed_paths, ['docs/\ud83d\ude00/'], 'a paired surrogate is a real character');
        });

        await check('the owner\'s text with a NUL or a lone surrogate is refused; a worker\'s is kept cleaned; a summary or note too long is refused, never dropped', async () => {
            const who = 'usr_01JF000000000000000000000F';
            await assert.rejects(bridge.add(who, { kind: 'build', role: 'r\u0000', instruction: 'x' }), { code: 'bridge.invalid' });
            await assert.rejects(bridge.add(who, { kind: 'build', role: 'r', instruction: 'a\u0000b\ud800' }), { code: 'bridge.invalid' });
            const { task } = await bridge.add(who, { kind: 'build', role: 'r', instruction: 'ab' });
            const [l] = (await bridge.claim(who, { request_id: 'f-c1' })).leases;
            const evidence = { model: 'm\u0000', run_ref: 'r' };
            await assert.rejects(bridge.progress(who, l.id, { claim: l.claim, revision: 1, note: 'n'.repeat(401), request_id: 'f-p1' }), { code: 'bridge.invalid' });
            await assert.rejects(bridge.progress(who, l.id, { claim: l.claim, revision: 1, note: 42, request_id: 'f-p2' }), { code: 'bridge.invalid' });
            await bridge.progress(who, l.id, { claim: l.claim, revision: 1, note: 'half\u0000way', request_id: 'f-p3' });
            await assert.rejects(bridge.submit(who, l.id, { claim: l.claim, revision: 1, status: 'completed', summary: 's'.repeat(2001), evidence, request_id: 'f-s1' }), { code: 'bridge.invalid' });
            assert.equal((await testdb.db.one('SELECT state FROM codes_bridge_tasks WHERE id = $1', [task.id])).state, 'claimed', 'a refused result changes nothing');
            await bridge.submit(who, l.id, { claim: l.claim, revision: 1, status: 'completed', summary: 'done\u0000 \udc00', evidence, request_id: 'f-s2' });
            const [done] = (await bridge.list(who)).history;
            assert.deepEqual([done.progress, done.result.summary, done.result.evidence.model], ['halfway', 'done \ufffd', 'm']);
        });

        await check('switched on without its secret, every bridge route answers 503', async () => {
            const app = express();
            app.use('/api/v1', createTaskBridgeApi({ config: { taskBridge: { enabled: true, secret: '' }, baseUrl: 'http://127.0.0.1' }, keys: null, bridge, actorLimits: null, log: { info() {}, warn() {} } }));
            const server = http.createServer(app);
            await new Promise((r) => server.listen(0, '127.0.0.1', r));
            try {
                const r = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/bridge/notices`);
                assert.equal(r.status, 503);
            } finally { await new Promise((r) => server.close(r)); }
        });

        await check('off unless CODES_TASK_BRIDGE_ENABLED=1, and never redirected to Services', async () => {
            const ada = off.network.addUser('ada');
            const r = await off.get('/api/v1/bridge/notices', { bearer: off.network.userToken(ada) });
            assert.equal(r.status, 404);
            assert.equal(r.headers.get('location'), null);
        });

        const ada = t.network.addUser('ada');
        const bo = t.network.addUser('bo');
        const cy = t.network.addUser('cy');
        const di = t.network.addUser('di');
        const api = (method, path, user, json) => t.get(`/api/v1/bridge${path}`, { method, bearer: user ? t.network.userToken(user) : undefined, ...(json ? { json } : {}) });
        const ids = [];
        await check('the owner queues tasks; a retry answers the first; notices hold only ids and kinds', async () => {
            assert.equal((await api('GET', '/notices', null)).status, 401);
            for (let i = 0; i < 8; i += 1) {
                const r = await api('POST', '/tasks', ada, { kind: 'build', role: 'builder', instruction: `Secret plan ${i}`, allowed_paths: ['server/'], idempotency_key: `k${i}` });
                assert.equal(r.status, 201, r.text);
                ids.push(r.json().task.id);
            }
            const again = await api('POST', '/tasks', ada, { kind: 'build', role: 'builder', instruction: 'Secret plan 0', idempotency_key: 'k0' });
            assert.deepEqual([again.status, again.json().task.id], [200, ids[0]]);
            assert.equal((await api('POST', '/tasks', ada, { kind: 'build', role: 'r', instruction: 'x', allowed_paths: ['../etc'] })).status, 422);
            const n = await api('GET', '/notices', ada);
            assert.equal(n.json().notices.length, 8);
            assert.deepEqual(Object.keys(n.json().notices[0]).sort(), ['id', 'kind']);
            assert.ok(!n.text.includes('Secret plan'));
            assert.equal((await api('GET', '/notices', bo)).json().notices.length, 0);
        });

        await check('the largest task its limits allow is queued, not refused by its size', async () => {
            const r = await api('POST', '/tasks', di, { kind: 'build', role: '字'.repeat(80), instruction: '字'.repeat(8000), allowed_paths: Array.from({ length: 50 }, (_, i) => `${i}/`.padEnd(300, '字')) });
            assert.equal(r.status, 201, r.text.slice(0, 200));
        });

        let leases = [];
        await check(`at most ${MAX_LEASES} live leases; a claim retry takes nothing new`, async () => {
            const r = await api('POST', '/claim', ada, { max: 10, request_id: 'claim-1' });
            assert.equal(r.status, 200, r.text);
            leases = r.json().leases;
            assert.equal(leases.length, MAX_LEASES);
            assert.equal(r.json().active, MAX_LEASES);
            const retry = (await api('POST', '/claim', ada, { request_id: 'claim-1' })).json();
            assert.deepEqual([retry.replayed, retry.leases.map((l) => l.id)], [true, leases.map((l) => l.id)]);
            leases = retry.leases;   // the retry re-issued the claims
            assert.equal((await api('POST', '/claim', ada, { request_id: 'claim-2' })).json().leases.length, 0, 'no room');
            assert.equal((await api('POST', '/claim', ada, {})).status, 422, 'a request_id is required');
        });

        await check('a body only to a live claim of its owner; the body carries no claim', async () => {
            const l = leases[0];
            const b = await api('POST', `/tasks/${l.id}/body`, ada, { claim: l.claim });
            assert.equal(b.status, 200, b.text);
            assert.deepEqual([b.json().role, b.json().allowed_paths, b.json().revision], ['builder', ['server/'], 1]);
            assert.ok(!b.text.includes(l.claim));
            assert.equal((await api('POST', `/tasks/${l.id}/body`, ada, { claim: 'brc_wrong' })).status, 409);
            assert.equal((await api('POST', `/tasks/${l.id}/body`, bo, { claim: l.claim })).status, 404, 'not bo\'s');
            assert.equal((await api('POST', `/tasks/${ids[7]}/body`, ada, { claim: l.claim })).status, 409, 'a claim is bound to its task');
        });

        await check('results: exact revision, run evidence, idempotent; blocked and unverified counted for the owner', async () => {
            const [a, b] = leases;
            const evidence = { model: 'gpt-6.3-astra', effort: 'max', run_ref: 'run_42' };
            assert.equal((await api('POST', `/tasks/${a.id}/result`, ada, { claim: a.claim, revision: 1, status: 'completed', request_id: 'r0' })).status, 422, 'evidence is required');
            assert.equal((await api('POST', `/tasks/${a.id}/result`, ada, { claim: a.claim, revision: 2, status: 'completed', evidence, request_id: 'r0' })).status, 409);
            const ok = await api('POST', `/tasks/${a.id}/result`, ada, { claim: a.claim, revision: 1, status: 'blocked', summary: 'needs a key', evidence, request_id: 'r1' });
            assert.equal(ok.status, 200, ok.text);
            const replay = await api('POST', `/tasks/${a.id}/result`, ada, { claim: a.claim, revision: 1, status: 'blocked', evidence, request_id: 'r1' });
            assert.deepEqual(replay.json(), ok.json());
            assert.equal((await api('POST', `/tasks/${b.id}/result`, ada, { claim: b.claim, revision: 1, status: 'completed', evidence, request_id: 'r1' })).status, 409, 'a request_id answers one action');
            assert.equal((await api('POST', `/tasks/${a.id}/progress`, ada, { claim: a.claim, revision: 1, request_id: 'p9' })).status, 409, 'a submitted claim is spent');
            assert.equal((await api('POST', `/tasks/${b.id}/result`, ada, { claim: b.claim, revision: 1, status: 'unverified', evidence, request_id: 'r2' })).status, 200);
            for (const revision of [null, '1']) {
                const typed = await api('POST', `/tasks/${leases[2].id}/result`, ada, { claim: leases[2].claim, revision, status: 'completed', evidence, request_id: `r-typed-${revision}` });
                assert.equal(typed.status, 422, `revision ${JSON.stringify(revision)} is refused`);
            }
            const view = (await api('GET', '/tasks', ada)).json();
            assert.deepEqual([view.counts.blocked, view.counts.unverified, view.counts.claimed, view.counts.queued], [1, 1, 4, 2]);
            assert.equal(view.pending.length, 6);
            const blocked = view.history.find((x) => x.id === a.id);
            assert.deepEqual([blocked.result.status, blocked.result.summary, blocked.result.evidence.run_ref, blocked.result.revision], ['blocked', 'needs a key', 'run_42', 1]);
            assert.equal((await api('POST', '/claim', ada, { request_id: 'claim-3' })).json().leases.length, 2, 'two leases freed');
            assert.ok(!String(t.logs()).includes(a.claim), 'no claim in the logs');
        });

        await check('text PostgreSQL cannot store: the owner is told (422), a worker\'s report is kept without it', async () => {
            const fy = t.network.addUser('fy');
            for (const bad of [{ kind: ['build'] }, { instruction: 'a\u0000b' }, { role: 'cut \ud83d' }, { allowed_paths: ['src\u0000/'] }]) {
                const r = await api('POST', '/tasks', fy, { kind: 'build', role: 'builder', instruction: 'Fix it', ...bad });
                assert.deepEqual([r.status, r.json().code], [422, 'bridge.invalid'], `${JSON.stringify(bad)}: ${r.text}`);
            }
            const { task } = (await api('POST', '/tasks', fy, { kind: 'build', role: 'builder', instruction: 'Fix it' })).json();
            const l = (await api('POST', '/claim', fy, { request_id: 'fy-c1' })).json().leases[0];
            const p = await api('POST', `/tasks/${task.id}/progress`, fy, { claim: l.claim, revision: l.revision, note: 'step\u0000one', request_id: 'fy-p1' });
            assert.equal(p.status, 200, p.text);
            const evidence = { model: 'm\u0000x', effort: 'hi\ud800', run_ref: 'run\u0000_7' };
            const r = await api('POST', `/tasks/${task.id}/result`, fy, { claim: l.claim, revision: l.revision, status: 'blocked', summary: 'tool said \u0000 then cut \ud83d', evidence, request_id: 'fy-r1' });
            assert.equal(r.status, 200, r.text);
            const done = (await api('GET', '/tasks', fy)).json().history.find((x) => x.id === task.id);
            assert.deepEqual([done.state, done.progress, done.result.summary, done.result.evidence], ['blocked', 'stepone', 'tool said  then cut \ufffd', { model: 'mx', effort: 'hi\ufffd', run_ref: 'run_7' }]);
        });

        await check('the budgets count the verified owner, not the address they share', async () => {
            // A worker's token for Codes itself (audience openvibe.codes): the bridge verifies it, the site's session does not.
            const worker = (user, request_id) => t.get('/api/v1/bridge/claim', { method: 'POST', bearer: t.network.userToken(user, { audience: 'openvibe.codes' }), json: { request_id } });
            for (let i = 0; i < 60; i += 1) {
                const r = await worker(cy, `cy-${i}`);
                assert.equal(r.status, 200, r.text);
            }
            assert.equal((await worker(cy, 'cy-60')).status, 429, 'Cy spent their own budget');
            assert.equal((await worker(di, 'di-0')).status, 200, 'Di, from the same address, still has theirs');
            const forged = await t.get('/api/v1/bridge/claim', { method: 'POST', bearer: 'not.a.token', json: { request_id: 'x' } });
            assert.equal(forged.status, 401, 'an unverified token is refused before any budget');
        });
    } finally {
        await Promise.all([t.close(), off.close(), testdb.close()]);
    }
    done();
})();
