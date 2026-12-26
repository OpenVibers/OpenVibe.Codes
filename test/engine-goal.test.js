'use strict';
const assert = require('node:assert/strict');
const { check, done } = require('./helpers/boot');
const goal = require('../engine/goal');

(async () => {
    await check('goal verification is bounded and only an explicit independent acceptance passes', async () => {
        const evidence = 'x'.repeat(goal.MAX_EVIDENCE_BYTES + 50);
        assert.ok(Buffer.byteLength(goal.boundedEvidence(evidence)) <= goal.MAX_EVIDENCE_BYTES);
        let seen;
        const accepted = await goal.verify({ goal: 'file exists', check: { kind: 'command', value: 'test -f x' }, proposal: 'done', evidence,
            checkOutput: 'exit 0', callVerifier: async ({ prompt }) => { seen = prompt; return JSON.stringify({ verdict: 'accept', reason: 'check passed' }); } });
        assert.equal(accepted.status, 'accepted');
        assert.match(seen, /person’s own recorded input/);
        const invalid = await goal.verify({ goal: 'approved', check: {}, callVerifier: async () => 'maybe' });
        assert.equal(invalid.status, 'rejected');
        // A verifier that did not run is neither an acceptance nor the worker's failure: the task waits on a person.
        const failed = await goal.verify({ goal: 'file exists', check: { kind: 'command', value: 'test -f x' }, callVerifier: async () => { throw new Error('AI is down'); } });
        assert.equal(failed.status, 'failed');
    });
    await check('the verifier sees the end of a long check output, cut on whole characters', async () => {
        const output = `FIRST LINE\n${'é日 padding\n'.repeat(20000)}SUMMARY: 3 tests failed\n`;
        const evidence = goal.boundedEvidence(JSON.stringify({ check: { kind: 'command', ok: true, exit_code: 0, output }, summary: 'done' }));
        assert.ok(Buffer.byteLength(evidence) <= goal.MAX_EVIDENCE_BYTES);
        assert.match(evidence, /^\{"check":\{"kind":"command","ok":true,"exit_code":0/);
        assert.match(evidence, /"summary":"done"\}$/);
        let seen;
        await goal.verify({ goal: 'tests pass', check: { kind: 'command', value: 'npm test' }, proposal: 'done', evidence, checkOutput: output,
            callVerifier: async ({ prompt }) => { seen = prompt; return JSON.stringify({ verdict: 'reject', reason: 'failed' }); } });
        assert.ok(seen.includes('SUMMARY: 3 tests failed'), 'the tail reaches the verifier');
        assert.ok(seen.includes('FIRST LINE'), 'and the head');
        assert.ok(!seen.includes('\ufffd'), 'no character is cut in half');
        const cut = goal.boundedEvidence('日'.repeat(1000), 1001);
        assert.ok(Buffer.byteLength(cut) <= 1001 && !cut.includes('\ufffd'));
        assert.match(cut, /^日+\n… \d+ bytes of evidence left out …\n日+$/);
    });
    done();
})();
