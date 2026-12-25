'use strict';
// `openvibe-codes tools` (plan 2026-11-13 §AD.12 (f); the owner, 11-15: tools "from gui to cmd"): find and run through
// openvibe.tools/mcp, the person's own tools, and make: a model drafts a tool from a sentence and it is made, private
// unless asked. key=value pairs become the input (numbers and JSON read as such); signed out, making asks to sign in.
const assert = require('assert');
const { check, done } = require('./helpers/boot');
const { tools, inputOf, bodyOf } = require('../bin/tools');

function fake() {
    const calls = [];
    const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const fetchImpl = async (url, init = {}) => {
        const u = new URL(url);
        const body = init.body ? JSON.parse(init.body) : null;
        calls.push({ path: u.pathname + u.search, auth: (init.headers || {}).Authorization || null, body });
        if (u.pathname === '/mcp' && body.params.name === 'find_tools') return reply(200, { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify([{ tool: 'dns', name: 'DNS', summary: 'DNS records', input: { properties: { target: {} } } }]) }] } });
        if (u.pathname === '/mcp' && body.params.name === 'run_tool') return reply(200, { jsonrpc: '2.0', id: body.id, result: body.params.arguments.tool === 'bad' ? { content: [{ type: 'text', text: 'input.target is required' }], isError: true } : { content: [{ type: 'text', text: '{"records":{"A":["1.2.3.4"]}}' }] } });
        if (u.pathname === '/api/v1/made-tools/draft' && body.kind === 'code') return reply(200, { draft: { kind: 'code', name: 'Price with tax' }, body: { slug: 'price-with-tax', name: 'Price with tax', summary: 'Adds tax.', kind: 'code', input: { type: 'object', properties: { price: { type: 'number' } } }, output: { kind: 'text' }, source_code: 'function run(input) { return String(input.price * 1.1); }', net: 'deny', hosting: 'openvibe', visibility: 'private' } });
        if (u.pathname === '/api/v1/made-tools/draft') return reply(200, { draft: { name: 'Meeting notes', summary: 'Notes to actions.', instructions: 'Do it.', inputs: [{ label: 'Note', kind: 'long' }, { label: 'People', kind: 'number' }], answer: 'fields', fields: [{ label: 'Actions' }] } });
        if (u.pathname === '/api/v1/made-tools/import/val' || u.pathname === '/api/v1/made-tools/import/pipedream') return reply(200, { draft: { kind: 'code', name: 'Greet' }, notes: ['It reads Deno.env (its secrets on Val Town).'], net: 'deny', body: { slug: body.url ? 'greet' : 'step', name: body.url ? 'Greet' : 'Step', summary: 'Greets.', kind: 'code', net: 'deny', input: { type: 'object', properties: { name: { type: 'string' } } }, output: { kind: 'text' }, source_code: 'async function run(input) { return "hi"; }', visibility: 'private' } });
        if (u.pathname === '/api/v1/tools/dns/triggers' && body.kind === 'link') return reply(201, { id: 'mtt_1', tool: 'dns', kind: 'link', says: 'A link …k3Zq', url: 'https://openvibe.tools/hooks/mth_secret', input: body.input, notify: false });
        if (u.pathname === '/api/v1/tools/dns/triggers') return reply(201, { id: 'mtt_2', tool: 'dns', kind: 'schedule', says: `Every ${body.every} at ${body.at} UTC`, next_run_at: '2026-11-16T09:00:00.000Z', input: body.input, notify: body.notify !== false });
        if (u.pathname === '/api/v1/tools/portscan/triggers') return reply(422, { code: 'tools.trigger.unsupported', detail: 'This tool needs you signed in for each run, so it cannot run on its own yet' });
        if (u.pathname === '/api/v1/me/triggers') return reply(200, { triggers: [{ id: 'mtt_2', tool: 'dns', tool_name: 'DNS lookup', kind: 'schedule', says: 'Every day at 09:00 UTC', enabled: true, runs: 4, last_state: 'succeeded', last_run_at: '2026-11-15T09:00:05.000Z', next_run_at: '2026-11-16T09:00:00.000Z', page: 'https://openvibe.tools/make#automate=dns' }], count: 1 });
        if (u.pathname === '/api/v1/made-tools' && init.method === 'POST' && body.slug === 'greet') return reply(409, { title: 'You already have a tool called greet' });
        if (u.pathname === '/api/v1/made-tools' && init.method === 'POST') return reply(201, { id: 'mtl_01JCZ3NDEKTSV4RRFFQ69G5FA1', name: body.name, summary: body.summary, visibility: body.visibility, input: body.input });
        if (u.pathname === '/api/v1/made-tools') return reply(200, { tools: [{ id: 'mtl_01JCZ3NDEKTSV4RRFFQ69G5FA1', name: 'Meeting notes', summary: 'x', visibility: 'private', version: 1, runs: 3 }] });
        return reply(404, {});
    };
    return { calls, fetchImpl };
}

(async () => {
    await check('find and run through openvibe.tools/mcp; key=value is the input', async () => {
        const f = fake(); const lines = [];
        delete process.env.OPENVIBE_TOOLS_TOKEN; delete process.env.OPENVIBE_TOKEN;
        assert.strictEqual(await tools(['find', 'dns', 'records'], { out: (s) => lines.push(s), fetchImpl: f.fetchImpl }), 0);
        assert.match(lines.join('\n'), /^dns\n    DNS records\n    takes: target/);
        assert.deepStrictEqual(f.calls[0].body.params.arguments, { need: 'dns records', limit: 10 });
        assert.strictEqual(f.calls[0].auth, null, 'signed out: no token');
        lines.length = 0;
        assert.strictEqual(await tools(['run', 'dns', 'target=example.com', 'n=3'], { out: (s) => lines.push(s), fetchImpl: f.fetchImpl }), 0);
        assert.deepStrictEqual(f.calls[1].body.params.arguments, { tool: 'dns', input: { target: 'example.com', n: 3 } });
        assert.match(lines.join('\n'), /"A": \[/, 'the result, pretty');
        lines.length = 0;
        assert.strictEqual(await tools(['run', 'bad'], { out: (s) => lines.push(s), fetchImpl: f.fetchImpl }), 1, 'a failed run exits 1');
        assert.match(lines[0], /failed: input.target is required/);
        assert.deepStrictEqual(inputOf([], '{"a":1}'), { a: 1 }, '--input JSON wins');
        assert.deepStrictEqual(inputOf(['on=true', 'list=["x"]', 'n=-2.5'], null), { on: true, list: ['x'], n: -2.5 });
        assert.throws(() => inputOf(['oops'], null), /not key=value/);
    });

    await check('make: a model drafts it from your words and it is made, private unless asked; mine lists yours', async () => {
        const f = fake(); const lines = [];
        delete process.env.OPENVIBE_TOOLS_TOKEN; delete process.env.OPENVIBE_TOKEN;
        assert.strictEqual(await tools(['make', 'turn meeting notes into actions'], { out: (s) => lines.push(s), fetchImpl: f.fetchImpl }), 1);
        assert.match(lines[0], /Sign in first/, 'making needs a sign-in');
        process.env.OPENVIBE_TOOLS_TOKEN = 'tok-ada';
        lines.length = 0;
        assert.strictEqual(await tools(['make', 'turn meeting notes into actions', '--public'], { out: (s) => lines.push(s), fetchImpl: f.fetchImpl }), 0);
        const made = f.calls.find((c) => c.path === '/api/v1/made-tools' && c.body);
        assert.strictEqual(made.auth, 'Bearer tok-ada');
        assert.deepStrictEqual([made.body.visibility, made.body.kind, made.body.prompt.model, Object.keys(made.body.input.properties), made.body.output.kind], ['public', 'prompt', 'auto', ['note', 'people'], 'json']);
        assert.match(lines.join('\n'), /Made Meeting notes \(mtl_\w+, public\)[\s\S]*try it: openvibe-codes tools run mtl_\w+ note=… people=…/);
        assert.strictEqual(bodyOf({ name: 'X', inputs: [], answer: 'text' }).visibility, 'private', 'private unless asked');
        lines.length = 0;
        assert.strictEqual(await tools(['mine'], { out: (s) => lines.push(s), fetchImpl: f.fetchImpl }), 0);
        assert.match(lines[0], /Meeting notes\s+\(private, v1, 3 runs\)/);
        delete process.env.OPENVIBE_TOOLS_TOKEN;
    });

    await check('make --code: Tools writes the run(input) code and its body is made as it is', async () => {
        const f = fake(); const lines = [];
        process.env.OPENVIBE_TOOLS_TOKEN = 'tok-ada';
        assert.strictEqual(await tools(['make', 'add sales tax to a price', '--code'], { out: (s) => lines.push(s), fetchImpl: f.fetchImpl }), 0);
        const draft = f.calls.find((c) => c.path === '/api/v1/made-tools/draft');
        assert.deepStrictEqual(draft.body, { description: 'add sales tax to a price', kind: 'code' });
        const made = f.calls.find((c) => c.path === '/api/v1/made-tools' && c.body);
        assert.deepStrictEqual([made.body.kind, made.body.visibility, /function run/.test(made.body.source_code), made.body.prompt], ['code', 'private', true, undefined]);
        assert.match(lines.join('\n'), /Made Price with tax \(mtl_\w+, private\)[\s\S]*price=…/);
        delete process.env.OPENVIBE_TOOLS_TOKEN;
    });

    await check('bring: a val by its address, a Pipedream step from its file; made as yours with its notes', async () => {
        const f = fake(); const lines = [];
        process.env.OPENVIBE_TOOLS_TOKEN = 'tok-ada';
        assert.strictEqual(await tools(['bring', 'https://www.val.town/v/ada/greet'], { out: (s) => lines.push(s), fetchImpl: f.fetchImpl }), 0);
        assert.deepStrictEqual(f.calls.filter((c) => c.body).map((c) => c.path), ['/api/v1/made-tools/import/val', '/api/v1/made-tools', '/api/v1/made-tools'], 'converted, then made (its name was taken, so again with a suffix)');
        assert.deepStrictEqual(f.calls[0].body, { url: 'https://www.val.town/v/ada/greet' });
        assert.match(f.calls[2].body.slug, /^greet-[a-z0-9]{1,4}$/);
        assert.match(lines.join('\n'), /Brought Greet \(mtl_\w+, private\)[\s\S]*note: It reads Deno\.env/);
        const file = require('path').join(require('os').tmpdir(), `pd-step-${process.pid}.js`);
        require('fs').writeFileSync(file, 'export default defineComponent({ async run() { return 1; } })');
        const g = fake();
        assert.strictEqual(await tools(['bring', '--pipedream', file, '--public'], { out: () => {}, fetchImpl: g.fetchImpl }), 0);
        assert.deepStrictEqual([g.calls[0].path, g.calls[0].body.name, /defineComponent/.test(g.calls[0].body.code), g.calls[1].body.visibility], ['/api/v1/made-tools/import/pipedream', `pd-step-${process.pid}`, true, 'public']);
        require('fs').unlinkSync(file);
        assert.strictEqual(await tools(['bring'], { out: () => {}, fetchImpl: g.fetchImpl }), 1, 'an address is needed');
        delete process.env.OPENVIBE_TOOLS_TOKEN;
    });

    await check('automate: any tool on a schedule or from a private link, as you; automations lists them', async () => {
        const f = fake(); const lines = [];
        delete process.env.OPENVIBE_TOOLS_TOKEN; delete process.env.OPENVIBE_TOKEN;
        assert.strictEqual(await tools(['automate', 'dns', '--every', 'day', '--at', '09:00'], { out: (s) => lines.push(s), fetchImpl: f.fetchImpl }), 1, 'signed in only');
        process.env.OPENVIBE_TOOLS_TOKEN = 'tok-ada';
        lines.length = 0;
        assert.strictEqual(await tools(['automate', 'dns', '--every', 'day', '--at', '09:00', '--quiet', 'target=example.com'], { out: (s) => lines.push(s), fetchImpl: f.fetchImpl }), 0);
        assert.deepStrictEqual([f.calls.at(-1).path, f.calls.at(-1).auth, f.calls.at(-1).body], ['/api/v1/tools/dns/triggers', 'Bearer tok-ada', { kind: 'schedule', every: 'day', at: '09:00', input: { target: 'example.com' }, notify: false }]);
        assert.strictEqual(lines.at(-1), 'dns: Every day at 09:00 UTC, next 2026-11-16 09:00 UTC');
        assert.strictEqual(await tools(['automate', 'dns', '--link'], { out: (s) => lines.push(s), fetchImpl: f.fetchImpl }), 0);
        assert.match(lines.at(-1), /a private link, shown once[\s\S]*https:\/\/openvibe\.tools\/hooks\/mth_secret/);
        assert.strictEqual(await tools(['automate', 'portscan', '--link'], { out: (s) => lines.push(s), fetchImpl: f.fetchImpl }), 1);
        assert.match(lines.at(-1), /signed in for each run/, 'the refusal in its own words');
        assert.strictEqual(await tools(['automate', 'dns', '--every', 'week'], { out: (s) => lines.push(s), fetchImpl: f.fetchImpl }), 1);
        assert.strictEqual(await tools(['automate', 'dns', '--at', '25:00'], { out: (s) => lines.push(s), fetchImpl: f.fetchImpl }), 1);
        lines.length = 0;
        assert.strictEqual(await tools(['automations'], { out: (s) => lines.push(s), fetchImpl: f.fetchImpl }), 0);
        assert.match(lines.join('\n'), /^DNS lookup {2}Every day at 09:00 UTC\n {4}ran 2026-11-15 09:00 · next 2026-11-16 09:00 UTC · 4 runs · https:\/\/openvibe\.tools\/make#automate=dns$/);
        delete process.env.OPENVIBE_TOOLS_TOKEN;
    });

    await check('run mtl_…: straight at POST /api/v1/made-tools/:id/run as you, sent once, never MCP; no answer is not done', async () => {
        const ID = 'mtl_01JCZ3NDEKTSV4RRFFQ69G5FA1';
        const calls = [];
        let answer = null;
        const reply = (status, body, type = 'application/json') => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': type } });
        const fetchImpl = async (url, init = {}) => {
            const u = new URL(url);
            calls.push({ path: u.pathname, method: init.method, auth: (init.headers || {}).Authorization || null, body: init.body ? JSON.parse(init.body) : null });
            // A server that never answers; the open timer stands in for the socket that keeps a real request alive.
            if (answer === 'hang') return new Promise((_, reject) => { const alive = setInterval(() => {}, 1000); init.signal.addEventListener('abort', () => { clearInterval(alive); reject(init.signal.reason); }); });
            return answer();
        };
        const run = async (args, extra = {}) => { const lines = []; const code = await tools(['run', ...args], { out: (s) => lines.push(s), fetchImpl, ...extra }); return { code, text: lines.join('\n') }; };
        delete process.env.OPENVIBE_TOOLS_TOKEN; delete process.env.OPENVIBE_TOKEN;

        answer = () => reply(200, { state: 'succeeded', tool: ID, result: { data: { actions: ['send notes'] } }, model: 'deepseek-v4', took_ms: 812 });
        let r = await run([ID, 'note=hi']);
        assert.deepStrictEqual([r.code, calls.length], [1, 0], 'signed out: refused here, nothing sent (no MCP fallback)');
        assert.match(r.text, /Sign in first/);

        process.env.OPENVIBE_TOOLS_TOKEN = 'tok-ada';
        r = await run([ID, 'note=hi', 'people=2']);
        assert.strictEqual(r.code, 0);
        assert.deepStrictEqual(calls, [{ path: `/api/v1/made-tools/${ID}/run`, method: 'POST', auth: 'Bearer tok-ada', body: { input: { note: 'hi', people: 2 } } }], 'one POST to its own address, as you');
        assert.match(r.text, /"actions": \[\n\s+"send notes"/, 'the data, pretty');
        r = await run([ID, '--json']);
        assert.deepStrictEqual(JSON.parse(r.text), { ok: true, result: { actions: ['send notes'] }, model: 'deepseek-v4', took_ms: 812 });
        answer = () => reply(200, { state: 'succeeded', tool: ID, result: { text: 'Done.' } });
        assert.strictEqual((await run([ID])).text, 'Done.');

        answer = () => reply(200, { state: 'failed', tool: ID, error: { code: 'tools.made.bad_answer', detail: 'The model\'s answer did not match the tool\'s output schema' } });
        r = await run([ID, '--json']);
        assert.deepStrictEqual([r.code, JSON.parse(r.text).ok, JSON.parse(r.text).error.code], [1, false, 'tools.made.bad_answer'], 'a failed run exits 1 with Tools\' code');

        answer = () => reply(422, { code: 'tools.input.invalid', detail: 'The input does not match the tool\'s input schema', errors: [{ pointer: '/people', message: 'must be number' }] }, 'application/problem+json');
        r = await run([ID, 'people=two']);
        assert.strictEqual(r.code, 1);
        assert.match(r.text, /does not match the tool's input schema\n {4}\/people must be number/, 'which field, in Tools\' words');
        r = await run([ID, 'people=two', '--json']);
        assert.deepStrictEqual(JSON.parse(r.text).error, { code: 'tools.input.invalid', message: 'The input does not match the tool\'s input schema', errors: [{ pointer: '/people', message: 'must be number' }] });

        for (const odd of [() => reply(200, '<html>gateway</html>', 'text/html'), () => reply(200, {}), () => reply(200, { state: 'cancelled' })]) {
            answer = odd;
            r = await run([ID]);
            assert.strictEqual(r.code, 1, 'an answer that is not a run result is not a success');
            assert.match(r.text, /^failed: openvibe\.tools answered without a run result$/);
        }

        calls.length = 0;
        answer = 'hang';
        r = await run([ID, 'note=hi'], { timeoutMs: 50 });
        assert.deepStrictEqual([r.code, calls.length], [1, 1], 'no answer in time: sent once, not again');
        assert.match(r.text, /did not answer in time; the run may still have gone ahead \(and been paid\), so check before you run it again/);

        calls.length = 0;
        answer = () => reply(404, {});
        await run(['mtl_lowercase', 'x=1']);
        assert.strictEqual(calls[0].path, '/mcp', 'only a real mtl_ id leaves the MCP path');
        delete process.env.OPENVIBE_TOOLS_TOKEN;
    });

    await check('run mtl_…: a 5xx (the proxy\'s 504, a 502 in a restart) warns the run may have gone ahead; a read-only delegated key stays on /mcp, where its scope is read', async () => {
        const ID = 'mtl_01JCZ3NDEKTSV4RRFFQ69G5FA1';
        const calls = [];
        let answer = null;
        const fetchImpl = async (url, init = {}) => { calls.push(new URL(url).pathname); return answer(); };
        const run = async (args) => { const lines = []; const code = await tools(['run', ...args], { out: (s) => lines.push(s), fetchImpl }); return { code, text: lines.join('\n') }; };
        process.env.OPENVIBE_TOOLS_TOKEN = 'tok-ada';

        // nginx's /api/ location gives up at 60 s, the model may take 75: its page, not Tools' words.
        answer = () => new Response('<html><center>504 Gateway Time-out</center></html>', { status: 504, headers: { 'content-type': 'text/html' } });
        let r = await run([ID, 'note=hi']);
        assert.deepStrictEqual([r.code, calls.length], [1, 1], 'sent once');
        assert.match(r.text, /answered 504; the run may still have gone ahead \(and been paid\), so check before you run it again/);
        answer = () => new Response('<html>502 Bad Gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } });
        r = await run([ID, '--json']);
        assert.strictEqual(JSON.parse(r.text).error.code, 'tools.run.unknown', 'not a plain tools.failed');
        assert.match(JSON.parse(r.text).error.message, /may still have gone ahead/);
        answer = () => new Response(JSON.stringify({ code: 'tools.made.failed', detail: 'Something went wrong with that tool' }), { status: 500, headers: { 'content-type': 'application/problem+json' } });
        r = await run([ID, '--json']);
        assert.deepStrictEqual([JSON.parse(r.text).error.code, /may still have gone ahead/.test(JSON.parse(r.text).error.message)], ['tools.made.failed', true], 'Tools\' own 5xx keeps its code, with the warning');
        answer = () => new Response(JSON.stringify({ code: 'tools.made.not_found', detail: 'No tool has that id' }), { status: 404, headers: { 'content-type': 'application/problem+json' } });
        r = await run([ID]);
        assert.strictEqual(r.text, 'openvibe-codes tools: No tool has that id', 'a refusal before any run stays plain');

        // An Apps-page key Connect turned into a delegated token (openvibe-sdk auth/delegated.js), granted reading only:
        // Tools' made-tool run route does not read its scope, /mcp does, so the run goes there and is refused.
        const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
        process.env.OPENVIBE_TOOLS_TOKEN = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ subject_id: 'usr_01JCZ3NDEKTSV4RRFFQ69G5FA1', typ: 'delegated', svc: ['tools'], act: { sub: 'ck_abc' }, scope: 'read', aud: ['openvibe.tools'] })}.sig`;
        calls.length = 0;
        answer = () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text: 'This key may only read in OpenVibe Tools' }] } }), { status: 200 });
        r = await run([ID, 'note=hi']);
        assert.deepStrictEqual(calls, ['/mcp'], 'never the made-tool run route');
        assert.deepStrictEqual([r.code, r.text], [1, 'failed: This key may only read in OpenVibe Tools']);
        delete process.env.OPENVIBE_TOOLS_TOKEN;
    });

    await check('help and an unknown command', async () => {
        const lines = [];
        assert.strictEqual(await tools([], { out: (s) => lines.push(s) }), 0);
        assert.match(lines[0], /find "<need>"/);
        lines.length = 0;
        assert.strictEqual(await tools(['fly'], { out: (s) => lines.push(s) }), 1);
    });
    await done();
})();
