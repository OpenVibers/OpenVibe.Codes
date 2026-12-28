'use strict';
/**
 * A wipe kills only its own sandbox. After the sandbox's processes are gone the wipe still looks for stragglers in
 * its pid namespace (sandbox/session.js), by the namespace's number in /proc/<pid>/ns/pid. The kernel hands a freed
 * number to the next namespace made, so without a hold on it the wipe could find, and SIGKILL, a sandbox another
 * worker (or another test) started at that moment: that sandbox then dies at start with 137 (main went red on
 * sandbox-limits.test.js that way, 12-14, 12-19 and 12-23).
 *
 * Here sandbox A is wiped and, before its wipe looks for stragglers, a namespace like a sandbox's is made: on an
 * otherwise quiet host it takes A's numbers. It must still be running once A's wipe is done. Up to eight tries, until
 * one would take A's pid namespace number; where none ever does (the fix holds the number) the check still holds.
 *
 * It needs bubblewrap and unprivileged user namespaces; without them it prints `sandbox wipe pidns: skipped (<why>)`.
 */
const assert = require('assert');
const fs = require('fs');
const { spawn } = require('child_process');
const { startWorld, shortRuntimeDir, alive } = require('./helpers/sandbox-world');

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const nsOf = (pid) => { try { return fs.readlinkSync(`/proc/${pid}/ns/pid`); } catch { return null; } };
const inNs = (ns) => fs.readdirSync('/proc').some((p) => /^\d+$/.test(p) && nsOf(p) === ns);
const childOf = (pid) => { try { return Number(fs.readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim().split(/\s+/)[0]) || null; } catch { return null; } };

(async () => {
    const { probeSupport, createSandbox } = require('../sandbox/session');
    const support = await probeSupport();
    if (!support.ok) { console.log(`sandbox wipe pidns: skipped (${support.reason})`); process.exit(0); }
    console.log('sandbox wipe pidns');
    const bwrap = process.env.CODES_SANDBOX_BWRAP || 'bwrap';
    const world = await startWorld();
    const runtimeDir = shortRuntimeDir();
    const others = [];
    // The same namespaces as a sandbox (sandbox/bwrap.js), so the kernel gives them out in the same order.
    const another = () => {
        const c = spawn(bwrap, ['--unshare-user', '--unshare-ipc', '--unshare-pid', '--unshare-net', '--unshare-uts', '--unshare-cgroup',
            '--die-with-parent', '--new-session', '--ro-bind', '/', '/', '--proc', '/proc', '--dev', '/dev', 'sleep', '60'], { stdio: 'ignore', env: { PATH: '/usr/bin:/bin' } });
        others.push(c);
        const until = Date.now() + 5000;
        while (Date.now() < until) {
            const init = childOf(c.pid);
            const ns = init && nsOf(init);
            if (ns && ns !== nsOf(c.pid)) return ns;
            sleepSync(5);
        }
        return null;
    };
    let failed = false;
    try {
        let reused = false;
        for (let attempt = 0; attempt < 8 && !reused; attempt++) {
            const a = await createSandbox({
                runtimeDir, egress: world.egress, allowUnlimited: true, limiter: null,
                limits: { memoryMb: 256, diskMb: 16, pids: 64, cpuPercent: 100 }, timeBoxMs: 60_000,
            });
            const nsA = a._pidns;
            assert.ok(nsA, 'the sandbox has a pid namespace of its own');

            // Everything from here to the next await runs before A's wipe can look for stragglers.
            const wiping = a.wipe('wipe_now');
            const gone = Date.now() + 5000;
            while (inNs(nsA) && Date.now() < gone) sleepSync(10);
            assert.ok(!inNs(nsA), 'the sandbox\'s processes are gone');
            if (another() === nsA) reused = true;

            const out = await wiping;
            assert.strictEqual(out.reason, 'wipe_now');
            await new Promise((r) => setTimeout(r, 200));
            const killed = others.filter((c) => c.exitCode !== null || c.signalCode !== null || !alive(c.pid));
            assert.strictEqual(killed.length, 0, `the wipe killed ${killed.length} process(es) of other namespaces (exit ${killed.map((c) => c.exitCode).join(',')})`);
            for (const c of others.splice(0)) { try { c.kill('SIGKILL'); } catch { /* gone */ } }
            // The kernel frees a network namespace's numbers a little later: let that settle before the next try.
            if (!reused) await new Promise((r) => setTimeout(r, 400));
        }
        console.log(`     (a new namespace ${reused ? 'took' : 'never took'} a wiped sandbox's number)`);
        console.log('  ✓ a wipe never kills a namespace made after it with its old number');
    } catch (e) {
        failed = true;
        console.log('  ✗ a wipe never kills a namespace made after it with its old number\n     ', (e.stack || String(e)).split('\n').slice(0, 8).join('\n      '));
    }
    for (const c of others) { try { c.kill('SIGKILL'); } catch { /* gone */ } }
    await world.close();
    fs.rmSync(runtimeDir, { recursive: true, force: true });
    console.log(failed ? '\n1 failed' : '\nall passed');
    process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
