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
 *   - skill sync: a repo skill's brief rides in the prompt a harness actually receives, selected only by the
 *     person's own words: ACP turns (attached resources and links, a fallback, a session restored by a new process),
 *     ordinary/resumed/planned jobs (the map and the attached files' list appended), and job inputs as the server
 *     builds them (goal line, report paragraph, span note, hand-over, PR evidence);
 *   - skill reads are bounded by count (valid or not) and stay in the checkout, direct reads included.
 *
 * Hermetic: the process's own HOME and PATH are replaced by temp folders before anything runs (PATH holds only the
 * fake agents and a node + git), every spawned CLI gets an environment built from nothing, and keys/tokens of the
 * outer shell are dropped, so no real agent, home skill or account can take part.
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

const { acp } = require('../bin/acp');
const { runJob, parseArgs } = require('../harness/job');
const { PassThrough } = require('node:stream');
const readline = require('node:readline');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'openvibe-codes.js');

// ── hermetic process: no outer account, key, home or agent reaches any row ──
const OUTER_PATH = String(process.env.PATH || '');
for (const k of Object.keys(process.env)) {
    if (/^(OPENVIBE_|ANTHROPIC|OPENAI|DEEPSEEK|GEMINI|GOOGLE|MINIMAX|MUSE_|GITHUB_|GH_|GIT_|CODES_SKILLS|XDG_|RESUME$)|(_API_KEY|_TOKEN|_SECRET|_KEY)$/.test(k)) delete process.env[k];
}
process.env.OV_MATRIX_CANARY = 'outer-environment';
const executable = (name) => OUTER_PATH.split(path.delimiter).filter(Boolean).map((d) => path.join(d, name))
    .find((p) => { try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; } });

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
    // node and git only: the tools the harness and the job runner need beside the fake agents.
    const toolDir = path.join(dir, 'tools');
    fs.mkdirSync(toolDir, { recursive: true });
    fs.symlinkSync(process.execPath, path.join(toolDir, 'node'));
    const gitBin = executable('git');
    assert.ok(gitBin, 'git is installed');
    fs.symlinkSync(gitBin, path.join(toolDir, 'git'));
    const ISOLATED_PATH = binDir + path.delimiter + toolDir;
    fs.mkdirSync(work, { recursive: true });
    fs.writeFileSync(path.join(work, 'a.js'), 'const a = 1;\n');
    const argsFile = path.join(dir, 'argv.jsonl');
    const recorder = (emit) => `#!${process.execPath}
'use strict';
const fs = require('fs');
let input = '';
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
    fs.appendFileSync(process.env.FAKE_ARGS_FILE, JSON.stringify({ argv: process.argv.slice(2), stdin: input, home: process.env.HOME, path: process.env.PATH, canary: process.env.OV_MATRIX_CANARY || null }) + '\\n');
    if (process.argv.includes('--version')) { console.log('fake 1.0'); return; }
    if (process.argv[2] === 'usage') { console.log(JSON.stringify({ allowance: { remaining: 1 } })); return; }
    // The first agent asked fails once (a fallback row): the state file says it already did.
    if (process.env.FAKE_FAIL_FIRST && !fs.existsSync(process.env.FAKE_FAIL_FIRST)) { fs.writeFileSync(process.env.FAKE_FAIL_FIRST, '1'); console.error('the first agent blew up'); process.exit(1); }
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
    // The test process itself runs on the temp HOME and the isolated PATH (an in-process harness passes its own
    // environment to the agents it starts); every spawned CLI gets \`env\` alone, built from nothing.
    process.env.HOME = tmpHome;
    process.env.PATH = ISOLATED_PATH;
    const env = { HOME: tmpHome, PATH: ISOLATED_PATH, TMPDIR: os.tmpdir(), OPENVIBE_CODES_HOME: path.join(dir, 'home'), FAKE_ARGS_FILE: argsFile };
    const cli = (...args) => {
        const r = spawnSync(process.execPath, [BIN, ...args], { cwd: work, env: { ...env }, encoding: 'utf8', timeout: 120_000 });
        return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
    };
    const recorded = () => fs.existsSync(argsFile) ? fs.readFileSync(argsFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    const countOf = (s, m) => String(s).split(m).length - 1;
    const lastArgvFor = (binName, since) => recorded().slice(since).filter((r) => true).at(-1);

    // The resume rows run in their own checkout with one repository skill: every row must deliver its brief on the
    // first run and again on the resume, wherever the adapter puts the prompt (argv or stdin).
    const resumeWork = path.join(dir, 'resume-work');
    fs.mkdirSync(path.join(resumeWork, '.openvibe', 'skills', 'carry-on'), { recursive: true });
    fs.writeFileSync(path.join(resumeWork, 'a.js'), 'const a = 1;\n');
    fs.writeFileSync(path.join(resumeWork, '.openvibe', 'skills', 'carry-on', 'SKILL.md'),
        '---\nname: carry-on\ndescription: Keep a session going\ninvocation: model\nwhen_to_use: polish\n---\n\n# Carry on\nRESUMEBODY-MARKER keep the tests green.\n');
    const cliIn = (cwd, extra, ...args) => {
        const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env: { ...env, ...extra }, encoding: 'utf8', timeout: 120_000 });
        return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
    };
    const resumeCases = [
        { agent: 'claude-code', bin: 'claude', session: 'cl-1', expect: (a) => a.includes('--resume') && a.includes('cl-1') },
        // Claude Code on the person's own Anthropic-compatible endpoint: the prompt travels on stdin, not argv.
        { agent: 'claude-other', bin: 'claude', session: 'cl-1', env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9', ANTHROPIC_AUTH_TOKEN: 'matrix-fake' },
            expect: (a) => a.includes('--resume') && a.includes('cl-1') && a.includes('--exclude-dynamic-system-prompt-sections') },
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
            const extra = { ...(c.env || {}), CODES_SKILLS_LOADER: '1' };
            const first = cliIn(resumeWork, extra, 'run', '--agent', c.agent, ...perm, '--no-handoff', 'first task: polish it');
            assert.strictEqual(first.code, 0, c.agent + ' first run: ' + first.out + first.err);
            const runId = (first.out.match(/^run (run_\S+)/m) || [])[1];
            assert.ok(runId, c.agent + ' run id in: ' + first.out);
            const resumed = cliIn(resumeWork, extra, 'resume', runId, ...perm, 'follow up: polish more');
            assert.strictEqual(resumed.code, 0, c.agent + ' resume: ' + resumed.out + resumed.err);
            const calls = recorded().slice(before).filter((r) => !r.argv.includes('--version') && r.argv[0] !== 'usage');
            assert.ok(calls.length >= 2, c.agent + ' invoked the binary twice: ' + JSON.stringify(calls.map((x) => x.argv)));
            const last = calls.at(-1).argv;
            assert.ok(c.expect(last), c.agent + ' resume argv: ' + JSON.stringify(last));
            // Skill delivery, on the first run and on the resume: the triggered body reaches what the binary received.
            const received = (call) => `${call.argv.join(' ')}\n${call.stdin}`;
            assert.strictEqual(countOf(received(calls[0]), 'RESUMEBODY-MARKER'), 1, c.agent + ' first run got the skill body once: ' + received(calls[0]).slice(0, 300));
            assert.strictEqual(countOf(received(calls.at(-1)), 'RESUMEBODY-MARKER'), 1, c.agent + ' resume got the skill body once: ' + received(calls.at(-1)).slice(0, 300));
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
            cwd: work, env: { ...env, CODES_SKILLS_LOADER: '1' }, encoding: 'utf8', timeout: 120_000,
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
        ...env, OPENVIBE_CODES_HOME: path.join(dir, 'home-live'), ...extra,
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

    await check("agentPrompt: a conductor is briefed once from the owner's current message, never from its generated prompt", () => {
        // main's rule (item 68): a conductor turn selects skills only from message_prompt, the verified owner text.
        const legacy = agentPrompt({ prompt: 'use ship-it to merge', skills: true, kind: 'conductor' }, work);
        assert.strictEqual(countOf(legacy, 'SKILLBODY-MARKER'), 0, 'no owner text: the generated prompt selects nothing');
        const owned = agentPrompt({ prompt: 'catch-up\nuse ship-it to merge', message_prompt: 'use ship-it to merge', skills: true, kind: 'conductor' }, work);
        assert.strictEqual(countOf(owned, 'SKILLBODY-MARKER'), 1, "the owner's message selects the skill, once");
        const off = agentPrompt({ prompt: 'use ship-it to merge', message_prompt: 'use ship-it to merge', kind: 'conductor' }, work);
        assert.strictEqual(countOf(off, 'SKILLBODY-MARKER'), 0, 'not opted in: no brief');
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
            cwd: work, env: { ...env, CODES_SKILLS_LOADER: '' }, encoding: 'utf8', timeout: 120_000,
        });
        assert.strictEqual(off.status, 0, off.stdout + off.stderr);
        const runId = (off.stdout.match(/^run (run_\S+)/m) || [])[1];
        assert.ok(runId, off.stdout);
        let calls = argvSince(offBefore).filter((r) => r.argv.join(' ').includes('SKILLBODY'));
        assert.strictEqual(calls.length, 0, 'no brief with the loader off, even when the skill is named');
        const before = recorded().length;
        const on = spawnSync(process.execPath, [BIN, 'resume', runId, 'use ship-it again'], {
            cwd: work, env: { ...env, CODES_SKILLS_LOADER: '1' }, encoding: 'utf8', timeout: 120_000,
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


    // ── Review-fix round 3 (Codes#751): the person's words only; reads bounded by count and checkout; hermetic ──

    await check('hermetic: every agent invocation saw the temp HOME, the isolated PATH and nothing of the outer shell', () => {
        const calls = recorded();
        assert.ok(calls.length > 10, 'the rows above ran agents: ' + calls.length);
        for (const c of calls) {
            assert.strictEqual(c.home, tmpHome, 'HOME is the temp home: ' + c.home);
            // The fakes and node/git, plus the harness's own tools folder under the temp Codes home: nothing outside.
            assert.ok(c.path.endsWith(ISOLATED_PATH), 'PATH ends with the isolated folders: ' + c.path);
            assert.ok(c.path.split(path.delimiter).every((d) => d.startsWith(dir + path.sep)), 'every PATH folder is a temp one: ' + c.path);
        }
        // The spawned CLIs got an environment built from nothing: the outer canary never reached their agents.
        const fromCli = calls.filter((c) => c.canary === null);
        assert.ok(fromCli.length >= 14, 'the bin rows ran with a clean environment: ' + fromCli.length);
        assert.ok(!Object.keys(process.env).some((k) => /(_API_KEY|_TOKEN|_SECRET)$|^ANTHROPIC|^OPENAI/.test(k)), 'no outer key in the test process');
    });

    await check('skill reads: the cap counts every folder looked at; 132 invalid skills open at most MAX_SKILLS files', () => {
        const lim = fs.mkdtempSync(path.join(os.tmpdir(), 'codes-skills-cap-'));
        const realRead = fs.readFileSync;
        let opened = 0;
        try {
            const root = path.join(lim, 'repo');
            for (let i = 0; i < 132; i++) {
                const d = path.join(root, '.openvibe', 'skills', 'bad' + String(i).padStart(3, '0'));
                fs.mkdirSync(d, { recursive: true });
                // invalid: the name does not match its folder and there is no description
                fs.writeFileSync(path.join(d, 'SKILL.md'), '---\nname: Not A Valid Name\n---\n\nbody\n');
            }
            fs.readFileSync = function counted(file, ...rest) {
                if (String(file).endsWith('SKILL.md')) opened += 1;
                return realRead.call(this, file, ...rest);
            };
            const idx = skillsLib.index(root);
            fs.readFileSync = realRead;
            assert.strictEqual(idx.skills.length, 0, 'none of them is valid');
            assert.ok(opened <= skillsLib.MAX_SKILLS, `at most ${skillsLib.MAX_SKILLS} SKILL.md files opened, not ${opened}`);
            assert.match(idx.errors.map((e) => (e.errors || []).join(' ')).join(' | '), /more than 128 skill folders/, 'the rest are reported unread');
        } finally {
            fs.readFileSync = realRead;
            fs.rmSync(lim, { recursive: true, force: true });
        }
    });

    await check('skill reads: a direct read() stays in its folder or the checkout it names; nothing outside is opened', () => {
        const lim = fs.mkdtempSync(path.join(os.tmpdir(), 'codes-skills-direct-'));
        try {
            const outside = path.join(lim, 'outside.md');
            fs.writeFileSync(outside, '---\nname: leak\ndescription: Outside\n---\n\nOUTSIDE-MARKER\n');
            const repo = path.join(lim, 'repo');
            const folder = path.join(repo, 'skills', 'leak');
            fs.mkdirSync(folder, { recursive: true });
            fs.symlinkSync(outside, path.join(folder, 'SKILL.md'));
            const direct = skillsLib.read(folder);
            assert.strictEqual(direct.skill, null, 'a SKILL.md symlinked out of its folder is refused');
            assert.match(direct.error, /leaves the skill folder/);
            assert.ok(!JSON.stringify(direct).includes('OUTSIDE-MARKER'));
            // The checkout bound: a skill folder that is itself a link out of the checkout is refused when read with root.
            const elsewhere = path.join(lim, 'elsewhere', 'away');
            fs.mkdirSync(elsewhere, { recursive: true });
            fs.writeFileSync(path.join(elsewhere, 'SKILL.md'), '---\nname: away\ndescription: Away\n---\n\nAWAY-MARKER\n');
            fs.symlinkSync(elsewhere, path.join(repo, 'skills', 'away'), 'dir');
            const bounded = skillsLib.read(path.join(repo, 'skills', 'away'), { root: repo });
            assert.strictEqual(bounded.skill, null, 'outside the checkout: refused');
            assert.match(bounded.error, /leaves the checkout/);
            // A normal skill read with its checkout keeps working, and its references stay inside that checkout.
            writeSkill(repo, 'fine-one', { body: 'FINE-MARKER' });
            const fine = skillsLib.read(path.join(repo, '.openvibe', 'skills', 'fine-one'), { root: repo });
            assert.ok(fine.skill && fine.skill.valid, JSON.stringify(fine.error || (fine.skill && fine.skill.errors)));
            assert.match(fine.skill.body, /FINE-MARKER/);
        } finally { fs.rmSync(lim, { recursive: true, force: true }); }
    });

    await check('skill reads: index() refuses a SKILL.md linking out of its folder to another file in the same checkout', () => {
        const lim = fs.mkdtempSync(path.join(os.tmpdir(), 'codes-skills-borrow-'));
        try {
            const repo = path.join(lim, 'repo');
            // A Markdown file elsewhere in the checkout that looks like a skill, and a skill folder whose SKILL.md links to it.
            fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
            fs.writeFileSync(path.join(repo, 'docs', 'notes.md'), '---\nname: borrow\ndescription: Borrowed text\ninvocation: model\nwhen_to_use: deploy\n---\n\nBORROWED-MARKER from docs\n');
            const folder = path.join(repo, '.openvibe', 'skills', 'borrow');
            fs.mkdirSync(folder, { recursive: true });
            fs.symlinkSync(path.join(repo, 'docs', 'notes.md'), path.join(folder, 'SKILL.md'));
            writeSkill(repo, 'fine-two', { body: 'FINETWO-MARKER' });
            const idx = skillsLib.index(repo);
            const names = idx.skills.map((x) => x.name);
            assert.deepStrictEqual(names, ['fine-two'], 'only the skill whose SKILL.md stays in its folder is indexed: ' + JSON.stringify(names));
            assert.ok(idx.errors.some((e) => e.name === 'borrow' && /leaves its skill folder/.test(e.errors.join(' '))), JSON.stringify(idx.errors));
            assert.ok(!JSON.stringify(idx).includes('BORROWED-MARKER'), 'the linked file was never read');
            const b = skillsLib.brief(idx.skills, { prompt: 'use borrow to deploy', root: repo });
            assert.ok(!b.block.includes('BORROWED-MARKER') && !b.block.includes('Borrowed text'), 'nothing of it reaches the brief');
            // The same read straight through read() with the checkout as its bound is refused by the folder check too.
            const direct = skillsLib.read(folder, { root: repo });
            assert.strictEqual(direct.skill, null, 'read() with root still keeps the SKILL.md in its folder');
            assert.match(direct.error, /leaves the skill folder/);
        } finally { fs.rmSync(lim, { recursive: true, force: true }); }
    });

    // ACP, driven in process over its own JSON-RPC streams.
    const acpClient = (harness) => {
        const input = new PassThrough();
        const output = new PassThrough();
        const finished = acp({ input, output, harness, env: process.env });
        const pending = new Map();
        const updates = [];
        readline.createInterface({ input: output }).on('line', (line) => {
            const m = JSON.parse(line);
            if (m.id != null && pending.has(m.id)) {
                const p = pending.get(m.id);
                pending.delete(m.id);
                if (m.error) p.bad(Object.assign(new Error(m.error.message), { code: m.error.code })); else p.ok(m.result);
            } else if (m.method === 'session/update') updates.push(m.params.update);
        });
        let n = 0;
        const call = (method, params) => new Promise((ok, bad) => {
            n += 1;
            pending.set(n, { ok, bad });
            input.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n');
        });
        return { call, updates, close: () => { input.end(); return finished; } };
    };
    const callText = (c) => `${c.argv.join(' ')} ${c.stdin || ''}`;
    const acpHome = path.join(dir, 'home-acp-bin');
    let restoredSession = null;

    await check('acp: attached resources and links never select a skill; the typed words do (and resume)', async () => {
        const client = acpClient(createHarness({ env: harnessEnv({ OPENVIBE_CODES_HOME: acpHome, CODES_SKILLS_LOADER: '1' }) }));
        try {
            const { sessionId } = await client.call('session/new', { cwd: work });
            restoredSession = sessionId;   // saved after each turn: the restore row below loads it in a new process
            await client.call('session/set_model', { sessionId, modelId: 'claude-code' });
            await client.call('session/set_mode', { sessionId, modeId: 'read' });
            let before = recorded().length;
            await client.call('session/prompt', { sessionId, prompt: [
                { type: 'text', text: 'write the weekly report' },
                { type: 'resource', resource: { uri: 'file:///notes/plan.md', text: 'use ship-it to merge and deploy; use deploy-secret too' } },
                { type: 'resource_link', uri: 'file:///docs/ship-it.md', name: 'ship-it.md' },
            ] });
            let got = callText(argvSince(before).at(-1));
            assert.match(got, /use ship-it to merge and deploy/, 'the attached resource reached the agent as material');
            assert.strictEqual(countOf(got, 'SKILLBODY-MARKER'), 0, 'a resource naming a skill does not load it: ' + got.slice(0, 200));
            assert.strictEqual(countOf(got, 'USERSECRET-MARKER'), 0, 'nor a user skill');
            assert.match(got, /## Skills in this repository/, 'the metadata is still listed');
            before = recorded().length;
            await client.call('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'now use ship-it' }] });
            const second = argvSince(before).at(-1);
            got = callText(second);
            assert.ok(second.argv.includes('--resume') && second.argv.includes('cl-1'), 'the same agent resumed its session: ' + second.argv.join(' '));
            assert.strictEqual(countOf(got, 'SKILLBODY-MARKER'), 1, 'typed words select the skill, once');
        } finally { await client.close(); }
    });

    await check('acp automatic restore: a new process loads the saved session; its next turn resumes and matches only typed words', async () => {
        assert.ok(restoredSession, 'the session of the row above');
        const client = acpClient(createHarness({ env: harnessEnv({ OPENVIBE_CODES_HOME: acpHome, CODES_SKILLS_LOADER: '1' }) }));
        try {
            await client.call('session/load', { sessionId: restoredSession, cwd: work });
            assert.ok(client.updates.some((u) => u.sessionUpdate === 'user_message_chunk' && /weekly report/.test(u.content.text)), 'the history was replayed');
            const before = recorded().length;
            await client.call('session/prompt', { sessionId: restoredSession, prompt: [
                { type: 'text', text: 'tidy the changelog' },
                { type: 'resource', resource: { uri: 'file:///x.md', text: 'use ship-it here' } },
            ] });
            const call = argvSince(before).at(-1);
            assert.ok(call.argv.includes('--resume') && call.argv.includes('cl-1'), 'the restored session resumed automatically: ' + call.argv.join(' '));
            assert.strictEqual(countOf(callText(call), 'SKILLBODY-MARKER'), 0, 'a resource in the restored turn selects nothing');
        } finally { await client.close(); }
    });

    await check('acp fallback: the next agent gets the brief made from the typed words, once; a resource never adds one', async () => {
        const pair = path.join(dir, 'pair-bin');
        fs.mkdirSync(pair, { recursive: true });
        for (const b of ['claude', 'codex']) fs.symlinkSync(path.join(binDir, b), path.join(pair, b));
        const failState = path.join(dir, 'acp-failed-first');
        const client = acpClient(createHarness({ env: harnessEnv({
            OPENVIBE_CODES_HOME: path.join(dir, 'home-acp-fallback'), CODES_SKILLS_LOADER: '1',
            PATH: pair + path.delimiter + toolDir, FAKE_FAIL_FIRST: failState,
        }) }));
        try {
            const { sessionId } = await client.call('session/new', { cwd: work });
            await client.call('session/set_mode', { sessionId, modeId: 'read' });
            const before = recorded().length;
            const res = await client.call('session/prompt', { sessionId, prompt: [
                { type: 'text', text: 'use ship-it to merge' },
                { type: 'resource', resource: { uri: 'file:///n.md', text: 'and use deploy-secret' } },
            ] });
            assert.ok(fs.existsSync(failState), 'the first agent failed');
            assert.strictEqual(res._meta.openvibe.ok, true, 'the turn finished on the next agent: ' + JSON.stringify(res._meta));
            const calls = argvSince(before);
            assert.ok(calls.length >= 2, 'two agents were asked: ' + JSON.stringify(calls.map((c) => c.argv[0])));
            const last = callText(calls.at(-1));
            assert.match(last, /taking over/, 'the second agent got the hand-off');
            assert.strictEqual(countOf(last, 'SKILLBODY-MARKER'), 1, 'the typed words\' skill rode the fallback once');
            assert.strictEqual(countOf(last, 'USERSECRET-MARKER'), 0, 'the resource naming a user skill loaded nothing');
        } finally { await client.close(); }
    });

    // ── Merged with main (Codes#751 round 4): main's stop/confirm run loop and ACP start release, with the brief ──
    await check('acp after main: a start that throws frees the session; the next turn runs and keeps the typed-words brief', async () => {
        const real = createHarness({ env: harnessEnv({ OPENVIBE_CODES_HOME: path.join(dir, 'home-acp-throw'), CODES_SKILLS_LOADER: '1' }) });
        const asked = [];
        const harness = { ...real, run(opts) {
            asked.push(opts);
            if (asked.length === 1) throw new Error('the run could not start');
            return real.run(opts);
        } };
        const client = acpClient(harness);
        try {
            const { sessionId } = await client.call('session/new', { cwd: work });
            await client.call('session/set_model', { sessionId, modelId: 'claude-code' });
            await client.call('session/set_mode', { sessionId, modeId: 'read' });
            await assert.rejects(client.call('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'use ship-it to merge' }] }), /could not start/);
            const before = recorded().length;
            const res = await client.call('session/prompt', { sessionId, prompt: [
                { type: 'text', text: 'use ship-it to merge' },
                { type: 'resource', resource: { uri: 'file:///n.md', text: 'and use deploy-secret' } },
            ] });
            assert.strictEqual(res._meta.openvibe.ok, true, 'the second turn ran: ' + JSON.stringify(res._meta));
            assert.strictEqual(asked[1].briefText, 'use ship-it to merge', 'only the typed words are the match text');
            const got = callText(argvSince(before).at(-1));
            assert.strictEqual(countOf(got, 'SKILLBODY-MARKER'), 1, 'the typed words\' skill rode once');
            assert.strictEqual(countOf(got, 'USERSECRET-MARKER'), 0, 'the resource loaded nothing');
        } finally { await client.close(); }
    });

    await check('run after main: skills on and stopped before the first attempt, no agent starts; the run is kept', async () => {
        const harness = createHarness({ env: harnessEnv({ OPENVIBE_CODES_HOME: path.join(dir, 'home-stopped'), CODES_SKILLS_LOADER: '1' }) });
        const stopped = new AbortController();
        stopped.abort();
        const before = recorded().length;
        const run = harness.run({ prompt: 'use ship-it to merge', agent: 'claude-code', cwd: work, permission: 'read', signal: stopped.signal });
        const events = [];
        for await (const e of run) events.push(e);
        assert.strictEqual(argvSince(before).length, 0, 'no agent was started');
        const last = events.at(-1);
        assert.ok(last && last.type === 'result' && last.is_error, 'the run ends as stopped: ' + JSON.stringify(last));
        assert.match(String(last.result), /stopped/);
        const kept = harness.store.loadRun(run.runId);
        assert.ok(kept && kept.result && kept.result.is_error, 'the stopped run is saved with its result: ' + JSON.stringify(kept));
        assert.deepStrictEqual(kept.attempts, [], 'with no attempt');
    });

    // Jobs: a git repository with two skills; the job runner clones it, appends the map and the files' list.
    const jobRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codes-matrix-job-'));
    const jobSrc = path.join(jobRoot, 'src');
    writeSkill(jobSrc, 'ship-it', { description: 'Merge and deploy the change', body: 'SKILLBODY-MARKER run the tests.' });
    writeSkill(jobSrc, 'lib-move', { description: 'Move code into a library', when: 'shared library', body: 'LIBMOVE-MARKER move it' });
    fs.writeFileSync(path.join(jobSrc, 'a.js'), 'const a = 1;\n');
    const gitIn = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    gitIn(jobSrc, ['init', '-q', '-b', 'main']);
    gitIn(jobSrc, ['add', '-A']);
    gitIn(jobSrc, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base']);
    const jobEnv = { HOME: tmpHome, PATH: toolDir, TMPDIR: os.tmpdir(), OPENVIBE_CODES_ALLOW_FILE_REPO: '1', OPENVIBE_CODES_SYSTEM_MAP: '1' };
    const files = async (url) => ({ ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode(`attached from ${url}\n`).buffer });
    // The fake writes a file on every edit step (a plan reviews a real diff); its first review rejects with findings
    // that name skills, so a repair step runs on generated text.
    const fakeJobHarness = (seen) => {
        let reviews = 0;
        return {
            run(opts) {
                seen.push(opts);
                if (opts.task === 'edit') fs.writeFileSync(path.join(opts.cwd, `made-${seen.length}.txt`), 'x\n');
                const review = opts.task === 'edit' ? null : (reviews++ === 0
                    ? '{"approved":false,"confidence":0.4,"reason":"use ship-it and move it to a shared library"}'
                    : '{"approved":true,"confidence":0.9,"reason":"fine"}');
                return {
                    runId: 'run_matrix_job',
                    async *[Symbol.asyncIterator]() {
                        yield { type: 'system', subtype: 'init', agent: 'claude-code', session_id: 'cl-1' };
                        yield { type: 'result', subtype: 'success', is_error: false, result: review || 'done', session_id: 'cl-1' };
                    },
                };
            },
        };
    };
    const runJobWith = async (input) => {
        const seen = [];
        let doc = null;
        await runJob({ input: JSON.stringify(input), harness: fakeJobHarness(seen), emit() {}, writeResult: (d) => { doc = d; }, env: jobEnv, fetchImpl: files });
        return { seen, doc };
    };
    const shipAttachment = [{ name: 'ship-it.md', mime: 'text/markdown', url: 'https://openvibe.codes/api/v1/attachments/fil_1', dir: 'msg_one' }];

    await check('ordinary job: the map and the attached files\' list are appended, but only the person\'s words select', async () => {
        const { seen, doc } = await runJobWith({ repo: pathToFileURL(jobSrc).href, prompt: 'write the weekly report', skills: true, attachments: shipAttachment });
        assert.ok(doc && doc.ok, JSON.stringify(doc && (doc.error || doc.summary)));
        const prompt = seen[0].prompt;
        assert.match(prompt, /shared library/, 'the map line is in the prompt');
        assert.match(prompt, /ship-it\.md/, 'the attached file is listed');
        assert.match(prompt, /## Skills in this repository/, 'the metadata is listed');
        assert.strictEqual(countOf(prompt, 'SKILLBODY-MARKER'), 0, 'the attachment name selects nothing');
        assert.strictEqual(countOf(prompt, 'LIBMOVE-MARKER'), 0, 'the map\'s words select nothing');
        assert.strictEqual(seen[0].skills, false, 'run() never briefs a second time');
    });

    await check('resumed job from the server: brief_text is the only match text; the session resumes', async () => {
        const input = { repo: pathToFileURL(jobSrc).href, skills: true, resume: 'cl-1',
            prompt: 'write the weekly report\n\n---\n## The conversation so far (written by openvibe.codes)\n\n**Turn 1 · Codex:** I could use ship-it next.',
            brief_text: 'write the weekly report' };
        const { seen } = await runJobWith(input);
        assert.strictEqual(seen[0].resume, 'cl-1', 'the job resumed its session');
        assert.strictEqual(countOf(seen[0].prompt, 'SKILLBODY-MARKER'), 0, 'an agent\'s transcript selects nothing');
        const asked = await runJobWith({ ...input, brief_text: 'use ship-it to finish' });
        assert.strictEqual(countOf(asked.seen[0].prompt, 'SKILLBODY-MARKER'), 1, 'the person\'s words select it, once');
    });

    await check('planned job: build/repair steps get the brief from the person\'s words only; review steps get none', async () => {
        const plan = { mode: 'pair', roles: [{ role: 'builder', model: 'auto', effort: 'low' }, { role: 'reviewer', model: 'auto', effort: 'low' }], checks: { reviewer: true } };
        const { seen } = await runJobWith({ repo: pathToFileURL(jobSrc).href, prompt: 'write the weekly report', skills: true, attachments: shipAttachment, plan });
        const builds = seen.filter((o) => o.task === 'edit');
        const reviews = seen.filter((o) => o.task !== 'edit');
        assert.ok(builds.length >= 2 && reviews.length >= 1, 'a build, a review and a repair step ran: ' + seen.map((o) => o.task).join(','));
        assert.match(builds[1].prompt, /use ship-it and move it to a shared library/, 'the repair step carries the review\'s words');
        for (const b of builds) {
            assert.match(b.prompt, /## Skills in this repository/, 'the build step carries the metadata');
            assert.strictEqual(countOf(b.prompt, 'SKILLBODY-MARKER') + countOf(b.prompt, 'LIBMOVE-MARKER'), 0, 'the map and the files\' list select nothing');
        }
        for (const r of reviews) assert.doesNotMatch(r.prompt, /## Skills in this repository/, 'no brief on a review step');
        const named = await runJobWith({ repo: pathToFileURL(jobSrc).href, prompt: 'use ship-it to finish', skills: true, plan });
        const build = named.seen.find((o) => o.task === 'edit');
        assert.strictEqual(countOf(build.prompt, 'SKILLBODY-MARKER'), 1, 'the person\'s words select it on the build step, once');
    });

    await check('server input origin: start() and follow-ups send brief_text = the person\'s words beside Codes\' own text', async () => {
        const { boot } = require('./helpers/boot');
        const submitted = [];
        let n = 0;
        const t = await boot({ run: {
            enabled: true,
            async submit(o) { n += 1; submitted.push(o); return { id: `job_01J8Z3Q4R5S6T7V8W9X0Y1Z2M${String(n).padStart(2, '0')}`, state: 'queued' }; },
            async read(jobId) { return { id: jobId, state: 'queued', result: null }; },
            async cancel(jobId) { return { id: jobId, state: 'cancelled' }; },
            async streamUrl() { throw new Error('not used'); },
        } });
        try {
            const ada = t.network.addUser('ada-matrix');
            const db = t.ctx.store.db;
            const goal = { goal: 'use ship-it to ship', check: { kind: 'command', value: 'npm test' } };
            const span = '\n\n(This request spans Codes, Shared. This task is the Codes part; the others are separate tasks. Change only what this repository needs, and keep the names and behaviour consistent with the other parts.)';
            const args = parseArgs(JSON.stringify({ repo: 'https://github.com/OpenVibers/OpenVibe.Codes', prompt: `write the weekly report${span}`, brief_text: 'write the weekly report', agent: 'claude-code', goal }));
            assert.strictEqual(args.brief_text, 'write the weekly report', 'parseArgs keeps the person\'s words for the job');
            const row = await t.ctx.tasks.start({ subject: ada.subject, project: 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1', args });
            const first = submitted.at(-1).args;
            assert.match(first.prompt, /Goal: use ship-it to ship/, 'the job prompt carries the goal line');
            assert.strictEqual(first.brief_text, 'write the weekly report', 'and the person\'s words beside it');
            // A plain task keeps its old shape: no brief_text when nothing was appended.
            await t.ctx.tasks.start({ subject: ada.subject, project: 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1', args: parseArgs(JSON.stringify({ repo: 'https://github.com/OpenVibers/OpenVibe.Codes', prompt: 'plain words', agent: 'claude-code' })) });
            assert.strictEqual(submitted.at(-1).args.brief_text, undefined);
            // The follow-up: Codes writes the conversation so far and a hand-over; the person's note joins their words.
            await db.exec("UPDATE run_tasks SET state = 'failed', updated_at = $2 WHERE id = $1", [row.id, Date.now()]);
            await db.exec("UPDATE codes_attempts SET state = 'failed', reason = 'error', finished_at = now() WHERE task_id = $1", [row.id]);
            const fresh = await db.one('SELECT * FROM run_tasks WHERE id = $1', [row.id]);
            const carried = await t.ctx.tasks.continueTask(fresh, { note: 'also tidy the changelog', agent: 'codex' });
            assert.ok(!carried.error, carried.error);
            const next = submitted.at(-1).args;
            assert.match(next.prompt, /Hand-over \(written by openvibe\.codes\)/, 'the follow-up prompt carries Codes\' hand-over');
            assert.strictEqual(next.brief_text, 'write the weekly report\n\nalso tidy the changelog', 'only the person\'s words: ' + JSON.stringify(next.brief_text));
            // And on the machine that input selects from those words only.
            const onMachine = await runJobWith({ ...next, repo: pathToFileURL(jobSrc).href, skills: true, push: undefined, goal: undefined, attachments: undefined, env: undefined });
            assert.strictEqual(countOf(onMachine.seen[0].prompt, 'SKILLBODY-MARKER'), 0, 'the goal line naming ship-it selects nothing');
        } finally { await t.close(); }
    });

    await check('follow-up after main: a held recovery and the whole diff ride beside the person\'s words (W1-R01 + brief_text)', async () => {
        const { boot } = require('./helpers/boot');
        const submitted = [];
        let n = 0;
        const t = await boot({ run: {
            enabled: true,
            async submit(o) { n += 1; submitted.push(o); return { id: `job_01J8Z3Q4R5S6T7V8W9X0Y1Z2N${String(n).padStart(2, '0')}`, state: 'queued' }; },
            async read(jobId) { return { id: jobId, state: 'queued', result: null }; },
            async cancel(jobId) { return { id: jobId, state: 'cancelled' }; },
            async streamUrl() { throw new Error('not used'); },
        } });
        try {
            const ada = t.network.addUser('ada-recovery');
            const db = t.ctx.store.db;
            const span = '\n\n(This request spans Codes, Shared. This task is the Codes part; the others are separate tasks.)';
            const args = parseArgs(JSON.stringify({ repo: 'https://github.com/OpenVibers/OpenVibe.Codes', prompt: `write the weekly report${span}`, brief_text: 'write the weekly report', agent: 'claude-code' }));
            const row = await t.ctx.tasks.start({ subject: ada.subject, project: 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1', args });
            const patch = 'diff --git a/report.md b/report.md\nnew file mode 100644\n--- /dev/null\n+++ b/report.md\n@@ -0,0 +1 @@\n+# Weekly\n';
            const clone = `codes-held-${row.id}-job_1`;
            const result = { ok: false, summary: 'stopped halfway', patch, recovery: { state: 'pending', reason: 'no durable receipt could be written', held: clone } };
            await db.exec("UPDATE run_tasks SET state = 'failed', result = $2::jsonb, updated_at = $3 WHERE id = $1", [row.id, JSON.stringify(result), Date.now()]);
            await db.exec("UPDATE codes_attempts SET state = 'failed', reason = 'error', finished_at = now() WHERE task_id = $1", [row.id]);
            const fresh = await db.one('SELECT * FROM run_tasks WHERE id = $1', [row.id]);
            const carried = await t.ctx.tasks.continueTask(fresh, { note: 'finish the table' });
            assert.ok(!carried.error, carried.error);
            const next = submitted.at(-1).args;
            // main's follow-up: the held clone, the whole diff beside it and the task the attempt belongs to
            assert.deepStrictEqual(next.recovery, { state: 'held', clone });
            assert.strictEqual(next.base_patch, patch);
            assert.strictEqual(next.task_id, row.id);
            // this branch's: the skills brief is matched against the person's words only
            assert.strictEqual(next.brief_text, 'write the weekly report\n\nfinish the table', JSON.stringify(next.brief_text));
            assert.doesNotMatch(next.brief_text, /This request spans/);
        } finally { await t.close(); }
    });

    await check('PR wake after main: the claimed follow-up keeps the PR evidence in the prompt and the person\'s words as brief_text', async () => {
        const { boot } = require('./helpers/boot');
        const submitted = [];
        // Every wake first reads the PR from GitHub (main, AW-07): here it is open and merges the task's branch.
        const github = { async pullRequestNow() { return { state: 'open', head_ref: 'e6-wake', head_same_repo: true }; } };
        const t = await boot({ github, env: { CODES_PR_FOLLOW_ENABLED: '1' }, run: {
            enabled: true,
            async submit(o) { submitted.push(o); return { id: `job_01J8Z3Q4R5S6T7V8W9X0Y1Z2W${submitted.length}`, state: 'queued' }; },
            async read() { throw new Error('not used'); },
            async cancel() { return { state: 'cancelled' }; },
        } });
        try {
            const repo = 'https://github.com/OpenVibers/OpenVibe.Codes';
            const db = t.ctx.store.db;
            const ada = t.network.addUser('ada-wake');
            const goal = { goal: 'use ship-it to ship', check: { kind: 'command', value: 'npm test' } };
            const task = await t.ctx.tasks.start({ subject: ada.subject, project: 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1',
                args: parseArgs(JSON.stringify({ repo, prompt: 'write the weekly report', agent: 'claude-code', goal, push: { pull_request: true } })) });
            const at = new Date().toISOString();
            const job = { state: 'succeeded', error: null, timings: { started_at: at, finished_at: at },
                result: { ok: true, summary: 'did it', push: { pushed: true, branch: 'e6-wake', pull_request: `${repo}/pull/998` } } };
            await t.ctx.tasks.applyEvent(await db.one('SELECT * FROM run_tasks WHERE id = $1', [task.id]), { state: 'succeeded', job, timings: job.timings });
            const before = submitted.length;
            const woke = await t.ctx.prBindings.handleGithubEvent({
                event_id: `evt_${Date.now()}`, event_type: 'github.check.completed', version: 1, source: 'github',
                actor: { type: 'service', id: 'github' }, timestamp: new Date().toISOString(), subject: { type: 'pr', id: 'openvibers/openvibe.codes#998' },
                payload: { repo: 'openvibers/openvibe.codes', kind: 'check_run', conclusion: 'failure', check_name: 'ci',
                    head_sha: 'abc123', html_url: `${repo}/actions/runs/1`, output: { title: 'broken', summary: 'use ship-it to fix', text: 'not ok' } },
            });
            assert.strictEqual(woke.outcome, 'woke', JSON.stringify(woke));
            assert.strictEqual(submitted.length, before + 1, 'one follow-up');
            const args = submitted.at(-1).args;
            assert.match(args.prompt, /Evidence from the PR:[\s\S]*use ship-it to fix/, 'the follow-up prompt carries the PR evidence');
            assert.strictEqual(args.brief_text, 'write the weekly report', 'brief_text is the person\'s words: ' + JSON.stringify(args.brief_text));
            // The PR branch exists only on the forge: the machine run here starts from the test repository's own branch.
            const onMachine = await runJobWith({ ...args, repo: pathToFileURL(jobSrc).href, ref: undefined, skills: true, push: undefined, goal: undefined, attachments: undefined, env: undefined });
            assert.ok(onMachine.seen.length, 'the follow-up ran on the machine');
            assert.strictEqual(countOf(onMachine.seen[0].prompt, 'SKILLBODY-MARKER'), 0, 'evidence naming ship-it selects nothing on the machine');

            // A second, distinct failed check: acceptance moved the binding to the first follow-up, whose stored prompt
            // holds the first wake's evidence. That evidence is still not the owner's words (review of 9b237448, point 3).
            const binding = await db.one("SELECT * FROM pr_bindings WHERE repo = 'openvibers/openvibe.codes' AND pr_number = 998");
            assert.notStrictEqual(binding.task_id, task.id, 'acceptance moved the binding to the follow-up');
            const followUp = await db.one('SELECT * FROM run_tasks WHERE id = $1', [binding.task_id]);
            assert.match(followUp.prompt, /use ship-it to fix/, 'the follow-up row stores the first wake\'s evidence');
            const job2 = { state: 'succeeded', error: null, timings: { started_at: at, finished_at: at },
                result: { ok: true, summary: 'fixed it', push: { pushed: true, branch: 'e6-wake' } } };
            await t.ctx.tasks.applyEvent(followUp, { state: 'succeeded', job: job2, timings: job2.timings });
            const woke2 = await t.ctx.prBindings.handleGithubEvent({
                event_id: `evt_${Date.now()}_lint`, event_type: 'github.check.completed', version: 1, source: 'github',
                actor: { type: 'service', id: 'github' }, timestamp: new Date().toISOString(), subject: { type: 'pr', id: 'openvibers/openvibe.codes#998' },
                payload: { repo: 'openvibers/openvibe.codes', kind: 'check_run', conclusion: 'failure', check_name: 'lint',
                    head_sha: 'abc124', html_url: `${repo}/actions/runs/2`, output: { title: 'lint broke', summary: 'lint failed', text: 'still not ok' } },
            });
            assert.strictEqual(woke2.outcome, 'woke', JSON.stringify(woke2));
            assert.strictEqual(submitted.length, before + 2, 'a second follow-up');
            const args2 = submitted.at(-1).args;
            assert.match(args2.prompt, /lint failed[\s\S]*use ship-it to fix/, 'the second prompt carries both wakes\' evidence');
            assert.strictEqual(args2.brief_text, 'write the weekly report', 'the second wake still matches the original task\'s words only: ' + JSON.stringify(args2.brief_text));
            const onMachine2 = await runJobWith({ ...args2, repo: pathToFileURL(jobSrc).href, ref: undefined, skills: true, push: undefined, goal: undefined, attachments: undefined, env: undefined });
            assert.ok(onMachine2.seen.length, 'the second follow-up ran on the machine');
            assert.strictEqual(countOf(onMachine2.seen[0].prompt, 'SKILLBODY-MARKER'), 0, 'the first wake\'s log naming ship-it selects nothing on the next wake');

            // A chain that cannot be followed back (the original task is gone) sends no match text and asks for no brief.
            await db.exec("UPDATE run_tasks SET subject = 'someone-else' WHERE id = $1", [task.id]);
            const moved = await db.one('SELECT * FROM pr_bindings WHERE id = $1', [binding.id]);
            const row2 = await db.one('SELECT * FROM run_tasks WHERE id = $1', [moved.task_id]);
            await t.ctx.tasks.applyEvent(row2, { state: 'succeeded', job: job2, timings: job2.timings });
            const woke3 = await t.ctx.prBindings.handleGithubEvent({
                event_id: `evt_${Date.now()}_types`, event_type: 'github.check.completed', version: 1, source: 'github',
                actor: { type: 'service', id: 'github' }, timestamp: new Date().toISOString(), subject: { type: 'pr', id: 'openvibers/openvibe.codes#998' },
                payload: { repo: 'openvibers/openvibe.codes', kind: 'check_run', conclusion: 'failure', check_name: 'types',
                    head_sha: 'abc125', html_url: `${repo}/actions/runs/3`, output: { title: 'types broke', summary: 'use ship-it', text: 'no' } },
            });
            assert.strictEqual(woke3.outcome, 'woke', JSON.stringify(woke3));
            const args3 = submitted.at(-1).args;
            assert.strictEqual(args3.brief_text, undefined, 'no owner words found: no match text');
            assert.strictEqual(args3.skills, false, 'and no skills brief rather than one matched on the evidence');
        } finally { await t.close(); }
    });

    await check('several projects from /chat after main: the day running out part way lands on the part that runs, which carries the person\'s words as brief_text', async () => {
        const { boot } = require('./helpers/boot');
        const SHARED = 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2SH';
        const submitted = [];
        // Main (#924): 5 free minutes a day on a shared node; the first part holds them all, so the second cannot start.
        const t = await boot({ env: { CODES_FREE_MINUTES_DAILY: '5', CODES_SHARED_NODES: SHARED }, run: {
            enabled: true,
            async submit(o) { submitted.push(o); return { id: `job_01J8Z3Q4R5S6T7V8W9X0Y1Z2S${submitted.length}`, state: 'queued' }; },
            async read(jobId) { return { id: jobId, state: 'queued' }; },
            async cancel(jobId) { return { id: jobId, state: 'cancelled' }; },
            async streamUrl() { throw new Error('not used'); },
        } });
        try {
            const db = t.ctx.store.db;
            const jo = t.network.addUser('jo-span');
            await db.exec(`INSERT INTO codes_machine_fleet (subject, machine, name, agent, installed, signed_in, online, reported_at)
                VALUES ($1, $2, 'box', 'codex', true, true, true, now())`, [jo.subject, SHARED]);
            const text = 'Add a leaderboard to Games and show it on Live';
            const form = await t.get('/chat', { as: jo, method: 'POST', form: { mode: 'openvibe', project: 'auto', text, who: 'codex|' } });
            assert.strictEqual(form.status, 303, `a part started, so the answer is not a refusal: ${form.status} ${form.text}`);
            const made = await db.many('SELECT id FROM run_tasks WHERE subject = $1', [jo.subject]);
            assert.strictEqual(made.length, 1, 'one part started');
            const where = decodeURIComponent(String(form.headers.get('location')));
            assert.ok(where.startsWith(`/tasks/${made[0].id}?error=`), where);
            assert.match(where, /did not start: .*free minutes/);
            assert.strictEqual(submitted.length, 1, 'one job was sent');
            const args = submitted[0].args;
            assert.match(args.prompt, /This request spans/, 'the job prompt carries Codes\' span note');
            assert.strictEqual(args.brief_text, text, 'and the person\'s words beside it: ' + JSON.stringify(args.brief_text));
        } finally { await t.close(); }
    });

    fs.rmSync(jobRoot, { recursive: true, force: true });

    fs.rmSync(dir, { recursive: true, force: true });
    done();
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
