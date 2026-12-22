'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const { PassThrough } = require('node:stream');
const { acp } = require('../bin/acp');
const { check, done } = require('./helpers/boot');
const { fakeAgents } = require('./helpers/fake-agents');
const { stillRunning } = require('./fixtures/owned-tree-helper.cjs');

const entry = path.join(__dirname, '..', 'bin', 'openvibe-codes.js');
const identity = path.join(__dirname, 'fixtures', 'owned-tree-helper.cjs');
async function waitFor(read) {
    const end = Date.now() + 5000;
    do {
        const v = read();
        if (v) return v;
        await new Promise((resolve) => setTimeout(resolve, 10));
    } while (Date.now() < end);
    assert.fail('the local ACP fixture did not reach readiness');
}

async function exercise(mode) {
    const f = fakeAgents({}, { include: ['claude'] });
    const receipt = path.join(f.dir, 'leader.json');
    const stopped = path.join(f.dir, 'stopped');
    fs.writeFileSync(path.join(f.bin, 'claude'), `#!${process.execPath}
const fs = require('node:fs');
const {describe} = require(${JSON.stringify(identity)});
if (process.argv.includes('--version')) { console.log('1.0.0'); process.exit(0); }
process.on('SIGTERM', () => setTimeout(() => {
    fs.writeFileSync(${JSON.stringify(stopped)}, 'settled'); process.exit(0);
}, 450));
fs.writeFileSync(${JSON.stringify(receipt + '.tmp')}, JSON.stringify(describe(process.pid)));
fs.renameSync(${JSON.stringify(receipt + '.tmp')}, ${JSON.stringify(receipt)});
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'fixture', model: 'fixture' }));
setInterval(() => console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'fixture update' }] } })), 60);
setTimeout(() => process.exit(0), 7000);
`, { mode: 0o755 });

    const child = spawn(process.execPath, [entry, 'acp', '--agent', 'claude-code'], {
        stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...f.env, PATH: f.bin + path.delimiter + process.env.PATH },
    });
    const replies = [];
    readline.createInterface({ input: child.stdout }).on('line', (line) => { replies.push(JSON.parse(line)); });
    child.stderr.resume();
    let exit;
    const exited = new Promise((resolve, reject) => { child.once('exit', (code) => { exit = { code }; resolve(code); }); child.once('error', reject); });
    const send = (id, method, params) => child.stdin.write(JSON.stringify({
        jsonrpc: '2.0', ...(id == null ? {} : { id }), method, params,
    }) + '\n');
    try {
        send(1, 'session/new', { cwd: f.work });
        const opened = await waitFor(() => replies.find((r) => r.id === 1));
        assert.ok(opened.result?.sessionId, JSON.stringify(opened));
        const { sessionId } = opened.result;
        send(2, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'ordinary local fixture' }] });
        await waitFor(() => fs.existsSync(receipt) && replies.some((r) => r.method === 'session/update'));
        const original = JSON.parse(fs.readFileSync(receipt, 'utf8'));
        if (mode.includes('reload')) {
            send(3, 'session/load', { sessionId, cwd: f.work });
            assert.ok((await waitFor(() => replies.find((r) => r.id === 3))).result);
            send(4, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'overlap fixture' }] });
            const overlap = await waitFor(() => replies.find((r) => r.id === 4));
            assert.equal(overlap.error?.code, -32603, 'reloading did not admit a second prompt');
            send(5, 'session/load', { sessionId, cwd: f.dir });
            const changed = await waitFor(() => replies.find((r) => r.id === 5));
            assert.equal(changed.error?.code, -32603, 'reloading cannot change an active prompt working folder');
        }
        if (mode.startsWith('cancel')) {
            send(null, 'session/cancel', { sessionId });
            const result = await waitFor(() => replies.find((r) => r.id === 2));
            assert.equal(result.result?.stopReason, 'cancelled');
        }
        if (mode.startsWith('output')) child.stdout.destroy();
        else child.stdin.end();
        await waitFor(() => exit);
        assert.equal(await exited, 0);
        assert.ok(fs.existsSync(stopped) && !stillRunning(original), 'ACP exit must wait for the original local agent to finish');
    } finally {
        child.stdin.destroy();
        // A failing fixture must still drain its own harmless process, without signalling a reused PID.
        if (fs.existsSync(receipt)) {
            const original = JSON.parse(fs.readFileSync(receipt, 'utf8'));
            if (stillRunning(original)) {
                try { process.kill(original.pid, 'SIGKILL'); } catch (err) { if (err.code !== 'ESRCH') throw err; }
            }
        }
        if (child.exitCode == null) child.kill('SIGKILL');
        f.cleanup();
    }
}

(async () => {
    await check('ACP explicit cancel confirms cleanup before finishing the prompt', () => exercise('cancel'));
    await check('ACP reload keeps its prompt owner for explicit Cancel', () => exercise('cancel-reload'));
    await check('ACP editor EOF waits for the same cleanup before exiting', () => exercise('input'));
    await check('ACP output-only disconnect cleans up with stdin still open, even after reload', () => exercise('output-reload'));
    await check('ACP handles a prompt and its Cancel in the same editor write in order', async () => {
        const f = fakeAgents({}, { include: [] });
        const input = new PassThrough(), output = new PassThrough();
        const replies = [];
        readline.createInterface({ input: output }).on('line', (line) => { replies.push(JSON.parse(line)); });
        const encode = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', ...(id == null ? {} : { id }), method, params }) + '\n';
        const running = acp({ input, output, harness: {
            agents: () => [],
            store: { root: f.dir, loadRun: () => null },
            run({ signal }) {
                const seq = (async function* () {
                    if (!signal.aborted) await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
                    yield { type: 'result', is_error: true, tree_stopped: true, result: 'stopped' };
                }());
                seq.runId = 'fixture';
                return seq;
            },
        } });
        try {
            input.write(encode(1, 'session/new', { cwd: f.work }));
            const { sessionId } = (await waitFor(() => replies.find((r) => r.id === 1))).result;
            input.write(encode(2, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'ordinary fixture' }] })
                + encode(null, 'session/cancel', { sessionId }));
            const response = await waitFor(() => replies.find((r) => r.id === 2));
            assert.equal(response.result?.stopReason, 'cancelled');
            input.end();
            assert.equal(await running, 0);
        } finally { input.end(); output.end(); f.cleanup(); }
    });
    await check('ACP EOF reports unconfirmed cleanup instead of a successful exit', async () => {
        const f = fakeAgents({}, { include: [] });
        const input = new PassThrough(), output = new PassThrough(), errors = new PassThrough();
        let reply = '', diagnostic = '', begun = false, stopped = false;
        output.on('data', (chunk) => { reply += chunk; });
        errors.on('data', (chunk) => { diagnostic += chunk; });
        const running = acp({ input, output, errors, harness: {
            agents: () => [],
            store: { root: f.dir, loadRun: () => null },
            run({ signal }) {
                const seq = (async function* () {
                    begun = true;
                    if (!signal.aborted) await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
                    stopped = true;
                    yield { type: 'result', is_error: true, tree_stopped: false, result: 'process tree cleanup could not be confirmed' };
                }());
                seq.runId = 'fixture';
                return seq;
            },
        } });
        try {
            input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: f.work } }) + '\n');
            await waitFor(() => reply.includes('sessionId'));
            const { sessionId } = JSON.parse(reply.trim()).result;
            input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: {
                sessionId, prompt: [{ type: 'text', text: 'local unknown-cleanup fixture' }],
            } }) + '\n');
            await waitFor(() => begun);
            input.end();
            assert.equal(await running, 1);
            assert.ok(stopped);
            assert.match(diagnostic, /cleanup could not be confirmed/);
        } finally {
            input.end();
            f.cleanup();
        }
    });
    done();
})().catch((err) => { console.error(err); process.exit(1); });
