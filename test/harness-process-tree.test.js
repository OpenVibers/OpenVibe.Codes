'use strict';

/** Exercise the original owned helper, even if its PID is reused or its dead entry has not yet been reaped. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnAgent, signalTree, treeAlive } = require('../harness/process');
const { check, done } = require('./helpers/boot');
const { stillRunning } = require('./fixtures/owned-tree-helper.cjs');

const fixture = path.join(__dirname, 'fixtures', 'owned-tree-helper.cjs');
const sh = (value) => "'" + String(value).replaceAll("'", "'\"'\"'") + "'";
const script = (file, pipe, natural) => [
    `${sh(process.execPath)} ${sh(fixture)} ${sh(file)} ignore-term${pipe ? '' : ' >/dev/null 2>&1'} &`,
    `while [ ! -s ${sh(file)} ]; do sleep .01; done`,
    'echo ready',
    natural ? 'exit 0' : 'exec sleep 20',
].join('\n');
function original(file) {
    const row = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.ok(Number.isSafeInteger(row.pid) && row.pid > 1 && row.born, 'helper recorded its own identity');
    return row;
}
function cleanup(file) {
    if (!fs.existsSync(file)) return;
    const row = original(file);
    if (stillRunning(row)) {
        try { process.kill(row.pid, 'SIGKILL'); } catch (err) { if (err.code !== 'ESRCH') throw err; }
    }
}
async function exercise(file, pipe, mode) {
    let end;
    const parser = {
        line(raw, emit) { if (raw === 'ready') emit({ type: 'ready' }); },
        end(payload, emit) { end = payload; emit({ type: 'result' }); },
    };
    const run = spawnAgent({ cmd: 'bash', args: ['-c', script(file, pipe, mode === 'exit')], parser, timeoutMs: mode === 'timeout' ? 2600 : 7500 });
    try {
        const ready = await run.next();
        assert.equal(ready.value?.type, 'ready');
        const helper = original(file);
        if (mode !== 'exit') assert.ok(stillRunning(helper), 'original helper is running before Stop or timeout');
        const started = performance.now();
        if (mode === 'return') {
            await run.return();
        } else {
            if (mode === 'cancel') { run.cancel(); run.cancel(); run.cancel(); }
            const results = [];
            for await (const event of run) if (event.type === 'result') results.push(event);
            assert.equal(results.length, 1, 'the run has one terminal result');
        }
        assert.equal(end.treeStopped, true, 'end confirms there is no executing owned helper');
        assert.equal(end.cancelled, ['cancel', 'return'].includes(mode));
        assert.equal(end.timedOut, mode === 'timeout');
        if (mode === 'exit') assert.equal(end.code, 0);
        assert.ok(!stillRunning(helper), 'the same helper cannot execute after cleanup returns');
        assert.ok(performance.now() - started < 7200, 'finish before the owned helper would exit on its own');
    } finally {
        run.cancel();
        cleanup(file);
    }
}

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tree-stop-'));
    try {
        for (const pipe of [true, false]) {
            for (const mode of ['exit', 'cancel', 'timeout', 'return']) {
                const name = `${mode} with ${pipe ? 'inherited' : 'redirected'} pipes`;
                await check(`owned helper: ${name}`, () => exercise(path.join(dir, `${pipe}-${mode}.json`), pipe, mode));
            }
        }
        await check('tree helpers can probe this PID without signalling it', () => {
            assert.equal(typeof signalTree, 'function');
            assert.equal(treeAlive(process.pid), true);
        });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
