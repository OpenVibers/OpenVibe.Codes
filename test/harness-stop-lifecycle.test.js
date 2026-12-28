'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnAgent, startProcess, within } = require('../harness/process');
const { createHarness } = require('../harness');
const { apiAgent, runCommand } = require('../harness/adapters/api');
const ev = require('../harness/events');
const { check, done } = require('./helpers/boot');
const cli = require('../harness/adapters/cli');
const { fakeAgents } = require('./helpers/fake-agents');
const { stillRunning } = require('./fixtures/owned-tree-helper.cjs');

async function final(run) {
    const results = [];
    for await (const row of run) if (row.type === 'result') results.push(row);
    assert.equal(results.length, 1, 'exactly one terminal result');
    return results[0];
}

(async () => {
    const f = fakeAgents();
    try {
        const dummy = () => { throw new Error('an unadmitted request ran'); };
        const env = { ...f.env, OPENVIBE_CODES_BASE_URL: 'http://127.0.0.1:1/v1' };
        await check('already-aborted and repeatedly pre-cancelled API/harness calls never start', async () => {
            const cases = [
                (signal) => apiAgent({ id: 'local', name: 'Local', baseUrl: env.OPENVIBE_CODES_BASE_URL, model: 'fixture' }).start({ prompt: 'local fixture', cwd: f.work, signal }, { fetch: dummy }),
                (signal) => createHarness({ env, fetch: dummy }).run({ agent: 'openai-compatible', prompt: 'local fixture', cwd: f.work, signal }),
            ];
            for (const start of cases) for (const aborted of [true, false]) {
                const source = new AbortController();
                if (aborted) source.abort();
                const run = start(source.signal);
                if (!aborted) { run.cancel(); run.cancel(); }
                assert.match((await final(run)).result, /stopped/i);
            }
        });

        await check('low-level pre-cancel or pre-abort never admits a child', async () => {
            for (const aborted of [true, false]) {
                const source = new AbortController();
                if (aborted) source.abort();
                const run = spawnAgent({ cmd: process.execPath, args: ['-e', ''], signal: source.signal,
                    parser: { line() {}, end(info, emit) { emit({ type: 'result', ...info }); } } });
                if (!aborted) { run.cancel(); run.cancel(); }
                assert.ok(!run.pid, 'no child PID was ever assigned');
                const end = await final(run);
                assert.equal(end.cancelled, true);
                assert.equal(end.treeStopped, true);
            }
        });

        await check('an early result is not published as success after cancel or timeout', async () => {
            for (const mode of ['cancel', 'timeout']) {
                const parser = { line(raw, emit) { emit(ev.result({ ok: true, text: raw })); emit(ev.text('ready')); }, end() {} };
                const run = spawnAgent({ cmd: process.execPath, args: ['-e', "console.log('partial'); setInterval(() => {}, 1000)"], parser, timeoutMs: mode === 'timeout' ? 400 : 5000 });
                const first = await run.next();
                if (mode === 'cancel') run.cancel();
                assert.equal(first.value.type, 'assistant', 'show live text, not an early terminal result');
                const last = await final(run);
                assert.equal(last.is_error, true);
                assert.match(last.result, mode === 'timeout' ? /time limit/i : /stopped/i);
            }
        });
        await check('cancel at handoff keeps the second agent unadmitted', async () => {
            const h = createHarness({ env: { ...f.env, FAKE_CLAUDE: 'fail' } });
            const run = h.run({ prompt: 'local fixture', agent: 'claude-code', cwd: f.work, handoff: true });
            const events = [];
            for await (const e of run) {
                events.push(e);
                if (e.subtype === 'handoff') { run.cancel(); run.cancel(); }
            }
            assert.ok(events.some((e) => e.subtype === 'handoff'));
            assert.equal(run.summary().attempts.length, 1);
            assert.match(run.summary().result.result, /stopped/i);
        });

        await check('abort during token lookup never dispatches a new model request', async () => {
            const source = new AbortController();
            let started, unlock;
            const entry = new Promise((resolve) => { started = resolve; });
            const latch = new Promise((resolve) => { unlock = resolve; });
            let calls = 0;
            const adapter = apiAgent({ id: 'local', name: 'Local', baseUrl: env.OPENVIBE_CODES_BASE_URL,
                token: async () => { started(); await latch; return null; } });
            const run = adapter.start({ prompt: 'local fixture', cwd: f.work, signal: source.signal }, { fetch: () => { calls++; return dummy(); } });
            const outcome = final(run);
            await entry;
            source.abort();
            unlock();
            assert.match((await outcome).result, /stopped/i);
            assert.equal(calls, 0);
        });

        await check('Exchange Stop aborts the real Network token mint and never dispatches a late completion', async () => {
            for (const mode of ['cancel', 'return', 'normal']) {
                const source = new AbortController();
                let entered, release, mintSignal;
                const minting = new Promise((resolve) => { entered = resolve; });
                const held = new Promise((resolve) => { release = resolve; });
                const seen = [];
                const h = createHarness({ env: {
                    ...f.env, OPENVIBE_APP_ID: 'synthetic-app-id', OPENVIBE_APP_SECRET: 'inert-marker',
                    OPENVIBE_NETWORK_URL: 'https://network.fixture.invalid', OPENVIBE_EXCHANGE_URL: 'https://exchange.fixture.invalid',
                }, fetch: async (input, opts) => {
                    const url = new URL(String(input?.url || input));
                    seen.push(url.pathname);
                    if (url.pathname === '/oauth/token') {
                        mintSignal = opts?.signal || input?.signal;
                        entered();
                        await held;  // intentionally does not honor the signal; a late reply must still be ignored
                        return Response.json({ access_token: 'inert-marker', expires_in: 300 });
                    }
                    assert.equal(url.pathname, '/v1/chat/completions');
                    return Response.json({ choices: [{ message: { content: 'ordinary answer' } }] });
                } });
                const run = h.run({ agent: 'deepseek', prompt: 'ordinary fixture', cwd: f.work, signal: source.signal });
                assert.equal((await run.next()).value.subtype, 'init');
                const pending = mode === 'return' ? run.next() : final(run);
                try {
                    await within(minting, 3000);
                    assert.ok(mintSignal, 'mint received the cancellation signal');
                    if (mode === 'normal') {
                        release();
                        assert.equal((await within(pending, 3500)).is_error, false);
                        assert.deepEqual(seen, ['/oauth/token', '/v1/chat/completions']);
                    } else if (mode === 'return') {
                        await within(run.return(), 3500);
                        assert.ok(mintSignal.aborted);
                        release();
                        await within(pending, 1000);
                    } else {
                        source.abort();
                        const stopped = await within(pending, 3500);
                        assert.match(stopped.result, /stopped/i);
                        assert.notEqual(stopped.tree_stopped, false);
                        assert.ok(mintSignal.aborted);
                        release();
                    }
                    await new Promise((resolve) => setImmediate(resolve));
                    if (mode !== 'normal') assert.deepEqual(seen, ['/oauth/token']);
                } finally { release(); run.cancel(); }
            }
        });

        await check('Stop during an already-visible retry warning skips backoff and does not report a process error', async () => {
            for (const make of [
                (signal, fetch) => apiAgent({ id: 'local', name: 'Local', baseUrl: env.OPENVIBE_CODES_BASE_URL }).start(
                    { prompt: 'ordinary local fixture', cwd: f.work, signal }, { env, fetch }),
                (signal, fetch) => createHarness({ env, fetch }).run(
                    { prompt: 'ordinary local fixture', cwd: f.work, agent: 'openai-compatible', signal }),
            ]) {
                const source = new AbortController();
                let requests = 0;
                const run = make(source.signal, async () => {
                    requests++;
                    return new Response(JSON.stringify({ message: 'busy' }), { status: 503, headers: { 'Retry-After': '3' } });
                });
                assert.equal((await run.next()).value.subtype, 'init');
                assert.equal((await run.next()).value.subtype, 'warning');
                source.abort();
                run.cancel(); run.cancel();
                const at = performance.now();
                const outcome = await final(run);
                assert.match(outcome.result, /stopped/i);
                assert.notEqual(outcome.tree_stopped, false);
                assert.equal(requests, 1);
                assert.ok(performance.now() - at < 1200, 'an already-aborted signal cannot wait out Retry-After');
            }
        });

        // The synthetic helper publishes its own identity atomically before the shell prints readiness.
        const fixture = path.join(__dirname, 'fixtures', 'owned-tree-helper.cjs');
        const sh = (value) => "'" + String(value).replaceAll("'", "'\"'\"'") + "'";
        const command = (file, pipe, linger) => `${sh(process.execPath)} ${sh(fixture)} ${sh(file)}${pipe ? '' : ' >/dev/null 2>&1'} &
            while [ ! -s ${sh(file)} ]; do sleep 0.01; done; echo ready${linger ? '; wait' : ''}`;
        const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (err) { return err.code !== 'ESRCH'; } };
        async function readFixture(file, read) {
            const end = Date.now() + 3000;
            do {
                try {
                    const hit = read(fs.readFileSync(file, 'utf8'));
                    if (hit) return hit;
                } catch (e) {
                    if (e.code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e;
                }
                await new Promise((resolve) => setTimeout(resolve, 10));
            } while (Date.now() < end);
            assert.fail('the synthetic process never published its identity');
        }
        const positive = (pid) => Number.isSafeInteger(pid) && pid > 1;
        const pidFrom = (file) => readFixture(file, (text) => positive(Number(text)) ? Number(text) : null);
        const originalFrom = (file) => readFixture(file, (text) => {
            const row = JSON.parse(text);
            return positive(row?.pid) && typeof row.born === 'string' && row.born ? row : null;
        });

        await check('owned helper verification distinguishes original, reused, absent and already-stopped processes', async () => {
            const original = { pid: 500, born: 'first', state: 'S' };
            assert.ok(stillRunning(original, original));
            assert.ok(!stillRunning(original, { ...original, born: 'later' }));
            assert.ok(!stillRunning(original, { ...original, state: 'Z' }));
            assert.ok(!stillRunning(original, null));
        });

        await check('API code-mode Stop and iterator return settle all owned shell helpers before returning', async () => {
            for (const mode of ['cancel', 'return', 'normal']) {
                const abort = new AbortController();
                const files = [path.join(f.work, `code-helper-${mode}-A`), path.join(f.work, `code-helper-${mode}-B`)];
                const forTools = mode === 'normal' ? 'return (await tools.ls({ path: "." })).length;'
                    : `await Promise.all([${files.map((file) => `tools.sh({ cmd: ${JSON.stringify(command(file, true, true))} })`).join(',')}]); return 1;`;
                let calls = 0;
                const adapter = apiAgent({ id: 'fixture', name: 'fixture', baseUrl: env.OPENVIBE_CODES_BASE_URL, model: 'fixture' });
                // Code mode as a job at "full" hands it: the descriptor carries the job's permission, and the loop
                // never runs scripts wider than it (one without it reads only, so tools.sh would be refused).
                const run = adapter.start({ prompt: 'ordinary fixture', cwd: f.work, permission: 'full', signal: abort.signal,
                    options: { codeMode: { server: {}, permission: 'full' } } }, { fetch: async () => {
                    calls++;
                    const answer = calls === 1 ? { tool_calls: [{ id: 'execute-1', type: 'function', function: {
                        name: 'execute', arguments: JSON.stringify({ code: forTools }),
                    } }] } : { content: 'ordinary answer' };
                    return Response.json({ choices: [{ message: answer }] });
                } });
                try {
                    assert.equal((await run.next()).value.subtype, 'init');
                    assert.equal((await run.next()).value.message.content[0].name, 'execute');
                    if (mode === 'normal') {
                        const output = (await run.next()).value.message.content[0];
                        assert.equal(output.is_error, false);
                        assert.equal(JSON.parse(output.content).ok, true);
                        assert.equal((await final(run)).is_error, false);
                        assert.equal(calls, 2);
                        continue;
                    }
                    const pending = mode === 'return' ? run.next() : final(run);
                    const originals = await Promise.all(files.map(originalFrom));
                    assert.ok(originals.every((row) => stillRunning(row)));
                    if (mode === 'return') {
                        await within(run.return(), 4500);
                        await within(pending, 1000);
                    } else {
                        abort.abort();
                        const stopped = await within(pending, 4500);
                        assert.equal(stopped.is_error, true);
                        assert.match(stopped.result, /stopped/i);
                        assert.notEqual(stopped.tree_stopped, false);
                    }
                    assert.ok(originals.every((row) => !stillRunning(row)), 'no original tool helper can execute');
                    assert.equal(calls, 1);
                } finally {
                    run.cancel();
                    for (const file of files) if (fs.existsSync(file)) {
                        const row = JSON.parse(fs.readFileSync(file, 'utf8'));
                        if (stillRunning(row)) {
                            try { process.kill(row.pid, 'SIGKILL'); } catch (err) { if (err.code !== 'ESRCH') throw err; }
                        }
                    }
                }
            }
        });

        await check('API command natural exit, cancellation and timeout settle inherited and redirected helpers', async () => {
            for (const pipe of [false, true]) for (const mode of ['exit', 'abort', 'timeout']) {
                const source = new AbortController();
                const file = path.join(f.work, `helper-${pipe}-${mode}`);
                const started = performance.now();
                let ready, output = '';
                const printed = new Promise((resolve) => { ready = resolve; });
                const pending = runCommand(command(file, pipe, mode !== 'exit'), f.work, source.signal, (chunk) => {
                    output += chunk;
                    if (output.includes('ready')) ready(output);
                }, mode === 'timeout' ? 2500 : 5000);
                const original = await originalFrom(file);
                if (mode === 'abort') {
                    // The child's receipt precedes the shell's output. Wait for both before requesting Stop.
                    assert.match(await Promise.race([printed, pending.then(([text]) => text)]), /ready/);
                    source.abort();
                }
                const [text, failed, treeStopped] = await pending;
                assert.match(text, /ready/);
                assert.equal(treeStopped, true);
                assert.equal(failed, mode !== 'exit');
                if (mode === 'abort') assert.match(text, /stopped/i);
                if (mode === 'timeout') assert.match(text, /time limit/i);
                assert.ok(!stillRunning(original), 'the original helper has stopped: ' + mode + ', inherited pipes ' + pipe);
                assert.ok(performance.now() - started < 6000, 'did not wait for the helper to finish on its own');
            }
        });

        await check('break, return and throw wait for real local cleanup, including at a tool-progress event', async () => {
            for (const method of ['break', 'return', 'throw']) {
                const file = path.join(f.work, `close-${method}`);
                const tool = { id: 't1', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: command(file, true, true) }) } };
                const fetcher = async () => new Response(JSON.stringify({ choices: [{ message: { content: '', tool_calls: [tool] } }] }), { headers: { 'content-type': 'application/json' } });
                const h = createHarness({ env, fetch: fetcher });
                const handle = h.run({ prompt: 'local fixture', agent: 'openai-compatible', cwd: f.work, permission: 'full', handoff: false });
                const error = new Error('fixture consumer threw');
                let original;
                if (method === 'break') {
                    for await (const e of handle) if (e.subtype === 'tool_progress') { original = await originalFrom(file); break; }
                } else {
                    let e;
                    do { e = await handle.next(); assert.ok(!e.done); } while (e.value.subtype !== 'tool_progress');
                    original = await originalFrom(file);
                    if (method === 'return') await handle.return();
                    else await assert.rejects(handle.throw(error), (seen) => seen === error);
                }
                assert.ok(original && !stillRunning(original), 'closing the iterator waits for the owned helper');
                assert.match(handle.summary().result.result, /stopped/i);
            }
        });

        await check('unconfirmed API cleanup reports the tool and forbids the next tool, provider turn and handoff', async () => {
            const leaderFile = path.join(f.work, 'own-shell-pid');
            const secondFile = path.join(f.work, 'should-not-run');
            const call = (id, code) => ({ id, type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: code }) } });
            const body = { choices: [{ message: { content: '', tool_calls: [
                call('first', `echo "$$" > "${leaderFile}"; echo ready; sleep 20`),
                call('second', `echo not-admitted > "${secondFile}"`),
            ] } }] };
            let requests = 0, pid;
            const fetcher = async () => { requests++; return new Response(JSON.stringify(body)); };
            const harness = createHarness({ env, fetch: fetcher });
            const run = harness.run({ prompt: 'local fixture', agent: 'openai-compatible', permission: 'full', cwd: f.work });
            const realKill = process.kill;
            const rows = [];
            try {
                for await (const e of run) {
                    rows.push(e);
                    if (e.subtype === 'tool_progress' && !pid) {
                        pid = await pidFrom(leaderFile);
                        process.kill = (p, sig) => p === -pid && sig === 0 ? true : realKill(p, sig);
                        run.cancel();
                    }
                }
            } finally { process.kill = realKill; run.cancel(); }
            assert.equal(requests, 1);
            assert.equal(run.summary().attempts.length, 1);
            assert.ok(pid > 0 && !alive(pid));
            assert.ok(!fs.existsSync(secondFile));
            const answer = rows.find((e) => e.type === 'user');
            assert.match(answer.message.content[0].content, /cleanup could not be confirmed/);
            assert.equal(run.summary().result.tree_stopped, false);
        });

        await check('aborted code-mode CLI setup never prepares project configuration', async () => {
            const source = new AbortController();
            source.abort();
            const folder = fs.mkdtempSync(path.join(f.work, 'no-config-'));
            for (const agent of [cli.opencode, cli.commandCode, cli.muse]) {
                const restores = [];
                const codeMode = { server: { name: 'local', command: process.execPath, args: [] }, hint: () => 'local', restores };
                const run = agent.start({ prompt: 'local fixture', cwd: folder, signal: source.signal, options: { codeMode } }, { env: f.env });
                assert.match((await final(run)).result, /stopped/i);
                assert.equal(restores.length, 0);
                assert.deepEqual(fs.readdirSync(folder), []);
            }
        });

        await check('four real CLI parsers preserve successful output and reject interrupted/uncertain completion', async () => {
            const fixture = {
                'claude-code': [{ type: 'result', subtype: 'success', is_error: false, result: 'local result' }, { type: 'assistant' }],
                codex: [{ type: 'thread.started', thread_id: 'fixture' }, { type: 'item.completed', item: { type: 'agent_message', text: 'local result' } }, { type: 'turn.completed' }],
                opencode: [{ type: 'text', part: { text: 'local result' }, sessionID: 'fixture' }],
                'command-code': [{ type: 'result', subtype: 'success', finalText: 'local result' }, { type: 'event', event: { type: 'run_start', sessionId: 'fixture' } }],
            };
            const realKill = process.kill;
            for (const agent of [cli.claudeCode, cli.codex, cli.opencode, cli.commandCode]) {
                for (const mode of ['exit', 'cancel', 'timeout', 'unconfirmed']) {
                    const pathToBin = path.join(f.bin, agent.bin);
                    fs.writeFileSync(pathToBin, `#!${process.execPath}
for(const row of ${JSON.stringify(fixture[agent.id])}) console.log(JSON.stringify(row));
${mode === 'exit' ? '' : 'setInterval(() => {}, 1000);'}
`, { mode: 0o755 });
                    const run = agent.start({ prompt: 'local fixture', cwd: f.work, permission: 'full', timeoutMs: mode === 'timeout' ? 1000 : 5000 }, { env: f.env });
                    try {
                        if (mode === 'cancel' || mode === 'unconfirmed') {
                            const first = await run.next();
                            assert.notEqual(first.value.type, 'result', 'terminal output waits for cleanup');
                            if (mode === 'unconfirmed') {
                                const pgid = -run.pid;
                                // Simulate an inconclusive group probe after sending real signals to our own test child.
                                process.kill = (pid, sig) => pid === pgid && sig === 0 ? true : realKill(pid, sig);
                            }
                            run.cancel(); run.cancel();
                        }
                        const outcome = await final(run);
                        assert.equal(outcome.is_error, mode !== 'exit', `${agent.id}: ${mode}`);
                        assert.equal(outcome.tree_stopped, mode !== 'unconfirmed');
                        assert.match(outcome.result, { exit: /local result/, cancel: /stopped/i, timeout: /time limit/i, unconfirmed: /cleanup could not be confirmed/ }[mode]);
                    } finally { process.kill = realKill; run.cancel(); }
                }
            }
        });

        await check('unconfirmed CLI cleanup rejects iterator closure after the bounded wait', async () => {
            const parser = { line(raw, emit) { emit(ev.text(raw)); }, end(info, emit) { emit(ev.result({ ok: true, text: 'local result' })); } };
            const run = spawnAgent({ cmd: process.execPath, args: ['-e', "console.log('ready'); setInterval(() => {}, 1000)"], parser, timeoutMs: 5000 });
            await run.next();
            const killed = run.pid;
            const realKill = process.kill;
            try {
                process.kill = (pid, sig) => pid === -killed && sig === 0 ? true : realKill(pid, sig);
                await assert.rejects(run.return(), { code: 'harness.cleanup_unconfirmed' });
            } finally { process.kill = realKill; run.cancel(); }
            assert.ok(!alive(killed), 'no actual undrained test process is kept alive');
        });

        await check('a missing close notification cannot keep a finished child or its pipe readers attached', async () => {
            const child = startProcess({ cmd: process.execPath, args: ['-e', ''], attach(target) {
                // No real external or detached process needed to simulate one withheld notification.
                target.removeAllListeners('close');
            } });
            const outcome = await child.done;
            assert.equal(outcome.code, 0);
            assert.equal(outcome.treeStopped, false);
            assert.ok(child.child.stdout.destroyed && child.child.stderr.destroyed);
        });
        await check('cancellation with no exit notification has its own terminal deadline', async () => {
            const run = startProcess({ cmd: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], graceMs: 0,
                attach(child) { child.removeAllListeners('exit'); } });
            run.cancel(); run.cancel();
            const result = await run.done;
            assert.equal(result.cancelled, true);
            assert.equal(result.treeStopped, false);
            assert.ok(!alive(run.child.pid));
        });
    } finally { f.cleanup(); }
    done();
})().catch((error) => { console.error(error); process.exitCode = 1; });
