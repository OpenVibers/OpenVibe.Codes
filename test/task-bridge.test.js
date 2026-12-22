'use strict';
/**
 * The task bridge (plan new 268): off by default (404); owner-scoped; notices carry only ids and kinds; at most 6 live
 * leases; a body only to a live claim; progress renews the lease; a result needs the exact revision and run evidence;
 * a lease that ran out returns the task to the queue and its old claim stops counting; every request is idempotent and
 * no claim is ever stored.
 */
const assert = require('node:assert/strict');
const { boot, check, done } = require('./helpers/boot');
const { createStore } = require('../server/db');
const { testDb } = require('./helpers/db');
const { createTaskBridge, MAX_LEASES, LEASE_MS } = require('../server/domain/task-bridge');

const ADA = 'usr_01JADA0000000000000000000A';
const BO = 'usr_01JB000000000000000000000B';

(async () => {
    // The domain on its own clock: leases run out.
    const testdb = await testDb();
    let NOW = Date.parse('2026-12-22T09:00:00Z');
    const store = createStore(testdb.db, { now: () => NOW });
    const bridge = createTaskBridge({ store, now: () => NOW });
    const off = await boot({});
    const t = await boot({ env: { CODES_TASK_BRIDGE_ENABLED: '1' } });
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
            assert.equal((await bridge.list(ADA)).tasks[0].state, 'queued');
            await assert.rejects(bridge.body(ADA, task.id, first.claim), { code: 'bridge.claim_lost' });
            const second = (await bridge.claim(ADA, { request_id: 'c2' })).leases[0];
            assert.equal(second.revision, 2);
            await assert.rejects(bridge.submit(ADA, task.id, { claim: second.claim, revision: 1, status: 'completed', evidence: { model: 'm', run_ref: 'r' }, request_id: 's0' }), { code: 'bridge.revision' });
            const dump = JSON.stringify(await testdb.db.many('SELECT * FROM codes_bridge_tasks')) + JSON.stringify(await testdb.db.many('SELECT * FROM codes_bridge_requests'));
            assert.ok(!dump.includes(first.claim) && !dump.includes(second.claim), 'no claim is stored');
            assert.equal((await bridge.list(BO)).tasks.length, 0, 'another person sees nothing');
        });

        await check('off unless CODES_TASK_BRIDGE_ENABLED=1, and never redirected to Services', async () => {
            const ada = off.network.addUser('ada');
            const r = await off.get('/api/v1/bridge/notices', { bearer: off.network.userToken(ada) });
            assert.equal(r.status, 404);
            assert.equal(r.headers.get('location'), null);
        });

        const ada = t.network.addUser('ada');
        const bo = t.network.addUser('bo');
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
            const view = (await api('GET', '/tasks', ada)).json();
            assert.deepEqual([view.counts.blocked, view.counts.unverified, view.counts.claimed, view.counts.queued], [1, 1, 4, 2]);
            const blocked = view.tasks.find((x) => x.id === a.id);
            assert.deepEqual([blocked.result.status, blocked.result.summary, blocked.result.evidence.run_ref, blocked.result.revision], ['blocked', 'needs a key', 'run_42', 1]);
            assert.equal((await api('POST', '/claim', ada, { request_id: 'claim-3' })).json().leases.length, 2, 'two leases freed');
            assert.ok(!String(t.logs()).includes(a.claim), 'no claim in the logs');
        });
    } finally {
        await Promise.all([t.close(), off.close(), testdb.close()]);
    }
    done();
})();
