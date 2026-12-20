'use strict';
/**
 * Stopping a run stops its whole process tree, and says so only when it is true: an agent CLI that spawned
 * helpers (a shell, a tool, a sub-agent) must not leave them running after cancel(), and the run's end must
 * carry treeStopped so callers never report "stopped" for a tree that is still alive.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnAgent, signalTree, treeAlive } = require('../harness/process');
const { check, done } = require('./helpers/boot');

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const untilDead = async (pid, ms = 5000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (!alive(pid)) return true; await new Promise((r) => setTimeout(r, 25)); }
    return !alive(pid);
};

/** A bash "agent" that backgrounds a grandchild, records its pid, then sleeps (or exits, when exitNow). */
function treeScript(file, exitNow) {
    return [
        'sleep 300 >/dev/null 2>&1 &',
        `echo $! > ${JSON.stringify(file)}`,
        exitNow ? 'exit 0' : 'exec sleep 300',
    ].join('\n');
}

async function runScript(script, cancelAfterMs) {
    let endPayload = null;
    const parser = {
        line() { /* not used */ },
        end(payload, emit) { endPayload = payload; emit({ type: 'result' }); },
    };
    const run = spawnAgent({ cmd: 'bash', args: ['-c', script], parser, timeoutMs: 60_000 });
    const collect = (async () => { for await (const _ of run) { /* drain */ } })();
    if (cancelAfterMs != null) setTimeout(() => run.cancel(), cancelAfterMs);
    await collect;
    return endPayload;
}

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tree-stop-'));
    const pidFile = path.join(dir, 'grandchild.pid');
    let grandchild = null;
    const cleanup = () => { if (grandchild && alive(grandchild)) { try { process.kill(grandchild, 'SIGKILL'); } catch { /* gone */ } } };

    await check('cancel() stops the whole tree, confirms it, and the end payload says treeStopped', async () => {
        const doneP = runScript(treeScript(pidFile, false), 800);
        // wait for the grandchild to exist, then let cancel land
        while (!fs.existsSync(pidFile) && alive(process.pid)) await new Promise((r) => setTimeout(r, 25));
        grandchild = Number(fs.readFileSync(pidFile, 'utf8'));
        assert.ok(Number.isInteger(grandchild) && alive(grandchild), 'grandchild running before cancel');
        const payload = await doneP;
        assert.strictEqual(payload.treeStopped, true, 'end payload confirms the tree stopped');
        assert.strictEqual(await untilDead(grandchild), true, 'grandchild actually dead after cancel');
    });

    await check('a run that exits on its own still takes its leftover helpers with it', async () => {
        fs.rmSync(pidFile);
        const payload = await runScript(treeScript(pidFile, true), null);
        grandchild = Number(fs.readFileSync(pidFile, 'utf8'));
        assert.strictEqual(payload.treeStopped, true, 'end payload confirms no survivors');
        assert.strictEqual(await untilDead(grandchild), true, 'leftover grandchild dead after natural exit');
    });

    await check('the tree helpers probe a process group without touching this process group', () => {
        assert.strictEqual(typeof signalTree, 'function');
        assert.strictEqual(typeof treeAlive, 'function');
        assert.strictEqual(treeAlive(process.pid), true, 'own pid probes alive');
    });

    await check('cancel kills a TERM-ignoring helper holding the inherited pipe at leader exit, not at its natural end', async () => {
        fs.rmSync(pidFile);
        const script = [
            `(trap '' TERM; sleep 3) &`,
            `echo $! > ${JSON.stringify(pidFile)}`,
            'exec sleep 300',
        ].join('\n');
        const started = Date.now();
        const doneP = runScript(script, 400);
        while (!fs.existsSync(pidFile) && alive(process.pid)) await new Promise((r) => setTimeout(r, 25));
        grandchild = Number(fs.readFileSync(pidFile, 'utf8'));
        assert.ok(Number.isInteger(grandchild) && alive(grandchild), 'helper running before cancel');
        const payload = await doneP;
        const elapsed = Date.now() - started;
        assert.strictEqual(payload.treeStopped, true, 'end payload confirms the tree stopped');
        assert.ok(elapsed < 2200, `run ended at leader exit, not the helper's natural end (${elapsed}ms)`);
        assert.strictEqual(await untilDead(grandchild), true, 'helper actually dead');
    });

    await check('a natural exit does not wait for a pipe-holding helper to finish on its own', async () => {
        fs.rmSync(pidFile);
        const script = [
            'sleep 3 &',
            `echo $! > ${JSON.stringify(pidFile)}`,
            'exit 0',
        ].join('\n');
        const started = Date.now();
        const payload = await runScript(script, null);
        const elapsed = Date.now() - started;
        grandchild = Number(fs.readFileSync(pidFile, 'utf8'));
        assert.strictEqual(payload.code, 0);
        assert.strictEqual(payload.treeStopped, true, 'end payload confirms no survivors');
        assert.ok(elapsed < 2000, `run completed at leader exit (${elapsed}ms)`);
        assert.strictEqual(await untilDead(grandchild), true, 'helper taken with the run');
    });

    await check('abandoning the iterator cancels the tree instead of leaving it running', async () => {
        fs.rmSync(pidFile);
        const parser = {
            line(raw, emit) { emit({ type: 'line', raw }); },
            end(_payload, emit) { emit({ type: 'result' }); },
        };
        const script = [
            'sleep 300 >/dev/null 2>&1 &',
            `echo $! > ${JSON.stringify(pidFile)}`,
            'echo ready',
            'exec sleep 300',
        ].join('\n');
        const run = spawnAgent({ cmd: 'bash', args: ['-c', script], parser, timeoutMs: 60_000 });
        try {
            const first = await run.next();
            assert.ok(first.value, 'first event arrived before abandonment');
            grandchild = Number(fs.readFileSync(pidFile, 'utf8'));
            assert.ok(Number.isInteger(grandchild) && alive(grandchild), 'grandchild running before abandonment');
            await run.return();
            assert.strictEqual(await untilDead(grandchild, 4000), true, 'grandchild dead after the iterator was abandoned');
        } finally {
            try { run.cancel(); } catch { /* already gone */ }
        }
    });

    await check('repeated cancel() still ends the run once, with the tree confirmed dead', async () => {
        fs.rmSync(pidFile);
        const script = [
            'sleep 300 >/dev/null 2>&1 &',
            `echo $! > ${JSON.stringify(pidFile)}`,
            `trap '' TERM`,
            'exec sleep 300',
        ].join('\n');
        let endPayload = null;
        const parser = { line() { /* drained */ }, end(payload, emit) { endPayload = payload; emit({ type: 'result' }); } };
        const run = spawnAgent({ cmd: 'bash', args: ['-c', script], parser, timeoutMs: 60_000 });
        const collecting = (async () => { for await (const _ of run) { /* drain */ } })();
        while (!fs.existsSync(pidFile) && alive(process.pid)) await new Promise((r) => setTimeout(r, 25));
        grandchild = Number(fs.readFileSync(pidFile, 'utf8'));
        const started = Date.now();
        run.cancel(); run.cancel(); run.cancel();
        await collecting;
        assert.ok(Date.now() - started < 9000, 'the single SIGKILL escalation ended it');
        assert.strictEqual(endPayload.treeStopped, true, 'end payload confirms the tree stopped');
        assert.strictEqual(await untilDead(grandchild), true, 'grandchild actually dead');
    });

    cleanup();
    done();
})().catch((err) => { console.error(err); process.exit(1); });
