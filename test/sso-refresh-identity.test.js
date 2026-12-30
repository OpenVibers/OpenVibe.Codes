'use strict';
// asViewer refreshes an expired session once and calls again. When the refreshed session names another person (the
// browser signed in as someone else meanwhile), the call asked for the first person is never sent with the second
// one's token. The real createSso; only Network's token grant and verification are stubbed in-process.
const assert = require('node:assert/strict');
const { createSso } = require('../server/auth/sso');
const { load } = require('../server/config');

const A = 'usr_' + 'A'.repeat(26);
const B = 'usr_' + 'B'.repeat(26);

(async () => {
    const sso = createSso({ config: load({}), keys: {}, log: { warn() {} } });
    let next = null;
    sso.client.tokenGrant = async () => ({ access_token: 'access-' + next, refresh_token: 'refresh-' + next });
    sso.client.verify = async (token) => ({ subject_id: String(token).replace(/^access-/, ''), username: 'fixture' });
    const res = { cookie() {}, clearCookie() {} };
    const reqFor = (subject) => ({
        headers: { cookie: 'ov_refresh=old' }, get: () => '', token: 'access-expired',
        user: { subject_id: subject }, viewer: { kind: 'user', subject, token: 'access-expired' },
    });
    const run = async (req) => {
        const sent = [];
        const outcome = await sso.asViewer(req, res, async (token) => {
            sent.push(token);
            if (token === 'access-expired') throw Object.assign(new Error('expired'), { status: 401 });
            return 'done';
        }).catch((e) => e);
        return { sent, outcome };
    };

    next = B;
    const req = reqFor(A);
    const drift = await run(req);
    assert.deepEqual(drift.sent, ['access-expired'], 'the call is not repeated with the next person\'s token');
    assert.equal(drift.outcome.status, 401);
    assert.equal(drift.outcome.code, 'auth.identity_changed');
    assert.equal(req.viewer.subject, B, 'the request now shows the session it has');

    next = A;
    const same = await run(reqFor(A));
    assert.deepEqual(same.sent, ['access-expired', 'access-' + A]);
    assert.equal(same.outcome, 'done');
    console.log('asViewer: a refresh that names another person is refused; the same person is retried once');
})().catch((err) => { console.error(err); process.exitCode = 1; });
