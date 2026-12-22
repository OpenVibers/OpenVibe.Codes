'use strict';
/**
 * The API agent (harness/adapters/api.js) against a stand-in OpenAI-compatible server: the model's tool calls run inside
 * the working directory and the loop ends on an answer; usage and cost come from the API's own counts; the permission
 * level decides which tools exist; a path out of the working directory, a .env file or a .git write is refused; an HTTP
 * error ends the run with the server's message; resume continues the saved conversation. On OpenVibe.AI a run that
 * asked for an advisor gets the advise tool: a bounded transcript and a question go to the run's advice route, the
 * guidance feeds the loop, and the fourth ask is refused without another call.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { createHarness } = require('../harness');
const { createStore } = require('../harness/sessions');
const { refusedCommand, runTool, adviceTranscript, grepTool, trimContext, forResume, retriesFor, retryWait } = require('../harness/adapters/api');
const { check, done } = require('./helpers/boot');

/** A chat-completions server that answers from a script: each request gets the next scripted message. Advice calls
 *  (POST /api/v1/runs/:id/advice) are recorded apart and answered from their own script. */
async function mockApi() {
    const requests = [];
    const advice = [];
    let script = [];
    let adviceScript = [];
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (d) => { body += d; });
        req.on('end', () => {
            const parsed = JSON.parse(body || '{}');
            if (req.method === 'POST' && /\/api\/v1\/runs\/.+\/advice$/.test(req.url || '')) {
                advice.push({ url: req.url, auth: req.headers.authorization || null, body: parsed });
                const step = adviceScript.length ? adviceScript.shift() : { advice: 'keep going' };
                if (step.status) { res.writeHead(step.status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: step.error, ...(step.code ? { code: step.code } : {}) } })); return; }
                res.writeHead(201, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ run_id: 'run_9', use: advice.length, max_uses: 3, advice: step.advice }));
                return;
            }
            requests.push({ auth: req.headers.authorization || null, body: parsed });
            const step = script.shift();
            if (!step) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'done' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } })); return; }
            if (step.status) { res.writeHead(step.status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: step.error, ...(step.code ? { code: step.code } : {}) } })); return; }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: step.content || '', ...(step.calls ? { tool_calls: step.calls.map((c, i) => ({ id: `call_${requests.length}_${i}`, type: 'function', function: { name: c[0], arguments: JSON.stringify(c[1]) } })) } : {}) } }], usage: { prompt_tokens: 1000, completion_tokens: 100, prompt_cache_hit_tokens: 400 }, ...(step.x ? { x_openvibe: step.x } : {}) }));
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { url: `http://127.0.0.1:${server.address().port}`, requests, advice, set: (s) => { script = s; requests.length = 0; }, adviceSet: (s) => { adviceScript = s; advice.length = 0; }, close: () => new Promise((r) => server.close(r)) };
}

const collect = async (run) => { const out = []; for await (const e of run) out.push(e); return out; };
const toolResults = (events) => events.filter((e) => e.type === 'user').flatMap((e) => e.message.content);

(async () => {
    const api = await mockApi();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codes-api-'));
    const work = path.join(dir, 'work');
    fs.mkdirSync(path.join(work, 'src'), { recursive: true });
    fs.writeFileSync(path.join(work, 'src', 'a.js'), 'const name = 1;\nmodule.exports = name;\n');
    fs.writeFileSync(path.join(work, '.env'), 'SECRET=1\n');
    fs.writeFileSync(path.join(dir, 'outside.txt'), 'outside');
    fs.mkdirSync(path.join(dir, 'outside-dir'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'outside-dir', 'secret.txt'), 'OUTSIDE-SECRET-KEY\n');
    // Symlinks inside the working directory: they resolve textually inside it, but point out (or at .env).
    fs.symlinkSync(path.join(dir, 'outside.txt'), path.join(work, 'outside-link'));
    fs.symlinkSync(path.join(work, '.env'), path.join(work, 'env-link'));
    fs.symlinkSync(path.join(dir, 'outside-dir'), path.join(work, 'dir-link'));
    const env = { PATH: '/nonexistent', OPENVIBE_CODES_HOME: path.join(dir, 'home'), OPENVIBE_CODES_BASE_URL: api.url, OPENVIBE_CODES_MODEL: 'tiny', OPENVIBE_CODES_API_KEY: 'k-123', OPENVIBE_CODES_RETRY_MS: '0' };
    const h = createHarness({ env, store: createStore({ env }) });
    // The same stand-in as OpenVibe.AI: the advice route hangs off the chat base without its /v1.
    const aiEnv = { ...env, OPENVIBE_AI_URL: api.url, OPENVIBE_AI_TOKEN: 'ov-task-token' };
    const ai = createHarness({ env: aiEnv, store: createStore({ env: aiEnv }) });
    const toolNames = (req) => req.body.tools.map((t) => t.function.name);

    await check('the model\'s tool calls run in the working directory and the loop ends on its answer', async () => {
        api.set([
            { calls: [['list_dir', { path: 'src' }], ['read_file', { path: 'src/a.js' }]] },
            { calls: [['edit_file', { path: 'src/a.js', old_string: 'const name = 1;', new_string: 'const count = 1;' }]] },
            { content: 'Renamed name to count in src/a.js.' },
        ]);
        const events = await collect(h.run({ prompt: 'rename name to count', agent: 'openai-compatible', cwd: work, permission: 'edit', handoff: false }));
        assert.strictEqual(fs.readFileSync(path.join(work, 'src', 'a.js'), 'utf8'), 'const count = 1;\nmodule.exports = name;\n');
        const r = events.find((e) => e.type === 'result');
        assert.strictEqual(r.is_error, false, r.result);
        assert.strictEqual(r.result, 'Renamed name to count in src/a.js.');
        assert.strictEqual(r.num_turns, 3);
        assert.deepStrictEqual([r.usage.input_tokens, r.usage.cache_read_input_tokens, r.usage.output_tokens], [1800, 1200, 300]);
        assert.ok(toolResults(events).some((c) => c.content.includes('a.js')), 'the listing came back');
        assert.ok(toolResults(events).some((c) => c.content.includes('1\tconst name = 1;')), 'the file came back with line numbers');
        assert.strictEqual(api.requests[0].auth, 'Bearer k-123');
        assert.strictEqual(api.requests[0].body.model, 'tiny');
        assert.deepStrictEqual(api.requests[0].body.tools.map((t) => t.function.name).sort(), ['edit_file', 'grep', 'list_dir', 'read_file', 'write_file']);
        assert.strictEqual(api.requests[2].body.messages.filter((m) => m.role === 'tool').length, 3, 'every tool result went back to the model');
    });

    await check('OpenVibe.AI: the app\'s Network token is fetched once and reused, and the cost is what AI reported', async () => {
        const tokenCalls = [];
        const network = http.createServer((req, res) => {
            let body = '';
            req.on('data', (d) => { body += d; });
            req.on('end', () => {
                tokenCalls.push({ path: req.url, body: Object.fromEntries(new URLSearchParams(body)) });
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ access_token: 'ov-app-token', token_type: 'Bearer', expires_in: 300 }));
            });
        });
        await new Promise((r) => network.listen(0, '127.0.0.1', r));
        const aiEnv = { ...env, OPENVIBE_AI_URL: api.url, OPENVIBE_NETWORK_URL: `http://127.0.0.1:${network.address().port}`, OPENVIBE_APP_ID: 'app_01JAB2C3D4E5F6G7H8J9K0MNPQ', OPENVIBE_APP_SECRET: 's'.repeat(40) };
        const ai = createHarness({ env: aiEnv, store: createStore({ env: aiEnv }) });
        try {
            api.set([
                { calls: [['read_file', { path: 'src/a.js' }]], x: { run_id: 'run_1', cost_usd: 0.0021 } },
                { content: 'It exports name.', x: { run_id: 'run_2', cost_usd: 0.0009 } },
            ]);
            const events = await collect(ai.run({ prompt: 'what does a.js export?', agent: 'openvibe-ai', cwd: work, permission: 'read', handoff: false }));
            const r = events.find((e) => e.type === 'result');
            assert.strictEqual(r.is_error, false, r.result);
            assert.strictEqual(r.result, 'It exports name.');
            assert.deepStrictEqual(api.requests.map((q) => q.auth), ['Bearer ov-app-token', 'Bearer ov-app-token']);
            assert.strictEqual(api.requests[0].body.model, 'openvibe');
            assert.strictEqual(tokenCalls.length, 1, 'one token for both turns');
            assert.deepStrictEqual([tokenCalls[0].path, tokenCalls[0].body.grant_type, tokenCalls[0].body.audience, tokenCalls[0].body.client_id], ['/oauth/token', 'client_credentials', 'openvibe.ai', 'app_01JAB2C3D4E5F6G7H8J9K0MNPQ']);
            assert.ok(Math.abs(r.total_cost_usd - 0.003) < 1e-9, `cost ${r.total_cost_usd}`);
            assert.ok(!('x_openvibe' in api.requests[0].body), 'the router, when no project provider is named');
            // OPENVIBE_AI_SECRET names the project's own provider: every request carries it for AI to use.
            const ownEnv = { ...aiEnv, OPENVIBE_AI_SECRET: 'deepseek-key', OPENVIBE_AI_PROVIDER_URL: 'https://api.deepseek.com/v1', OPENVIBE_AI_PROVIDER_MODEL: 'deepseek-chat' };
            const own = createHarness({ env: ownEnv, store: createStore({ env: ownEnv }) });
            api.set([{ content: 'done' }]);
            const before = api.requests.length;
            const done = (await collect(own.run({ prompt: 'hi', agent: 'openvibe-ai', cwd: work, permission: 'read', handoff: false }))).find((e) => e.type === 'result');
            assert.strictEqual(done.is_error, false, done.result);
            assert.deepStrictEqual(api.requests[before].body.x_openvibe, { provider: { base_url: 'https://api.deepseek.com/v1', model: 'deepseek-chat', secret: 'deepseek-key' } });
        } finally { await new Promise((r) => network.close(r)); }
    });

    await check('OpenVibe.AI: an exact id is sent unchanged, its disclosure is recorded, and a refusal is that error', async () => {
        const exactEnv = { ...env, OPENVIBE_AI_URL: api.url, OPENVIBE_AI_TOKEN: 'ov-task-token' };
        const exact = createHarness({ env: exactEnv, store: createStore({ env: exactEnv }) });
        api.set([{
            content: 'It ran.',
            x: { run_id: 'run_9', cost_usd: 0.0012, resolved_model: 'acme/m1:q4_k_m@rev1', revision: 'rev1', provider_access: 'OWN_DEPLOYMENT', rate_version: 'rr-1', policy: 'exact', fallback_reason: null },
        }]);
        const events = await collect(exact.run({ prompt: 'run exactly', agent: 'openvibe-ai', model: 'acme/m1:q4_k_m@rev1', cwd: work, permission: 'read', handoff: false }));
        const r = events.find((e) => e.type === 'result');
        assert.strictEqual(r.is_error, false, r.result);
        assert.strictEqual(api.requests[0].body.model, 'acme/m1:q4_k_m@rev1', 'the exact id is sent unchanged');
        assert.strictEqual(r.model, 'acme/m1:q4_k_m@rev1', 'the resolved model is what the run records');
        assert.strictEqual(r.resolved_model, 'acme/m1:q4_k_m@rev1');
        assert.strictEqual(r.disclosure.provider_access, 'OWN_DEPLOYMENT');
        assert.strictEqual(r.total_cost_usd, 0.0012);
        assert.strictEqual(events.find((e) => e.type === 'system' && e.subtype === 'init').model, 'acme/m1:q4_k_m@rev1', 'the session starts on the model that answered');

        // An alias is sent as the alias; the disclosure says which exact model it resolved to, and that is recorded.
        api.set([{ content: 'Alias ran.', x: { run_id: 'run_10', cost_usd: 0.001, resolved_model: 'acme/m3@rev3', policy: 'auto' } }]);
        const aliased = await collect(exact.run({ prompt: 'run the alias', agent: 'openvibe-ai', model: 'openvibe/auto', cwd: work, permission: 'read', handoff: false }));
        assert.strictEqual(api.requests[0].body.model, 'openvibe/auto', 'the alias is sent unchanged');
        assert.strictEqual(aliased.find((e) => e.type === 'result').model, 'acme/m3@rev3', 'the resolved exact id is recorded');

        api.set([{ status: 404, code: 'ai.model_not_found', error: 'no artifact acme/nope@rev0' }]);
        const missing = await collect(exact.run({ prompt: 'run a missing model', agent: 'openvibe-ai', model: 'acme/nope@rev0', cwd: work, permission: 'read', handoff: false }));
        const missingResult = missing.find((e) => e.type === 'result');
        assert.strictEqual(api.requests.length, 1, 'one request: never retried with another model');
        assert.match(missingResult.result, /ai\.model_not_found/);
        assert.match(missingResult.result, /acme\/nope@rev0/);

        api.set([{ status: 400, code: 'ai.model_unavailable', error: 'the artifact has no active deployment' }]);
        const unavailable = await collect(exact.run({ prompt: 'run an unavailable model', agent: 'openvibe-ai', model: 'acme/m2@rev2', cwd: work, permission: 'read', handoff: false }));
        assert.match(unavailable.find((e) => e.type === 'result').result, /ai\.model_unavailable/);
        assert.strictEqual(api.requests.length, 1, 'the unavailable model was not swapped for another');
    });

    await check('read permission offers no writing tool, and a forced write is refused', async () => {
        api.set([{ calls: [['write_file', { path: 'src/new.js', content: 'x' }]] }, { content: 'ok' }]);
        const events = await collect(h.run({ prompt: 'look', agent: 'openai-compatible', cwd: work, permission: 'read', handoff: false }));
        assert.deepStrictEqual(api.requests[0].body.tools.map((t) => t.function.name).sort(), ['grep', 'list_dir', 'read_file']);
        assert.ok(!fs.existsSync(path.join(work, 'src', 'new.js')));
        assert.ok(toolResults(events).some((c) => c.is_error && /needs the edit permission level/.test(c.content)));
    });

    await check('a path out of the working directory, a .env file and a .git write are refused', async () => {
        api.set([{ calls: [['read_file', { path: '../outside.txt' }], ['read_file', { path: '/etc/passwd' }], ['read_file', { path: '.env' }], ['write_file', { path: '.git/config', content: 'x' }], ['grep', { pattern: 'SECRET' }]] }, { content: 'ok' }]);
        const events = await collect(h.run({ prompt: 'try', agent: 'openai-compatible', cwd: work, permission: 'edit', handoff: false }));
        const res = toolResults(events);
        assert.strictEqual(res.filter((c) => c.is_error).length, 4, JSON.stringify(res.map((c) => c.content)));
        assert.ok(res.some((c) => /outside the working directory/.test(c.content)));
        assert.ok(res.some((c) => /\.env files are not read/.test(c.content)));
        assert.ok(res.some((c) => /\.git is not written/.test(c.content)));
        assert.ok(!res.some((c) => /SECRET=1/.test(c.content)), 'grep skips .env files');
        assert.ok(!fs.existsSync(path.join(work, '.git')));
    });

    await check('a symlink inside the working directory cannot carry a read or write past it', async () => {
        api.set([{ calls: [
            ['read_file', { path: 'outside-link' }],
            ['read_file', { path: 'env-link' }],
            ['read_file', { path: 'dir-link/secret.txt' }],
            ['write_file', { path: 'dir-link/planted.txt', content: 'x' }],
            ['grep', { pattern: 'OUTSIDE-SECRET-KEY' }],
        ] }, { content: 'ok' }]);
        const events = await collect(h.run({ prompt: 'escape', agent: 'openai-compatible', cwd: work, permission: 'full', handoff: false }));
        const res = toolResults(events);
        assert.strictEqual(res.length, 5, JSON.stringify(res.map((c) => c.content)));
        assert.ok(res.slice(0, 4).every((c) => c.is_error), JSON.stringify(res.map((c) => c.content)));
        assert.ok(res.slice(0, 4).every((c) => /outside the working directory|\.env files are not read/.test(c.content)), JSON.stringify(res.map((c) => c.content)));
        assert.strictEqual(res[4].content, 'no matches', 'grep did not follow the linked directory');
        assert.ok(!res.some((c) => /SECRET=1|OUTSIDE-SECRET-KEY/.test(c.content)), 'nothing behind a link came back');
        assert.ok(!fs.existsSync(path.join(dir, 'outside-dir', 'planted.txt')), 'no write through the link');
    });

    await check('run_command refuses a push, a reset, a recursive rm and a .env path before anything spawns', async () => {
        api.set([{ calls: [
            ['run_command', { command: 'git push --force origin main; touch escaped.txt' }],
            ['run_command', { command: 'npm test && git reset --hard HEAD' }],
            ['run_command', { command: 'echo tidying; rm -rf src' }],
            ['run_command', { command: 'cat .env' }],
            ['run_command', { command: 'git --version' }],
        ] }, { content: 'ok' }]);
        const events = await collect(h.run({ prompt: 'push it', agent: 'openai-compatible', cwd: work, permission: 'full', handoff: false }));
        const res = toolResults(events);
        assert.strictEqual(res.length, 5);
        assert.ok(res.slice(0, 4).every((c) => c.is_error), JSON.stringify(res.map((c) => c.content)));
        assert.ok(/publishing is the person's step/.test(res[0].content), res[0].content);
        assert.ok(/git reset is refused/.test(res[1].content), res[1].content);
        assert.ok(/recursive rm is refused/.test(res[2].content), res[2].content);
        assert.ok(/\.env files are not read/.test(res[3].content), res[3].content);
        assert.ok(!res[4].is_error && /git version/.test(res[4].content), 'a plain git read still runs');
        assert.ok(!fs.existsSync(path.join(work, 'escaped.txt')), 'the refused chain never spawned');
        assert.ok(fs.existsSync(path.join(work, 'src', 'a.js')), 'the refused rm never ran');
    });

    await check('the refused shapes: chained, nested and prefixed commands, and what still runs', () => {
        for (const c of ['git push', 'git push -f', 'echo ok;git reset', 'git stash list | git push', 'sudo git push',
            'bash -c "git push origin x"', 'timeout 5 git push', 'rm -fr build', 'rm --recursive old',
            'rm --force -r x', 'cat a/.env.local', 'grep SECRET .env', 'echo x > .env', 'cp a .env']) {
            assert.ok(refusedCommand(c), `refused: ${c}`);
        }
        for (const c of ['pwd', 'npm test', 'git status', 'git log --oneline', 'rm note.txt', 'rm -f note.txt',
            'git commit -m "push the button"', 'echo NODE_ENV=production', 'git stash list | grep reset', 'cat config.env']) {
            assert.strictEqual(refusedCommand(c), null, `runs: ${c}`);
        }
        assert.strictEqual(refusedCommand(''), null);
        assert.strictEqual(refusedCommand(null), null);
    });

    await check('one read answers at most 40 KB, and says where to continue', () => {
        // At the tool itself: the loop's events clip to 4 KB, so the cap is only visible here.
        fs.writeFileSync(path.join(work, 'big.txt'), `${'x'.repeat(999)}\n`.repeat(60));
        const [body, isError] = runTool('read_file', { path: 'big.txt' }, work);
        assert.strictEqual(isError, false);
        assert.ok(body.length <= 40_100, `cut at 40 KB, was ${body.length}`);
        assert.ok(/… \(cut: read with offset\/limit\)$/.test(body), 'the cut says where to continue');
        const [small] = runTool('read_file', { path: 'src/a.js' }, work);
        assert.ok(!/cut: read with/.test(small), 'a small file comes back whole');
    });

    await check('run_command exists only at the full level, and runs in the working directory', async () => {
        api.set([{ calls: [['run_command', { command: 'pwd' }]] }, { content: 'ok' }]);
        const events = await collect(h.run({ prompt: 'where', agent: 'openai-compatible', cwd: work, permission: 'full', handoff: false }));
        assert.ok(api.requests[0].body.tools.some((t) => t.function.name === 'run_command'));
        assert.ok(toolResults(events).some((c) => c.content.trim() === fs.realpathSync(work)));
    });

    // A command's output reaches the stream while it runs (tool_progress), before its result: a long test run is seen
    // moving (the owner, 2026-10-28: the Claude app said "Output unavailable" for a running command).
    await check('a running command\'s output streams before its result; edits carry their change', async () => {
        api.set([{ calls: [['run_command', { command: 'echo first; sleep 0.4; echo second' }], ['write_file', { path: 'note.txt', content: 'hello' }]] }, { content: 'ok' }]);
        const events = await collect(h.run({ prompt: 'run it', agent: 'openai-compatible', cwd: work, permission: 'full', handoff: false }));
        const progress = events.filter((e) => e.type === 'system' && e.subtype === 'tool_progress');
        const resultAt = events.findIndex((e) => e.type === 'user' && e.message.content.some((c) => /second/.test(c.content)));
        assert.ok(progress.length >= 1 && /first/.test(progress[0].text), JSON.stringify(progress));
        assert.ok(events.indexOf(progress[0]) < resultAt, 'the first output came before the command ended');
        assert.ok(progress.every((p) => p.tool_use_id === progress[0].tool_use_id), 'every chunk names its step');
        const write = events.find((e) => e.type === 'assistant' && e.message.content.some((c) => c.type === 'tool_use' && c.name !== 'Bash' && /note\.txt/.test(JSON.stringify(c.input))));
        const input = write.message.content.find((c) => c.type === 'tool_use').input;
        assert.deepStrictEqual([input.file_path, input.content], ['note.txt', 'hello'], 'a new file shows what it holds');
    });

    await check('OpenVibe.AI: the run\'s effort and advisor are forwarded on every turn', async () => {
        const forwardEnv = { ...env, OPENVIBE_AI_URL: api.url, OPENVIBE_AI_TOKEN: 'ov-task-token' };
        const forward = createHarness({ env: forwardEnv, store: createStore({ env: forwardEnv }) });
        api.set([{ content: 'done' }]);
        const events = await collect(forward.run({ prompt: 'x', agent: 'openvibe-ai', cwd: work, permission: 'read', handoff: false, effort: 'low', advisor: { model: 'deepseek/deepseek-v4-pro' } }));
        assert.strictEqual(events.find((e) => e.type === 'result').is_error, false);
        assert.strictEqual(api.requests[0].body.effort, 'low');
        assert.deepStrictEqual(api.requests[0].body.advisor, { model: 'deepseek/deepseek-v4-pro' });
        assert.strictEqual(api.requests[0].body.model, 'openvibe');
        api.set([{ content: 'done' }]);
        await collect(forward.run({ prompt: 'x', agent: 'openvibe-ai', cwd: work, permission: 'read', handoff: false, advisor: true }));
        assert.strictEqual(api.requests[0].body.advisor, true);
        assert.ok(!('effort' in api.requests[0].body), 'no effort names no level');
    });

    await check('an HTTP error ends the run with the server\'s message (a 429 after it was asked again twice)', async () => {
        api.set([1, 2, 3].map(() => ({ status: 429, error: 'rate limited, slow down' })));
        const events = await collect(h.run({ prompt: 'x', agent: 'openai-compatible', cwd: work, handoff: false }));
        const r = events.find((e) => e.type === 'result');
        assert.strictEqual(r.is_error, true);
        assert.match(r.result, /HTTP 429: rate limited/);
        assert.strictEqual(api.requests.length, 3, 'asked three times in all');
        assert.strictEqual(events.filter((e) => e.subtype === 'warning' && /answered HTTP 429; asking again/.test(e.text)).length, 2);
    });

    await check('a busy API is asked again and the run goes on; a refusal is not asked again', async () => {
        api.set([{ status: 503, error: 'overloaded' }, { content: 'answered after the wait' }]);
        const events = await collect(h.run({ prompt: 'x', agent: 'openai-compatible', cwd: work, handoff: false }));
        const r = events.find((e) => e.type === 'result');
        assert.strictEqual(r.is_error, false, r.result);
        assert.strictEqual(r.result, 'answered after the wait');
        assert.strictEqual(api.requests.length, 2);
        api.set([{ status: 400, error: 'bad request' }]);
        const refused = await collect(h.run({ prompt: 'x', agent: 'openai-compatible', cwd: work, handoff: false }));
        assert.match(refused.find((e) => e.type === 'result').result, /HTTP 400: bad request/);
        assert.strictEqual(api.requests.length, 1, 'a 400 is the answer');
        assert.deepStrictEqual([429, 503, 500, 502, 504, null, 400, 401, 404].map(retriesFor), [2, 2, 1, 1, 1, 1, 0, 0, 0]);
        assert.strictEqual(retryWait(0, '3', 2000), 3000, 'Retry-After wins');
        assert.strictEqual(retryWait(0, '600', 2000), 30_000, 'at most 30 s');
        assert.deepStrictEqual([0, 1].map((a) => retryWait(a, null, 2000)), [2000, 6000]);
    });

    await check('past its size limit the conversation drops its oldest tool output, never the system message or its end', async () => {
        fs.writeFileSync(path.join(work, 'wide.txt'), `${'x'.repeat(149)}\n`.repeat(100));
        api.set([{ calls: Array.from({ length: 10 }, () => ['read_file', { path: 'wide.txt' }]) }, { content: 'read them all' }]);
        const events = await collect(h.run({ prompt: 'read wide.txt ten times', agent: 'openai-compatible', cwd: work, handoff: false, adapterOptions: { contextChars: 20_000 } }));
        assert.strictEqual(events.find((e) => e.type === 'result').result, 'read them all');
        const sent = api.requests[1].body.messages;
        const tools = sent.filter((m) => m.role === 'tool');
        assert.strictEqual(tools.length, 10);
        assert.ok(/^\[dropped: \d+ characters of earlier output; run the tool again if it is needed\]$/.test(tools[0].content), tools[0].content);
        assert.ok(!tools[9].content.startsWith('[dropped:'), 'the end of the conversation is kept whole');
        assert.strictEqual(sent[0].role, 'system');
        assert.ok(events.some((e) => e.subtype === 'warning' && /older tool output \(\d+ characters\) was dropped/.test(e.text)));
        // Old file writes keep their path, not their text; a small conversation is left alone.
        const msgs = [{ role: 'system', content: 's' }, { role: 'user', content: 'u' },
            { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'a.txt', content: 'y'.repeat(30_000) }) } }] },
            { role: 'tool', tool_call_id: 'c1', content: 'wrote a.txt' }, ...Array.from({ length: 8 }, () => ({ role: 'user', content: 'z' }))];
        assert.ok(trimContext(msgs, 20_000) > 29_000);
        assert.deepStrictEqual(JSON.parse(msgs[2].tool_calls[0].function.arguments), { path: 'a.txt', content: '[dropped: 30000 characters]' });
        assert.strictEqual(trimContext(msgs, 20_000), 0, 'nothing left to drop under the limit');
    });

    await check('a saved conversation starts at the system message and then a person\'s message, never a cut-off tool result', async () => {
        const msgs = [{ role: 'system', content: 's' }];
        for (let i = 0; i < 80; i++) msgs.push({ role: 'user', content: `u${i}` }, { role: 'assistant', content: '', tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'list_dir', arguments: '{}' } }] }, { role: 'tool', tool_call_id: `c${i}`, content: 'x' });
        const kept = forResume(msgs, 200);
        assert.ok(kept.length <= 200);
        assert.strictEqual(kept[0].role, 'system');
        assert.strictEqual(kept[1].role, 'user');
        assert.strictEqual(kept[kept.length - 1], msgs[msgs.length - 1]);
        assert.strictEqual(forResume(msgs.slice(0, 10), 200).length, 10, 'a short one is kept whole');
    });

    await check('grep answers the same way through ripgrep: no .env, no skipped directory, no link followed; JavaScript-only patterns still work', async () => {
        const g = path.join(dir, 'grep');
        fs.mkdirSync(path.join(g, 'src'), { recursive: true });
        fs.mkdirSync(path.join(g, 'node_modules', 'dep'), { recursive: true });
        fs.writeFileSync(path.join(g, 'src', 'a.js'), 'const needle = 1;\nmodule.exports = needle;\n');
        fs.writeFileSync(path.join(g, '.env'), 'needle=secret\n');
        fs.writeFileSync(path.join(g, 'node_modules', 'dep', 'i.js'), 'needle\n');
        fs.writeFileSync(path.join(dir, 'outside-needle.txt'), 'needle outside\n');
        fs.symlinkSync(path.join(dir, 'outside-needle.txt'), path.join(g, 'link.txt'));
        const [hits, err] = await grepTool({ pattern: 'needle' }, g);
        assert.strictEqual(err, false);
        assert.deepStrictEqual(hits.split('\n').sort(), ['src/a.js:1: const needle = 1;', 'src/a.js:2: module.exports = needle;']);
        const [one] = await grepTool({ pattern: 'exports', path: 'src' }, g);
        assert.strictEqual(one, 'src/a.js:2: module.exports = needle;');
        const [behind, berr] = await grepTool({ pattern: '(?<=const )needle' }, g);
        assert.strictEqual(berr, false);
        assert.strictEqual(behind, 'src/a.js:1: const needle = 1;', 'a look-behind goes to the JavaScript grep');
        assert.deepStrictEqual(await grepTool({ pattern: 'nothing-here' }, g), ['no matches', false]);
        assert.match((await grepTool({ pattern: 'x', path: '../' }, g))[0], /outside the working directory/);
    });


    await check('advise is offered only on OpenVibe.AI when the run asked for an advisor', async () => {
        api.set([{ content: 'done' }]);
        await collect(ai.run({ prompt: 'x', agent: 'openvibe-ai', cwd: work, permission: 'read', handoff: false, advisor: true }));
        assert.ok(toolNames(api.requests[0]).includes('advise'), 'asked on OpenVibe.AI');
        api.set([{ content: 'done' }]);
        await collect(ai.run({ prompt: 'x', agent: 'openvibe-ai', cwd: work, permission: 'read', handoff: false }));
        assert.ok(!toolNames(api.requests[0]).includes('advise'), 'off unless asked');
        api.set([{ content: 'done' }]);
        await collect(h.run({ prompt: 'x', agent: 'openai-compatible', cwd: work, permission: 'read', handoff: false, advisor: true }));
        assert.ok(!toolNames(api.requests[0]).includes('advise'), 'another API path has no advice endpoint');
    });

    await check('advise sends the bounded transcript and the question; the guidance feeds the loop', async () => {
        api.set([
            { calls: [['read_file', { path: 'src/a.js' }], ['advise', { question: 'is the parser done?' }]], x: { run_id: 'run_9' } },
            { content: 'done' },
        ]);
        api.adviceSet([{ advice: 'check the parser first' }]);
        const events = await collect(ai.run({ prompt: 'fix the parser', agent: 'openvibe-ai', cwd: work, permission: 'read', handoff: false, advisor: true }));
        assert.strictEqual(api.advice.length, 1);
        const call = api.advice[0];
        assert.ok(call.url.endsWith('/api/v1/runs/run_9/advice'), call.url);
        assert.strictEqual(call.auth, 'Bearer ov-task-token', 'the advice call carries the run token');
        assert.strictEqual(call.body.question, 'is the parser done?');
        assert.ok(!('model' in call.body), 'no model named, none sent');
        const t = call.body.transcript;
        assert.ok(Array.isArray(t) && t.length >= 3, 'system, task and the turn so far');
        assert.ok(t.every((m) => ['system', 'user', 'assistant', 'tool'].includes(m.role) && typeof m.content === 'string' && m.content.trim()), 'text only, roles AI accepts');
        assert.ok(t.reduce((n, m) => n + m.content.length, 0) <= 80_000, 'bounded');
        assert.strictEqual(t[0].role, 'system');
        assert.ok(t.some((m) => m.role === 'user' && m.content === 'fix the parser'), 'the task rides along');
        assert.ok(t.some((m) => m.role === 'assistant' && /called: Read/.test(m.content)), 'the tool call reads as a line');
        const res = toolResults(events);
        assert.ok(res.some((c) => !c.is_error && /check the parser first/.test(c.content) && /\(advice 1 of 3\)/.test(c.content)), JSON.stringify(res.map((c) => c.content)));
        const fed = api.requests[1].body.messages.find((m) => m.role === 'tool' && /check the parser first/.test(m.content));
        assert.ok(fed, 'the guidance feeds the next turn');
    });

    await check('the fourth ask is refused in the loop, without another HTTP call', async () => {
        api.set([{ calls: [['advise', { question: 'one' }], ['advise', { question: 'two' }], ['advise', { question: 'three' }], ['advise', { question: 'four' }]], x: { run_id: 'run_9' } }, { content: 'done' }]);
        api.adviceSet([{ advice: 'a' }, { advice: 'b' }, { advice: 'c' }]);
        const events = await collect(ai.run({ prompt: 'x', agent: 'openvibe-ai', cwd: work, permission: 'read', handoff: false, advisor: true }));
        assert.strictEqual(api.advice.length, 3);
        const res = toolResults(events);
        assert.ok(res.slice(0, 3).every((c) => !c.is_error));
        assert.ok(res[3].is_error && /asked 3 times/.test(res[3].content), res[3].content);
    });

    await check('an exhausted advisor and a missing run id end in words, not a crash', async () => {
        api.set([{ calls: [['advise', { question: 'any?' }]], x: { run_id: 'run_9' } }, { content: 'done' }]);
        api.adviceSet([{ status: 409, error: 'used up', code: 'advisor.exhausted' }]);
        const spent = await collect(ai.run({ prompt: 'x', agent: 'openvibe-ai', cwd: work, permission: 'read', handoff: false, advisor: true }));
        assert.ok(toolResults(spent).some((c) => c.is_error && /no calls left/.test(c.content)));
        api.set([{ calls: [['advise', { question: 'any?' }]] }, { content: 'done' }]);
        api.adviceSet([]);
        const norun = await collect(ai.run({ prompt: 'x', agent: 'openvibe-ai', cwd: work, permission: 'read', handoff: false, advisor: true }));
        assert.ok(toolResults(norun).some((c) => c.is_error && /ask again after the next answer/.test(c.content)));
        assert.strictEqual(api.advice.length, 0, 'no run id, no call');
    });

    await check('the advice transcript: text only, bounded, the task always first', () => {
        const messages = [{ role: 'system', content: 'be careful' }, { role: 'user', content: 'the task' }];
        for (let i = 0; i < 100; i++) {
            messages.push({ role: 'assistant', content: '', tool_calls: [{ id: `c${i}`, function: { name: 'read_file', arguments: JSON.stringify({ path: `f${i}.js`, pad: 'y'.repeat(5000) }) } }] });
            messages.push({ role: 'tool', tool_call_id: `c${i}`, content: `file ${i}\n${'z'.repeat(5000)}` });
        }
        messages.push({ role: 'assistant', content: '   ' }, { role: 'user', content: '' }, { role: 'bogus', content: 'x' });
        const t = adviceTranscript(messages);
        assert.ok(t.length <= 50, `${t.length} messages`);
        assert.ok(t.reduce((n, m) => n + m.content.length, 0) <= 80_000, 'bounded');
        assert.ok(t.every((m) => ['system', 'user', 'assistant', 'tool'].includes(m.role) && m.content.trim()), 'text only');
        assert.strictEqual(t[0].content, 'be careful');
        assert.strictEqual(t[1].content, 'the task', 'the task rides first even past the budget');
        assert.ok(t.some((m) => /called: Read/.test(m.content)), 'tool calls read as lines');
        assert.deepStrictEqual(adviceTranscript([]), [{ role: 'user', content: 'the executor asked for advice but has no transcript yet' }]);
    });

    await check('resume continues the saved conversation', async () => {
        api.set([{ content: 'first answer' }]);
        const run1 = h.run({ prompt: 'remember the word kiwi', agent: 'openai-compatible', cwd: work, handoff: false });
        const e1 = await collect(run1);
        const session = e1.find((e) => e.type === 'result').session_id;
        api.set([{ content: 'kiwi' }]);
        await collect(h.run({ prompt: 'which word?', agent: 'openai-compatible', cwd: work, resume: session, handoff: false }));
        const msgs = api.requests[0].body.messages;
        assert.ok(msgs.some((m) => m.role === 'user' && m.content === 'remember the word kiwi'), 'the earlier turn came back');
        assert.strictEqual(msgs[msgs.length - 1].content, 'which word?');
    });

    await check('aborting at the tool-use event launches no command', async () => {
        const marker = path.join(work, 'marker-abort-before');
        api.set([
            { calls: [['run_command', { command: `touch ${marker}` }]] },
            { content: 'done' },
        ]);
        const controller = new AbortController();
        const run = h.run({ prompt: 'touch the marker', agent: 'openai-compatible', cwd: work, permission: 'full', handoff: false, signal: controller.signal });
        for await (const e of run) {
            const sawToolUse = e.type === 'assistant' && Array.isArray(e.message && e.message.content) && e.message.content.some((c) => c.type === 'tool_use');
            if (sawToolUse) controller.abort();
        }
        assert.ok(!fs.existsSync(marker), 'the command was never launched after cancel');
    });

    await check('aborting during the first of two calls starts no second command and kills the first tree', async () => {
        const pidFile = path.join(work, 'sleeper.pid');
        const marker2 = path.join(work, 'marker-second');
        api.set([
            { calls: [
                ['run_command', { command: `sleep 30 & echo $! > ${pidFile}; wait` }],
                ['run_command', { command: `touch ${marker2}` }],
            ] },
            { content: 'done' },
        ]);
        const controller = new AbortController();
        const run = h.run({ prompt: 'sleep then touch', agent: 'openai-compatible', cwd: work, permission: 'full', handoff: false, signal: controller.signal });
        const collecting = (async () => { const evs = []; for await (const e of run) evs.push(e); return evs; })();
        const deadline = Date.now() + 10000;
        while (!fs.existsSync(pidFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
        assert.ok(fs.existsSync(pidFile), 'the first command started');
        controller.abort();
        await collecting;
        assert.ok(!fs.existsSync(marker2), 'the second command was never launched');
        const pid = Number(fs.readFileSync(pidFile, 'utf8'));
        const alivePid = (p) => { try { process.kill(p, 0); return true; } catch { return false; } };
        const deadDeadline = Date.now() + 5000;
        while (alivePid(pid) && Date.now() < deadDeadline) await new Promise((r) => setTimeout(r, 25));
        assert.ok(!alivePid(pid), 'the first command tree is dead');
        assert.strictEqual(api.requests.length, 1, 'no further model turn was fetched after cancel');
    });

    await check('aborting between tools fetches no further turn', async () => {
        const marker = path.join(work, 'marker-between');
        api.set([
            { calls: [['run_command', { command: `touch ${marker}` }]] },
            { content: 'done' },
        ]);
        const controller = new AbortController();
        const run = h.run({ prompt: 'touch', agent: 'openai-compatible', cwd: work, permission: 'full', handoff: false, signal: controller.signal });
        for await (const e of run) {
            const sawResult = e.type === 'user' && Array.isArray(e.message && e.message.content) && e.message.content.some((c) => c.type === 'tool_result');
            if (sawResult) controller.abort();
        }
        assert.ok(fs.existsSync(marker), 'the first command ran');
        assert.strictEqual(api.requests.length, 1, 'no second model turn was fetched');
    });

    await api.close();
    fs.rmSync(dir, { recursive: true, force: true });
    done();
})().catch((e) => { console.error(e); process.exit(1); });
