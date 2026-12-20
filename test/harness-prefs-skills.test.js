'use strict';
/**
 * Item 68 (one skills layer): the loader (engine/skills.js) is opt-in — a job gets repository skills only when
 * the job asks (`skills: true`) or the runner sets CODES_SKILLS_LOADER=1 — but no person-facing switch ever
 * asked. A per-agent `skills` preference now does: cleanOne keeps it (only as a boolean), applyPrefs carries
 * it onto the job's args, and parseArgs (harness/job.js) turns that into the loader switch every harness —
 * CLI, API or ACP — reads the same way, because the skills block rides in the prompt.
 */
const assert = require('assert');
const { parseArgs } = require('../harness/job');
const { cleanOne, present, merge, applyPrefs } = require('../server/domain/harness-prefs');

let failed = 0;
function check(name, fn) {
    return Promise.resolve().then(fn).then(
        () => process.stdout.write(`  ✓ ${name}\n`),
        (e) => { failed++; process.stdout.write(`  ✗ ${name}\n      ${e.stack || e}\n`); });
}

(async () => {
    await check('cleanOne keeps skills only as a boolean, and rejects other shapes', async () => {
        assert.deepStrictEqual(cleanOne({ skills: true }), { skills: true });
        assert.deepStrictEqual(cleanOne({ skills: false }), { skills: false });
        assert.throws(() => cleanOne({ skills: 'yes' }), /skills is true or false/);
        assert.throws(() => cleanOne({ skills: 1 }), /skills is true or false/);
        assert.strictEqual(cleanOne({}), null);
    });

    await check('present/merge round-trip the preference and drop what no longer cleans', async () => {
        const merged = merge({}, { 'claude-code': { skills: true } });
        assert.deepStrictEqual(merged, { 'claude-code': { skills: true } });
        assert.deepStrictEqual(present(merged), merged);
        assert.deepStrictEqual(present({ 'claude-code': { skills: 'yes' } }), {}, 'a stale bad value is dropped on read, not an error');
    });

    await check("applyPrefs turns the person's switch into the job's skills ask — and never forces it on", async () => {
        const on = applyPrefs({ agent: 'claude-code', prompt: 'fix it' }, { harness_prefs: { 'claude-code': { skills: true } } });
        assert.strictEqual(on.skills, true);
        const off = applyPrefs({ agent: 'claude-code', prompt: 'fix it' }, { harness_prefs: { 'claude-code': { skills: false } } });
        assert.ok(!('skills' in off), 'an off/absent preference adds nothing: the prompt does not grow silently');
        const unset = applyPrefs({ agent: 'claude-code', prompt: 'fix it' }, {});
        assert.ok(!('skills' in unset));
        const otherAgent = applyPrefs({ agent: 'codex', prompt: 'fix it' }, { harness_prefs: { 'claude-code': { skills: true } } });
        assert.ok(!('skills' in otherAgent), "the preference is one agent's, not every harness's");
        const already = applyPrefs({ agent: 'codex', prompt: 'fix it', skills: true }, {});
        assert.strictEqual(already.skills, true, "a job's own ask stands");
    });

    await check('the job the runner parses carries the loader switch for every harness kind', async () => {
        const withPref = applyPrefs(
            { agent: 'claude-code', repo: 'https://github.com/OpenVibers/OpenVibe.Codes', prompt: 'fix it', permission: 'edit' },
            { harness_prefs: { 'claude-code': { skills: true } } });
        const job = parseArgs(JSON.stringify(withPref), {});
        assert.strictEqual(job.skills, true, 'parseArgs turns the ask into the loader switch');
        const without = parseArgs(JSON.stringify({ agent: 'claude-code', repo: 'https://github.com/OpenVibers/OpenVibe.Codes', prompt: 'fix it', permission: 'edit' }), {});
        assert.ok(!('skills' in without) || without.skills !== true, 'no preference, no skills block');
    });

    process.stdout.write(failed ? `\n${failed} failed\n` : '\nall passed\n');
    process.exit(failed ? 1 : 0);
})();
