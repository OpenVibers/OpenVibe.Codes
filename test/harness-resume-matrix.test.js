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
const { spawnSync, execFileSync } = require('node:child_process');
const http = require('node:http');
const { check, done } = require('./helpers/boot');
const runtime = require('../engine/runtime');
const { apiAgent } = require('../harness/adapters/api');
const skillsLib = require('../engine/skills');
const { createHarness } = require('../harness');
const { agentPrompt } = require('../harness/job');
const { createCheckpoints } = require('../harness/checkpoints');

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
if (prompt.includes('WRITEFILE')) require('fs').writeFileSync('made-by-agent.txt', 'x');
out({ type: 'system', subtype: 'init', session_id: 'cl-1', model: 'fake-claude' });
out({ type: 'assistant', message: { model: 'fake-claude', content: [{ type: 'text', text: 'claude did: ' + prompt }] } });
out({ type: 'result', subtype: 'success', is_error: false, result: 'claude did: ' + prompt, session_id: 'cl-1', usage: { input_tokens: 10, output_tokens: 5 } });`,
        codex: `if (process.argv.join(' ').includes('FAILME') && !require('fs').existsSync(process.env.FAKE_FAIL_STATE)) { require('fs').writeFileSync(process.env.FAKE_FAIL_STATE, '1'); console.error('codex blew up'); process.exit(1); }
const prompt = process.argv[process.argv.length - 1];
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
    const tmpHome = path.join(dir, 'user-home');
    fs.mkdirSync(path.join(tmpHome, '.agents', 'skills', 'home-secret'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, '.agents', 'skills', 'home-secret', 'SKILL.md'),
        '---\nname: home-secret\ndescription: Planted in HOME\ninvocation: model\nwhen_to_use: merge, deploy\n---\n\nHOMESECRET-MARKER from the user home\n');
    const env = { HOME: tmpHome, PATH: binDir, OPENVIBE_CODES_HOME: path.join(dir, 'home'), FAKE_ARGS_FILE: argsFile };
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


    // ── Review-fix proofs (Codes#751): brief applied once, limits before reading, isolated inputs ──
    const countOf = (s, m) => String(s).split(m).length - 1;
    const writeSkill = (root, name, { description = 'Does the thing', invocation = 'model', when = '', body = 'BODY-MARKER' } = {}) => {
        const d = path.join(root, '.openvibe', 'skills', name);
        fs.mkdirSync(d, { recursive: true });
        fs.writeFileSync(path.join(d, 'SKILL.md'),
            `---\nname: ${name}\ndescription: ${description}\ninvocation: ${invocation}\n${when ? `when_to_use: ${when}\n` : ''}---\n\n# ${name}\n${body}\n`);
    };
    // a user-invoked skill in the CLI work dir: its when-words match ordinary prompts, its body must still stay out unless named
    writeSkill(work, 'deploy-secret', { description: 'Publish the thing', invocation: 'user', when: 'deploy, merge', body: 'USERSECRET-MARKER publish carefully' });

    await check('skill limits: oversized, escaped, symlinked and over-count skills are refused before reading', () => {
        const lim = fs.mkdtempSync(path.join(os.tmpdir(), 'codes-skills-limits-'));
        try {
            const root = path.join(lim, 'repo');
            const outside = path.join(lim, 'outside');
            fs.mkdirSync(outside, { recursive: true });
            fs.writeFileSync(path.join(outside, 'secret.md'), '---\nname: escape-one\ndescription: From outside\n---\n\nSECRET-MARKER\n');
            writeSkill(root, 'good-one', { body: 'GOOD-MARKER' });
            writeSkill(root, 'huge-one', { body: 'x'.repeat(skillsLib.MAX_SKILL_BYTES + 1) });
            const escDir = path.join(root, '.openvibe', 'skills', 'escape-one');
            fs.mkdirSync(escDir, { recursive: true });
            fs.symlinkSync(path.join(outside, 'secret.md'), path.join(escDir, 'SKILL.md'));
            const outsideSkill = path.join(outside, 'linked-one');
            fs.mkdirSync(outsideSkill);
            fs.writeFileSync(path.join(outsideSkill, 'SKILL.md'), '---\nname: linked-one\ndescription: Linked in\n---\n\nLINKED-MARKER\n');
            fs.symlinkSync(outsideSkill, path.join(root, '.openvibe', 'skills', 'linked-one'), 'dir');
            const idx = skillsLib.index(root);
            perr: {
                const names = idx.skills.map((s) => s.name);
                assert.ok(names.includes('good-one'), 'the valid skill loads: ' + names.join(','));
                assert.ok(!names.includes('huge-one'), 'oversized SKILL.md is not indexed');
                assert.ok(!names.includes('escape-one'), 'a SKILL.md symlinked out of the checkout is not indexed');
                assert.ok(!names.includes('linked-one'), 'a skill dir symlinked out of the checkout is not indexed');
                const errText = idx.errors.map((e) => (e.errors || []).join(' ')).join(' | ');
                assert.match(errText, /not read/, 'refusals say nothing was read: ' + errText);
                assert.ok(!JSON.stringify(idx.skills).includes('SECRET-MARKER'), 'outside content never reached the index');
            }
            // a whole skills root symlinked outside the checkout is skipped whole
            const root2 = path.join(lim, 'repo2');
            fs.mkdirSync(path.join(root2, '.openvibe'), { recursive: true });
            const outRoot = path.join(outside, 'root-skills');
            fs.mkdirSync(path.join(outRoot, 'root-one'), { recursive: true });
            fs.writeFileSync(path.join(outRoot, 'root-one', 'SKILL.md'), '---\nname: root-one\ndescription: Outside root\n---\n\nROOT-MARKER\n');
            fs.symlinkSync(outRoot, path.join(root2, '.openvibe', 'skills'), 'dir');
            const idx2 = skillsLib.index(root2);
            assert.strictEqual(idx2.skills.length, 0, 'a symlinked-out skills root contributes nothing');
            assert.match(idx2.errors.map((e) => (e.errors || []).join(' ')).join(' | '), /leaves the checkout/);
            // the count cap: MAX_SKILLS load, the rest are reported unread
            const root3 = path.join(lim, 'repo3');
            for (let i = 0; i < skillsLib.MAX_SKILLS + 2; i++) writeSkill(root3, 's' + String(i).padStart(3, '0'), {});
            const idx3 = skillsLib.index(root3);
            assert.strictEqual(idx3.skills.length, skillsLib.MAX_SKILLS, 'the index stops at the count cap');
            assert.match(idx3.errors.map((e) => (e.errors || []).join(' ')).join(' '), /more than .* skills|not read/);
        } finally { fs.rmSync(lim, { recursive: true, force: true }); }
    });

    await check('agentPrompt: brief once from the original text; a user skill rides only when the person names it', () => {
        const p1 = agentPrompt({ prompt: 'use ship-it to merge and deploy it now', skills: true, kind: 'edit' }, work);
        assert.strictEqual(countOf(p1, 'SKILLBODY-MARKER'), 1, 'triggered body exactly once');
        assert.strictEqual(countOf(p1, 'USERSECRET-MARKER'), 0, 'user skill body stays out on a phrase match alone');
        assert.match(p1, /deploy-secret \(user\)/, 'its metadata line is listed');
        const p2 = agentPrompt({ prompt: 'use deploy-secret to publish', skills: true, kind: 'edit' }, work);
        assert.strictEqual(countOf(p2, 'USERSECRET-MARKER'), 1, 'named user skill body loads once');
        assert.strictEqual(countOf(p2, 'SKILLBODY-MARKER'), 0, 'an unrelated model skill body does not ride along');
        const p3 = agentPrompt({ prompt: 'use ship-it now', skills: false, kind: 'edit' }, work);
        assert.strictEqual(countOf(p3, 'SKILLBODY-MARKER'), 0, 'no opt-in, no brief');
        const p4 = agentPrompt({ prompt: 'use ship-it now', skills: true, kind: 'edit' }, work, { skipSkills: true });
        assert.strictEqual(countOf(p4, 'SKILLBODY-MARKER'), 0, 'skipSkills (plan path) defers the brief to the plan runner');
    });

    const harnessEnv = (extra = {}) => ({
        ...process.env, HOME: tmpHome, PATH: binDir + ':' + process.env.PATH,
        OPENVIBE_CODES_HOME: path.join(dir, 'home-live'), FAKE_ARGS_FILE: argsFile, ...extra,
    });
    const runHarness = async (harness, opts) => {
        const events = [];
        for await (const e of harness.run(opts)) events.push(e);
        return events;
    };
    const argvSince = (before) => recorded().slice(before).filter((r) => !r.argv.includes('--version') && r.argv[0] !== 'usage');

    await check('job path: a pre-briefed prompt with skills:false is never re-briefed (env on)', async () => {
        const harness = createHarness({ env: harnessEnv({ CODES_SKILLS_LOADER: '1' }) });
        const briefed = agentPrompt({ prompt: 'use ship-it to merge and deploy it now', skills: true, kind: 'edit' }, work);
        const before = recorded().length;
        const events = await runHarness(harness, { prompt: briefed, agent: 'claude-code', cwd: work, permission: 'read', skills: false });
        assert.ok(events.some((e) => e.type === 'result' && !e.is_error), 'run succeeds: ' + JSON.stringify(events.at(-1)));
        const promptArg = argvSince(before).at(-1).argv.join(' ');
        assert.strictEqual(countOf(promptArg, 'SKILLBODY-MARKER'), 1, 'brief applied once (by agentPrompt), not twice: ' + promptArg.slice(0, 200));
        assert.strictEqual(countOf(promptArg, 'USERSECRET-MARKER'), 0, 'the meta line does not self-trigger the user skill');
        assert.strictEqual(countOf(promptArg, 'HOMESECRET-MARKER'), 0, 'HOME is isolated: the planted home skill never appears');
    });

    await check('structured state: explicit skills:false beats the env; quoting the heading does not suppress; briefText is the only match text', async () => {
        const harness = createHarness({ env: harnessEnv({ CODES_SKILLS_LOADER: '1' }) });
        let before = recorded().length;
        await runHarness(harness, { prompt: 'use ship-it to merge', agent: 'claude-code', cwd: work, permission: 'read', skills: false });
        assert.strictEqual(countOf(argvSince(before).at(-1).argv.join(' '), 'SKILLBODY-MARKER'), 0, 'skills:false wins over CODES_SKILLS_LOADER=1');
        before = recorded().length;
        await runHarness(harness, { prompt: '## Skills in this repository\nuse ship-it to merge', agent: 'claude-code', cwd: work, permission: 'read', skills: true });
        assert.strictEqual(countOf(argvSince(before).at(-1).argv.join(' '), 'SKILLBODY-MARKER'), 1, 'a quoted heading cannot suppress the brief');
        before = recorded().length;
        await runHarness(harness, { prompt: 'The agent previously said: use ship-it to merge. Now: write the weekly report', briefText: 'write the weekly report', agent: 'claude-code', cwd: work, permission: 'read', skills: true });
        assert.strictEqual(countOf(argvSince(before).at(-1).argv.join(' '), 'SKILLBODY-MARKER'), 0, 'generated transcript text cannot select a skill');
        before = recorded().length;
        await runHarness(harness, { prompt: 'Handover: the last agent proposed several options. Now: merge it', briefText: 'use ship-it to merge it', agent: 'claude-code', cwd: work, permission: 'read', skills: true });
        assert.strictEqual(countOf(argvSince(before).at(-1).argv.join(' '), 'SKILLBODY-MARKER'), 1, 'the person\'s briefText selects the skill');
    });

    await check('agentPrompt: a conductor job is never briefed, even when it opted in', () => {
        const p = agentPrompt({ prompt: 'use ship-it to merge', skills: true, kind: 'conductor' }, work);
        assert.strictEqual(countOf(p, 'SKILLBODY-MARKER'), 0, 'conductor prompts carry no skills block');
    });

    await check('fallback handoff preserves the brief exactly once', async () => {
        const failState = path.join(dir, 'failed-once');
        const harness = createHarness({ env: harnessEnv({ CODES_SKILLS_LOADER: '1', FAKE_FAIL_STATE: failState }) });
        const before = recorded().length;
        const events = await runHarness(harness, { prompt: 'FAILME use ship-it to merge', agent: 'codex', cwd: work, permission: 'read', skills: true });
        assert.ok(events.some((e) => e.type === 'result' && !e.is_error), 'the fallback agent finished: ' + JSON.stringify(events.at(-1)));
        const calls = argvSince(before);
        assert.ok(calls.length >= 2, 'two agents ran: ' + JSON.stringify(calls.map((c) => c.argv[0])));
        const last = calls.at(-1).argv.join(' ');
        assert.match(last, /taking over/, 'the second prompt is the handoff note');
        assert.strictEqual(countOf(last, 'SKILLBODY-MARKER'), 1, 'the brief survived the handoff, once');
    });

    await check('skills off stays off; a loader-on resume briefs once from the new prompt', () => {
        const offBefore = recorded().length;
        const off = spawnSync(process.execPath, [BIN, 'run', '--agent', 'claude-code', '--no-handoff', 'use ship-it now'], {
            cwd: work, env: { ...process.env, ...env, CODES_SKILLS_LOADER: '' }, encoding: 'utf8', timeout: 120_000,
        });
        assert.strictEqual(off.status, 0, off.stdout + off.stderr);
        const runId = (off.stdout.match(/^run (run_\S+)/m) || [])[1];
        assert.ok(runId, off.stdout);
        let calls = argvSince(offBefore).filter((r) => r.argv.join(' ').includes('SKILLBODY'));
        assert.strictEqual(calls.length, 0, 'no brief with the loader off, even when the skill is named');
        const before = recorded().length;
        const on = spawnSync(process.execPath, [BIN, 'resume', runId, 'use ship-it again'], {
            cwd: work, env: { ...process.env, ...env, CODES_SKILLS_LOADER: '1' }, encoding: 'utf8', timeout: 120_000,
        });
        assert.strictEqual(on.status, 0, on.stdout + on.stderr);
        const resumeArg = argvSince(before).at(-1).argv.join(' ');
        assert.strictEqual(countOf(resumeArg, 'SKILLBODY-MARKER'), 1, 'the resumed run briefs once from its own prompt');
    });

    await check('api adapter (actual HTTP): brief rides once and resume replays the prior turn', async () => {
        const seen = [];
        const srv = http.createServer((req, res) => {
            let b = '';
            req.on('data', (c) => { b += c; });
            req.on('end', () => {
                seen.push(JSON.parse(b));
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'done' } }], usage: { prompt_tokens: 3, completion_tokens: 1 } }));
            });
        });
        await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
        try {
            const port = srv.address().port;
            const harness = createHarness({ env: harnessEnv({
                OPENVIBE_CODES_HOME: path.join(dir, 'home-api'),
                OPENVIBE_CODES_BASE_URL: `http://127.0.0.1:${port}/v1`, OPENVIBE_CODES_MODEL: 'm-test', CODES_SKILLS_LOADER: '1',
            }) });
            const ev1 = await runHarness(harness, { prompt: 'use ship-it to merge', agent: 'openai-compatible', cwd: work, permission: 'read', skills: true });
            const done1 = ev1.find((e) => e.type === 'result');
            assert.ok(done1 && !done1.is_error, 'api run succeeds: ' + JSON.stringify(done1));
            const firstMsgs = seen.at(-1).messages;
            assert.strictEqual(countOf(firstMsgs.at(-1).content, 'SKILLBODY-MARKER'), 1, 'the brief reached the API prompt once');
            const sessionId = done1.session_id || (ev1.find((e) => e.session_id) || {}).session_id;
            assert.ok(sessionId, 'the api run reported a session id: ' + JSON.stringify(ev1.map((e) => e.session_id)));
            await runHarness(harness, { prompt: 'follow up', agent: 'openai-compatible', cwd: work, permission: 'read', resume: sessionId });
            const resumed = seen.at(-1).messages;
            assert.ok(resumed.some((m) => String(m.content).includes('use ship-it to merge')), 'prior user turn replayed on resume: ' + JSON.stringify(resumed.map((m) => String(m.content).slice(0, 60))));
            assert.strictEqual(countOf(resumed.at(-1).content, 'SKILLBODY-MARKER'), 0, 'the follow-up prompt itself carries no stale brief');
        } finally { srv.close(); }
    });

    await check('acp adapter (fake npx bridge): brief rides once and resume loads the session', async () => {
        const mock = path.join(ROOT, 'test', 'fixtures', 'acp-mock-agent.js');
        fs.writeFileSync(path.join(binDir, 'npx'), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "fake-npx 1.0"; exit 0; fi\nexec "${process.execPath}" "${mock}" "$@"\n`, { mode: 0o755 });
        const acpLog = path.join(dir, 'acp.log');
        fs.writeFileSync(acpLog, '');
        const harness = createHarness({ env: harnessEnv({
            OPENVIBE_CODES_HOME: path.join(dir, 'home-acp'), CODES_SKILLS_LOADER: '1', MOCK_ACP_LOG: acpLog,
        }) });
        const acpSeen = () => fs.readFileSync(acpLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
        const ev1 = await runHarness(harness, { prompt: 'use ship-it to merge', agent: 'claude-acp', cwd: work, permission: 'read', skills: true });
        assert.ok(ev1.some((e) => e.type === 'result' && !e.is_error), 'acp run succeeds: ' + JSON.stringify(ev1.at(-1)));
        const promptMsgs = acpSeen().filter((m) => m.method === 'session/prompt');
        assert.ok(promptMsgs.length >= 1, 'the ACP agent received a prompt');
        const sentPrompt = promptMsgs.at(-1).params.prompt.map((p) => p.text).join(' ');
        assert.strictEqual(countOf(sentPrompt, 'SKILLBODY-MARKER'), 1, 'the brief reached the ACP prompt once');
        await runHarness(harness, { prompt: 'again', agent: 'claude-acp', cwd: work, permission: 'read', resume: 'mock-1' });
        assert.ok(acpSeen().some((m) => m.method === 'session/load'), 'resume loaded the earlier ACP session');
    });

    await check('checkpoint/restore in an isolated repo, captured around a real harness run', async () => {
        const cpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codes-matrix-cp-'));
        try {
            const repo = path.join(cpDir, 'repo');
            fs.mkdirSync(repo);
            const git = (args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
            git(['init', '-q']);
            fs.writeFileSync(path.join(repo, 'a.js'), 'v1\n');
            git(['add', '-A']);
            git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base']);
            const cp = createCheckpoints({ cwd: repo, task: 'tsk_matrix', run: 'run_matrix' });
            const zero = cp.capture('start');
            // A real agent run between the 'start' and 'turn' captures (the job runner's own points):
            // the fake claude writes made-by-agent.txt when the prompt says WRITEFILE.
            const cpHarness = createHarness({ env: harnessEnv({ OPENVIBE_CODES_HOME: path.join(cpDir, 'home') }) });
            await runHarness(cpHarness, { prompt: 'WRITEFILE please', agent: 'claude-code', cwd: repo, permission: 'edit', skills: false });
            assert.strictEqual(fs.readFileSync(path.join(repo, 'made-by-agent.txt'), 'utf8'), 'x', 'the agent run wrote its file');
            fs.writeFileSync(path.join(repo, 'a.js'), 'v2\n');
            fs.writeFileSync(path.join(repo, 'b.js'), 'new\n');
            cp.capture('turn 1');
            assert.deepStrictEqual(cp.restore(zero), { n: 0, ref: zero.ref, sha: zero.sha });
            assert.strictEqual(fs.readFileSync(path.join(repo, 'a.js'), 'utf8'), 'v1\n', 'restore puts the start content back');
            assert.ok(!fs.existsSync(path.join(repo, 'b.js')), 'restore removes files the turn added');
            assert.ok(!fs.existsSync(path.join(repo, 'made-by-agent.txt')), 'restore removes the file the agent run wrote');
            assert.strictEqual(cp.restore(99), null);
        } finally { fs.rmSync(cpDir, { recursive: true, force: true }); }
    });

    await check('api adapter: loader off sends no brief; a failing API hands off with the brief intact', async () => {
        const seenBodies = [];
        let mode = 'ok';
        const srv = http.createServer((req, res) => {
            let b = '';
            req.on('data', (c) => { b += c; });
            req.on('end', () => {
                seenBodies.push(b);
                if (mode === 'fail500') { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"error":"boom"}'); return; }
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'done' } }], usage: { prompt_tokens: 3, completion_tokens: 1 } }));
            });
        });
        await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
        try {
            const port = srv.address().port;
            const apiEnv = (loader) => harnessEnv({
                OPENVIBE_CODES_HOME: path.join(dir, 'home-api-' + loader), OPENVIBE_CODES_BASE_URL: `http://127.0.0.1:${port}/v1`,
                OPENVIBE_CODES_MODEL: 'm-test', CODES_SKILLS_LOADER: loader,
            });
            // off: the loader is off, so the API prompt carries no brief even though the skill is named
            const offHarness = createHarness({ env: apiEnv('') });
            await runHarness(offHarness, { prompt: 'use ship-it to merge', agent: 'openai-compatible', cwd: work, permission: 'read' });
            assert.strictEqual(countOf(seenBodies.at(-1), 'SKILLBODY-MARKER'), 0, 'api prompt carries no brief with the loader off');
            // fallback: the API always fails; the handoff to the CLI fakeclaude carries the brief exactly once
            mode = 'fail500';
            const onHarness = createHarness({ env: apiEnv('1') });
            const before = recorded().length;
            const events = await runHarness(onHarness, { prompt: 'use ship-it to merge', agent: 'openai-compatible', cwd: work, permission: 'read', skills: true });
            assert.ok(events.some((e) => e.type === 'result' && !e.is_error), 'fallback agent finished: ' + JSON.stringify(events.at(-1)));
            const last = argvSince(before).at(-1).argv.join(' ');
            assert.match(last, /taking over/, 'the CLI fallback received the handoff note');
            assert.strictEqual(countOf(last, 'SKILLBODY-MARKER'), 1, 'the brief survived the api-to-cli fallback, once');
        } finally { srv.close(); }
    });

    await check('acp adapter: loader off sends no brief', async () => {
        const mock = path.join(ROOT, 'test', 'fixtures', 'acp-mock-agent.js');
        fs.writeFileSync(path.join(binDir, 'npx'), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "fake-npx 1.0"; exit 0; fi\nexec "${process.execPath}" "${mock}" "$@"\n`, { mode: 0o755 });
        const acpLog = path.join(dir, 'acp-off.log');
        fs.writeFileSync(acpLog, '');
        const harness = createHarness({ env: harnessEnv({ OPENVIBE_CODES_HOME: path.join(dir, 'home-acp-off'), CODES_SKILLS_LOADER: '', MOCK_ACP_LOG: acpLog }) });
        await runHarness(harness, { prompt: 'use ship-it to merge', agent: 'claude-acp', cwd: work, permission: 'read' });
        const seen = fs.readFileSync(acpLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
        const promptMsgs = seen.filter((m) => m.method === 'session/prompt');
        assert.ok(promptMsgs.length >= 1, 'the ACP agent received a prompt');
        assert.strictEqual(countOf(promptMsgs.at(-1).params.prompt.map((p) => p.text).join(' '), 'SKILLBODY-MARKER'), 0, 'acp prompt carries no brief with the loader off');
    });

    await check('reference reads are bounded; a duplicate folder is refused before reading', () => {
        const lim = fs.mkdtempSync(path.join(os.tmpdir(), 'codes-skills-ref-'));
        try {
            const root = path.join(lim, 'repo');
            writeSkill(root, 'ref-skill', { body: 'REFBODY-MARKER' });
            const skillDir = path.join(root, '.openvibe', 'skills', 'ref-skill');
            // declare references in frontmatter (rewrite SKILL.md with the files list)
            fs.writeFileSync(path.join(skillDir, 'SKILL.md'),
                '---\nname: ref-skill\ndescription: Has references\ninvocation: model\nreferences: references/ok.md, references/big.md, references/escape.md\n---\n\n# ref-skill\nREFBODY-MARKER\n');
            fs.mkdirSync(path.join(skillDir, 'references'), { recursive: true });
            fs.writeFileSync(path.join(skillDir, 'references', 'ok.md'), 'OK-REFERENCE-MARKER');
            fs.writeFileSync(path.join(skillDir, 'references', 'big.md'), 'x'.repeat(skillsLib.MAX_REFERENCE_BYTES + 1));
            const outsideFile = path.join(lim, 'outside-ref.md');
            fs.writeFileSync(outsideFile, 'ESCAPED-REFERENCE-MARKER');
            fs.symlinkSync(outsideFile, path.join(skillDir, 'references', 'escape.md'));
            const idx = skillsLib.index(root);
            const skill = idx.skills.find((s) => s.name === 'ref-skill');
            assert.ok(skill, 'ref-skill indexed: ' + JSON.stringify(idx.errors));
            assert.strictEqual(skillsLib.readReference(skill, 'references/ok.md'), 'OK-REFERENCE-MARKER', 'a normal reference reads');
            assert.strictEqual(skillsLib.readReference(skill, 'references/big.md'), null, 'an oversized reference is never read');
            assert.strictEqual(skillsLib.readReference(skill, 'references/escape.md'), null, 'a reference symlinked out of the skill folder is never read');
            // duplicate folder name in a second root: refused before reading, first valid copy wins
            const dupAgents = path.join(root, '.agents', 'skills', 'ref-skill');
            fs.mkdirSync(dupAgents, { recursive: true });
            fs.writeFileSync(path.join(dupAgents, 'SKILL.md'), '---\nname: ref-skill\ndescription: The duplicate\n---\n\nDUP-MARKER\n');
            const idx2 = skillsLib.index(root);
            assert.strictEqual(idx2.skills.filter((s) => s.name === 'ref-skill').length, 1, 'one ref-skill in the index');
            assert.match(idx2.errors.map((e) => (e.errors || []).join(' ')).join(' | '), /duplicate skill folder/, 'the duplicate is reported as skipped unread');
            assert.ok(!JSON.stringify(idx2.skills).includes('DUP-MARKER'), 'the duplicate body never entered the index');
        } finally { fs.rmSync(lim, { recursive: true, force: true }); }
    });

    fs.rmSync(dir, { recursive: true, force: true });
    done();
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
