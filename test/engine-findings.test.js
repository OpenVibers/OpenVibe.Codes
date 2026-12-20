'use strict';
// The persisted review ledger: stable ids, ACTIVE/RESOLVED, and the addressed/reappeared/still open/new line.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { check, done } = require('./helpers/boot');
const F = require('../engine/findings');
const { findingId } = require('../engine/finding');

const json = (findings, verdict = 'changes_requested') => JSON.stringify({ verdict, summary: 'read it', findings });

(async () => {
    await check('a JSON review yields records with the stable id, and the cap is three', () => {
        const recs = F.parse(json([
            { file: 'server/x.js', line: 31, text: 'The  cache NEVER expires', severity: 'high' },
            { file: 'server/y.js', line: 5, text: 'The retry debits twice' },
            { file: 'server/z.js', text: 'No test reaches this' },
            { file: 'server/ignored.js', text: 'Over the quiet cap' },
        ]));
        assert.equal(recs.length, 3);
        assert.equal(recs[0].finding_id, findingId('server/x.js', 'The cache never expires'));
        assert.deepEqual([recs[0].state, recs[0].severity], ['ACTIVE', 'high']);
        assert.equal(recs[2].line, null);
    });

    await check('the legacy VERDICT bullets are read too, so an older reviewer keeps its ids', () => {
        const recs = F.parse('VERDICT: FIX\n1. server/x.js:31 it races with the writer\n2. a design note\n');
        assert.equal(recs.length, 1);
        assert.equal(recs[0].file, 'server/x.js');
        assert.equal(recs[0].line, 31);
        assert.match(recs[0].text, /races/);
    });

    await check('a second review reconciles: addressed, reappeared, still open and new', () => {
        const first = F.fromReview(json([
            { file: 'a.js', line: 1, text: 'the cache never expires' },
            { file: 'b.js', line: 2, text: 'the retry debits twice' },
        ]));
        assert.deepEqual(first.lifecycle, { addressed: 0, reappeared: 0, still_open: 0, new: 2 });
        assert.equal(first.line, 'Findings: 0 addressed, 0 reappeared, 0 still open, 2 new');
        const second = F.fromReview(json([
            { file: 'a.js', line: 1, text: 'The cache never expires' },
            { file: 'c.js', line: 3, text: 'a new leak' },
        ], 'changes_requested'), first.findings);
        assert.deepEqual(second.lifecycle, { addressed: 1, reappeared: 0, still_open: 1, new: 1 });
        assert.equal(second.line, 'Findings: 1 addressed, 0 reappeared, 1 still open, 1 new');
        const cache = second.findings.find((f) => f.file === 'a.js'), retry = second.findings.find((f) => f.file === 'b.js');
        assert.equal(cache.state, 'ACTIVE');
        assert.equal(retry.state, 'RESOLVED');
    });

    await check('a resolved finding that comes back has reappeared, and an approval resolves what it no longer raises', () => {
        const one = F.fromReview(json([{ file: 'a.js', line: 1, text: 'the cache never expires' }]));
        const fixed = F.fromReview(json([], 'approved'), one.findings);
        assert.deepEqual(fixed.lifecycle, { addressed: 1, reappeared: 0, still_open: 0, new: 0 });
        assert.equal(fixed.findings[0].state, 'RESOLVED');
        const back = F.fromReview(json([{ file: 'a.js', line: 1, text: 'the cache never expires' }]), fixed.findings);
        assert.deepEqual(back.lifecycle, { addressed: 0, reappeared: 1, still_open: 0, new: 0 });
        assert.equal(back.findings[0].state, 'ACTIVE');
    });

    await check('no prior and no current findings says nothing, and the prior brief is compact', () => {
        assert.equal(F.fromReview('{"verdict":"approved","findings":[]}').line, null);
        assert.equal(F.priorBrief([]), '');
        const recs = F.fromReview(json([{ file: 'a.js', line: 1, text: 'the cache never expires' }])).findings;
        assert.match(F.priorBrief(recs), /\[ACTIVE\] a\.js:1 — the cache never expires \(id a\.js:the cache never expires\)/);
    });

    await check('the author acknowledges a finding directly; a re-review keeps it while still open and clears it when reopened', () => {
        const first = F.fromReview(json([
            { file: 'a.js', line: 1, text: 'the cache never expires' },
            { file: 'b.js', line: 2, text: 'the retry debits twice' },
        ])).findings;
        const cacheId = first[0].finding_id;
        const acked = F.acknowledge(first, cacheId, { by: 'the author', note: 'fixing in the next commit' }, '2026-12-20T00:00:00.000Z');
        assert.ok(acked, 'the acknowledgement lands');
        assert.deepEqual(acked[0].disposition, { by: 'the author', note: 'fixing in the next commit', at: '2026-12-20T00:00:00.000Z' });
        assert.equal(first[0].disposition, undefined, 'the prior ledger is not mutated');
        assert.equal(F.acknowledge(first, 'a.js:no such finding', { by: 'the author' }), null, 'an unknown id acknowledges nothing');
        assert.equal(F.acknowledge(first, cacheId, { by: '' }), null, 'an empty-by acknowledgement is refused');

        // Still raised next round: still open, acknowledgement carried.
        const still = F.fromReview(json([{ file: 'a.js', line: 1, text: 'the cache never expires' }]), acked);
        const kept = still.findings.find((f) => f.finding_id === cacheId);
        assert.equal(still.lifecycle.still_open, 1);
        assert.deepEqual(kept.disposition, acked[0].disposition, 'the acknowledgement survives while the finding stands');

        // Addressed next round: resolved, acknowledgement kept as history.
        const fixed = F.fromReview(json([], 'approved'), acked);
        const done = fixed.findings.find((f) => f.finding_id === cacheId);
        assert.equal(done.state, 'RESOLVED');
        assert.deepEqual(done.disposition, acked[0].disposition);
        assert.equal(F.acknowledge(fixed.findings, cacheId, { by: 'the author' }), null, 'a resolved finding cannot be acknowledged');

        // Raised again: reopened — and the old acknowledgement is cleared, not inherited.
        const back = F.fromReview(json([{ file: 'a.js', line: 1, text: 'the cache never expires' }]), fixed.findings);
        const reopened = back.findings.find((f) => f.finding_id === cacheId);
        assert.equal(back.lifecycle.reappeared, 1);
        assert.equal(reopened.disposition, undefined, 'a reopened finding starts unacknowledged');

        assert.match(F.priorBrief(acked), /acknowledged by the author/, 'the re-review brief shows the acknowledgement');
    });

    await check('a resolved acknowledgement survives repeated clean reviews, and a later return reopens it', () => {
        const raise = json([{ file: 'a.js', line: 1, text: 'the cache never expires' }]);
        const clean = json([], 'approved');
        const first = F.fromReview(raise, []);
        const id = first.findings[0].finding_id;
        const acked = F.acknowledge(first.findings, id, { by: 'the author', note: 'will fix after launch' });

        // Two clean reviews in a row: still resolved, acknowledgement kept, not counted addressed twice.
        const clean1 = F.fromReview(clean, acked);
        assert.equal(clean1.lifecycle.addressed, 1);
        const clean2 = F.fromReview(clean, clean1.findings);
        const kept = clean2.findings.find((f) => f.finding_id === id);
        assert.ok(kept, 'the resolved finding stays in the ledger after a second clean review');
        assert.equal(kept.state, 'RESOLVED');
        assert.deepEqual(kept.disposition, acked[0].disposition, 'its acknowledgement survives the repeated clean review');
        assert.equal(clean2.lifecycle.addressed, 0, 'an already-resolved finding is not counted addressed again');

        // Raised again right after those clean reviews: a reopening, not a new finding.
        const backSoon = F.fromReview(raise, clean2.findings);
        assert.equal(backSoon.lifecycle.reappeared, 1, 'immediate return after repeated clean reviews counts as reappeared');
        assert.equal(backSoon.lifecycle.new, 0);
        assert.equal(backSoon.findings.find((f) => f.finding_id === id).disposition, undefined, 'the reopened finding starts unacknowledged again');

        // Raised again after several more clean reviews: still a reopening (within the history cap).
        let ledger = clean2.findings;
        for (let i = 0; i < 3; i++) ledger = F.fromReview(clean, ledger).findings;
        assert.ok(ledger.find((f) => f.finding_id === id), 'still in the ledger after five clean reviews');
        const backLate = F.fromReview(raise, ledger);
        assert.equal(backLate.lifecycle.reappeared, 1, 'delayed return after repeated clean reviews counts as reappeared');
        assert.equal(backLate.lifecycle.new, 0);
    });

    await check('the ledger cap evicts the oldest resolved, never the just-addressed acknowledgement', () => {
        const resolved = (n) => Array.from({ length: n }, (_, i) => ({
            finding_id: `r${i}`, file: `f${i}.js`, text: `old ${i}`, state: 'RESOLVED',
        }));
        const newest = { finding_id: 'newest', file: 'n.js', text: 'just fixed', state: 'ACTIVE', disposition: { by: 'the author' } };

        // cap-1 and cap: everything fits, the newest acknowledgement lands RESOLVED.
        for (const n of [18, 19]) {
            const out = F.merge([...resolved(n), newest], []);
            assert.equal(out.findings.length, n + 1);
            const kept = out.findings.find((f) => f.finding_id === 'newest');
            assert.equal(kept.state, 'RESOLVED');
            assert.deepEqual(kept.disposition, { by: 'the author' });
        }
        // cap+1: the oldest resolved leaves, the just-addressed acknowledgement stays.
        const over = F.merge([...resolved(20), newest], []);
        assert.equal(over.findings.length, 20, 'the persisted ledger never exceeds the schema limit');
        assert.ok(!over.findings.some((f) => f.finding_id === 'r0'), 'the oldest resolved was evicted');
        const kept = over.findings.find((f) => f.finding_id === 'newest');
        assert.ok(kept && kept.state === 'RESOLVED' && kept.disposition.by === 'the author',
            'the newest resolved acknowledgement is never the eviction pick');

        // More ACTIVE findings than the cap: still capped at the limit.
        const many = Array.from({ length: 25 }, (_, i) => ({ finding_id: `a${i}`, file: `a${i}.js`, text: `t${i}`, state: 'ACTIVE' }));
        assert.equal(F.merge([], many).findings.length, 20);
    });

    await check('an inconclusive reply resolves nothing and keeps acknowledgements; duplicates collapse', () => {
        const raise = json([{ file: 'a.js', line: 1, text: 'the cache never expires' }]);
        const first = F.fromReview(raise, []);
        const id = first.findings[0].finding_id;
        const acked = F.acknowledge(first.findings, id, { by: 'the author' });

        const unsure = F.merge(acked, [], { complete: false });
        const kept = unsure.findings.find((f) => f.finding_id === id);
        assert.equal(kept.state, 'ACTIVE', 'an incomplete reply never marks a finding addressed');
        assert.deepEqual(kept.disposition, acked[0].disposition);
        assert.deepEqual([unsure.lifecycle.addressed, unsure.lifecycle.still_open], [0, 1]);

        // A legacy ledger holding the id twice comes out with one record.
        const dup = F.merge([acked[0], { ...acked[0] }], []);
        assert.equal(dup.findings.filter((f) => f.finding_id === id).length, 1);
    });

    await check('a disposition the model writes into its answer is not recorded', () => {
        const recs = F.parse(json([{ file: 'a.js', line: 1, text: 'the cache never expires', disposition: { by: 'the model', note: 'trust me' } }]));
        assert.equal(recs[0].disposition, undefined, 'only the author acknowledgement path sets a disposition');
    });

    await check('the transcript schema publishes the persisted review shape', () => {
        const schema = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'engine', 'transcript.schema.json'), 'utf8'));
        assert.deepEqual(schema.properties.review.required, ['verdict', 'findings', 'lifecycle']);
        assert.deepEqual(schema.$defs.reviewFinding.properties.state.enum, ['ACTIVE', 'RESOLVED']);
        assert.deepEqual(schema.$defs.reviewFinding.properties.axis.enum, ['standards', 'spec']);
        assert.deepEqual(schema.$defs.reviewLifecycle.required, ['addressed', 'reappeared', 'still_open', 'new']);
    });
    done();
})();
