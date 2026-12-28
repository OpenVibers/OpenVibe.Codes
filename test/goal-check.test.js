'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { check, done } = require('./helpers/boot');
const { runCheck, command, ending, bounded, window, MAX_OUTPUT } = require('../harness/goal-check');

/**
 * Whether a helper is gone: no such pid, or a process that no longer holds its output (Linux /proc: a killed process
 * closes its files before its parent reaps it, so this needs no wait).
 */
function gone(pid) {
    try { process.kill(pid, 0); } catch { return true; }
    try { return !fs.existsSync(`/proc/${pid}/fd/1`); } catch { return true; }
}
/** A kill that cannot be delivered, as for a group the runner may not signal; it records whom it was asked to stop. */
function failingKill(asked) {
    return (pid) => { asked.push(pid); throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' }); };
}

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-check-'));
    try {
        await check('a command check runs in the workspace and its exit code is the machine\'s answer', async () => {
            fs.writeFileSync(path.join(dir, 'ok.js'), 'module.exports = 1;\n');
            const good = await runCheck({ kind: 'command', value: 'node --check ok.js' }, { cwd: dir });
            assert.equal(good.ok, true, good.output);
            assert.equal(good.exit_code, 0);
            const bad = await runCheck({ kind: 'command', value: 'node --check missing.js' }, { cwd: dir });
            assert.equal(bad.ok, false);
            assert.notEqual(bad.exit_code, 0);
            assert.match(bad.output, /missing\.js/);
        });

        await check('a passing check that prints more than the window keeps its head, its tail and whole characters', async () => {
            const script = "process.stdout.write('FIRST LINE\\n' + 'é日'.repeat(120000)); console.log('\\nALL PASSED');";
            fs.writeFileSync(path.join(dir, 'chatty.js'), script);
            const r = await runCheck({ kind: 'command', value: 'node chatty.js' }, { cwd: dir });
            assert.equal(r.ok, true, 'a long output is not a failure');
            assert.equal(r.exit_code, 0);
            assert.equal(r.timed_out, false);
            assert.ok(r.output_bytes > MAX_OUTPUT);
            assert.match(r.output, /^FIRST LINE/);
            assert.match(r.output, /ALL PASSED\n$/);
            assert.match(r.output, /bytes of output left out/);
            assert.ok(!r.output.includes('\ufffd'), 'no character is cut in half');
            assert.ok(Buffer.byteLength(r.output, 'utf8') <= MAX_OUTPUT);
        });

        await check('output that fits the window keeps a character straddling the head/tail junction', async () => {
            const w = window(1000);   // head 468 bytes, tail 468 bytes: the character below starts at byte 467
            w.add(Buffer.from('a'.repeat(467) + '日' + 'b'.repeat(100), 'utf8'));
            const text = w.text();
            assert.ok(text.includes('日'), 'the character survived');
            assert.ok(!text.includes('\ufffd'));
            assert.equal(text, 'a'.repeat(467) + '日' + 'b'.repeat(100));
            // fed in odd pieces, so the cut lands inside the character
            const v = window(1000);
            const raw = Buffer.from('a'.repeat(467) + '日' + 'b'.repeat(100), 'utf8');
            for (let i = 0; i < raw.length; i += 7) v.add(raw.subarray(i, i + 7));
            assert.equal(v.text(), text);
        });

        await check('the saved record says how a check really ended', async () => {
            const stopped = await runCheck({ kind: 'command', value: 'sleep 30 & echo done' }, { cwd: dir });
            assert.deepEqual(ending(stopped), { timed_out: false, stopped_leftovers: true, cleanup_failed: false, output_bytes: stopped.output_bytes });
            const slow = await runCheck({ kind: 'command', value: 'sleep 30' }, { cwd: dir, timeoutMs: 200 });
            assert.equal(ending(slow).timed_out, true);
            assert.deepEqual(ending({ ok: true }), { timed_out: false, stopped_leftovers: false, cleanup_failed: false, output_bytes: null });
            assert.equal(ending({ cleanup_failed: true }).cleanup_failed, true);
            const src = fs.readFileSync(path.join(__dirname, '..', 'harness', 'job.js'), 'utf8');
            assert.equal((src.match(/\.\.\.ending\(checked\)/g) || []).length, 2, 'job.js puts it in both the evidence and the saved check');
        });

        await check('bounded() cuts a string at both ends on whole characters', async () => {
            for (const size of [100, 101, 102, 103]) {
                const out = bounded(`head${'日'.repeat(200)}tail`, size);
                assert.ok(!out.includes('\ufffd'), `size ${size}`);
                assert.match(out, /^head/);
                assert.match(out, /tail$/);
                assert.ok(Buffer.byteLength(out, 'utf8') <= size);
            }
            assert.equal(bounded('short', 100), 'short');
        });

        await check('a helper left running does not hold the check open, and is stopped and reported', async () => {
            const started = Date.now();
            const r = await runCheck({ kind: 'command', value: 'sleep 30 & echo $! > helper.pid; echo done' }, { cwd: dir });
            assert.ok(Date.now() - started < 10_000, 'settled long before the helper or the time limit');
            assert.equal(r.ok, true);
            assert.equal(r.exit_code, 0);
            assert.equal(r.stopped_leftovers, true);
            assert.equal(r.output.trim(), 'done');
            const pid = Number(fs.readFileSync(path.join(dir, 'helper.pid'), 'utf8'));
            assert.ok(gone(pid), 'the helper is gone: the check settled only once the stop closed its output');
        });

        await check('a helper that sent its output elsewhere is stopped and reported too, not left running after a pass', async () => {
            if (process.platform === 'win32') return;
            const r = await runCheck({ kind: 'command', value: 'sleep 30 >/dev/null 2>&1 & echo $! > quiet.pid; echo done' }, { cwd: dir });
            const pid = Number(fs.readFileSync(path.join(dir, 'quiet.pid'), 'utf8'));
            try {
                assert.equal(r.ok, true, r.output);
                assert.equal(r.exit_code, 0);
                assert.equal(r.stopped_leftovers, true, 'the record says a helper was stopped');
                assert.equal(r.cleanup_failed, undefined);
                assert.equal(r.output.trim(), 'done');
                assert.ok(gone(pid), 'the helper is gone once the check settled');
            } finally {
                try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
            }
            // a stop of such a helper that fails is a failed cleanup, not a pass
            const asked = [];
            try {
                const held = await command('sleep 30 >/dev/null 2>&1 & echo done', { cwd: dir, settleMs: 300, kill: failingKill(asked) });
                assert.equal(asked.length, 1, 'the leftover was asked to stop');
                assert.equal(held.exit_code, 0);
                assert.equal(held.ok, false);
                assert.equal(held.cleanup_failed, true);
                assert.equal(held.stopped_leftovers, undefined);
            } finally {
                for (const g of asked) { try { process.kill(g, 'SIGKILL'); } catch { /* gone */ } }
            }
            // a check that leaves nothing behind says nothing was stopped
            const clean = await runCheck({ kind: 'command', value: 'sleep 0.1 & wait; echo done' }, { cwd: dir });
            assert.equal(clean.ok, true);
            assert.equal(clean.stopped_leftovers, undefined);
        });

        await check('a check that exits inside its time limit is its exit code, even while a helper holds the output past the limit', async () => {
            // bash exits at once; the helper keeps the pipe open past the 2 s limit but inside the 4 s drain
            const r = await command('sleep 30 & echo done', { cwd: dir, timeoutMs: 2000, drainMs: 4000 });
            assert.equal(r.timed_out, false, 'the command itself ended inside the limit');
            assert.equal(r.exit_code, 0);
            assert.equal(r.ok, true);
            assert.equal(r.stopped_leftovers, true);
        });

        await check('the marker counts every byte left out, a character cut at the end of the head included', async () => {
            const raw = Buffer.concat([Buffer.alloc(67, 'a'), Buffer.from('日'), Buffer.alloc(500, 'b')]);   // 日 straddles the 68-byte head
            const w = window(200);
            w.add(raw);
            const text = w.text();
            const m = /\n… (\d+) bytes of output left out …\n/.exec(text);
            assert.ok(m, text);
            const kept = Buffer.byteLength(text.replace(m[0], ''), 'utf8');
            assert.equal(Number(m[1]) + kept, raw.length);
            assert.ok(!text.includes('\ufffd'));
        });

        await check('a check past its time limit is a timeout, not an exit code, and keeps what it printed', async () => {
            const r = await runCheck({ kind: 'command', value: 'echo started; sleep 30' }, { cwd: dir, timeoutMs: 2000 });
            assert.equal(r.ok, false);
            assert.equal(r.timed_out, true);
            assert.equal(r.exit_code, null);
            assert.equal(r.output.trim(), 'started');
        });

        await check('a cleanup that failed after exit 0 is not a pass, and the record says so', async () => {
            const asked = [];
            try {
                const r = await command('sleep 30 & echo $! > held.pid; echo done', { cwd: dir, drainMs: 100, settleMs: 300, kill: failingKill(asked) });
                assert.equal(asked.length, 1, 'the leftovers were asked to stop');
                assert.equal(r.exit_code, 0, 'the command itself exited 0');
                assert.equal(r.ok, false, 'a helper still running is not a plain pass');
                assert.equal(r.cleanup_failed, true);
                assert.equal(r.stopped_leftovers, undefined, 'nothing was stopped');
                assert.equal(r.output.trim(), 'done');
                assert.equal(ending(r).cleanup_failed, true);
            } finally {
                for (const pid of asked) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
            }
        });

        await check('a kill that fails at the time limit cannot hold the check open: it settles on its own deadline', async () => {
            const asked = [];
            try {
                const started = Date.now();
                const r = await command('echo started; sleep 30', { cwd: dir, timeoutMs: 2000, settleMs: 300, kill: failingKill(asked) });
                assert.ok(Date.now() - started < 10_000, 'settled long before the leader ends');
                assert.equal(asked.length, 1);
                assert.equal(r.timed_out, true);
                assert.equal(r.exit_code, null);
                assert.equal(r.ok, false);
                assert.equal(r.cleanup_failed, true);
                assert.equal(r.output.trim(), 'started');
            } finally {
                for (const pid of asked) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
            }
        });

        await check('a helper that left the process group and still holds the output fails the cleanup', async () => {
            if (process.platform !== 'linux') return;
            let pid = null;
            try {
                // the helper names itself through a FIFO only once it has its own session, so the command ends after that
                const script = "rm -f ready; mkfifo ready; setsid sh -c 'echo $$ > ready; exec sleep 30' & read pid < ready; echo $pid > escaped.pid; echo done";
                const r = await command(script, { cwd: dir, drainMs: 100, settleMs: 300 });
                pid = Number(fs.readFileSync(path.join(dir, 'escaped.pid'), 'utf8'));
                assert.equal(r.exit_code, 0);
                assert.equal(r.ok, false, 'the group kill missed it, so this is not a pass');
                assert.equal(r.cleanup_failed, true);
                assert.equal(r.stopped_leftovers, undefined);
            } finally {
                if (pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
            }
        });

        await check('output that fits the window is kept whole, to the last byte', async () => {
            for (const size of [MAX_OUTPUT - 64, MAX_OUTPUT - 1, MAX_OUTPUT]) {
                const w = window();
                const raw = Buffer.alloc(size, 'a');
                for (let i = 0; i < raw.length; i += 65536) w.add(raw.subarray(i, i + 65536));
                const text = w.text();
                assert.equal(Buffer.byteLength(text), size, `${size} bytes`);
                assert.ok(!text.includes('left out'));
            }
            const over = window();
            over.add(Buffer.alloc(MAX_OUTPUT + 1, 'a'));
            assert.match(over.text(), /bytes of output left out/);
            assert.ok(Buffer.byteLength(over.text()) <= MAX_OUTPUT);
        });

        await check('output that is not UTF-8 never decodes past the window, and the marker still counts every byte', async () => {
            for (const raw of [
                Buffer.alloc(MAX_OUTPUT, 0xff),
                Buffer.alloc(MAX_OUTPUT * 3, 0xfe),
                Buffer.concat([Buffer.from('FIRST\n'), Buffer.alloc(100_000, 0xc3), Buffer.from('日'.repeat(60_000)), Buffer.alloc(100_000, 0x80), Buffer.from('\nLAST')]),
            ]) {
                const w = window();
                for (let i = 0; i < raw.length; i += 4093) w.add(raw.subarray(i, i + 4093));
                const text = w.text();
                assert.ok(Buffer.byteLength(text) <= MAX_OUTPUT, `${raw.length} bytes gave ${Buffer.byteLength(text)}`);
                const m = /\n… (\d+) bytes of output left out …\n/.exec(text);
                assert.ok(m, 'a cut says so');
                const [front, back] = text.split(m[0]);
                const rawOf = (t) => [...t].reduce((n, ch) => n + (ch === '\ufffd' ? 1 : Buffer.byteLength(ch)), 0);
                assert.equal(Number(m[1]) + rawOf(front) + rawOf(back), raw.length);
            }
            const mixed = window();
            mixed.add(Buffer.concat([Buffer.from('FIRST\n'), Buffer.alloc(300_000, 0xff), Buffer.from('\nLAST')]));
            assert.match(mixed.text(), /^FIRST\n/);
            assert.match(mixed.text(), /\nLAST$/);
            const small = window();
            small.add(Buffer.alloc(1000, 0xff));
            assert.equal(small.text(), '\ufffd'.repeat(1000), 'fits as text: kept whole');
        });

        await check('a URL check passes only on a 2xx', async () => {
            const pass = await runCheck({ kind: 'url', value: 'https://example.test/ok' }, {
                fetchImpl: async () => ({ ok: true, status: 200, statusText: 'OK', text: async () => '{}' }),
            });
            assert.equal(pass.ok, true);
            assert.equal(pass.status, 200);
            const fail = await runCheck({ kind: 'url', value: 'https://example.test/no' }, {
                fetchImpl: async () => ({ ok: false, status: 503, statusText: 'No', text: async () => 'down' }),
            });
            assert.equal(fail.ok, false);
            assert.equal(fail.status, 503);
        });

        await check('a rubric has no machine verdict and an unknown kind fails closed', async () => {
            const rubric = await runCheck({ kind: 'rubric', value: 'the copy is honest' }, { cwd: dir });
            assert.equal(rubric.ok, null);
            const unknown = await runCheck({ kind: 'vibes', value: 'x' }, { cwd: dir });
            assert.equal(unknown.ok, false);
        });
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
    done();
})();
