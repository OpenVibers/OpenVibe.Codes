'use strict';

/**
 * Runs one agent CLI and turns its output into events (harness/events.js) as they come.
 *
 *   const run = spawnAgent({ cmd, args, cwd, env, timeoutMs, signal, parser });
 *   for await (const event of run) …;      // ends after the parser's end() and the process exit
 *   run.cancel();                         // SIGTERM to the whole process tree, then SIGKILL after 5 s
 *
 * The child leads its own process group, so cancel() and the time limit stop everything the agent spawned,
 * not just the agent itself; and no run ends until its tree is confirmed dead (or reported unconfirmed):
 * end() receives treeStopped so a caller never reports "stopped" for a tree that is still alive.
 *
 * parser: { line(raw, emit), end({ code, signal, timedOut, stderr, treeStopped }, emit) } — line() sees every
 * stdout line, end() runs once when the process has exited and its tree is dealt with, and must emit the run's
 * one `result` event if line() did not. stderr is kept (the last 4 kB) for end(); whatever of it is shown goes
 * through events.scrub() first.
 */
const { spawn } = require('child_process');
const readline = require('readline');
const { scrub } = require('./events');

/** Process groups exist on POSIX; on Windows a tree stop falls back to signalling the child alone. */
const HAS_GROUPS = process.platform !== 'win32';

/** Signal a child's whole tree (its process group, led by `pid`), falling back to the child itself. */
function signalTree(pid, sig) {
    if (!pid) return false;
    if (HAS_GROUPS) { try { process.kill(-pid, sig); return true; } catch { /* group gone or unavailable: try the child */ } }
    try { process.kill(pid, sig); return true; } catch { return false; }
}

/** Is anything in the tree rooted at `pid` still alive? */
function treeAlive(pid) {
    if (!pid) return false;
    if (HAS_GROUPS) {
        try { process.kill(-pid, 0); return true; } catch (err) {
            if (err && err.code === 'EPERM') return true;   // the group exists but is not ours to signal
            // ESRCH: no such group — but the leader may have been reaped into a fresh group check below.
        }
    }
    try { process.kill(pid, 0); return true; } catch { return false; }
}

/** Wait (boundedly) until the tree rooted at `pid` is gone; resolves whether that was confirmed. */
async function confirmTree(pid, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    while (treeAlive(pid)) {
        if (Date.now() >= deadline) return false;
        await new Promise((r) => setTimeout(r, 25));
    }
    return true;
}

function spawnAgent({ cmd, args = [], cwd, env, timeoutMs = 45 * 60_000, signal, parser, stdin = null }) {
    const queue = [];
    let wake = null;
    let finished = false;
    const emit = (e) => { if (e) { queue.push(e); if (wake) { wake(); wake = null; } } };
    const finish = () => { finished = true; if (wake) { wake(); wake = null; } };

    let child;
    try {
        child = spawn(cmd, args, { cwd, env: { ...process.env, ...(env || {}) }, detached: HAS_GROUPS, stdio: [stdin == null ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    } catch (err) {
        parser.end({ code: null, signal: null, timedOut: false, stderr: '', spawnError: err.message, treeStopped: true }, emit);
        finish();
    }
    let stderrBuf = '';
    let timedOut = false;
    let killTimer = null;
    let cancelling = false;
    let exitInfo = null;    // { code, sig } once the leader is gone
    let treeDone = null;    // confirmTree() started at exit
    let ended = false;      // parser.end has run (via close, or forced after a confirmed-dead tree)
    const cancel = () => {
        if (!child || cancelling || child.exitCode !== null || child.signalCode) return;
        cancelling = true;
        signalTree(child.pid, 'SIGTERM');
        if (killTimer) clearTimeout(killTimer);
        killTimer = setTimeout(() => { killTimer = null; signalTree(child.pid, 'SIGKILL'); }, 5000);
        killTimer.unref();
    };
    if (child) {
        if (stdin != null) { child.stdin.end(stdin); }
        const timer = setTimeout(() => { timedOut = true; cancel(); }, timeoutMs);
        timer.unref();
        if (signal) { if (signal.aborted) cancel(); else signal.addEventListener('abort', cancel, { once: true }); }
        readline.createInterface({ input: child.stdout }).on('line', (raw) => { try { parser.line(raw, emit); } catch (err) { emit({ type: 'system', subtype: 'warning', text: `unreadable line: ${err.message}` }); } });
        child.stderr.on('data', (d) => { stderrBuf = (stderrBuf + d.toString()).slice(-4096); });
        child.on('error', (err) => { stderrBuf += `\n${err.message}`; });
        const finishRun = (code, sig) => {
            if (ended) return;
            ended = true;
            (async () => {
                const treeStopped = treeDone ? await treeDone : !treeAlive(child.pid);
                // Let readline drain the last stdout lines before the parser ends the run.
                setImmediate(() => {
                    try { parser.end({ code, signal: sig, timedOut, stderr: stderrBuf, treeStopped }, emit); } catch (err) { emit({ type: 'system', subtype: 'error', text: err.message }); }
                    finish();
                });
            })();
        };
        child.on('exit', (code, sig) => {
            exitInfo = { code, sig };
            clearTimeout(timer);
            if (killTimer) { clearTimeout(killTimer); killTimer = null; }
            // The leader is gone; whatever it spawned is an orphan this run still owns. Kill the tree HERE,
            // on exit — not on close: a helper holding an inherited stdout pipe delays close until it ends,
            // and cleanup must not wait for that.
            signalTree(child.pid, 'SIGKILL');
            treeDone = confirmTree(child.pid);
            // A helper that left the group still holding a pipe open would delay close past a confirmed-dead
            // tree; end the run from the exit facts instead of hanging on it.
            treeDone.then(() => {
                const t = setTimeout(() => { if (exitInfo) finishRun(exitInfo.code, exitInfo.sig); }, 1000);
                t.unref?.();
            });
        });
        child.on('close', (code, sig) => finishRun(code, sig));
    }

    const iterator = (async function* events() {
        try {
            while (true) {
                if (queue.length) { yield queue.shift(); continue; }
                if (finished) return;
                await new Promise((r) => { wake = r; });
            }
        } finally {
            // Whoever stops reading early (a break, a disconnect) gets the stop a cancel would give: the
            // tree is killed and confirmed by the exit path above, never simply left running.
            if (!finished) cancel();
        }
    }());
    iterator.cancel = cancel;
    iterator.pid = child ? child.pid : null;
    return iterator;
}

/** Why an agent's process ended without a result, in words a person can act on. */
function exitReason({ code, signal, timedOut, stderr, spawnError, treeStopped }, name) {
    if (spawnError) return `${name} could not start: ${spawnError}`;
    const unconfirmed = treeStopped === false ? ', but part of its process tree is still running' : '';
    if (timedOut) return `${name} ran past its time limit and was stopped${unconfirmed}`;
    if (signal) return `${name} was stopped (${signal})${unconfirmed}`;
    const last = String(stderr || '').trim().split('\n').filter(Boolean).pop();
    return `${name} ended without a result (exit ${code})${last ? `: ${scrub(last).slice(0, 200)}` : ''}`;
}

module.exports = { spawnAgent, exitReason, signalTree, treeAlive, confirmTree };
