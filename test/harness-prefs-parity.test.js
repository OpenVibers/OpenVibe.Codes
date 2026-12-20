'use strict';
/**
 * Per-harness behaviour parity across entry points (A7): a job carries the person's
 * harness preferences identically however it enters — the run-tasks path replaces args
 * with applyPrefs' result, the conductor path applies in place. Both must end with the
 * same args for the same inputs, including the deletions applyPrefs makes (code_mode
 * off removes a code_mode the caller preset; the old Object.assign pattern kept it).
 *
 *   node test/harness-prefs-parity.test.js
 */
const assert = require('assert');
const { applyPrefs, applyPrefsInPlace } = require('../server/domain/harness-prefs');

const viaRunTasks = (args, settings, opts) => applyPrefs({ ...args }, settings, opts);
const viaConductor = (args, settings, opts) => applyPrefsInPlace({ ...args }, settings, opts);

const SETTINGS = {
    code_mode: true,
    harness_prefs: {
        claude: { code_mode: 'beside', model: 'prefs-model', effort: 'high', instructions: 'Be terse.' },
        codex: { code_mode: 'off', model: 'prefs-model' },
    },
};
const CASES = [
    ['task names nothing: prefs fill model/effort/mode/instructions',
        { agent: 'claude', prompt: 'Do it.' }, SETTINGS],
    ['task model/effort win over prefs',
        { agent: 'claude', prompt: 'Do it.', model: 'task-model', effort: 'low' }, SETTINGS],
    ['prefs off removes a preset code_mode (both paths)',
        { agent: 'codex', prompt: 'Do it.', code_mode: 'strict' }, SETTINGS],
    ['person switch off, no per-agent prefs: no code_mode',
        { agent: 'aider', prompt: 'Do it.', code_mode: true }, { code_mode: false, harness_prefs: {} }],
    ['instructions already in the prompt are not doubled',
        { agent: 'claude', prompt: 'Do it.\n\n---\nStanding instructions for claude (set by the person on openvibe.codes):\nBe terse.' }, SETTINGS],
    ['no prompt: instructions have nowhere to go, nothing breaks',
        { agent: 'claude' }, SETTINGS],
    ['unknown agent: only the person switch applies',
        { agent: 'mystery', prompt: 'Do it.' }, SETTINGS],
];

for (const [name, args, settings] of CASES) {
    const a = viaRunTasks(args, settings);
    const b = viaConductor(args, settings);
    assert.deepStrictEqual(b, a, `parity: ${name}`);
}

// The conductor's old pattern (Object.assign + delete-when-falsy) diverges on the
// preset-code_mode case; the shared helper is the fix, recorded here as the regression.
{
    const args = { agent: 'codex', prompt: 'Do it.', code_mode: 'strict' };
    const oldStyle = { ...args };
    Object.assign(oldStyle, applyPrefs(oldStyle, SETTINGS));
    if (!oldStyle.code_mode) delete oldStyle.code_mode;
    assert.strictEqual(oldStyle.code_mode, 'strict', 'old conductor pattern kept the preset (the divergence)');
    assert.strictEqual(viaConductor(args, SETTINGS).code_mode, undefined, 'helper removes it like the run-tasks path');
}

console.log('harness-prefs-parity: all checks passed');
