'use strict';

/**
 * Does this machine's copy of each agent CLI still take the options Codes starts it with? (`openvibe-codes doctor
 * --options`, plan 50: "test the currently supported actual invocation … do not keep an obsolete runner option".)
 *
 * A run once failed because the CLI on the machine no longer took an option the adapter passed, and nothing said so
 * until a real task fell over. This check finds that ahead, with no model call and no spend:
 *
 *   1. each adapter's own start() is run for a few fixed tasks (this computer, a paired machine's Link job, read, full,
 *      a resumed turn, a conductor's turn with the Codes tools) against a stand-in binary of the same name, which only
 *      writes down the arguments it was given;
 *   2. the real CLI on PATH is asked for its help (`<bin> [subcommand] --help`);
 *   3. every option in those arguments must be in that help. One that is not is named, with the version asked.
 *
 * The ACP agents (started through npx) are not checked here. Only option names are kept and shown, never their values (the prompt, paths, tool lists). A help that cannot be read
 * is "unknown", never a pass. The stand-in and its folders are removed afterwards.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { onPath } = require('./index');
const { versionOf } = require('./adapters/cli');

// The tasks a real start is checked with: on this computer, a paired machine's job (Link: sandboxed), look-only and
// unattended, a follow-up turn that resumes its session (harness/job.js: RESUME; Codex's `exec resume` has a help of its
// own), and a conductor's turn with the Codes tools and code mode (job.js adapterOptions: the MCP config, the tools it
// may call, the tool that asks the owner, the code-mode hint). Model and effort are set so their options are checked
// too. No turn limit: Claude Code takes --max-turns without listing it in its help.
const TASKS = [
    { permission: 'edit' },
    { permission: 'edit', sandboxed: true },
    { permission: 'read' },
    { permission: 'full' },
    { permission: 'edit', sandboxed: true, resume: 'probe-session' },
    { permission: 'edit', sandboxed: true, options: { mcpConfig: 'probe-mcp.json', allowedTools: ['mcp__codes'], permissionPromptTool: 'mcp__codes__approve', codeMode: { claudeHint: 'probe-hint' } } },
].map((t) => ({ prompt: 'Reply with the word ok.', model: 'probe-model', effort: 'high', timeoutMs: 20_000, ...t }));
const HELP_TIMEOUT_MS = 15_000;
const SUBCOMMAND = /^[a-z][a-z0-9-]{0,30}$/;
const OPTION = /^--?[A-Za-z][A-Za-z0-9_-]*/;

/** The subcommand words before the first option, and every option name (without its `=value`), in order, once. */
function shapeOf(argv) {
    const sub = [];
    for (const a of argv) { if (sub.length < 2 && SUBCOMMAND.test(a)) sub.push(a); else break; }
    const options = [];
    for (const a of argv) {
        const m = OPTION.exec(String(a));
        if (m && !options.includes(m[0])) options.push(m[0]);
    }
    return { sub, options };
}

/** Is `option` one whole word of the help text (so `-p` is not found inside `--print-x`)? */
function listed(help, option) {
    const escaped = option.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`).test(help);
}

/** The arguments the adapter starts its CLI with for one task: a stand-in of the same name writes them down. */
async function argvOf(adapter, task, { env, dir }) {
    const bin = path.join(dir, 'bin');
    const work = path.join(dir, 'work');
    const out = path.join(dir, 'argv.json');
    fs.mkdirSync(bin, { recursive: true, mode: 0o700 });
    fs.mkdirSync(work, { recursive: true, mode: 0o700 });
    fs.rmSync(out, { force: true });
    fs.writeFileSync(path.join(bin, adapter.bin),
        `#!${process.execPath}\nrequire('fs').writeFileSync(process.env.OPENVIBE_CODES_ARGV_OUT, JSON.stringify(process.argv.slice(2)));\n`,
        { mode: 0o700 });
    const ctx = { env: { ...env, PATH: [bin, env.PATH || ''].join(path.delimiter), OPENVIBE_CODES_ARGV_OUT: out } };
    const events = adapter.start({ ...task, cwd: work }, ctx);
    for await (const e of events) { void e; }
    return JSON.parse(fs.readFileSync(out, 'utf8'));
}

/** The CLI's own help for a subcommand: stdout and stderr together, or null when it could not be read. */
function helpOf(bin, sub, env) {
    return new Promise((resolve) => {
        execFile(bin, [...sub, '--help'], { env: { ...process.env, ...env }, encoding: 'utf8', timeout: HELP_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
            (err, stdout, stderr) => {
                const text = `${stdout || ''}\n${stderr || ''}`;
                // Many CLIs leave their help with a non-zero code; a help is one that lists options at all.
                if (err && (err.code === 'ENOENT' || err.killed)) return resolve(null);
                resolve(/(?<![A-Za-z0-9_-])--?[A-Za-z]/.test(text) ? text : null);
            });
    });
}

/**
 * Every installed CLI agent: the options Codes starts it with, and any its help does not list.
 * → [{ id, name, bin, version, ok: true|false|null, checked: [...], missing: [...], reason? }]
 */
async function checkOptions(adapters, env = process.env, { platform = process.platform, tmp = os.tmpdir(), only = null } = {}) {
    const rows = [];
    const helps = new Map();
    for (const a of Object.values(adapters)) {
        if (!a || a.kind !== 'cli' || !a.bin || typeof a.start !== 'function') continue;
        // An ACP agent starts as `npx -y <package> …`: those options are its package's, not npx's, and it talks the
        // protocol's own handshake, so its help is not the place to check them.
        if (a.protocol === 'acp') continue;
        if (only && !only.includes(a.id)) continue;
        if (!onPath(a.bin, env)) continue;
        const row = { id: a.id, name: a.name, bin: a.bin, version: versionOf(a.bin, env), ok: null, checked: [], missing: [] };
        rows.push(row);
        if (platform === 'win32') { row.reason = 'not checked on Windows'; continue; }
        const dir = fs.mkdtempSync(path.join(tmp, 'ovc-options-'));
        try {
            const shapes = [];
            for (const task of TASKS) {
                try { shapes.push(shapeOf(await argvOf(a, task, { env, dir }))); }
                catch { row.reason = 'could not see how Codes starts it'; break; }
            }
            if (row.reason) continue;
            for (const { sub, options } of shapes) {
                const key = [a.bin, ...sub].join(' ');
                if (!helps.has(key)) helps.set(key, await helpOf(a.bin, sub, env));
                const help = helps.get(key);
                if (help == null) { row.reason = `\`${key} --help\` could not be read`; break; }
                for (const o of options) {
                    if (!row.checked.includes(o)) row.checked.push(o);
                    if (!listed(help, o) && !row.missing.includes(o)) row.missing.push(o);
                }
            }
            if (!row.reason) row.ok = row.missing.length === 0;
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
    return rows;
}

module.exports = { checkOptions, shapeOf, listed, TASKS };
