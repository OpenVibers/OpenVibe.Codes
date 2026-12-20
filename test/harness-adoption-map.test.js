'use strict';
/**
 * The upstream-adoption map (backlog item 74): docs/harness-adoption.md ties each DeepSeek-superagent
 * lesson to the Codes mechanism that adopted it and the test that accepts it. The pin is row-scoped, not
 * keyword-scoped: the line carrying a lesson must cite its own accepting tests AND name a mechanism file
 * that exists, so swapping two rows' references — or inventing a module — fails here beside the doc that
 * claims it (the first version of this pin passed exactly those swaps).
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { check, done } = require('./helpers/boot');

const ROOT = path.join(__dirname, '..');
const ROWS = [
    { key: 'Route by declared capability', tests: ['engine-runtime.test.js'], files: ['engine/runtime.js', 'engine/chain.js'] },
    { key: 'chosen by precedence', tests: ['model-plan-config.test.js'], files: ['harness/model-plan.js', 'engine/model-plan.js'] },
    { key: 'Compact an over-limit API conversation', tests: ['harness-compact.test.js'], files: ['harness/adapters/api.js'] },
    { key: 'Subagents work fixed-scope tickets', tests: ['swarm.test.js'], files: ['harness/swarm.js'] },
    { key: 'Stable context across turns', tests: ['checkpoints.test.js', 'harness-api.test.js'], files: ['harness/checkpoints.js', 'harness/adapters/api.js', 'harness/adapters/acp.js'] },
];

(async () => {
    await check('each map row cites its own accepting tests and existing mechanism files', async () => {
        const lines = fs.readFileSync(path.join(ROOT, 'docs', 'harness-adoption.md'), 'utf8').split('\n');
        for (const row of ROWS) {
            const line = lines.find((l) => l.includes(row.key));
            assert.ok(line, `map carries the row: ${row.key}`);
            for (const file of row.tests) {
                assert.ok(line.includes(file), `row "${row.key}" cites ${file} on its own line`);
                assert.ok(fs.existsSync(path.join(ROOT, 'test', file)), `cited accepting test exists: ${file}`);
            }
            for (const file of row.files) {
                assert.ok(line.includes(file), `row "${row.key}" names ${file} on its own line`);
                assert.ok(fs.existsSync(path.join(ROOT, file)), `named mechanism file exists: ${file}`);
            }
        }
        const swarmLine = lines.find((l) => l.includes('Subagents work fixed-scope tickets'));
        assert.ok(!swarmLine.includes('session-lines'), 'the swarm row does not borrow the resume citation');
        const doc = lines.join('\n');
        assert.ok(doc.includes('openvibe-agents') && doc.includes('harness-runtime.md'), 'map credits the upstream portal doc and the runtime manifest');
        assert.ok(doc.includes('compactPlan') && doc.includes('session/load'), 'map distinguishes API compaction and the ACP resume mode');
    });

    await check('every mapped mechanism is still exported under the name the map claims', async () => {
        assert.equal(typeof require('../harness/adapters/api').compactPlan, 'function', 'compaction: harness/adapters/api compactPlan()');
        assert.equal(typeof require('../harness/model-plan').selectPlan, 'function', 'plan precedence: harness/model-plan selectPlan()');
        assert.equal(typeof require('../harness/swarm').createSwarm, 'function', 'swarm tickets: harness/swarm createSwarm()');
        assert.equal(typeof require('../harness/checkpoints').createCheckpoints, 'function', 'stable context: harness/checkpoints createCheckpoints()');
    });

    await check('the runtime manifest doc links the adoption map', async () => {
        const doc = fs.readFileSync(path.join(ROOT, 'docs', 'harness-runtime.md'), 'utf8');
        assert.ok(doc.includes('harness-adoption.md'), 'harness-runtime.md points at the adoption map');
    });

    done();
})().catch((err) => { console.error(err); process.exit(1); });
