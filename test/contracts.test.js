'use strict';
/**
 * The released contracts (the pinned openvibe-contracts tag) describe what the code does. Since 0.113.0 the codes
 * service manifest declares the coding-task capabilities (codes.task.*, Contracts 0.162): the developer console moved to
 * OpenVibe.Services, which owns services.release.* and services.app.*, and the codes.* forms are retired. Since 0.232.0
 * it produces codes.task.queued|running|succeeded|failed|cancelled and consumes run.job.*. The harness catalog's rows are the
 * contracts' platform.harness-offer@1 and platform.agent-offer@1 (checked at boot by server/domain/harnesses.js).
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const contracts = require('openvibe-contracts');
const { check, done } = require('./helpers/boot');

(async () => {
    const manifest = contracts.services.get('codes');

    await check('the codes service manifest is released as alpha, live, with the coding-task capabilities', async () => {
        assert.ok(manifest);
        assert.strictEqual(manifest.status, 'alpha');
        assert.deepStrictEqual(manifest.domains, ['openvibe.codes']);
        assert.strictEqual(manifest.exposure.state, 'live');
        // Contracts 0.229.0: a first-party service starts, reads and cancels a person's coding task (http/tasks-api.js)
        // and reads their Action Center items (http/actions-api.js).
        assert.deepStrictEqual(manifest.capabilities, ['codes.task.start', 'codes.task.read', 'codes.task.cancel', 'codes.actions.read', 'codes.config.manage']);
        for (const id of manifest.capabilities) assert.strictEqual(contracts.capabilities.get(id).status, 'active', id);
        const range = manifest.contractRanges['openvibe-contracts'];
        assert.ok(require('openvibe-sdk/core').satisfiesRange(require('openvibe-contracts/package.json').version, range));
    });

    await check('the console\'s codes.* names are retired, each with its services.* replacement', async () => {
        for (const id of ['codes.release.read', 'codes.release.manage', 'codes.resource.read']) {
            assert.strictEqual(contracts.capabilities.get(id).status, 'retired', id);
        }
        for (const id of ['services.release.read', 'services.release.manage']) {
            const c = contracts.capabilities.get(id);
            assert.ok(c && c.status === 'active' && c.owner === 'services', id);
        }
    });

    await check('nothing here guards or emits a console name any more', async () => {
        const files = [];
        const walk = (dir) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const f = path.join(dir, e.name); if (e.isDirectory()) walk(f); else if (f.endsWith('.js')) files.push(f); } };
        walk(path.join(__dirname, '..', 'server'));
        for (const f of files) {
            const text = fs.readFileSync(f, 'utf8');
            assert.ok(!/codes\.(release|resource|app)\.|codes\.moderation\.action|requireCapability/.test(text), `${path.relative(path.join(__dirname, '..'), f)} still names the console`);
        }
    });

    await check('every codes.task.* payload validates against the pinned contracts, and the manifest names the topics', async () => {
        const contracts = require('openvibe-contracts');
        const { TOPICS, UPDATED_TOPIC, payloadOf } = require('../server/events/outbox');
        const row = { id: 'tsk_01J8Z3Q4R5S6T7V8W9X0Y1Z2A3', agent: 'claude', repo: 'https://github.com/OpenVibers/OpenVibe.Codes.git',
            started_at: '2026-10-28T16:00:00.000Z', finished_at: null, error: null, result: null };
        const rows = [
            { ...row, state: 'queued', started_at: null },
            { ...row, state: 'placed' },
            { ...row, state: 'succeeded', finished_at: new Date('2026-10-28T16:04:00Z'), result: { cost_usd: 0.42, files: ['a.js', 'b.js'] } },
            { ...row, state: 'expired', finished_at: '2026-10-28T17:00:00.000Z', error: 'run.job_expired: no machine took the job' },
            { ...row, state: 'cancelled', repo: 'not a url', agent: null },
        ];
        for (const r of rows) {
            const payload = payloadOf(r);
            const topic = `codes.task.${payload.state}`;
            assert.ok(TOPICS.includes(topic), topic);
            const v = contracts.validate(topic, payload);
            assert.ok(v.valid, `${topic}: ${JSON.stringify(v.errors)}`);
        }
        assert.strictEqual(payloadOf(rows[2]).repo, 'OpenVibers/OpenVibe.Codes');
        assert.strictEqual(payloadOf(rows[2]).files_changed, 2);
        const manifest = require('openvibe-contracts/manifests/services/codes.json');
        // The released manifest may name more than the five state topics (codes.task.updated joined them in
        // OpenVibe.Contracts 0.416.0); every topic the code publishes must be named there.
        for (const topic of [...TOPICS, UPDATED_TOPIC]) assert.ok(manifest.eventsProduced.includes(topic), topic);
        assert.ok(manifest.eventsConsumed.includes('run.job.succeeded') && manifest.eventsConsumed.includes('network.account.deleted'));
        assert.ok(!fs.existsSync(path.join(__dirname, '..', 'docs', 'contracts-proposal')), 'the proposal moved to Contracts 0.232.0');
    });

    await check('ai.activity is published only once the pinned manifest names it: until then the publisher holds it', async () => {
        // OpenVibe.Events lets codes publish a type outside codes.* only when the codes manifest names it
        // (eventsProduced). ai.activity is named on Contracts main (OpenVibe.Contracts#560); the publisher follows the
        // pin, so the same check holds before the release (held) and after the bump (published).
        const outbox = require('../server/events/outbox');
        const named = require('openvibe-contracts/manifests/services/codes.json').eventsProduced.includes('ai.activity');
        assert.strictEqual(outbox.ACTIVITY_TOPIC, 'ai.activity');
        assert.strictEqual(outbox.ACTIVITY_DECLARED, named, 'the publisher sends ai.activity exactly when the pinned manifest names it');
        assert.strictEqual(outbox.declaresActivity({ services: { get: () => ({ eventsProduced: ['codes.task.updated', 'ai.activity'] }) } }), true);
        assert.strictEqual(outbox.declaresActivity({ services: { get: () => ({ eventsProduced: ['codes.task.updated'] }) } }), false);
        assert.strictEqual(outbox.declaresActivity({ services: { get: () => { throw new Error('no such manifest'); } } }), false, 'no manifest: held');
        const v = contracts.validate('ai.activity@1', { kind: 'coding_task', site: 'codes', at: '2026-12-21T10:04:00.000Z', counts: { actions: 1, minutes: 3 }, actor: null });
        assert.ok(v.valid, `ai.activity@1: ${JSON.stringify(v.errors)}`);
    });

    done();
})();
