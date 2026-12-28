'use strict';
/**
 * Harnesses announce what they support on /mcp/tasks (plan new 268, server/domain/bridge-harnesses.js): Hermes and
 * OpenClaw join the owner's one list by what they say; resume is unsupported unless stated; the transport and MCP
 * version are the request's own; one harness holds the schedule, also when two ask at once, after a late retry and
 * after a day; the owner sees and forgets only their own; off with the bridge.
 */
const assert = require('node:assert/strict');
const mcp = require('openvibe-sdk/mcp');
const { boot, check, done } = require('./helpers/boot');
const { createTaskBridge } = require('../server/domain/task-bridge');
const { createBridgeHarnesses } = require('../server/domain/bridge-harnesses');

const SECRET = 'bridge-harness-test-secret-'.repeat(3);
const ON = { CODES_TASK_BRIDGE_ENABLED: '1', CODES_TASK_BRIDGE_SECRET: SECRET };

(async () => {
    const off = await boot({});
    const t = await boot({ env: ON });
    try {
        await check('off by default: no list and no tool', async () => {
            const ada = off.network.addUser('ada');
            assert.equal((await off.get('/api/v1/bridge/harnesses', { bearer: off.network.userToken(ada) })).status, 404);
        });

        const ada = t.network.addUser('ada');
        const bo = t.network.addUser('bo');
        let seq = 0;
        /** announce_harness over the 2025 era, with the MCP-Protocol-Version header a client sends after initialize. */
        const announce = async (user, args, { version = '2025-06-18' } = {}) => {
            const r = await t.get('/mcp/tasks', {
                method: 'POST', bearer: t.network.userToken(user), headers: version ? { 'mcp-protocol-version': version } : {},
                json: { jsonrpc: '2.0', id: ++seq, method: 'tools/call', params: { name: 'announce_harness', arguments: args } },
            });
            assert.equal(r.status, 200, r.text);
            return r.json().result;
        };
        const listOf = async (user) => (await t.get('/api/v1/bridge/harnesses', { bearer: t.network.userToken(user) })).json();
        const hermes = { instance: 'laptop-hermes', harness: { kind: 'hermes', name: 'Hermes Agent', version: '0.9.1' }, features: { resume: 'same_run', cancel: true, subagents: true, voice: true }, scheduler: 'self' };
        const openclaw = { instance: 'desk-openclaw', harness: { kind: 'openclaw' }, scheduler: 'self' };

        await check('Hermes says what it supports and gets the schedule; the version is its request\'s own', async () => {
            const out = await announce(ada, { ...hermes, request_id: 'h-1' });
            assert.equal(out.isError, false, JSON.stringify(out));
            const h = out.structuredContent;
            assert.deepEqual(h.features, { resume: 'same_run', cancel: true, subagents: true });
            assert.deepEqual(h.unsupported, []);
            assert.deepEqual(h.ignored, ['voice'], 'an unknown feature is named as ignored, not taken');
            assert.equal(h.transport, 'streamable-http');
            assert.equal(h.protocol_version, '2025-06-18');
            assert.deepEqual(h.schedule, { owner: 'harness', instance: 'laptop-hermes', yours: true });
        });

        await check('OpenClaw names no features: each is unsupported, resume says so, and the schedule stays with Hermes', async () => {
            const { headers: { 'Content-Type': _type, ...headers }, body } = mcp.modernRequest({ id: 5, method: 'tools/call', params: { name: 'announce_harness', arguments: { ...openclaw, request_id: 'o-1' } }, clientInfo: { name: 'openclaw', version: '2' } });
            const r = await t.get('/mcp/tasks', { method: 'POST', bearer: t.network.userToken(ada), headers, json: body });
            assert.equal(r.status, 200, r.text);
            const o = r.json().result.structuredContent;
            assert.equal(o.protocol_version, '2026-07-28', 'the 2026 era\'s own version');
            assert.deepEqual(o.features, { resume: 'unsupported', cancel: false, subagents: false });
            assert.deepEqual(o.unsupported, ['resume', 'cancel', 'subagents']);
            assert.equal(o.scheduler, 'self');
            assert.equal(o.owns_schedule, false);
            assert.deepEqual(o.schedule, { owner: 'harness', instance: 'laptop-hermes', yours: false }, 'it is told who runs the schedule');
            const list = await listOf(ada);
            assert.deepEqual(list.harnesses.map((x) => [x.instance, x.kind, x.owns_schedule]), [['laptop-hermes', 'hermes', true], ['desk-openclaw', 'openclaw', false]]);
            assert.deepEqual(list.schedule, { owner: 'harness', instance: 'laptop-hermes' });
        });

        await check('a wrong value is refused, not read as "no", and nothing is kept', async () => {
            for (const [args, what] of [
                [{ ...openclaw, instance: 'x1', features: { resume: 'yes' } }, 'resume'],
                [{ ...openclaw, instance: 'x2', features: { cancel: 'true' } }, 'cancel'],
                [{ ...openclaw, instance: 'x3', scheduler: 'both' }, 'scheduler'],
                [{ ...openclaw, instance: 'x4', harness: { kind: 'claw' } }, 'kind'],
                [{ ...openclaw, instance: '../x' }, 'instance'],
            ]) {
                const out = await announce(ada, { ...args, request_id: `bad-${what}` });
                assert.equal(out.isError, true, what);
                assert.equal(out.structuredContent.error.code, 'bridge.invalid', what);
            }
            assert.equal((await listOf(ada)).harnesses.length, 2);
            const noVersion = (await announce(ada, { instance: 'cli-other', harness: { kind: 'other' }, request_id: 'v-1' }, { version: null })).structuredContent;
            assert.equal(noVersion.protocol_version, null, 'no header: no version is made up');
            assert.equal(noVersion.scheduler, 'codes', 'by default the bridge\'s queue is the schedule');
        });

        await check('a late retry after a release does not take the schedule back', async () => {
            const released = (await announce(ada, { ...hermes, scheduler: 'codes', request_id: 'h-2' })).structuredContent;
            assert.deepEqual(released.schedule, { owner: 'codes', instance: null, yours: false });
            const late = (await announce(ada, { ...hermes, request_id: 'h-1' })).structuredContent;
            assert.equal(late.replayed, true);
            assert.equal(late.scheduler, 'codes', 'the row as it is now');
            assert.deepEqual(late.schedule, { owner: 'codes', instance: null, yours: false });
            assert.deepEqual((await listOf(ada)).schedule, { owner: 'codes', instance: null });
            const reused = await announce(ada, { ...openclaw, request_id: 'h-1' });
            assert.equal(reused.structuredContent.error.code, 'bridge.request_reused', 'a request_id belongs to one harness');
            const taken = (await announce(ada, { ...openclaw, request_id: 'o-2' })).structuredContent;
            assert.deepEqual(taken.schedule, { owner: 'harness', instance: 'desk-openclaw', yours: true }, 'once released, the next to ask holds it');
        });

        await check('two harnesses asking at once: exactly one holds the schedule', async () => {
            const cy = t.network.addUser('cy');
            const both = await Promise.all(['a', 'b', 'c'].map((n) => announce(cy, { instance: `race-${n}`, harness: { kind: 'hermes' }, scheduler: 'self', request_id: `race-${n}` })));
            assert.equal(both.filter((x) => x.structuredContent.schedule.yours).length, 1);
            const list = await listOf(cy);
            assert.equal(list.harnesses.filter((x) => x.owns_schedule).length, 1);
            assert.ok(both.every((x) => x.structuredContent.schedule.instance === list.schedule.instance), 'each is told the same holder');
        });

        await check('a day on, the holder still holds it: the schedule never passes on by time', async () => {
            let clock = Date.now();
            const bridge = createTaskBridge({ store: t.ctx.store, now: () => clock, secret: SECRET });
            const list = createBridgeHarnesses({ store: t.ctx.store, bridge, now: () => clock });
            clock += 2 * 24 * 3600_000;
            const out = await list.announce(ada.subject, { instance: 'late-hermes', harness: { kind: 'hermes' }, scheduler: 'self', request_id: 'day-1' }, {});
            assert.deepEqual(out.schedule, { owner: 'harness', instance: 'desk-openclaw', yours: false });
        });

        await check('the owner sees and forgets only their own; a forgotten harness is not brought back by a retry', async () => {
            assert.deepEqual((await listOf(bo)).harnesses, [], 'Bo sees none of Ada\'s');
            assert.equal((await t.get('/api/v1/bridge/harnesses/desk-openclaw', { method: 'DELETE', bearer: t.network.userToken(bo) })).status, 404);
            const gone = await t.get('/api/v1/bridge/harnesses/desk-openclaw', { method: 'DELETE', bearer: t.network.userToken(ada) });
            assert.equal(gone.status, 200, gone.text);
            assert.deepEqual(gone.json(), { instance: 'desk-openclaw', removed: true, schedule_released: true });
            const retry = (await announce(ada, { ...openclaw, request_id: 'o-2' })).structuredContent;
            assert.equal(retry.removed, true);
            assert.deepEqual(retry.schedule, { owner: 'codes', instance: null, yours: false });
            const list = await listOf(ada);
            assert.ok(!list.harnesses.some((x) => x.instance === 'desk-openclaw'));
            assert.deepEqual(list.schedule, { owner: 'codes', instance: null });
        });
    } finally {
        await Promise.all([t.close(), off.close()]);
    }
    done();
})();
