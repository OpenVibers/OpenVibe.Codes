'use strict';
/**
 * E6 matrix (item 110): every harness the runtime declares, checked against the documented matrix and
 * exercised for resume + skill sync.
 *   - runtime MANIFEST vs docs/harness-runtime.md rows: same harness ids, same terminal_status/steering
 *     (drift in either direction fails here);
 *   - CLI harnesses end-to-end through bin/openvibe-codes with fake binaries recording argv: `run`
 *     captures the harness session id, `resume` must reach the binary in that harness's own resume form
 *     (aider, steering `none`, must receive no resume argument and still succeed);
 *   - the API adapters resume from the session store (prior turns replayed, never invented);
 *   - skill sync: a repo skill's brief rides in the prompt a harness actually receives.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { check, done } = require('./helpers/boot');
const runtime = require('../engine/runtime');
const { apiAgent } = require('../harness/adapters/api');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'openvibe-codes.js');

(async () => {
    await check('runtime manifest and the documented matrix name the same harnesses with the same steering', () => {
        const doc = fs.readFileSync(path.join(ROOT, 'docs', 'harness-runtime.md'), 'utf8');
        const rows = [...doc.matchAll(/^\| `([^`]+)` \| (\w+) \| (\w+) \|/gm)].map((m) => ({ id: m[1], terminal_status: m[2], steering: m[3] }));
        assert.ok(rows.length >= 10, 'doc rows parsed: ' + rows.length);
        for (const id of Object.keys(runtime.MANIFEST)) {
            assert.ok(['resume', 'none'].includes(runtime.forHarness(id).steering), id + ' steering declared');
        }
        assert.ok(rows.every((r) => runtime.forHarness(r.id)), 'every documented harness is declared in code');
        for (const row of rows) {
            const m = runtime.forHarness(row.id);
            assert.ok(m, row.id + ' declared');
            assert.strictEqual(m.terminal_status, row.terminal_status, row.id + ' terminal_status');
            assert.strictEqual(m.steering, row.steering, row.id + ' steering');
            const caps = runtime.capabilities(m);
            assert.strictEqual(caps.includes('harness:steering-resume'), row.steering === 'resume', row.id + ' resume capability');
        }
    });

    // ── fake CLI binaries ──
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codes-matrix-'));
    const binDir = path.join(dir, 'bin');
    const work = path.join(dir, 'work');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(work, { recursive: true });
    fs.writeFileSync(path.join(work, 'a.js'), 'const a = 1;\n');
    const argsFile = path.join(dir, 'argv.jsonl');
    const recorder = (emit) => `#!${process.execPath}
'use strict';
const fs = require('fs');
let input = '';
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
    fs.appendFileSync(process.env.FAKE_ARGS_FILE, JSON.stringify({ argv: process.argv.slice(2), stdin: input.slice(0, 200) }) + '\\n');
    if (process.argv.includes('--version')) { console.log('fake 1.0'); return; }
    if (process.argv[2] === 'usage') { console.log(JSON.stringify({ allowance: { remaining: 1 } })); return; }
    ${emit}
});
`;
    const scripts = {
        claude: `const prompt = process.argv[process.argv.indexOf('-p') + 1] || '';
out({ type: 'system', subtype: 'init', session_id: 'cl-1', model: 'fake-claude' });
out({ type: 'assistant', message: { model: 'fake-claude', content: [{ type: 'text', text: 'claude did: ' + prompt }] } });
out({ type: 'result', subtype: 'success', is_error: false, result: 'claude did: ' + prompt, session_id: 'cl-1', usage: { input_tokens: 10, output_tokens: 5 } });`,
        codex: `const prompt = process.argv[process.argv.length - 1];
out({ type: 'thread.started', thread_id: 'cx-1' });
out({ type: 'item.completed', item: { id: 'i2', type: 'agent_message', text: 'codex did: ' + prompt } });
out({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 7 } });`,
        opencode: `const prompt = process.argv[process.argv.length - 1];
out({ type: 'step_start', sessionID: 'oc-1', part: {} });
out({ type: 'text', sessionID: 'oc-1', part: { messageID: 'm1', text: 'opencode did: ' + prompt } });
out({ type: 'step_finish', sessionID: 'oc-1', part: { tokens: { input: 20, output: 3 }, cost: 0.002 } });`,
        cmd: `const arg = process.argv.find((a) => a.startsWith('--print=')) || '';
const prompt = arg.slice(8);
out({ type: 'event', event: { type: 'run_start', sessionId: 'cc-1' } });
out({ type: 'event', event: { type: 'message_end', content: [{ type: 'text', text: 'cmd did: ' + prompt }] } });
out({ type: 'result', subtype: 'success', finalText: 'cmd did: ' + prompt, sessionId: 'cc-1', usage: { inputTokens: 9, outputTokens: 4 } });`,
        aider: `console.log('aider did: ' + (process.argv[process.argv.indexOf('--message') + 1] || ''));`,
        mcode: `out({ sessionId: 'mm-1', type: 'item.completed', item: { type: 'agent_message', content: 'minimax did' } });
out({ type: 'result', result: 'minimax did' });`,
        muse: `out({ stream: { id: 'mu-1' }, payload_type: 'run.output.delta', payload: { delta: 'muse did' } });
out({ payload_type: 'run.terminal.completed', payload: { text: 'muse did' } });`,
        agy: `out({ conversation_id: 'agy-1', event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'agy did', state: 'DONE' } });
out({ event: 'result', result: { response: 'agy did', status: 'SUCCESS', usage: { input_tokens: 1, output_tokens: 1 } } });`,
    };
    for (const [name, emit] of Object.entries(scripts)) {
        fs.writeFileSync(path.join(binDir, name), recorder(`const out = (o) => console.log(JSON.stringify(o));\n${emit}`), { mode: 0o755 });
    }
    const env = { PATH: binDir, OPENVIBE_CODES_HOME: path.join(dir, 'home'), FAKE_ARGS_FILE: argsFile };
    const cli = (...args) => {
        const r = spawnSync(process.execPath, [BIN, ...args], { cwd: work, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 120_000 });
        return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
    };
    const recorded = () => fs.existsSync(argsFile) ? fs.readFileSync(argsFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    const lastArgvFor = (binName, since) => recorded().slice(since).filter((r) => true).at(-1);

    const resumeCases = [
        { agent: 'claude-code', bin: 'claude', session: 'cl-1', expect: (a) => a.includes('--resume') && a.includes('cl-1') },
        { agent: 'codex', bin: 'codex', session: 'cx-1', expect: (a) => a[0] === 'exec' && a[1] === 'resume' && a.includes('cx-1') },
        { agent: 'opencode', bin: 'opencode', session: 'oc-1', expect: (a) => a.includes('-s') && a.includes('oc-1') },
        { agent: 'command-code', bin: 'cmd', session: 'cc-1', expect: (a) => a.includes('--resume') && a.includes('cc-1') },
        { agent: 'minimax-code', bin: 'mcode', session: 'mm-1', expect: (a) => a.includes('--session') && a.includes('mm-1') },
        { agent: 'muse', bin: 'muse', session: 'mu-1', expect: (a) => a.includes('--session-id') && a.includes('mu-1') },
        { agent: 'antigravity', bin: 'agy', session: 'agy-1', expect: (a) => a.includes('--conversation') && a.includes('agy-1') },
    ];
    for (const c of resumeCases) {
        await check(`resume: ${c.agent} continues its session in its own form`, () => {
            const before = recorded().length;
            const perm = (c.agent === 'opencode' || c.agent === 'command-code') ? ['--permission', 'full'] : [];
            const first = cli('run', '--agent', c.agent, ...perm, '--no-handoff', 'first task');
            assert.strictEqual(first.code, 0, c.agent + ' first run: ' + first.out + first.err);
            const runId = (first.out.match(/^run (run_\S+)/m) || [])[1];
            assert.ok(runId, c.agent + ' run id in: ' + first.out);
            const resumed = cli('resume', runId, ...perm, 'follow up');
            assert.strictEqual(resumed.code, 0, c.agent + ' resume: ' + resumed.out + resumed.err);
            const calls = recorded().slice(before).filter((r) => !r.argv.includes('--version') && r.argv[0] !== 'usage');
            assert.ok(calls.length >= 2, c.agent + ' invoked the binary twice: ' + JSON.stringify(calls.map((x) => x.argv)));
            const last = calls.at(-1).argv;
            assert.ok(c.expect(last), c.agent + ' resume argv: ' + JSON.stringify(last));
        });
    }

    await check('resume: aider (steering none) is refused honestly and never invoked for a resume', () => {
        const before = recorded().length;
        const first = cli('run', '--agent', 'aider', '--no-handoff', 'first task');
        assert.strictEqual(first.code, 0, first.out + first.err);
        const runId = (first.out.match(/^run (run_\S+)/m) || [])[1];
        assert.ok(runId, first.out);
        const resumed = cli('resume', runId, 'follow up');
        assert.strictEqual(resumed.code, 1, resumed.out + resumed.err);
        assert.match(resumed.out + resumed.err, /no session to resume/);
        const resumeCalls = recorded().slice(before).filter((r) => !r.argv.includes('--version'));
        assert.strictEqual(resumeCalls.length, 1, 'aider ran once (the first run) and was never invoked to resume: ' + JSON.stringify(resumeCalls.map((x) => x.argv)));
    });

    await check('skill sync: a repo skill brief rides in the prompt the harness receives', () => {
        const skillDir = path.join(work, '.openvibe', 'skills', 'ship-it');
        fs.mkdirSync(skillDir, { recursive: true });
        fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: ship-it\ndescription: Merge and deploy the change\ninvocation: model\n---\n\n# Ship\nSKILLBODY-MARKER run the tests.\n');
        const before = recorded().length;
        const r = spawnSync(process.execPath, [BIN, 'run', '--agent', 'claude-code', '--no-handoff', 'use ship-it to merge and deploy it now'], {
            cwd: work, env: { ...process.env, ...env, CODES_SKILLS_LOADER: '1' }, encoding: 'utf8', timeout: 120_000,
        });
        assert.strictEqual(r.status, 0, r.stdout + r.stderr);
        const calls = recorded().slice(before).filter((x) => !x.argv.includes('--version'));
        const promptArg = calls.at(-1).argv.join(' ');
        assert.match(promptArg, /ship-it/, 'the skill brief reached the claude argv: ' + promptArg.slice(0, 300));
        assert.match(promptArg, /SKILLBODY-MARKER/, 'the triggered body rides too: ' + promptArg.slice(0, 300));
    });

    await check('api adapters resume from the session store: prior turns replay, nothing invented', async () => {
        const adapter = apiAgent({ id: 'openai-compatible', name: 'OpenAI-compatible', baseUrl: 'http://127.0.0.1:9/v1', model: 'm-test' });
        const seen = [];
        const fetchImpl = async (url, init) => {
            seen.push(JSON.parse(init.body));
            return { ok: true, status: 200, json: async () => ({ choices: [{ message: { role: 'assistant', content: 'done' } }], usage: { prompt_tokens: 3, completion_tokens: 1 } }) };
        };
        const sessions = { load: (id) => id === 'api-1' ? { messages: [{ role: 'system', content: 'S' }, { role: 'user', content: 'PRIOR-TURN' }, { role: 'assistant', content: 'prior answer' }] } : null, save: () => {} };
        const collect = async (t) => {
            const events = [];
            for await (const e of adapter.start(t, { env: {}, fetch: fetchImpl, sessions })) events.push(e);
            return events;
        };
        seen.length = 0;
        await collect({ prompt: 'next please', permission: 'read', resume: 'api-1', model: 'm-test' });
        const resumed = seen[0].messages;
        assert.ok(resumed.some((m) => m.content === 'PRIOR-TURN'), 'prior user turn replayed: ' + JSON.stringify(resumed));
        assert.strictEqual(resumed.at(-1).content, 'next please');
        seen.length = 0;
        await collect({ prompt: 'fresh please', permission: 'read', model: 'm-test' });
        assert.ok(!seen[0].messages.some((m) => m.content === 'PRIOR-TURN'), 'no prior turns without a resume id');
    });

    fs.rmSync(dir, { recursive: true, force: true });
    done();
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
