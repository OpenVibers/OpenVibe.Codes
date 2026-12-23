'use strict';

/**
 * Codes A7 (FIX round on #762): the dispatch seam. Both real dispatchers — the conductor's startNext and
 * run-tasks' start (through withEnv) — plus the /improve/start page route must submit exactly what the person's
 * saved harness prefs mean for the turn: saved code mode Off removes even a preset code_mode, an explicit model
 * or reasoning (effort) always beats the saved one, saved instructions are appended, and a failed settings read
 * leaves the turn's own args untouched. Reverting either caller to the old merge (Object.assign over the
 * caller's args, which keeps a preset code_mode the prefs meant to remove) fails an assertion here:
 * run-tasks carries the preset through its stored args, and /improve/start only applies prefs at all since
 * its task store is wired with userSettings.
 *
 * The conductor's turn args (conductor.js turnArgs) have no channel for a code_mode or an effort today, so its
 * real input alone cannot tell the in-place application from the old merge. One check seeds both on the real
 * turn args at the prefs seam (the shared harness-prefs module the conductor reaches at call time): the turn
 * still comes from POST /api/v1/conductor and still reaches Run, and the old merge would submit the preset.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const prefs = require('../server/domain/harness-prefs');

const NODE = 'lnk_01J8Z3Q4R5S6T7V8W9X0Y1Z2N1';
const DEVICE = 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2N1';

(async () => {
    const submits = [];
    let counter = 0;
    const jobs = new Map();
    const run = {
        enabled: true,
        async submit(o) {
            counter++;
            const id = `job_01J8Z3Q4R5S6T7V8W9X0Y1Z2K${String(counter).padStart(2, '0')}`;
            jobs.set(id, { id, state: 'queued', args: o.args });
            submits.push(o);
            return { id, state: 'queued' };
        },
        async read(jobId) { return jobs.get(jobId) || { id: jobId, state: 'running' }; },
        async cancel(jobId) { return { id: jobId, state: 'cancelled' }; },
        async streamUrl() { throw new Error('no stream in this test'); },
    };
    const t = await boot({ run });
    const ada = t.network.addUser('ada');
    t.network.addNode(ada.subject, { principal: NODE, node_id: 'node_ada', name: 'ada-laptop', status: 'active', last_seen_at: new Date().toISOString() });
    t.bot.addMachine({ id: DEVICE, node_id: NODE, name: 'ada-laptop', online: true });
    const post = (p, as, body) => t.get(p, { as, json: body });
    const lastSubmit = () => submits[submits.length - 1];

    await t.ctx.userSettings.save(ada.subject, {
        code_mode: false,
        harness_prefs: { 'claude-code': { code_mode: 'off', model: 'prefs-model', effort: 'high', instructions: 'Be terse.' } },
    });

    try {
        await check('conductor dispatch: saved Off, explicit model wins, saved reasoning and instructions fill', async () => {
            const res = await post('/api/v1/conductor', ada, { folder: '/home/ada/openvibe', machine: NODE, model: 'explicit-model', safety: 'ask', note: 'carry on' });
            assert.strictEqual(res.status, 201, res.text);
            const args = lastSubmit().args;
            assert.strictEqual(args.agent, 'claude-code');
            assert.strictEqual(args.model, 'explicit-model', 'the explicit model beats the saved one');
            assert.strictEqual(args.effort, 'high', 'the saved reasoning fills when none is named');
            assert.ok(!('code_mode' in args), 'saved Off submits no code_mode key');
            assert.ok(args.prompt.includes('Standing instructions for') && args.prompt.endsWith('Be terse.'), 'saved instructions are appended to the turn');
        });

        await check('conductor dispatch: a preset code_mode on the turn is removed by saved Off, a preset reasoning wins', async () => {
            const real = { applyPrefs: prefs.applyPrefs, applyPrefsInPlace: prefs.applyPrefsInPlace };
            const seeded = [];
            // The turn as a preset channel would build it: strict code mode and low reasoning, set before the prefs.
            const seed = (args) => {
                if (args && args.kind === 'conductor') { args.code_mode = 'strict'; args.effort = 'low'; seeded.push(args.message_id); }
            };
            prefs.applyPrefs = (args, ...rest) => { seed(args); return real.applyPrefs(args, ...rest); };
            prefs.applyPrefsInPlace = (args, ...rest) => { seed(args); return real.applyPrefsInPlace(args, ...rest); };
            try {
                const res = await post('/api/v1/conductor', ada, { folder: '/home/ada/openvibe', machine: NODE, model: 'explicit-model', safety: 'ask', note: 'with a preset' });
                assert.strictEqual(res.status, 201, res.text);
                assert.strictEqual(seeded.length, 1, 'the conductor applied the prefs once, to its turn');
                const args = lastSubmit().args;
                assert.strictEqual(args.kind, 'conductor');
                assert.strictEqual(args.message_id, seeded[0], 'the submitted turn is the seeded one');
                assert.ok(!('code_mode' in args), 'the preset code_mode does not survive saved Off');
                assert.strictEqual(args.model, 'explicit-model', 'the explicit model beats the saved one');
                assert.strictEqual(args.effort, 'low', 'the preset reasoning beats the saved one');
                assert.ok(args.prompt.includes('Standing instructions for') && args.prompt.endsWith('Be terse.'), 'saved instructions are appended');
            } finally {
                prefs.applyPrefs = real.applyPrefs;
                prefs.applyPrefsInPlace = real.applyPrefsInPlace;
            }
        });

        await check('run-task dispatch: a preset code_mode is removed by saved Off, preset model and reasoning win', async () => {
            const row = await t.ctx.tasks.start({
                subject: ada.subject,
                project: 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1',
                args: { agent: 'claude-code', repo: 'https://github.com/a/b', prompt: 'Do it.', code_mode: 'strict', model: 'explicit-model', effort: 'low' },
            });
            assert.ok(row.id, 'the task started');
            const args = lastSubmit().args;
            assert.ok(!('code_mode' in args), 'the preset code_mode does not survive saved Off');
            assert.strictEqual(args.model, 'explicit-model', 'the explicit model beats the saved one');
            assert.strictEqual(args.effort, 'low', 'the preset reasoning beats the saved one');
            assert.ok(args.prompt.includes('Standing instructions for') && args.prompt.endsWith('Be terse.'), 'saved instructions are appended');
        });

        const realGet = t.ctx.userSettings.get;
        t.ctx.userSettings.get = async () => { throw new Error('settings read failed'); };
        try {
            await check('conductor dispatch with a failed settings read runs the turn as it is', async () => {
                const before = submits.length;
                const res = await post('/api/v1/conductor', ada, { folder: '/home/ada/openvibe', machine: NODE, model: 'explicit-model', safety: 'ask', note: 'carry on anyway' });
                assert.strictEqual(res.status, 201, res.text);
                assert.ok(submits.length > before, 'a turn was submitted');
                const args = lastSubmit().args;
                assert.strictEqual(args.model, 'explicit-model');
                assert.ok(!('effort' in args), 'no saved reasoning without a settings read');
                assert.ok(!('code_mode' in args), 'no code_mode without a settings read');
                assert.ok(!args.prompt.includes('Be terse.'), 'no saved instructions without a settings read');
            });

            await check('run-task dispatch with a failed settings read keeps the preset args', async () => {
                const row = await t.ctx.tasks.start({
                    subject: ada.subject,
                    project: 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1',
                    args: { agent: 'claude-code', repo: 'https://github.com/a/b', prompt: 'Do it.', code_mode: 'strict', model: 'explicit-model', effort: 'low' },
                });
                assert.ok(row.id, 'the task started');
                const args = lastSubmit().args;
                assert.strictEqual(args.code_mode, 'strict', 'the preset stands when settings cannot be read');
                assert.strictEqual(args.effort, 'low');
                assert.ok(!args.prompt.includes('Be terse.'), 'no saved instructions without a settings read');
            });
        } finally {
            t.ctx.userSettings.get = realGet;
        }

        await check('/improve/start applies the saved prefs like every other dispatch', async () => {
            const r = await t.get('/improve/start', {
                as: ada, method: 'POST',
                form: { repo: 'https://git.openvibe.codes/OpenVibers/OpenVibe.Codes', ref: 'main', prompt: 'Fix the typo', agent: 'claude-code', permission: 'edit' },
            });
            assert.strictEqual(r.status, 303, r.text);
            const args = lastSubmit().args;
            assert.strictEqual(args.agent, 'claude-code');
            assert.strictEqual(args.effort, 'high', 'the saved reasoning reaches an Improve run');
            assert.ok(!('code_mode' in args), 'saved Off submits no code_mode key');
            assert.ok(args.prompt.includes('Standing instructions for') && args.prompt.endsWith('Be terse.'), 'saved instructions are appended');
        });

        done();
    } catch (e) {
        console.error(e);
        process.exitCode = 1;
    }
})();
