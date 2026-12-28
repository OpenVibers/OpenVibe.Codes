'use strict';
/**
 * Codes' Agents Run view: a coding run read as agents.run@1 says which model and harness it runs (plan 59), while the
 * default agent.run@1 snapshot stays as before.
 */
const assert = require('assert');
const contracts = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const t = await boot({ env: { CODES_AGENT_UI: '1' } });
    try {
        const owner = t.network.addUser('agents-run-fields-owner');
        const id = 'tsk_01J8Z3Q4R5S6T7V8W9X0Y1Z2T6';
        const at = Date.now() - 60_000;
        await t.ctx.store.db.query(`INSERT INTO run_tasks (id, subject, project_id, job_id, repo, prompt, state, agent, created_at, updated_at)
            VALUES ($1, $2, $3, $4, $5, $6, 'running', $7, $8, $9)`, [id, owner.subject, 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1',
            'job_01J8Z3Q4R5S6T7V8W9X0Y1Z200', 'https://github.com/a/b', 'Fix the build', 'codex', at, at + 1000]);
        await t.ctx.store.db.query(`INSERT INTO codes_attempts (id, task_id, n, agent, model, state, created_at)
            VALUES ($1, $2, 1, 'claude-code', 'anthropic/claude-sonnet-5-5', 'running', now())`,
            ['att_01J8Z3Q4R5S6T7V8W9X0Y1Z2T6', id]);

        await check('the agents.run@1 view fills model and agent.harness from the newest attempt', async () => {
            const r = await t.get(`/api/v1/runs/${id}?shape=agents.run@1`, {
                as: owner, headers: { accept: 'application/vnd.openvibe.agents.run+json' },
            });
            assert.strictEqual(r.status, 200, r.text);
            const run = r.json();
            assert.deepStrictEqual(contracts.validate('agents.run@1', run).errors, []);
            assert.strictEqual(run.id, id);
            assert.deepStrictEqual(run.model, { id: 'anthropic/claude-sonnet-5-5' });
            assert.strictEqual(run.agent.id, 'claude-code');
            assert.strictEqual(run.agent.harness, 'claude-code');
            assert.strictEqual(run.agent.product, 'codes');
            assert.strictEqual(run.status, 'running');
        });

        await check('the default snapshot stays agent.run@1 for existing readers', async () => {
            const r = await t.get(`/api/v1/runs/${id}`, { as: owner });
            assert.strictEqual(r.status, 200, r.text);
            const body = r.json();
            assert.strictEqual(body.product, 'codes');
            assert.ok(Array.isArray(body.steps));
            assert.strictEqual(body.agent, undefined);
            assert.strictEqual(body.model, undefined);
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
