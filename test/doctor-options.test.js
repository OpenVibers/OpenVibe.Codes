'use strict';
/**
 * `openvibe-codes doctor --options` (harness/invocation.js, plan 50): each installed agent CLI is checked against the
 * arguments the adapter really starts it with, so a CLI that no longer takes one of them is named before a real run
 * falls over on it. No model call; only option names are shown; a help that cannot be read is never a pass.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { check, done } = require('./helpers/boot');
const { checkOptions, shapeOf, listed } = require('../harness/invocation');
const { adaptersFor } = require('../harness');

const BIN = path.join(__dirname, '..', 'bin', 'openvibe-codes.js');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ovc-opt-'));

// Stand-in CLIs. Codex's `exec --help` no longer lists --skip-git-repo-check; Claude Code's help lists all it is given
// (as Claude Code 2.1.355's does, --resume and the conductor's options too).
// Each one writes down any call that is not --version or a help, so a test can see nothing was really run.
function fakeClis(dir, { claudeHelp = true, claudeConductor = true, execSkip = false, resumeSkip = true } = {}) {
    const bin = path.join(dir, 'clis');
    fs.mkdirSync(bin);
    const ran = path.join(dir, 'ran.log');
    fs.writeFileSync(path.join(bin, 'codex'), `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.99.0"; exit 0; fi
if [ "$1" = "exec" ] && [ "$2" = "--help" ]; then
  printf 'Usage: codex exec [OPTIONS] [PROMPT]\\n  --json\\n  ${execSkip ? '--skip-git-repo-check\\n  ' : ''}-C, --cd <DIR>\\n  -s, --sandbox <MODE>\\n  -m, --model <MODEL>\\n  -c, --config <key=value>\\n'
  exit 0
fi
if [ "$1" = "exec" ] && [ "$2" = "resume" ] && [ "$3" = "--help" ]; then
  printf 'Usage: codex exec resume [OPTIONS] [SESSION_ID] [PROMPT]\\n  --json\\n  ${resumeSkip ? '--skip-git-repo-check\\n  ' : ''}-m, --model <MODEL>\\n  -c, --config <key=value>\\n'
  exit 0
fi
echo "codex $*" >> "${ran}"; exit 2
`, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh
if [ "$1" = "--version" ]; then echo "2.0.0 (Claude Code)"; exit 0; fi
if [ "$1" = "--help" ]; then
  ${claudeHelp ? "printf 'Usage: claude [options]\\n  -p, --print\\n  --output-format <f>\\n  --verbose\\n  --include-partial-messages\\n  --permission-mode <m>\\n  --model <m>\\n  --effort <e>\\n  --exclude-dynamic-system-prompt-sections\\n  --disallowedTools, --disallowed-tools <tools...>\\n" + (claudeConductor ? '  -r, --resume [id]\\n  --mcp-config <configs...>\\n  --allowedTools, --allowed-tools <tools...>\\n  --append-system-prompt <prompt>\\n  --permission-prompt-tool <tool>\\n' : '') + "'; exit 0" : "echo 'something went wrong' >&2; exit 1"}
fi
echo "claude $*" >> "${ran}"; exit 2
`, { mode: 0o755 });
    return { bin, ran };
}

(async () => {
    await check('an option is one whole word of the help; values and subcommands are not options', () => {
        assert.equal(listed('  -p, --print-x', '-p'), true);
        assert.equal(listed('  --print-x', '-p'), false, '-p is not found inside --print-x');
        assert.equal(listed('  --no-pretty', '--pretty'), false);
        assert.deepEqual(shapeOf(['exec', '--json', '-C', '/w', '-c', 'model_reasoning_effort="high"', 'Reply -x']),
            { sub: ['exec'], options: ['--json', '-C', '-c'] });
        assert.deepEqual(shapeOf(['--print=secret prompt', '-t']).options, ['--print', '-t'], 'the value after = is dropped');
    });

    await check('the real start of each installed agent is checked against its own help; nothing is run, nothing kept', async () => {
        const dir = tmp();
        const { bin, ran } = fakeClis(dir);
        const scratch = path.join(dir, 'scratch');
        fs.mkdirSync(scratch);
        const env = { PATH: `${bin}${path.delimiter}/usr/bin${path.delimiter}/bin`, HOME: dir, OPENVIBE_CODES_HOME: dir };
        const rows = await checkOptions(adaptersFor(env), env, { tmp: scratch });
        const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
        assert.deepEqual(Object.keys(byId).sort(), ['claude-code', 'claude-other', 'codex'], 'only what is installed');

        assert.equal(byId.codex.ok, false);
        assert.deepEqual(byId.codex.missing, ['--skip-git-repo-check']);
        for (const o of ['--json', '-C', '-s', '-m', '-c']) assert.ok(byId.codex.checked.includes(o), `${o} was checked`);
        assert.equal(byId.codex.version, 'codex-cli 0.99.0');

        assert.equal(byId['claude-code'].ok, true, JSON.stringify(byId['claude-code']));
        for (const o of ['-p', '--permission-mode', '--model', '--effort', '--disallowedTools']) assert.ok(byId['claude-code'].checked.includes(o), o);
        assert.equal(byId['claude-other'].ok, true);

        const shown = JSON.stringify(rows);
        assert.ok(!/Reply with|probe-model|probe-session|probe-mcp|probe-hint|mcp__codes|Bash\(/.test(shown), 'no option value is kept');
        assert.ok(!fs.existsSync(ran), 'the real CLIs were only asked for their version and help');
        assert.deepEqual(fs.readdirSync(scratch), [], 'the stand-ins are gone');
        fs.rmSync(dir, { recursive: true, force: true });
    });

    await check('a resumed turn and a conductor\'s turn are checked too: an option only they pass is not a pass', async () => {
        // Every follow-up turn resumes its session (Codex: `exec resume`, a help of its own), and a conductor's turn
        // passes the Codes tools and code mode (Claude Code: --mcp-config, --allowedTools, --append-system-prompt,
        // --permission-prompt-tool). A CLI that dropped one of those failed those turns while doctor said "all known".
        const dir = tmp();
        const { bin, ran } = fakeClis(dir, { claudeConductor: false, execSkip: true, resumeSkip: false });
        const env = { PATH: `${bin}${path.delimiter}/usr/bin${path.delimiter}/bin`, HOME: dir, OPENVIBE_CODES_HOME: dir };
        const rows = await checkOptions(adaptersFor(env), env, { only: ['codex', 'claude-code', 'claude-other'] });
        const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
        assert.equal(byId.codex.ok, false);
        assert.deepEqual(byId.codex.missing, ['--skip-git-repo-check'], 'missing from `codex exec resume --help`');
        assert.equal(byId['claude-code'].ok, false, JSON.stringify(byId['claude-code']));
        assert.deepEqual(byId['claude-code'].missing.sort(), ['--allowedTools', '--append-system-prompt', '--mcp-config', '--permission-prompt-tool', '--resume']);
        assert.equal(byId['claude-other'].ok, false);
        assert.ok(byId['claude-other'].missing.includes('--resume') && byId['claude-other'].missing.includes('--mcp-config'), JSON.stringify(byId['claude-other']));
        assert.ok(!/probe-session|probe-mcp|probe-hint|mcp__codes/.test(JSON.stringify(rows)), 'no option value is kept');
        assert.ok(!fs.existsSync(ran), 'the real CLIs were only asked for their version and help');
        fs.rmSync(dir, { recursive: true, force: true });
    });

    await check('a help that cannot be read is "not checked", never a pass', async () => {
        const dir = tmp();
        const { bin } = fakeClis(dir, { claudeHelp: false });
        const env = { PATH: `${bin}${path.delimiter}/usr/bin${path.delimiter}/bin`, HOME: dir, OPENVIBE_CODES_HOME: dir };
        const [row] = await checkOptions(adaptersFor(env), env, { only: ['claude-code'] });
        assert.equal(row.ok, null);
        assert.match(row.reason, /claude --help` could not be read/);
        assert.deepEqual(row.missing, []);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    await check('doctor --options names the option and exits 1; doctor alone does not run the check', async () => {
        const dir = tmp();
        const { bin } = fakeClis(dir);
        const env = { ...process.env, PATH: `${bin}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}/usr/bin${path.delimiter}/bin`, HOME: dir, OPENVIBE_CODES_HOME: dir };
        const on = spawnSync(process.execPath, [BIN, 'doctor', '--options', '--offline'], { env, encoding: 'utf8', timeout: 60_000 });
        assert.equal(on.status, 1, on.stdout + on.stderr);
        assert.match(on.stdout, /✗ codex\s+not in codex codex-cli 0\.99\.0's help: --skip-git-repo-check/);
        assert.match(on.stdout, /✔ claude-code\s+all \d+ options known to claude 2\.0\.0/);
        assert.ok(!/gemini-cli|npx/.test(on.stdout.split('options Codes starts')[1]), 'ACP agents are not checked against npx');

        const json = spawnSync(process.execPath, [BIN, 'doctor', '--options', '--offline', '--json'], { env, encoding: 'utf8', timeout: 60_000 });
        assert.equal(json.status, 1);
        assert.deepEqual(JSON.parse(json.stdout).options.find((r) => r.id === 'codex').missing, ['--skip-git-repo-check']);

        const off = spawnSync(process.execPath, [BIN, 'doctor', '--offline', '--json'], { env, encoding: 'utf8', timeout: 60_000 });
        assert.equal(JSON.parse(off.stdout).options, undefined, 'off unless asked');
        fs.rmSync(dir, { recursive: true, force: true });
    });

    await check('doctor --options sits beside the release line: GitHub down or --offline, the options are still checked', async () => {
        const dir = tmp();
        const { bin } = fakeClis(dir);
        const env = { ...process.env, PATH: `${bin}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}/usr/bin${path.delimiter}/bin`, HOME: dir, OPENVIBE_CODES_HOME: dir, NO_COLOR: '1' };
        // A GitHub that never answers, writing down every call, so the release check runs in this process and no test
        // reaches the network.
        const log = path.join(dir, 'fetches.log');
        const preload = path.join(dir, 'no-github.js');
        fs.writeFileSync(preload, `globalThis.fetch = async (url) => { require('fs').appendFileSync(${JSON.stringify(log)}, String(url) + '\\n'); throw new Error('no network in this test'); };\n`);
        const cli = (...args) => spawnSync(process.execPath, ['--require', preload, BIN, 'doctor', ...args], { env, encoding: 'utf8', timeout: 60_000 });
        const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []);

        const json = cli('--options', '--json');
        assert.equal(json.status, 1, json.stdout + json.stderr);
        const parsed = JSON.parse(json.stdout);
        assert.ok(parsed.agents.find((a) => a.id === 'codex').release, 'the release status is still there');
        assert.deepEqual(parsed.options.find((r) => r.id === 'codex').missing, ['--skip-git-repo-check']);

        fs.rmSync(log, { force: true });
        const offline = cli('--options', '--offline');
        assert.equal(offline.status, 1, offline.stdout + offline.stderr);
        assert.match(offline.stdout, /✗ codex\s+not in codex codex-cli 0\.99\.0's help: --skip-git-repo-check/);
        assert.doesNotMatch(offline.stdout, /linux-x64/);
        assert.deepEqual(calls(), [], '--offline asks GitHub nothing, --options included');
        fs.rmSync(dir, { recursive: true, force: true });
    });

    await check('doctor --prune --options: one report with both, and an option no agent takes still exits 1', async () => {
        // Claude Code side by side (1.0.0 kept, the link on 2.0.0, both the stand-in that lists every option); Codex on PATH.
        const run = (execSkip) => {
            const dir = tmp();
            const { bin } = fakeClis(dir, { execSkip });
            const body = fs.readFileSync(path.join(bin, 'claude'));
            fs.rmSync(path.join(bin, 'claude'));
            const store = path.join(dir, 'tools', 'versions', '@anthropic-ai+claude-code');
            for (const v of ['1.0.0', '2.0.0']) {
                fs.mkdirSync(path.join(store, v, 'bin'), { recursive: true });
                fs.writeFileSync(path.join(store, v, 'bin', 'claude'), body, { mode: 0o755 });
            }
            fs.mkdirSync(path.join(dir, 'tools', 'bin'), { recursive: true });
            fs.symlinkSync(path.join('..', 'versions', '@anthropic-ai+claude-code', '2.0.0', 'bin', 'claude'), path.join(dir, 'tools', 'bin', 'claude'));
            const env = { ...process.env, PATH: `${bin}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}/usr/bin${path.delimiter}/bin`, HOME: dir, OPENVIBE_CODES_HOME: dir, NO_COLOR: '1' };
            const json = spawnSync(process.execPath, [BIN, 'doctor', '--prune', '--options', '--offline', '--json'], { env, encoding: 'utf8', timeout: 60_000 });
            return { dir, store, env, json, parsed: JSON.parse(json.stdout) };
        };

        const bad = run(false);
        assert.equal(bad.json.status, 1, 'an option Codex no longer takes fails doctor, with --prune too');
        assert.deepEqual(bad.parsed.options.find((r) => r.id === 'codex').missing, ['--skip-git-repo-check']);
        assert.equal(bad.parsed.pruned.ok, true);
        assert.deepEqual(bad.parsed.pruned.agents.find((a) => a.id === 'claude-code').removed, ['1.0.0'], 'and prune still ran');
        assert.deepEqual(fs.readdirSync(bad.store), ['2.0.0']);
        fs.rmSync(bad.dir, { recursive: true, force: true });

        const good = run(true);
        assert.equal(good.json.status, 0, good.json.stdout + good.json.stderr);
        assert.ok(good.parsed.options.length && good.parsed.options.every((r) => r.ok === true), JSON.stringify(good.parsed.options));
        assert.deepEqual(good.parsed.pruned.agents.find((a) => a.id === 'claude-code').removed, ['1.0.0']);
        const text = spawnSync(process.execPath, [BIN, 'doctor', '--prune', '--options', '--offline'], { env: good.env, encoding: 'utf8', timeout: 60_000 });
        assert.match(text.stdout, /no older versions to remove/, 'the prune lines (nothing left after the first run)');
        assert.match(text.stdout, /options Codes starts each agent with:\n[^]*✔ codex/, 'and the options lines, in one report');
        fs.rmSync(good.dir, { recursive: true, force: true });
    });

    done();
})();
