'use strict';

/** Shared lifecycle for an agent CLI and API tools that launch a subprocess. */
const { spawn } = require('child_process');
const fs = require('fs');
const readline = require('readline');
const ev = require('./events');
const { startOn } = require('./provision');

const HAS_GROUPS = process.platform !== 'win32';
const STOP_GRACE_MS = 5000;
const CONFIRM_MS = 2000;
const DRAIN_MS = 1000;
const CLEANUP_TIMEOUT_MS = STOP_GRACE_MS + CONFIRM_MS + DRAIN_MS + 2000;
const UNCONFIRMED = 'process tree cleanup could not be confirmed';

function groupSignal(pid, sig) {
    if (!HAS_GROUPS || !pid) return false;
    try { process.kill(-pid, sig); return true; } catch (err) { return sig === 0 && err.code !== 'ESRCH'; }
}

function signalTree(pid, sig) {
    if (!pid) return false;
    if (groupSignal(pid, sig)) return true;
    try { process.kill(pid, sig); return true; } catch { return false; }
}

function treeAlive(pid) {
    if (!pid) return false;
    if (groupSignal(pid, 0)) return true;
    try { process.kill(pid, 0); return true; } catch (err) { return err.code !== 'ESRCH'; }
}

// kill(-pgid, 0) still sees defunct entries on Linux until their new parent reaps them.
// Only count a group as stopped if it is gone, or we can see that every remaining member is dead.
function groupRunning(pid) {
    if (!groupSignal(pid, 0)) return false;
    if (process.platform !== 'linux') return true;
    try {
        let defunct = false;
        for (const entry of fs.readdirSync('/proc')) {
            if (!/^\d+$/.test(entry)) continue;
            let stat;
            try { stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8'); }
            catch (err) {
                if (err.code === 'ENOENT' || err.code === 'ESRCH') continue;
                return true;   // a process may not be visible enough to prove it is gone
            }
            const [state, , group] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
            if (Number(group) !== pid) continue;
            if (!/^[ZXx]$/.test(state)) return true;
            defunct = true;
        }
        return !defunct && groupSignal(pid, 0);
    } catch { return groupSignal(pid, 0); }
}

async function confirmTree(pid, timeoutMs = CONFIRM_MS, alive = treeAlive) {
    const end = performance.now() + timeoutMs;
    while (alive(pid)) {
        if (performance.now() >= end) return false;
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return true;
}

function within(promise, ms = CLEANUP_TIMEOUT_MS) {
    let timer;
    const elapsed = new Promise((_, reject) => { timer = setTimeout(() => reject(cleanupError()), ms); });
    return Promise.race([promise, elapsed]).finally(() => clearTimeout(timer));
}

function cleanupError() { return Object.assign(new Error(UNCONFIRMED), { code: 'harness.cleanup_unconfirmed' }); }

/**
 * The leader exiting and the stdio closing are independent. Start tree cleanup on exit; allow ordinary output
 * to drain, then detach our pipe readers at a bounded deadline. A failed stop must also settle without an exit.
 * POSIX confirmation checks that no owned process group member can execute, not arbitrary processes outside it.
 */
function startProcess({ cmd, args = [], cwd, env, stdin = null, signal, timeoutMs = 45 * 60_000, graceMs = STOP_GRACE_MS, attach }) {
    let settle;
    const done = new Promise((resolve) => { settle = resolve; });
    let child, timer, escalation, forceDeadline;
    let closed = false, finished = false, cancelled = false, timedOut = false, elected = false;
    let exitInfo = null;
    let on = null;
    let closePipes;
    const pipes = new Promise((resolve) => { closePipes = resolve; });

    const finish = (treeStopped, spawnError) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        clearTimeout(escalation);
        clearTimeout(forceDeadline);
        signal?.removeEventListener('abort', abort);
        // The version this job started on is let go once its tree is gone; while that is unconfirmed it stays held.
        if (on && treeStopped !== false) on.release();
        if (child && !closed) {
            child.stdin?.destroy();
            child.stdout?.destroy();
            child.stderr?.destroy();
            child.unref();
            closePipes();
        }
        settle({ code: exitInfo?.code ?? null, signal: exitInfo?.signal ?? null, cancelled, timedOut, treeStopped, ...(spawnError ? { spawnError } : {}) });
    };
    const send = (sig) => {
        if (!child?.pid) return;
        // A reaped leader's numeric PID is no longer ours; only signal its process group after exit.
        if (!groupSignal(child.pid, sig) && !exitInfo) { try { child.kill(sig); } catch { /* confirmed below */ } }
    };
    const stop = (timeout = false) => {
        if (finished) return done;
        if (elected) return done;
        elected = true;
        timedOut = timeout;
        cancelled = !timeout;
        if (exitInfo) return done;
        send(graceMs ? 'SIGTERM' : 'SIGKILL');
        if (graceMs) escalation = setTimeout(() => send('SIGKILL'), graceMs);
        forceDeadline = setTimeout(() => finish(false), graceMs + CONFIRM_MS);
        return done;
    };
    const abort = () => stop();
    if (signal?.aborted) {
        cancelled = true;
        finish(true);
        return { child: null, cancel: abort, done };
    }
    try {
        const childEnv = { ...process.env, ...env };
        on = startOn(cmd, childEnv);
        child = spawn(on.cmd, args, { cwd, env: childEnv, detached: HAS_GROUPS, stdio: [stdin == null ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    } catch (err) {
        on?.release();
        finish(true, err.message);
        return { child: null, cancel: abort, done };
    }

    child.once('error', (err) => { if (!child.pid) finish(true, err.message); });
    child.once('exit', (code, sig) => {
        exitInfo = { code, signal: sig };
        clearTimeout(timer);
        clearTimeout(escalation);
        clearTimeout(forceDeadline);
        send('SIGKILL');
        // Without POSIX groups we can confirm only the leader. Don't claim a cancelled/failed Windows tree is gone;
        // a normal Windows result may still be used, with a warning that descendant cleanup was not verified.
        const group = HAS_GROUPS ? confirmTree(child.pid, CONFIRM_MS, groupRunning) : Promise.resolve(null);
        const drained = within(pipes, DRAIN_MS).then(() => true, () => false);
        Promise.all([group, drained]).then(([gone, didDrain]) => finish(didDrain ? (gone === null && (elected || sig || code !== 0) ? false : gone) : false));
    });
    child.once('close', () => { closed = true; closePipes(); });
    child.stdin?.on('error', () => { /* closed early; the child lifecycle still determines the result */ });
    attach?.(child);
    if (stdin != null) child.stdin.end(stdin);
    if (timeoutMs > 0) timer = setTimeout(() => stop(true), timeoutMs);
    if (signal) { signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort(); }
    return { child, cancel: abort, done };
}

/**
 * Close requests must cancel immediately, even while next() is waiting, and wait for bounded cleanup. Preserve a
 * caller's throw unless cleanup itself failed, in which case report that failure and keep the original as its cause.
 */
function onIteratorClose(iterator, stop, verify = () => {}) {
    const rawReturn = iterator.return.bind(iterator);
    const rawThrow = iterator.throw.bind(iterator);
    const close = async (action, value) => {
        let cleanup;
        try { cleanup = Promise.resolve(stop()); } catch (error) { cleanup = Promise.reject(error); }
        const outcome = cleanup.catch(() => {}).then(() => within(action(value)));
        const [cleaned, returned] = await Promise.allSettled([cleanup, outcome]);
        if (cleaned.status === 'rejected') { if (action === rawThrow) cleaned.reason.cause = value; throw cleaned.reason; }
        try { verify(); } catch (error) { if (action === rawThrow) error.cause = value; throw error; }
        if (returned.status === 'rejected') throw returned.reason;
        return returned.value;
    };
    iterator.return = (value) => close(rawReturn, value);
    iterator.throw = (error) => close(rawThrow, error);
    return iterator;
}

function spawnAgent({ parser, name = 'The agent', ...opts }) {
    const queue = [];
    let wake, result, running, completion;
    let stopped = false, finished = false, stderr = '';
    const notify = () => { if (wake) { const next = wake; wake = null; next(); } };
    // Some CLIs print a result before exiting; don't deliver it until the process outcome is known.
    const emit = (e) => { if (!e) return; if (e.type === 'result') result ??= e; else { queue.push(e); notify(); } };
    function start() {
        if (completion) return completion;
        if (!stopped && !opts.signal?.aborted) {
            running = startProcess({ ...opts, attach(child) {
                readline.createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (raw) => {
                    try { parser.line(raw, emit); } catch (err) { emit(ev.warning(`unreadable line: ${err.message}`)); }
                });
                child.stderr.setEncoding('utf8').on('data', (str) => { stderr = (stderr + str).slice(-4096); });
            } });
        }
        completion = (running?.done ?? Promise.resolve({ cancelled: true, timedOut: false, treeStopped: true, code: null, signal: null })).then((end) => {
            const info = { ...end, stderr };
            // The decoded outcome cannot turn an interrupted or unconfirmed run into a success.
            try { parser.end(info, emit); } catch (err) { emit(ev.error(err.message)); }
            result ??= ev.result({ ok: false, text: exitReason(info, name) });
            const lifecycleError = info.cancelled || info.timedOut || info.treeStopped === false || (info.code !== 0 && result.is_error !== true);
            if (lifecycleError && Object.hasOwn(result, 'is_error')) {
                result = { ...result, subtype: 'error', is_error: true, result: exitReason(info, name) };
            }
            if (info.treeStopped === null) emit(ev.warning('The agent exited; this platform cannot verify cleanup of descendant processes.'));
            queue.push({ ...result, tree_stopped: info.treeStopped });
            finished = true;
            notify();
            return info;
        });
        return completion;
    }
    const iterator = (async function* events() {
        start();
        while (true) {
            if (queue.length) { yield queue.shift(); continue; }
            if (finished) return;
            await new Promise((resolve) => { wake = resolve; });
        }
    }());
    iterator.cancel = () => { stopped = true; running?.cancel(); };
    Object.defineProperty(iterator, 'pid', { get: () => running?.child?.pid ?? null });
    return onIteratorClose(iterator, async () => {
        if (!finished) iterator.cancel();
        const info = await start();
        if (info.treeStopped === false) throw cleanupError();
    });
}

function exitReason({ code, signal, timedOut, cancelled, stderr, spawnError, treeStopped }, name) {
    if (spawnError) return `${name} could not start: ${spawnError}`;
    const unconfirmed = treeStopped === false ? `; ${UNCONFIRMED}` : '';
    if (timedOut) return `${name} ran past its time limit${unconfirmed || ' and was stopped'}`;
    if (cancelled || signal) return `${name}${unconfirmed ? ' was asked to stop' : ' was stopped'}${signal ? ` (${signal})` : ''}${unconfirmed}`;
    if (unconfirmed) return `${name} ended (exit ${code})${unconfirmed}`;
    const last = String(stderr || '').trim().split('\n').filter(Boolean).pop();
    return `${name} ended without a result (exit ${code})${last ? `: ${ev.scrub(last).slice(0, 200)}` : ''}`;
}

module.exports = { spawnAgent, startProcess, exitReason, signalTree, treeAlive, groupRunning, confirmTree, onIteratorClose, within, cleanupError, CLEANUP_TIMEOUT_MS };
