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
 *   (a command also says timed_out, output_bytes, and stopped_leftovers or cleanup_failed when it had to be stopped)
 *
 * A `command` runs through bash in the workspace; a `url` is a GET and passes on a 2xx; a `rubric` has no
 * deterministic machine check, so its output says the verifier reads the evidence and `ok` is null. An unknown kind
 * fails the check instead of hanging the run.
 */

const { spawn } = require('child_process');
const { groupRunning, confirmTree } = require('./process');

/** What a check's own output may take of the result channel: the verifier's evidence window is 256 KB. */
const MAX_OUTPUT = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;
/** How long a finished command's leftover helpers may hold its output open before they are stopped. */
const DRAIN_MS = 2_000;
/** How long a stop (at the time limit, or of the leftovers) may take to close the command's output before it counts as failed. */
const SETTLE_MS = 2_000;

/** What the marker between a head and a tail may take of the window, its byte count included. */
const MARKER_ROOM = 64;

/** The length of the well-formed UTF-8 character at buf[i] (1 to 4), or 0 when the byte there starts none before end. */
function charAt(buf, i, end) {
    const c = buf[i];
    if (c < 0x80) return 1;
    let n;
    let lo = 0x80;
    let hi = 0xbf;
    if (c >= 0xc2 && c <= 0xdf) n = 2;
    else if (c >= 0xe0 && c <= 0xef) { n = 3; if (c === 0xe0) lo = 0xa0; else if (c === 0xed) hi = 0x9f; }
    else if (c >= 0xf0 && c <= 0xf4) { n = 4; if (c === 0xf0) lo = 0x90; else if (c === 0xf4) hi = 0x8f; }
    else return 0;
    if (i + n > end || buf[i + 1] < lo || buf[i + 1] > hi) return 0;
    for (let k = 2; k < n; k++) if ((buf[i + k] & 0xc0) !== 0x80) return 0;
    return n;
}

/**
 * One character of buf as [bytes read, UTF-8 bytes of its text]: a well-formed character keeps its own bytes, and each
 * byte that starts none becomes U+FFFD, three bytes. The window budgets by the text, not by the raw bytes, so output
 * that is not UTF-8 cannot grow past it when it is decoded.
 */
function step(buf, i, end) {
    const n = charAt(buf, i, end);
    return n ? [n, n] : [1, 3];
}
/** buf[from, to) as text, by the same rule as step(). */
function decode(buf, from, to) {
    const parts = [];
    let run = from;
    for (let i = from; i < to;) {
        const n = charAt(buf, i, to);
        if (n) { i += n; continue; }
        if (run < i) parts.push(buf.toString('utf8', run, i));
        parts.push('\ufffd');
        i += 1;
        run = i;
    }
    if (run < to) parts.push(buf.toString('utf8', run, to));
    return parts.join('');
}
function textBytes(buf, from, to) {
    let size = 0;
    for (let i = from; i < to;) { const [read, cost] = step(buf, i, to); size += cost; i += read; }
    return size;
}
/** The longest start of buf whose text fits budget bytes, on whole characters: where it ends. */
function fitHead(buf, budget) {
    let size = 0;
    let i = 0;
    while (i < buf.length) {
        const [read, cost] = step(buf, i, buf.length);
        if (size + cost > budget) break;
        size += cost;
        i += read;
    }
    return i;
}
/** The longest end of buf whose text fits budget bytes, on whole characters: where it starts. */
function fitTail(buf, budget) {
    let size = textBytes(buf, 0, buf.length);
    let i = 0;
    while (i < buf.length && size > budget) {
        const [read, cost] = step(buf, i, buf.length);
        size -= cost;
        i += read;
    }
    return i;
}

/**
 * Output kept by bytes as a head and a tail (the start says what ran, the end says how it ended). Output whose text fits
 * max is kept whole; anything longer is cut to a head and a tail on whole characters with a marker counting every byte
 * left out between them, and the text returned never takes more than max bytes, whatever the output's encoding.
 */
function window(max = MAX_OUTPUT) {
    const headMax = Math.floor(max / 2);
    const tailMax = max - headMax;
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
            // Nothing left out: head and tail are the whole output, decoded joined (a character may straddle them).
            const whole = bytes <= head.length + tail.length ? Buffer.concat([head, tail]) : null;
            if (whole && textBytes(whole, 0, whole.length) <= max) return decode(whole, 0, whole.length);
            const room = Math.max(0, max - MARKER_ROOM);
            const front = whole || head;
            const back = whole || tail;
            const end = fitHead(front, Math.floor(room / 2));
            const from = fitTail(back, room - Math.floor(room / 2));
            const omitted = bytes - end - (back.length - from);
            return `${decode(front, 0, end)}\n… ${omitted} bytes of output left out …\n${decode(back, from, back.length)}`;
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
 *
 * A stop (at the time limit, or of the leftovers) has its own deadline, SETTLE_MS: the stop took only when the group's
 * output closed inside it. A kill that failed, or a helper outside the group still holding the output, settles the check
 * anyway with `cleanup_failed: true`, and such a check never passes: something it started may still be running.
 */
function command(value, { cwd, timeoutMs = DEFAULT_TIMEOUT_MS, env = process.env, drainMs = DRAIN_MS, settleMs = SETTLE_MS, kill = process.kill } = {}) {
    return new Promise((resolve) => {
        const group = process.platform !== 'win32';
        const child = spawn('/bin/bash', ['-lc', value], {
            cwd, env: { ...env, CI: '1', GIT_TERMINAL_PROMPT: '0' }, stdio: ['ignore', 'pipe', 'pipe'], detached: group, windowsHide: true,
        });
        const out = window();
        let timedOut = false;
        let exit = null;
        let leftover = false;
        let settled = false;
        let stopping = false;
        let killFailed = false;
        let drain = null;
        let settle = null;
        const finish = (failure, stuck = false) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer); clearTimeout(drain); clearTimeout(settle);
            child.stdout.destroy(); child.stderr.destroy();
            const cleanupFailed = stopping && (stuck || killFailed);
            const code = exit && typeof exit.code === 'number' ? exit.code : null;
            const text = out.text();
            resolve({
                ok: !failure && !timedOut && !cleanupFailed && code === 0,
                exit_code: timedOut ? null : code,
                timed_out: timedOut,
                ...(leftover && !cleanupFailed ? { stopped_leftovers: true } : {}),
                ...(cleanupFailed ? { cleanup_failed: true } : {}),
                output_bytes: out.bytes,
                output: text.trim() ? text : (failure ? bounded(String(failure.message)) : timedOut ? 'the check timed out' : '(no output)'),
            });
        };
        // Stop everything the command started, then give the stop SETTLE_MS to close the output. A group already gone
        // (ESRCH) is not a failure by itself: whether anything still holds the output is what the deadline answers.
        const stop = () => {
            if (stopping || settled) return;
            stopping = true;
            try {
                if (group) kill(-child.pid, 'SIGKILL');
                else if (child.kill('SIGKILL') === false) killFailed = true;
            } catch (e) {
                if (!e || e.code !== 'ESRCH') killFailed = true;
            }
            settle = setTimeout(() => finish(null, true), settleMs);
        };
        const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
        child.stdout.on('data', (c) => out.add(c));
        child.stderr.on('data', (c) => out.add(c));
        child.on('error', (e) => finish(e));
        // The output closed, but the command's own group may still run a helper that sent its output elsewhere (a server
        // started with `> log 2>&1 &`). It is a leftover like one holding the output: stopped, confirmed gone inside
        // SETTLE_MS and reported, never left running after a check that reads as a plain pass.
        child.on('close', () => {
            if (settled) return;
            if (!group || stopping || !exit || !child.pid || !groupRunning(child.pid)) return finish();
            leftover = true;
            stopping = true;
            try { kill(-child.pid, 'SIGKILL'); } catch (e) { if (!e || e.code !== 'ESRCH') killFailed = true; }
            confirmTree(child.pid, settleMs, groupRunning).then((gone) => finish(null, !gone), () => finish(null, true));
        });
        child.on('exit', (code, signal) => {
            exit = { code, signal };
            if (stopping) return;   // a stop is under way: its own deadline settles the check
            // The command ended inside its time limit, so its exit code is the answer: a helper still holding the output
            // is the drain's to stop, not a timeout.
            clearTimeout(timer);
            drain = setTimeout(() => { leftover = true; stop(); }, drainMs);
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
        cleanup_failed: c.cleanup_failed === true,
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

module.exports = { runCheck, ending, command, bounded, window, MAX_OUTPUT, DEFAULT_TIMEOUT_MS, DRAIN_MS, SETTLE_MS };
