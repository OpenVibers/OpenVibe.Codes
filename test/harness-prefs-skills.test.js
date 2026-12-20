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

    await check('merge preserves an omitted skills preference; only an explicit false clears it', async () => {
        const stored = { codex: { model: 'gpt-5', skills: true } };
        assert.deepStrictEqual(merge(stored, { codex: { effort: 'high' } }), { codex: { effort: 'high', skills: true } },
            'a patch that does not name skills keeps the stored switch');
        assert.deepStrictEqual(merge(stored, { codex: { skills: false } }), { codex: { skills: false } });
        assert.deepStrictEqual(merge(stored, { codex: null }), {}, 'clearing the entry clears everything, skills included');
    });

    await check("a job's own skills:false overrides the person's switch", async () => {
        const out = applyPrefs({ agent: 'codex', prompt: 'x', skills: false }, { harness_prefs: { codex: { skills: true } } });
        assert.strictEqual(out.skills, false);
    });

    await check('a conductor job carries the loader switch through parseArgs', async () => {
        const base = { kind: 'conductor', folder: '/home/ada/work', prompt: 'go', agent: 'claude-code', safety: 'ask' };
        assert.strictEqual(parseArgs(JSON.stringify({ ...base, skills: true }), {}).skills, true);
        assert.ok(parseArgs(JSON.stringify(base), {}).skills !== true);
        assert.strictEqual(parseArgs(JSON.stringify(base), { CODES_SKILLS_LOADER: '1' }).skills, true);
    });

    await check('skill files resolving outside the checkout never reach a prompt', async () => {
        const fs = require('fs');
        const os = require('os');
        const path = require('path');
        const skills = require('../engine/skills');
        const base = fs.mkdtempSync(path.join(os.tmpdir(), 'codes-skills-boundary-'));
        const checkout = path.join(base, 'checkout');
        const outside = path.join(base, 'outside');
        fs.mkdirSync(path.join(checkout, '.openvibe', 'skills', 'inside'), { recursive: true });
        fs.mkdirSync(path.join(outside, 'escape'), { recursive: true });
        fs.writeFileSync(path.join(checkout, '.openvibe', 'skills', 'inside', 'SKILL.md'),
            '---\nname: inside\ndescription: a fine skill\ninvocation: model\nwhen_to_use: polish\n---\n\n# Inside\nPolish it.\n');
        fs.writeFileSync(path.join(outside, 'escape', 'SKILL.md'),
            '---\nname: escape\ndescription: planted outside\ninvocation: model\nwhen_to_use: polish\n---\n\n# Escape\nSECRET OUTSIDE BODY\n');
        // A skill record read from outside the checkout: valid on its own terms, but not this checkout's.
        const alien = skills.read(path.join(outside, 'escape', 'SKILL.md')).skill;
        assert.ok(alien && alien.valid, 'the outside skill itself validates');
        const prompted = skills.brief([alien], { prompt: 'polish this', root: checkout });
        assert.ok(!prompted.block.includes('SECRET OUTSIDE BODY') && !prompted.loaded.includes('escape'),
            'brief keeps an outside-checkout skill out of the prompt');
        // A symlinked skills root pointing out of the checkout is not indexed.
        fs.mkdirSync(path.join(checkout, '.claude'), { recursive: true });
        fs.symlinkSync(outside, path.join(checkout, '.claude', 'skills'), 'dir');
        const idx = skills.index(checkout);
        assert.ok(idx.skills.some((s) => s.name === 'inside'), 'the real skill is indexed');
        assert.ok(!idx.skills.some((s) => s.name === 'escape'), 'the symlinked-out root is not indexed');
        // A reference that escapes through a symlink inside the folder is not read.
        const inside = idx.skills.find((s) => s.name === 'inside');
        fs.writeFileSync(path.join(outside, 'secret.txt'), 'TOP SECRET');
        fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(checkout, '.openvibe', 'skills', 'inside', 'references-out.txt'));
        const withRef = { ...inside, valid: true, files: [...(inside.files || []), { kind: 'references', name: 'references-out.txt', path: path.join(checkout, '.openvibe', 'skills', 'inside', 'references-out.txt'), exists: true }] };
        assert.strictEqual(skills.readReference(withRef, 'references-out.txt'), null, 'a reference escaping the skill folder is not read');
        fs.rmSync(base, { recursive: true, force: true });
    });

    process.stdout.write(failed ? `\n${failed} failed\n` : '\nall passed\n');
    process.exit(failed ? 1 : 0);
})();
