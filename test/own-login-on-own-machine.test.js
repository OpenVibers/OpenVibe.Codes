'use strict';

/**
 * A task on the person's own machine runs on that machine's own login (12-10, plan 8.9). Codex's first Run test on
 * ov-node-01 (Claude Code signed in there, the fleet said so) was pointed at OpenVibe's hosted gateway anyway, because
 * the connections' plans are never filled, and Claude Code answered "API Error: 422". When the fleet reports the agent
 * signed in on the machine the task is pinned to, the attempt runs on its own login: no run token, run_mode 'plan'.
 * Another machine where it is not signed in, or no pin, keeps the token path.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const submits = [];
    let counter = 0;
    const run = {
        enabled: true,
        async submit(o) { counter++; submits.push(o); return { id: `job_01J8Z3Q4R5S6T7V8W9X0Y1Z2K${String(counter).padStart(2, '0')}`, state: 'queued' }; },
        async read(jobId) { return { id: jobId, state: 'queued' }; },
        async cancel(jobId) { return { id: jobId, state: 'cancelled' }; },
        async streamUrl() { throw new Error('not used'); },
    };
    const connections = { async list() { return { keys: [], plans: [] }; } };   // as in production: no plans
    const t = await boot({ run, connections, env: { CODES_AI_URL: 'http://127.0.0.1:9', CODES_AI_INTERNAL_URL: 'http://127.0.0.1:9' } });
    const db = t.ctx.store.db;
    const ada = t.network.addUser('ada');
    const project = 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P2';
    await db.exec(
        `INSERT INTO codes_machine_fleet (subject, machine, node_id, name, agent, installed, signed_in, windows, online, reported_at, updated_at)
         VALUES ($1,'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2N1','lnk_node','ov-node-01','claude-code',true,true,'[]'::jsonb,true,now(),now()),
                ($1,'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2N2','lnk_van','ov-th-van-1','claude-code',true,false,'[]'::jsonb,true,now(),now())`,
        [ada.subject],
    );
    const attemptOf = async (taskId) => db.one('SELECT run_mode FROM codes_attempts WHERE task_id = $1 ORDER BY n ASC LIMIT 1', [taskId]);
    const startOn = async (pin) => t.ctx.tasks.start({
        subject: ada.subject, project, pin,
        args: { repo: 'https://git.openvibe.codes/ada/scratch', prompt: 'add hello.txt', agent: 'claude-code' },
    });
    try {
        await check('pinned to a machine where Claude Code is signed in: its own login, no token', async () => {
            const row = await startOn('dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2N1');
            assert.strictEqual((await attemptOf(row.id)).run_mode, 'plan');
            const job = submits[submits.length - 1];
            assert.ok(!(job.args && job.args.env && (job.args.env.ANTHROPIC_BASE_URL || job.args.env.ANTHROPIC_AUTH_TOKEN)), 'no gateway or token in the job');
        });
        await check('a machine where it is not signed in, or no pin, is not its own login', async () => {
            assert.notStrictEqual((await attemptOf((await startOn('dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2N2')).id)).run_mode, 'plan');
            assert.notStrictEqual((await attemptOf((await startOn(null)).id)).run_mode, 'plan');
        });
    } finally {
        await t.close();
        done();
    }
})();
