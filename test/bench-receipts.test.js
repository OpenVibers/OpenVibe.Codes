'use strict';
// Plan 275: a verified benchmark run carries the model that actually answered next to the one asked for.
const assert = require('assert');
const { createBenchPublisher, modelReceipts, sameModel, answeredBy } = require('../server/domain/bench-publisher');
const { check, done } = require('./helpers/boot');

const config = {
    oauth: { clientId: 'codes', clientSecret: 'test-secret' },
    networkInternalUrl: 'http://network.test', baseUrl: 'https://codes.test',
    bench: { url: 'http://bench.test', renderOrigin: 'https://render.test' },
};
const row = (id, taskId, model, result) => ({
    id, subject: 'usr_1', state: 'succeeded',
    actor_ref: { bench: { run_id: 'brn_1', task_count: 2, benchmark: 'bmk_1@1', session: 's1', model, provider: 'deepseek', harness: 'api', task_id: taskId, judges: [] } },
    result,
});

async function publish(rows) {
    const posted = []; const warnings = [];
    const fetchImpl = async (url, init) => {
        if (url.endsWith('/oauth/token')) return new Response(JSON.stringify({ access_token: 'tok', expires_in: 300 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        posted.push(JSON.parse(init.body));
        return new Response('{}', { status: 201, headers: { 'Content-Type': 'application/json' } });
    };
    // The publisher reads the run's rows, then marks them all published in one UPDATE … RETURNING id (only the call
    // that marked every row posts). Any other statement is a publisher this stub no longer describes: fail loudly.
    const store = {
        now: () => 1767000000000,
        db: {
            many: async (sql) => {
                if (/^\s*SELECT \* FROM run_tasks/.test(sql)) return rows;
                if (/^\s*UPDATE run_tasks SET actor_ref = jsonb_set\(.*RETURNING id\s*$/s.test(sql)) return rows.map((r) => ({ id: r.id }));
                throw new Error(`bench-receipts stub: unexpected query ${sql.slice(0, 80)}`);
            },
            exec: async (sql) => { throw new Error(`bench-receipts stub: unexpected unmark ${sql.slice(0, 80)}`); },
        },
    };
    const publisher = createBenchPublisher({ config, store, fetchImpl, log: { warn: (m) => warnings.push(m) } });
    await publisher.onTaskTerminal(rows[0]);
    return { posted, warnings };
}

(async () => {
    await check('a published run records the model that answered each task, with its receipt', async () => {
        const { posted, warnings } = await publish([
            row('t1', 'a', 'deepseek-chat', { ok: true, output: 'x', resolved_model: 'deepseek/deepseek-chat', receipt_id: 'rcp_1' }),
            row('t2', 'b', 'deepseek-chat', { ok: true, output: 'y', model: 'deepseek-chat', reported_model: 'deepseek-chat' }),
        ]);
        assert.strictEqual(posted.length, 1);
        const { route, model } = posted[0];
        assert.strictEqual(model, 'deepseek-chat');
        assert.strictEqual(route.requested_model, 'deepseek-chat');
        assert.deepStrictEqual(route.received_models, ['deepseek/deepseek-chat', 'deepseek-chat']);
        assert.strictEqual(route.received_model, null);
        assert.strictEqual(route.model_matched, true);
        assert.deepStrictEqual(route.receipts, [
            { task_id: 'a', model: 'deepseek/deepseek-chat', receipt_id: 'rcp_1' },
            { task_id: 'b', model: 'deepseek-chat', receipt_id: null },
        ]);
        assert.deepStrictEqual(warnings, []);
    });
    await check('a run answered by another model says so and warns the operator', async () => {
        const { posted, warnings } = await publish([
            row('t1', 'a', 'deepseek-reasoner', { ok: true, output: 'x', resolved_model: 'deepseek-chat', reported_model: 'deepseek-chat' }),
            row('t2', 'b', 'deepseek-reasoner', { ok: true, output: 'y', resolved_model: 'deepseek-chat' }),
        ]);
        const { route } = posted[0];
        assert.strictEqual(route.model_matched, false);
        assert.strictEqual(route.received_model, 'deepseek-chat');
        assert.strictEqual(warnings.length, 1);
        assert.match(warnings[0], /asked for deepseek-reasoner but was answered by deepseek-chat/);
    });
    await check('the final answer\'s harness counts after a hand-off, and a missing report stays unknown', () => {
        const handedOff = { log: [{ t: 'agent', agent: 'codex', model: 'gpt-5', resolved_model: 'gpt-5' }, { t: 'handoff' }, { t: 'agent', agent: 'api', model: 'deepseek-chat' }, { t: 'done', model: 'deepseek-chat', reported_model: 'deepseek-chat' }] };
        const proof = modelReceipts('deepseek-chat', [row('t1', 'a', 'deepseek-chat', handedOff), row('t2', 'b', 'deepseek-chat', { ok: false })]);
        assert.deepStrictEqual(proof.receipts.map((r) => r.model), ['deepseek-chat', null]);
        assert.strictEqual(proof.model_matched, null);
        assert.strictEqual(proof.received_model, null);
        assert.strictEqual(modelReceipts('openvibe/auto', [row('t1', 'a', 'auto', { reported_model: 'deepseek-chat' })]).model_matched, null);
    });
    await check('a routed request (AI\'s policy aliases, like auto) cannot be matched or mismatched', async () => {
        for (const alias of ['openvibe/balanced', 'openvibe/economy', 'openvibe/fast', 'openvibe/private', 'openvibe', 'OpenVibe/Balanced']) {
            assert.strictEqual(modelReceipts(alias, [row('t1', 'a', alias, { resolved_model: 'deepseek-chat' })]).model_matched, null, alias);
        }
        const { posted, warnings } = await publish([
            row('t1', 'a', 'openvibe/balanced', { ok: true, output: 'x', resolved_model: 'deepseek-chat' }),
            row('t2', 'b', 'openvibe/balanced', { ok: true, output: 'y', resolved_model: 'deepseek-chat' }),
        ]);
        assert.strictEqual(posted[0].route.model_matched, null);
        assert.strictEqual(posted[0].route.received_model, 'deepseek-chat');
        assert.deepStrictEqual(warnings, []);
    });
    await check('the model a harness was asked to run is not proof of the model that answered', async () => {
        // Codex, OpenCode, Aider and the direct API path put the requested model on their result and init lines
        // (harness/adapters/cli.js `model: t.model`, api.js answerModel()); only the answer's own report counts.
        const echoed = (model) => ({ ok: true, output: 'x', model, log: [{ t: 'agent', agent: 'codex', model }, { t: 'done', ok: true, model }] });
        const { posted, warnings } = await publish([
            row('t1', 'a', 'gpt-5', echoed('gpt-5')),
            row('t2', 'b', 'gpt-5', echoed('gpt-5')),
        ]);
        const { route } = posted[0];
        assert.strictEqual(route.model_matched, null);
        assert.strictEqual(route.received_model, null);
        assert.deepStrictEqual(route.received_models, []);
        assert.deepStrictEqual(route.receipts.map((r) => r.model), [null, null]);
        assert.deepStrictEqual(warnings, []);
        // A stored result may be JSON text; a resolved model on the last harness's init still counts.
        assert.strictEqual(answeredBy(JSON.stringify({ log: [{ t: 'agent', agent: 'api', model: 'auto', resolved_model: 'deepseek-chat' }] })), 'deepseek-chat');
    });
    await check('a dated snapshot or a provider prefix is the same model; a bigger sibling is not', () => {
        assert.strictEqual(sameModel('claude-sonnet-4-5', 'claude-sonnet-4-5-20250929'), true);
        assert.strictEqual(sameModel('anthropic/claude-sonnet-4-5', 'claude-sonnet-4-5'), true);
        assert.strictEqual(sameModel('gpt-4o', 'gpt-4o-mini'), false);
        assert.strictEqual(sameModel('gpt-4o', 'gpt-4o-2024-08-06'), true);
        assert.strictEqual(sameModel('m', ''), false);
    });
    await check('a model asked by its listed name matches OpenVibe.AI\'s exact id of it; an asked revision must answer', async () => {
        // AI's x_openvibe.resolved_model is the artifact's exact id <org>/<model>[:<quant>]@<revision> (AI's
        // model-catalog facts(); its v1-models test answers acme/m2 as acme/m2@rev2).
        const { posted, warnings } = await publish([
            row('t1', 'a', 'deepseek/deepseek-chat', { ok: true, output: 'x', resolved_model: 'deepseek/deepseek-chat@v3', receipt_id: 'rcp_1' }),
            row('t2', 'b', 'deepseek/deepseek-chat', { ok: true, output: 'y', resolved_model: 'deepseek/deepseek-chat@v3', receipt_id: 'rcp_2' }),
        ]);
        assert.strictEqual(posted[0].route.model_matched, true);
        assert.strictEqual(posted[0].route.received_model, 'deepseek/deepseek-chat@v3');
        assert.deepStrictEqual(warnings, []);
        assert.strictEqual(sameModel('deepseek-chat', 'deepseek/deepseek-chat@2025-03-24'), true);
        assert.strictEqual(sameModel('gpt-4o', 'openai/gpt-4o-2024-08-06@r1'), true);
        assert.strictEqual(sameModel('deepseek/deepseek-chat@v3', 'deepseek/deepseek-chat@v3'), true);
        assert.strictEqual(sameModel('deepseek/deepseek-chat@v3', 'deepseek/deepseek-chat@v4'), false);
        assert.strictEqual(sameModel('deepseek/deepseek-chat@v3', 'deepseek/deepseek-chat'), false);
        assert.strictEqual(sameModel('acme/m1', 'acme/m1:q4_k_m@rev1'), false);
        assert.strictEqual(sameModel('gpt-4o', 'openai/gpt-4o-mini@r1'), false);
    });
    done();
})().catch((e) => { process.stderr.write(`${e.stack || e}\n`); process.exit(1); });
