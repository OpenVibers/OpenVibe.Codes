'use strict';
/**
 * A harness finds the task bridge (plan new 268): with the bridge serving, /.well-known/mcp.json lists POST /mcp/tasks
 * as Codes' own MCP server, before the network's, with the RFC 9728 metadata it signs in through; agent.json, a page's
 * Markdown twin and llms.txt say the same. Off, or on without its secret (the endpoint answers 503), nothing names it.
 */
const assert = require('node:assert/strict');
const { boot, check, done } = require('./helpers/boot');

const SECRET = 'bridge-discovery-test-secret-'.repeat(2);
const NETWORK_MCP = 'https://openvibe.services/mcp';
const TASKS = 'https://openvibe.codes/mcp/tasks';
const METADATA = 'https://openvibe.codes/.well-known/oauth-protected-resource/mcp/tasks';

(async () => {
    const off = await boot({});
    const noSecret = await boot({ env: { CODES_TASK_BRIDGE_ENABLED: '1' } });
    const on = await boot({ env: { CODES_TASK_BRIDGE_ENABLED: '1', CODES_TASK_BRIDGE_SECRET: SECRET } });
    const names = (t) => Promise.all(['/.well-known/mcp.json', '/.well-known/mcp', '/.well-known/agent.json', '/llms.txt', '/start.md'].map(async (p) => {
        const r = await t.get(p);
        assert.equal(r.status, 200, `${p}: ${r.status}`);
        return r.text.includes('/mcp/tasks');
    }));
    try {
        await check('off by default: no discovery document names /mcp/tasks, and the network server stays', async () => {
            assert.deepEqual(await names(off), [false, false, false, false, false]);
            const card = (await off.get('/.well-known/mcp.json')).json();
            assert.deepEqual(card.servers.map((s) => s.url), [NETWORK_MCP]);
            assert.equal((await off.get('/.well-known/agent.json')).json().mcp.url, NETWORK_MCP);
        });

        await check('on without its secret: the endpoint answers 503, so nothing advertises it', async () => {
            assert.equal((await noSecret.get('/mcp/tasks', { method: 'POST', json: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status, 503);
            assert.deepEqual(await names(noSecret), [false, false, false, false, false]);
        });

        await check('on: mcp.json lists /mcp/tasks first with its sign-in, then the network server', async () => {
            const r = await on.get('/.well-known/mcp.json');
            assert.match(r.headers.get('content-type') || '', /^application\/json/);
            const card = r.json();
            assert.deepEqual(card.servers.map((s) => s.url), [TASKS, NETWORK_MCP]);
            const own = card.servers[0];
            assert.equal(own.name, 'openvibe-codes');
            assert.equal(own.transport, 'streamable-http');
            assert.deepEqual(own.auth, { type: 'oauth2', pkce: true, bearer: 'the person\'s own Network token', resource_metadata: METADATA });
            assert.deepEqual((await on.get('/.well-known/mcp')).json(), card, 'both addresses answer the same card');
        });

        await check('on: what is advertised is what answers (401 names the same metadata, which names this resource)', async () => {
            const own = (await on.get('/.well-known/mcp.json')).json().servers[0];
            const unsigned = await on.get(new URL(own.url).pathname, { method: 'POST', json: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
            assert.equal(unsigned.status, 401);
            assert.equal(unsigned.headers.get('www-authenticate'), `Bearer resource_metadata="${own.auth.resource_metadata}"`);
            const meta = await on.get(new URL(own.auth.resource_metadata).pathname);
            assert.equal(meta.status, 200);
            assert.equal(meta.json().resource, own.url);
        });

        await check('on: agent.json, a Markdown twin and llms.txt name it too', async () => {
            assert.deepEqual(await names(on), [true, true, true, true, true]);
            assert.equal((await on.get('/.well-known/agent.json')).json().mcp.url, TASKS);
            const twin = (await on.get('/start.md')).text;
            assert.ok(twin.includes(`this site's MCP server ${TASKS}`), 'the twin\'s For AI agents names the site\'s server');
            assert.ok(twin.includes(`the OpenVibe network MCP server ${NETWORK_MCP}`), 'and still the network\'s');
            assert.match((await on.get('/llms.txt')).text, /\(https:\/\/openvibe\.codes\/\.well-known\/mcp\.json\): your own Codes tasks at \/mcp\/tasks/);
        });
    } finally {
        await Promise.all([off.close(), noSecret.close(), on.close()]);
        done();
    }
})();
