'use strict';
/**
 * The upstream-adoption map (backlog item 74): docs/harness-adoption.md ties each DeepSeek-superagent
 * lesson to the Codes mechanism that adopted it and the test that accepts it. This pin keeps the map
 * honest — every cited accepting test exists, every named mechanism is still exported, and the runtime
 * manifest doc links the map. Removing or renaming a mechanism fails here, next to the doc that claims it.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { check, done } = require('./helpers/boot');

const ROOT = path.join(__dirname, '..');
const ROWS = [
    { lesson: 'Route by declared capability', tests: ['engine-runtime.test.js', 'engine-chain.test.js', 'conductor-failover.test.js'] },
    { lesson: 'chosen by precedence', tests: ['model-plan-config.test.js', 'engine-model-plan.test.js', 'model-plan-api.test.js'] },
    { lesson: 'Compact long contexts', tests: ['harness-compact.test.js'] },
    { lesson: 'Subagents work fixed-scope tickets', tests: ['swarm.test.js'] },
    { lesson: 'Stable prompt context across turns', tests: ['checkpoints.test.js', 'session-lines.test.js'] },
];

(async () => {
    await check('the adoption map names every mechanism with its accepting tests, and they all exist', async () => {
        const doc = fs.readFileSync(path.join(ROOT, 'docs', 'harness-adoption.md'), 'utf8');
        for (const row of ROWS) {
            assert.ok(doc.includes(row.lesson), `map carries the row: ${row.lesson}`);
            for (const file of row.tests) {
                assert.ok(doc.includes(file), `map cites ${file}`);
                assert.ok(fs.existsSync(path.join(ROOT, 'test', file)), `cited accepting test exists: ${file}`);
            }
        }
        assert.ok(doc.includes('openvibe-agents') && doc.includes('harness-runtime.md'), 'map credits the upstream portal doc and the runtime manifest');
    });

    await check('every mapped mechanism is still exported under the name the map claims', async () => {
        assert.equal(typeof require('../harness/job').compact, 'function', 'compaction: harness/job compact()');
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
