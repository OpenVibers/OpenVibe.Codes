'use strict';

/**
 * The deterministic half of a goal (AL1): the check runs in the task's own workspace, not in the model's words.
 *
 * A worker proposes completion; the harness then runs the task's typed check against the clone the worker worked in
 * and carries the output back as evidence. The check is the machine's act, not the agent's: the agent may write the
 * file, but it cannot write the command's exit code. An independent verifier reads this output with a bounded evidence
 * window (engine/goal.js) and accepts or rejects.
 *
 *   runCheck(check, { cwd, timeoutMs, fetchImpl }) → { kind, value, ok, output, exit_code?, status?, at }
 *
 * A `command` runs through bash in the workspace; a `url` is a GET and passes on a 2xx; a `rubric` has no
 * deterministic machine check, so its output says the verifier reads the evidence and `ok` is null. An unknown kind
 * fails the check instead of hanging the run.
 */

const { spawn } = require('child_process');

/** What a check's own output may take of the result channel: the verifier's evidence window is 256 KB. */
const MAX_OUTPUT = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;
/** How long a finished command's leftover helpers may hold its output open before they are stopped. */
const DRAIN_MS = 2_000;

/** Where the last whole UTF-8 character in buf ends: a lead byte whose continuation bytes were cut is left out. */
function wholeEnd(buf) {
    for (let back = 1; back <= Math.min(4, buf.length); back++) {
        const b = buf[buf.length - back];
        if ((b & 0xc0) === 0x80) continue;
        const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
        return need > back ? buf.length - back : buf.length;
    }
    return buf.length;
}

/**
 * Output kept by bytes as a head and a tail (the start says what ran, the end says how it ended), with a marker for
 * what was left out between them, and only whole characters on either side of a cut.
 */
function window(max = MAX_OUTPUT) {
    const room = Math.max(2, max - 64);
    const headMax = Math.floor(room / 2);
    const tailMax = room - headMax;
    let head = Buffer.alloc(0);
    let tail = Buffer.alloc(0);
    let bytes = 0;
    return {
        add(chunk) {
            let c = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
            bytes += c.length;
            if (head.length < headMax) {
                const take = Math.min(headMax - head.length, c.length);
                head = Buffer.concat([head, c.subarray(0, take)]);
                c = c.subarray(take);
            }
            if (c.length) {
                tail = Buffer.concat([tail, c]);
                if (tail.length > tailMax) tail = tail.subarray(tail.length - tailMax);
            }
        },
        get bytes() { return bytes; },
        text() {
            // Nothing left out: head and tail are the whole output, so decode them joined (a character may straddle the junction).
            if (bytes <= head.length + tail.length) return Buffer.concat([head, tail]).toString('utf8');
            const end = wholeEnd(head);   // a character cut at the end of the head is left out, and counted
            let from = 0;
            while (from < 3 && from < tail.length && (tail[from] & 0xc0) === 0x80) from++;   // a character cut at the start
            const omitted = bytes - end - (tail.length - from);
            return `${head.subarray(0, end).toString('utf8')}\n… ${omitted} bytes of output left out …\n${tail.subarray(from).toString('utf8')}`;
        },
    };
}

/** A string cut to the evidence window: its head and tail, never split mid-character. */
function bounded(value, max = MAX_OUTPUT) {
    const text = typeof value === 'string' ? value : String(value == null ? '' : value);
    if (Buffer.byteLength(text, 'utf8') <= max) return text;
    const w = window(max);
    w.add(text);
    return w.text();
}

/**
 * One command in the workspace. Rejects only on a check it could not start; a non-zero exit is an answer.
 *
 * The command leads its own process group, so the time limit stops everything it started. Its exit code is the answer
 * however much it prints (output is kept as a bounded head and tail, never a reason to kill it), and a helper it left
 * running cannot hold the check open past DRAIN_MS: it is stopped and the record says so.
 */
function command(value, { cwd, timeoutMs = DEFAULT_TIMEOUT_MS, env = process.env, drainMs = DRAIN_MS } = {}) {
    return new Promise((resolve) => {
        const group = process.platform !== 'win32';
        const child = spawn('/bin/bash', ['-lc', value], {
            cwd, env: { ...env, CI: '1', GIT_TERMINAL_PROMPT: '0' }, stdio: ['ignore', 'pipe', 'pipe'], detached: group, windowsHide: true,
        });
        const out = window();
        const stop = () => { try { if (group) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch { /* already gone */ } };
        let timedOut = false;
        let exit = null;
        let leftover = false;
        let settled = false;
        let drain = null;
        const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
        const finish = (failure) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer); clearTimeout(drain);
            child.stdout.destroy(); child.stderr.destroy();
            const code = exit && typeof exit.code === 'number' ? exit.code : null;
            const text = out.text();
            resolve({
                ok: !failure && !timedOut && code === 0,
                exit_code: timedOut ? null : code,
                timed_out: timedOut,
                ...(leftover ? { stopped_leftovers: true } : {}),
                output_bytes: out.bytes,
                output: text.trim() ? text : (failure ? bounded(String(failure.message)) : timedOut ? 'the check timed out' : '(no output)'),
            });
        };
        child.stdout.on('data', (c) => out.add(c));
        child.stderr.on('data', (c) => out.add(c));
        child.on('error', (e) => finish(e));
        child.on('close', () => finish());
        child.on('exit', (code, signal) => {
            exit = { code, signal };
            // The command ended inside its time limit, so its exit code is the answer: a helper still holding the output
            // is the drain's to stop, not a timeout.
            if (!timedOut) clearTimeout(timer);
            drain = setTimeout(() => { leftover = true; stop(); finish(); }, timedOut ? 200 : drainMs);
        });
    });
}

/** One GET of the URL assertion. 2xx is the check's pass; anything else is its answer. */
async function url(value, { fetchImpl = globalThis.fetch, timeoutMs = 30_000 } = {}) {
    let target;
    try { target = new URL(value); } catch { return { ok: false, output: 'the check is not a URL' }; }
    if (!/^https?:$/.test(target.protocol)) return { ok: false, output: 'the check URL must be http or https' };
    if (typeof fetchImpl !== 'function') return { ok: false, output: 'this machine cannot fetch the check URL' };
    try {
        const res = await fetchImpl(target.toString(), { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
        const body = await res.text().catch(() => '');
        return {
            ok: res.ok,
            status: res.status,
            output: bounded(`HTTP ${res.status} ${res.statusText || ''}\n${String(body || '').slice(0, 4000)}`),
        };
    } catch (e) {
        return { ok: false, output: bounded(`the URL check failed: ${e && e.message ? e.message : e}`) };
    }
}

/** How a check really ended, for the saved evidence and record: a stopped helper or a cut output must not read as a plain pass. */
function ending(checked) {
    const c = checked || {};
    return {
        timed_out: c.timed_out === true,
        stopped_leftovers: c.stopped_leftovers === true,
        output_bytes: c.output_bytes == null ? null : c.output_bytes,
    };
}

/**
 * Run one typed check. Never throws for a check that fails: a failure is the answer the verifier needs.
 *
 * @param {object} check { kind, value }
 * @param {object} [what] { cwd, timeoutMs, fetchImpl, env }
 * @returns {Promise<object>} the check's own record, suitable as evidence
 */
async function runCheck(check, { cwd, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = globalThis.fetch, env = process.env } = {}) {
    const kind = String((check && check.kind) || '');
    const value = String((check && check.value) || '');
    const at = new Date().toISOString();
    if (!value.trim()) return { kind, value, ok: false, output: 'the check is empty', at };
    if (kind === 'command') {
        if (!cwd) return { kind, value, ok: false, output: 'the check has no workspace to run in', at };
        return { kind, value, at, ...(await command(value, { cwd, timeoutMs, env })) };
    }
    if (kind === 'url') return { kind, value, at, ...(await url(value, { fetchImpl, timeoutMs: Math.min(timeoutMs, 30_000) })) };
    if (kind === 'rubric') return { kind, value, ok: null, output: 'A rubric has no machine check: the independent verifier reads the evidence.', at };
    return { kind, value, ok: false, output: `unknown check kind ${JSON.stringify(kind)}`, at };
}

module.exports = { runCheck, ending, command, bounded, window, MAX_OUTPUT, DEFAULT_TIMEOUT_MS, DRAIN_MS };
