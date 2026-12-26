'use strict';
/**
 * Code mode keeps the job's authority on every harness (plan new 274). The job sets code mode's permission once (a
 * conductor at "ask" may only read, at "project" change files, at "full" run commands) and every CLI and ACP harness
 * starts the ov_code server with it. Codes' own API loop builds the repository tools itself: it must take the narrower
 * of the job's permission and its own level, never a wider one. Runs a real conductor job on the API loop against a
 * stub model whose one tool call is a script that writes a file.
 *   node test/code-mode-scope.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const codeMode = require('../harness/code-mode');

let failed = 0;
const check = async (name, fn) => { try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failed += 1; console.log(`  ✗ ${name}\n${e && e.stack}`); } };

/** A stub chat-completions model: the first turn asks for SCRIPT in execute, the next answers done. */
async function stubModel(script) {
    const requests = [];
    const server = http.createServer((req, res) => {
        let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => {
            requests.push(JSON.parse(b || '{}'));
            const first = requests.length === 1;
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: first ? '' : 'done', ...(first ? { tool_calls: [{ id: 'c0', type: 'function', function: { name: 'execute', arguments: JSON.stringify({ code: script }) } }] } : {}) } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { requests, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

/** A conductor job at SAFETY with code mode on, on Codes' API loop (openai-compatible), in a fresh folder. */
async function conductor(safety, script) {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'cmscope-'));
    fs.writeFileSync(path.join(folder, 'a.txt'), 'before\n');
    const model = await stubModel(script);
    try {
        const { createHarness } = require('../harness');
        const { createStore } = require('../harness/sessions');
        const { runJob } = require('../harness/job');
        const env = { PATH: '/nonexistent', OPENVIBE_CODES_HOME: path.join(folder, '.home'), OPENVIBE_CODES_BASE_URL: model.url, OPENVIBE_CODES_MODEL: 'tiny', OPENVIBE_CODES_API_KEY: 'k', OPENVIBE_CODES_RETRY_MS: '0' };
        const harness = createHarness({ env, store: createStore({ env }) });
        const input = JSON.stringify({ kind: 'conductor', folder, prompt: 'Change a.txt.', agent: 'openai-compatible', safety, code_mode: true });
        const result = await runJob({ input, harness, emit() {}, writeResult() {}, env: {}, tmp: os.tmpdir() });
        const tool = model.requests[1] && model.requests[1].messages.find((m) => m.role === 'tool');
        return { result, requests: model.requests, tool: tool ? JSON.parse(tool.content) : null, text: fs.readFileSync(path.join(folder, 'a.txt'), 'utf8'), folder };
    } finally { await model.close(); }
}

(async () => {
    const why = codeMode.ready();
    if (why) { console.log(`code-mode-scope: skipped here (${why})`); return; }

    await check('a conductor at "ask" on the API loop: code mode reads only, and a script that writes is refused', async () => {
        const run = await conductor('ask', "return await tools.write({ path: 'a.txt', text: 'after\\n' });");
        try {
            assert.deepStrictEqual(run.result.code_mode, { permission: 'read', strict: false, via: 'loop' }, JSON.stringify(run.result.code_mode));
            const execute = run.requests[0].tools.find((x) => x.function.name === 'execute');
            assert.ok(execute, 'execute is offered');
            assert.doesNotMatch(execute.function.description, /\bwrite\b|\bedit\b|\bsh\b/, 'the script tools offered are the read ones');
            assert.strictEqual(run.text, 'before\n', 'the file is unchanged');
            assert.strictEqual(run.tool.ok, false, JSON.stringify(run.tool));
            assert.match(run.tool.error, /tools\.write is not a function|no tool write|may only read/);
        } finally { fs.rmSync(run.folder, { recursive: true, force: true }); }
    });

    await check('a conductor at "project": the same script changes the file (files, no commands)', async () => {
        const run = await conductor('project', "const w = await tools.write({ path: 'a.txt', text: 'after\\n' }); let sh = null; try { await tools.sh({ cmd: 'true' }); } catch (e) { sh = String(e.message); } return { w, sh };");
        try {
            assert.strictEqual(run.result.code_mode.permission, 'files');
            assert.strictEqual(run.text, 'after\n');
            assert.strictEqual(run.tool.ok, true, JSON.stringify(run.tool));
            assert.match(String(run.tool.value.sh), /tools\.sh is not a function|no tool sh|not run commands/, 'no commands at project');
            assert.strictEqual(typeof run.tool.ms, 'number', 'the loop reports how long the script took, as the MCP server does');
        } finally { fs.rmSync(run.folder, { recursive: true, force: true }); }
    });

    await check('the narrower permission wins, and anything unknown or missing reads only', async () => {
        assert.strictEqual(codeMode.narrower('files', 'read'), 'read');
        assert.strictEqual(codeMode.narrower('full', 'edit'), 'edit');
        assert.strictEqual(codeMode.narrower('files', 'edit'), 'files');
        assert.strictEqual(codeMode.narrower('full', 'root'), 'read');
        assert.strictEqual(codeMode.permissionOf(codeMode.descriptor({ root: os.tmpdir(), permission: 'files' })), 'files');
        assert.strictEqual(codeMode.permissionOf({ server: codeMode.serverSpec({ root: os.tmpdir(), permission: 'full' }) }), 'full', 'a descriptor without the field: its server\'s --permission');
        assert.strictEqual(codeMode.permissionOf({ server: { name: 'ov_code', args: [] } }), 'read');
        assert.strictEqual(codeMode.permissionOf({ permission: 'everything', server: codeMode.serverSpec({ root: os.tmpdir(), permission: 'full' }) }), 'read');
        assert.strictEqual(codeMode.permissionOf(null), 'read');
    });

    if (failed) { console.log(`code-mode-scope: ${failed} failed`); process.exitCode = 1; } else console.log('code-mode-scope: all checks passed');
})();
