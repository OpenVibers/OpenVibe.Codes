'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createApprovalAnswer } = require('../server/http/approval-answer');

function deferred() {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}

const drain = async () => { for (let i = 0; i < 16; i++) await Promise.resolve(); };

function setup(get, { wait = '1', ownTask = async () => ({ id: 'task' }), aid = 'approval' } = {}) {
    let now = 0;
    const timers = new Map();
    let serial = 0;
    const clock = {
        now: () => now,
        setTimeout(fn, delay) { const id = ++serial; timers.set(id, { fn, at: now + delay }); return id; },
        clearTimeout(id) { timers.delete(id); },
        async advance(to) {
            await drain();
            for (;;) {
                const next = [...timers.entries()].filter(([, t]) => t.at <= to).sort((a, b) => a[1].at - b[1].at)[0];
                if (!next) break;
                const [id, t] = next;
                timers.delete(id);
                now = t.at;
                t.fn();
                await drain();
            }
            now = to;
            await drain();
        },
    };
    const replies = [];
    const headers = {};
    const res = { set: (key, value) => { headers[key] = value; }, json: (row) => replies.push({ at: now, status: 200, row }) };
    const req = { params: { id: 'task', aid }, query: { wait } };
    const onGet = createApprovalAnswer({
        ownTask, approvalId: /^approval$/,
        approvals: { get, present: (row) => row },
        problem: (req, res, status, code, detail) => replies.push({ at: now, status, code, detail }),
        waitPollMs: 19_500, clock,
    });
    return { clock, headers, replies, timers, result: onGet(req, res) };
}

test('the initial lookup shares the fixed deadline; no known row yields a retryable 503', async () => {
    const initial = deferred();
    const context = setup(() => initial.promise);
    await context.clock.advance(19_999);
    assert.deepEqual(context.replies, []);
    await context.clock.advance(20_000);
    await context.result;
    assert.deepEqual(context.replies.map(({ at, status, code }) => [at, status, code]),
        [[20_000, 503, 'approval.unavailable']]);
    assert.equal(context.headers['Retry-After'], '1');
    initial.resolve({ decision: 'allow' });
    await context.clock.advance(20_500);
    assert.equal(context.replies.length, 1);
    assert.equal(context.timers.size, 0);
});

test('an in-flight refresh cannot return a late decision or lose the last known pending state', async () => {
    const later = deferred();
    const pending = { id: 'approval', decision: null };
    let reads = 0;
    const context = setup(() => (++reads === 1 ? pending : later.promise));
    await context.clock.advance(19_500);
    assert.equal(reads, 2);
    assert.deepEqual(context.replies, []);
    await context.clock.advance(20_000);
    await context.result;
    assert.deepEqual(context.replies, [{ at: 20_000, status: 200, row: pending }]);
    later.resolve({ id: 'approval', decision: 'allow' });
    await context.clock.advance(20_250);
    assert.equal(context.replies.length, 1);
    assert.equal(reads, 2);
    assert.equal(context.timers.size, 0);
});

test('a late lookup rejection is observed without resending or escaping to the server', async () => {
    const later = deferred();
    const pending = { id: 'approval', decision: null };
    let reads = 0;
    const context = setup(() => (++reads === 1 ? pending : later.promise));
    await context.clock.advance(20_000);
    await context.result;
    later.reject(new Error('late database failure'));
    await context.clock.advance(20_250);
    await new Promise((done) => setImmediate(done));
    assert.deepEqual(context.replies, [{ at: 20_000, status: 200, row: pending }]);
    assert.equal(context.timers.size, 0);
});

test('task ownership is checked before any lookup and spends the same budget', async () => {
    const ownership = deferred();
    let reads = 0;
    const context = setup(() => { reads++; }, { ownTask: () => ownership.promise });
    await context.clock.advance(20_000);
    await context.result;
    ownership.resolve({ id: 'task' });
    await context.clock.advance(20_500);
    assert.equal(reads, 0);
    assert.deepEqual(context.replies.map(({ at, status }) => [at, status]), [[20_000, 503]]);
    const foreign = setup(() => { reads++; }, { ownTask: async () => null });
    await foreign.result;
    assert.equal(reads, 0);
    assert.equal(foreign.replies[0].status, 404);
});

test('timely decisions, wait=0, not found, and genuine database failures keep their behavior', async () => {
    const pending = { id: 'approval', decision: null };
    const decided = { id: 'approval', decision: 'allow' };
    let reads = 0;
    const timely = setup(() => (++reads === 1 ? pending : decided));
    await timely.clock.advance(19_500);
    await timely.result;
    assert.deepEqual(timely.replies, [{ at: 19_500, status: 200, row: decided }]);
    assert.equal(timely.timers.size, 0);
    const immediate = setup(() => pending, { wait: '0' });
    await immediate.result;
    assert.deepEqual(immediate.replies, [{ at: 0, status: 200, row: pending }]);
    const missing = setup(() => null);
    await missing.result;
    assert.equal(missing.replies[0].status, 404);
    const invalid = setup(() => { assert.fail('invalid approval ID must not be read'); }, { aid: 'not-an-approval' });
    await invalid.result;
    assert.equal(invalid.replies[0].status, 404);
    const failure = new Error('database failure');
    const failed = setup(async () => { throw failure; });
    await assert.rejects(failed.result, (err) => err === failure);
    assert.deepEqual(failed.replies, []);
    assert.equal(failed.timers.size, 0);
});
