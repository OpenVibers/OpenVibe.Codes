'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { check, done } = require('./helpers/boot');
const { runCheck, command, ending, bounded, window, MAX_OUTPUT } = require('../harness/goal-check');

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
            assert.deepEqual(ending(stopped), { timed_out: false, stopped_leftovers: true, output_bytes: stopped.output_bytes });
            const slow = await runCheck({ kind: 'command', value: 'sleep 30' }, { cwd: dir, timeoutMs: 200 });
            assert.equal(ending(slow).timed_out, true);
            assert.deepEqual(ending({ ok: true }), { timed_out: false, stopped_leftovers: false, output_bytes: null });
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
            await new Promise((res) => setTimeout(res, 100));
            assert.throws(() => process.kill(pid, 0), 'the helper is gone');
        });

        await check('a check that exits inside its time limit is its exit code, even while a helper holds the output past the limit', async () => {
            // bash exits at once; the helper keeps the pipe open past the 300 ms limit but inside the 1 s drain
            const r = await command('sleep 30 & echo done', { cwd: dir, timeoutMs: 300, drainMs: 1000 });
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
            const r = await runCheck({ kind: 'command', value: 'echo started; sleep 30' }, { cwd: dir, timeoutMs: 300 });
            assert.equal(r.ok, false);
            assert.equal(r.timed_out, true);
            assert.equal(r.exit_code, null);
            assert.equal(r.output.trim(), 'started');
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
