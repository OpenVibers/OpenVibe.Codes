'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { compactPlan, trimContext } = require('../harness/adapters/api');
const { selectPlan } = require('../harness/model-plan');
const { createSwarm } = require('../harness/swarm');
const { createCheckpoints } = require('../harness/checkpoints');
const { createAttempts } = require('../server/domain/attempts');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const ROWS = [
    ['Route by declared capability', ['engine/runtime.js', 'server/data/harness-offers.json', 'engine/chain.js'], ['engine-runtime', 'engine-chain', 'conductor-failover']],
    ['A model plan is chosen by precedence', ['harness/model-plan.js', 'engine/model-plan.js', 'server/domain/model-plans.js'], ['model-plan-config', 'engine-model-plan', 'model-plan-api']],
    ['Compact an over-limit API conversation', ['harness/adapters/api.js'], ['harness-compact', 'harness-api']],
    ['Restart a context-overflowed task', ['engine/chain.js', 'server/domain/attempts.js'], ['engine-chain', 'harness-adoption-map']],
    ['Subagents work fixed-scope tickets', ['harness/swarm.js', 'harness/index.js'], ['swarm']],
    ['Checkpoint the working tree', ['harness/job.js', 'harness/checkpoints.js'], ['checkpoints']],
    ['Resume an API conversation', ['harness/adapters/api.js', 'harness/sessions.js'], ['harness-api']],
    ['Resume a native CLI session', ['harness/index.js', 'harness/adapters/cli.js'], ['harness-cli-mm', 'harness-codex-link-sandbox']],
    ['Resume ACP', ['harness/adapters/acp.js'], ['harness-acp']],
];
const testPaths = (names) => names.map((n) => `test/${n}.test.js`);
const same = (actual, expected, message) => assert.deepEqual([...actual].sort(), [...expected].sort(), message);

function refs(text) {
    const files = [];
    const bare = text.replace(/\[([^\]\n]+)\]\(([^)\n]+)\)/g, (_m, label, href) => {
        const file = path.posix.normalize(path.posix.join('docs', href));
        assert.match(file, /^(?:docs|engine|harness|server|test)\/[a-zA-Z0-9_./-]+$/, `invalid repository citation: ${href}`);
        assert.equal(href, path.posix.relative('docs', file), `noncanonical citation: ${href}`);
        assert.equal(label, file.startsWith('docs/') ? path.posix.relative('docs', file) : file, `wrong citation label: ${label}`);
        const absolute = path.join(ROOT, file);
        assert.ok(fs.existsSync(absolute) && fs.lstatSync(absolute).isFile(), `cited file does not exist: ${file}`);
        files.push(file);
        return '';
    });
    assert.doesNotMatch(bare, /(?:^|[^\w-])(?:docs|engine|harness|server|test)\/(?:[\w.-]+\/)*[\w.-]+\.(?:[cm]?js|json|md)(?:\.[\w.-]+)?(?=$|[^\w.])/m, 'file citations must be exact Markdown links');
    return files;
}

function validateMap(doc) {
    const table = doc.split('\n').filter((line) => line.startsWith('|')).slice(2);
    assert.equal(table.length, ROWS.length, 'one table row per lesson');
    for (const [key, files, tests] of ROWS) {
        const matches = table.map((line) => line.split('|').slice(1, -1).map((c) => c.trim()))
            .filter(([lesson]) => lesson.startsWith(key));
        assert.equal(matches.length, 1, `exactly one row for ${key}`);
        const [lesson, mechanism, accepting] = matches[0];
        assert.equal(matches[0].length, 3, `three fields for ${key}`);
        assert.equal(refs(lesson).length, 0, `no stray citation in the lesson: ${key}`);
        same(refs(mechanism), files, `mechanism files for ${key}`);
        same(refs(accepting), testPaths(tests), `accepting tests for ${key}`);
    }
    assert.match(doc, /openvibe-agents/, 'credit the upstream portal');
    same(refs(doc), ['docs/harness-runtime.md', 'harness/job.js', ...ROWS.flatMap(([, files, tests]) => [...files, ...testPaths(tests)])], 'all mapped and auxiliary citations');
}

const doc = read('docs/harness-adoption.md');
validateMap(doc);
const secondary = '[test/conductor-failover.test.js](../test/conductor-failover.test.js)';
assert.throws(() => validateMap(doc.replace(`, ${secondary}`, '')), /accepting tests/);
assert.throws(() => validateMap(doc.replace(secondary, '[test/conductor-failover.test.js.old](../test/conductor-failover.test.js.old)')), /cited file does not exist|accepting tests/);
assert.throws(() => validateMap(doc.replace(secondary, '[test/checkpoints.test.js](../test/checkpoints.test.js)')), /accepting tests/);
assert.throws(() => validateMap(doc.replace(secondary, '`test/conductor-failover.test.js`')), /exact Markdown links/);
assert.throws(() => validateMap(doc.replace('(../test/conductor-failover.test.js)', '(../test/checkpoints.test.js)')), /wrong citation label/);
assert.throws(() => validateMap(`${doc}\n[missing.md](missing.md)`), /wrong citation label|cited file does not exist/);
assert.ok(read('docs/harness-runtime.md').includes('[harness-adoption.md](harness-adoption.md)'), 'runtime doc links the map');
for (const mechanism of [compactPlan, trimContext, selectPlan, createSwarm, createCheckpoints, createAttempts]) {
    assert.equal(typeof mechanism, 'function', 'a mapped mechanism still exists');
}

const messages = [{ role: 'system', content: 'Keep the rules.' }, { role: 'user', content: 'Original task' },
    { role: 'assistant', content: 'Previous turn' }, { role: 'user', content: 'Current task' },
    { role: 'tool', content: 'x'.repeat(25000) }, ...Array.from({ length: 8 }, () => ({ role: 'assistant', content: 'Recent' }))];
assert.deepEqual(compactPlan(messages, 20000), { from: 2, to: 3 }, 'only the summary tier protects the entire current turn');
assert.ok(trimContext(messages, 20000) > 0, 'the first tier can trim early output from a long current turn');
assert.match(messages[4].content, /^\[dropped:/);
assert.ok(messages.slice(-8).every((m) => m.content === 'Recent'), 'the trim protects the most recent eight messages');

const attempts = createAttempts({ store: { db: {} }, harnesses: { get: () => null } });
const task = { prompt: 'Keep the original wording.' };
const ending = { id: 'attempt-1', n: 1, state: 'failed', agent: 'codex', model: 'fixture-model', session: 'old-session' };
const result = { summary: 'Do not copy this summary.', log: [{ t: 'note', level: 'error', text: 'prompt is too long: 250000 tokens' }] };
const retry = attempts.decide({ task, attempts: [ending], ending, result });
assert.deepEqual([retry.kind, retry.agent, retry.model, retry.session], ['restart', 'codex', 'fixture-model', null]);
assert.ok(retry.prompt.startsWith(`${task.prompt}\n`) && retry.prompt.includes('## Continuation'));
assert.ok(!retry.prompt.includes(result.summary), 'fresh restart receives the original task and note, not a summary');
console.log('harness-adoption-map: exact citations and context boundaries passed');
