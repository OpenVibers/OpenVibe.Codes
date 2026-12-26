'use strict';
/**
 * The task bridge as MCP tools (plan new 268, POST /mcp/tasks): off with the bridge (404); signed in through Network
 * OAuth the MCP way (401 with RFC 9728 resource metadata naming Network); only the person's own Network token as a
 * Bearer counts (not a cookie, a Dock token or another site's page); both MCP eras; claim_tasks, get_task,
 * report_progress and submit_result work the owner's own tasks, idempotently, at most 6 leases, and get_task never
 * hands back the claim.
 */
const assert = require('node:assert/strict');
const mcp = require('openvibe-sdk/mcp');
const { boot, check, done } = require('./helpers/boot');

const SECRET = 'bridge-mcp-test-secret-'.repeat(3);
const ON = { CODES_TASK_BRIDGE_ENABLED: '1', CODES_TASK_BRIDGE_SECRET: SECRET };
const EVIDENCE = { model: 'deepseek-chat', effort: 'high', run_ref: 'run_7' };

(async () => {
    const off = await boot({});
    const t = await boot({ env: ON });
    try {
        await check('off by default: the endpoint and its metadata are not found', async () => {
            const ada = off.network.addUser('ada');
            const r = await off.get('/mcp/tasks', { method: 'POST', bearer: off.network.userToken(ada), json: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
            assert.equal(r.status, 404);
            assert.equal((await off.get('/.well-known/oauth-protected-resource/mcp/tasks')).status, 404);
        });

        const ada = t.network.addUser('ada');
        const bo = t.network.addUser('bo');
        let seq = 0;
        const send = (user, method, params = {}, o = {}) => t.get('/mcp/tasks', {
            method: 'POST', bearer: user ? t.network.userToken(user) : undefined, headers: o.headers,
            json: { jsonrpc: '2.0', id: ++seq, method, params },
        });
        const tool = async (user, name, args) => {
            const r = await send(user, 'tools/call', { name, arguments: args });
            assert.equal(r.status, 200, r.text);
            return r.json().result;
        };

        await check('sign-in is Network OAuth: a 401 names the resource metadata, which names Network', async () => {
            const r = await send(null, 'tools/list');
            assert.equal(r.status, 401);
            const meta = 'https://openvibe.codes/.well-known/oauth-protected-resource/mcp/tasks';
            assert.equal(r.headers.get('www-authenticate'), `Bearer resource_metadata="${meta}"`);
            const doc = (await t.get('/.well-known/oauth-protected-resource/mcp/tasks')).json();
            assert.equal(doc.resource, 'https://openvibe.codes/mcp/tasks');
            assert.deepEqual(doc.authorization_servers, [t.config.networkIssuer]);
            assert.deepEqual(doc.bearer_methods_supported, ['header']);
        });

        await check('only the person\'s own Network token counts: not a cookie, a Dock token or another site', async () => {
            const cookie = await t.get('/mcp/tasks', { method: 'POST', as: ada, json: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
            assert.equal(cookie.status, 401, 'a session cookie is not a harness');
            assert.equal((await t.get('/mcp/tasks', { method: 'POST', bearer: t.network.dockToken(ada), json: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).status, 401, 'a Dock token');
            assert.equal((await t.get('/mcp/tasks', { method: 'POST', bearer: 'not.a.token', json: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).status, 401);
            assert.equal((await send(ada, 'tools/list', {}, { headers: { origin: 'https://evil.example' } })).status, 403);
            assert.equal((await t.get('/mcp/tasks', { bearer: t.network.userToken(ada) })).status, 405, 'no stream to GET');
        });

        await check('both MCP eras: the handshake and 2026-07-28 list the five tools', async () => {
            const init = (await send(ada, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'hermes', version: '1' } })).json().result;
            assert.equal(init.protocolVersion, '2025-06-18');
            assert.equal(init.serverInfo.name, 'openvibe-codes-tasks');
            const names = (await send(ada, 'tools/list')).json().result.tools.map((x) => x.name);
            assert.deepEqual(names, ['claim_tasks', 'get_task', 'report_progress', 'submit_result', 'announce_harness']);
            const { headers: { 'Content-Type': _type, ...headers }, body } = mcp.modernRequest({ id: 9, method: 'tools/list', clientInfo: { name: 'openclaw', version: '1' } });
            const modern = await t.get('/mcp/tasks', { method: 'POST', bearer: t.network.userToken(ada), headers, json: body });
            assert.equal(modern.status, 200, modern.text);
            assert.equal(modern.json().result.resultType, 'complete');
            assert.equal(modern.json().result.tools.length, 5);
            const mismatch = await t.get('/mcp/tasks', { method: 'POST', bearer: t.network.userToken(ada), headers: { ...headers, 'Mcp-Method': 'tools/call' }, json: body });
            assert.equal(mismatch.status, 400);
            assert.equal((await send(ada, 'resources/list')).json().error.code, -32601);
        });

        await check('the tools work the owner\'s own tasks: 6 leases, idempotent, no claim to a child', async () => {
            const queued = [];
            for (let i = 0; i < 7; i += 1) {
                const r = await t.get('/api/v1/bridge/tasks', { method: 'POST', bearer: t.network.userToken(ada), json: { kind: 'build', role: 'builder', instruction: `Task ${i}`, allowed_paths: ['server/'] } });
                assert.equal(r.status, 201, r.text);
                queued.push(r.json().task.id);
            }
            const first = (await tool(ada, 'claim_tasks', { request_id: 'mcp-c1' })).structuredContent;
            assert.equal(first.leases.length, 6, 'at most 6 leases');
            const again = (await tool(ada, 'claim_tasks', { request_id: 'mcp-c1' })).structuredContent;
            assert.equal(again.replayed, true);
            assert.deepEqual(again.leases.map((l) => l.claim), first.leases.map((l) => l.claim), 'a retry answers the same claims');
            assert.equal((await tool(bo, 'claim_tasks', { request_id: 'bo-c1' })).structuredContent.leases.length, 0, 'Bo claims none of Ada\'s');

            const lease = first.leases[0];
            const task = await tool(ada, 'get_task', { id: lease.id, claim: lease.claim });
            assert.equal(task.isError, false);
            assert.equal(task.structuredContent.instruction, 'Task 0');
            assert.ok(!JSON.stringify(task).includes(lease.claim), 'get_task never hands back the claim');
            const stolen = await tool(bo, 'get_task', { id: lease.id, claim: lease.claim });
            assert.equal(stolen.isError, true);
            assert.equal(stolen.structuredContent.error.code, 'bridge.not_found', 'another person\'s task is not found');

            const progress = await tool(ada, 'report_progress', { id: lease.id, claim: lease.claim, revision: lease.revision, note: 'tests written', request_id: 'mcp-p1' });
            assert.equal(progress.isError, false, JSON.stringify(progress));
            const wrong = await tool(ada, 'submit_result', { id: lease.id, claim: lease.claim, revision: lease.revision + 1, status: 'completed', evidence: EVIDENCE, request_id: 'mcp-s0' });
            assert.equal(wrong.structuredContent.error.code, 'bridge.revision', 'a result is bound to the revision claimed');
            const result = { id: lease.id, claim: lease.claim, revision: lease.revision, status: 'completed', summary: 'done', evidence: EVIDENCE, request_id: 'mcp-s1' };
            assert.equal((await tool(ada, 'submit_result', result)).structuredContent.state, 'completed');
            assert.equal((await tool(ada, 'submit_result', result)).structuredContent.state, 'completed', 'a retried result answers the first');
            const reused = await tool(ada, 'claim_tasks', { request_id: 'mcp-s1' });
            assert.equal(reused.structuredContent.error.code, 'bridge.request_reused');

            const view = (await t.get('/api/v1/bridge/tasks', { bearer: t.network.userToken(ada) })).json();
            const ended = view.history.find((x) => x.id === lease.id);
            assert.deepEqual([ended.result.status, ended.result.evidence.model, ended.result.evidence.run_ref], ['completed', 'deepseek-chat', 'run_7']);
            assert.equal(view.counts.claimed, 5);
            assert.ok(!t.logs().includes(lease.claim), 'no claim in the logs');
        });
    } finally {
        await Promise.all([t.close(), off.close()]);
    }
    done();
})();
