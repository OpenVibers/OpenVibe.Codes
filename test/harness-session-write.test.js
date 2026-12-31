'use strict';

require('./helpers/hermetic-server');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createStore } = require('../harness/sessions');
const { check, done } = require('./helpers/boot');

(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codes-session-write-'));
    const env = { OPENVIBE_CODES_HOME: root };
    try {
        for (const [folder, save, load] of [['sessions', 'save', 'load'], ['runs', 'saveRun', 'loadRun']]) {
            const store = createStore({ env });
            const before = { messages: [{ role: 'user', content: 'previous complete snapshot' }] };
            const after = { messages: [{ role: 'assistant', content: 'replacement snapshot' }] };
            const file = path.join(root, folder, 'fixture.json');

            await check(`${folder}: partial write failure preserves the previous readable snapshot`, async () => {
                store[save]('fixture', before);
                const original = fs.writeFileSync;
                const fault = Object.assign(new Error('simulated full disk'), { code: 'ENOSPC' });
                fs.writeFileSync = (target, text, options) => {
                    original(target, String(text).slice(0, 8), options);
                    throw fault;
                };
                try { assert.throws(() => store[save]('fixture', after), (error) => error === fault); }
                finally { fs.writeFileSync = original; }
                assert.deepStrictEqual(createStore({ env })[load]('fixture'), before);
                assert.deepStrictEqual(fs.readdirSync(path.dirname(file)), ['fixture.json'], 'failed temporary write cleaned up');
            });

            await check(`${folder}: replacement failure preserves the previous snapshot and removes the temporary file`, async () => {
                store[save]('fixture', before);
                const original = fs.renameSync;
                const fault = Object.assign(new Error('simulated replacement failure'), { code: 'EIO' });
                fs.renameSync = () => { throw fault; };
                try { assert.throws(() => store[save]('fixture', after), (error) => error === fault); }
                finally { fs.renameSync = original; }
                assert.deepStrictEqual(createStore({ env })[load]('fixture'), before);
                assert.deepStrictEqual(fs.readdirSync(path.dirname(file)), ['fixture.json']);
            });

            await check(`${folder}: successful replacement is readable and keeps private file mode`, async () => {
                store[save]('fixture', after);
                assert.deepStrictEqual(createStore({ env })[load]('fixture'), after);
                assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
                assert.deepStrictEqual(fs.readdirSync(path.dirname(file)), ['fixture.json']);
            });
        }
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
    done();
})().catch((error) => { console.error(error); process.exit(1); });
