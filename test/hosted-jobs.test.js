'use strict';
/**
 * Hosted coding jobs (plan 271): off by default; the owner alone starts one; a job needs a dollar budget within the
 * cap; only a harness metered by OpenVibe.AI is admitted, and AI must confirm that it reserves the budget before each
 * request before Run ever sees the job; the same idempotency key is the same job, through a lost reply, a retry, a stop
 * and the switch turned off; "hosted" is what Run's authorized answer proves; and the receipt only moves forward, says
 * unknown when it is, survives the token's expiry and is final only once the counters can no longer change.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');
const { createRunClient } = require('../server/domain/run-client');

const PROJECT = 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1';
const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((n) => [n, x[n]])) : x));

(async () => {
    // A stand-in for OpenVibe.AI: the run budgets Codes registers, and what each run spent (set by the test).
    const budgets = new Map();
    const puts = [];
    const spent = new Map();
    const gone = new Set();
    const tokenOfTask = new Map();   // codes:<hosted job id> → the jti AI was last asked to register for it
    const ai = { refuse: false, spent: 0.42, unreadable: false, confirm: true, echoUsd: null, hold: null };
    const aiServer = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', async () => {
            // A slow AI: a budget registration is answered only once the test lets it go.
            if (req.method === 'PUT' && ai.hold) { const h = ai.hold; ai.hold = null; h.arrived(); await h.released; }
            const send = (status, doc) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(doc)); };
            if (req.url.startsWith('/api/v1/credentials')) return send(200, { keys: [] });
            const jti = decodeURIComponent(req.url.split('/').pop());
            if (req.method === 'PUT') {
                if (ai.refuse) return send(500, { title: 'down' });
                const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
                puts.push(body);
                if (body.task_ref) tokenOfTask.set(body.task_ref, jti);
                budgets.set(jti, body);
                // Today's AI answers no admission; the AI this job needs confirms the reservation it was asked for.
                return send(200, { jti, budget_usd: ai.echoUsd != null ? ai.echoUsd : body.budget_usd, budget_tokens: null, expires_at: body.expires_at, ...(ai.confirm && body.admission ? { admission: body.admission } : {}) });
            }
            if (ai.unreadable) return send(503, { title: 'down' });
            // A budget AI does not hold (never registered, or gone after the token expired) answers zeros and no budget.
            if (!budgets.has(jti) || gone.has(jti)) return send(200, { jti, budget_usd: null, budget_tokens: null, spent_usd: 0, spent_tokens: 0, reached: false, expires_at: null });
            return send(200, { jti, budget_usd: budgets.get(jti).budget_usd, budget_tokens: null, spent_usd: spent.has(jti) ? spent.get(jti) : ai.spent, spent_tokens: 1200, reached: false });
        });
    });
    await new Promise((r) => aiServer.listen(0, '127.0.0.1', r));
    const aiUrl = `http://127.0.0.1:${aiServer.address().port}`;

    // A stand-in for OpenVibe.Run with its idempotency: the same key and body is the first job, another body is 409
    // naming it. `lose` drops the reply of that many sends after Run took them; views are the jobs as read answers them.
    const submitted = [];
    const cancels = [];
    const byKey = new Map();
    const views = new Map();
    // `refuseAfterLost`: the send after a lost reply is refused (Run is busy, or Codes' token for Run fails) without Run
    // looking at it: the job the lost reply was about is still there.
    const runMode = { lose: 0, loseCancel: false, readOther: false, refuseAfterLost: null, lostOnce: false };
    let seq = 0;
    const lost = () => Object.assign(new Error('OpenVibe.Run did not answer: The operation was aborted due to timeout'), { status: 503, code: 'run.unavailable' });
    const run = {
        enabled: true,
        async submit(req) {
            // As Run's own client does: the check runs before anything leaves Codes, and a no is unsent.
            if (req.beforeSend && !await req.beforeSend()) throw Object.assign(new Error('not admitted'), { status: 409, code: 'run.submit_not_admitted', unsent: true });
            submitted.push(req);
            if (runMode.refuseAfterLost && runMode.lostOnce) { const e = runMode.refuseAfterLost; runMode.refuseAfterLost = null; throw e; }
            let first = byKey.get(req.key);
            if (first && canon(first.args) !== canon(req.args)) {
                throw Object.assign(new Error(`idempotency_key ${req.key} was first used by ${first.job.id} with a different body`), { status: 409, code: 'run.idempotency.conflict' });
            }
            if (!first) {
                seq += 1;
                first = { args: req.args, job: { id: `job_01J8Z3Q4R5S6T7V8W9X0Y1Z${String(seq).padStart(3, '0')}`, state: 'queued', args: { task_id: req.args.task_id } } };
                byKey.set(req.key, first);
            }
            if (runMode.lose > 0) { runMode.lose -= 1; runMode.lostOnce = true; throw lost(); }
            return first.job;
        },
        async read(jobId) {
            if (runMode.readOther) return { id: 'job_01J8Z3Q4R5S6T7V8W9X0Y1Z999', state: 'succeeded' };
            return views.get(jobId) || { id: jobId, state: 'queued' };
        },
        async cancel(jobId) {
            cancels.push(jobId);
            if (runMode.loseCancel) throw lost();
            const v = { ...(views.get(jobId) || { id: jobId }), state: 'cancelled' };
            views.set(jobId, v);
            return v;
        },
        async streamUrl() { throw new Error('not used'); },
    };
    const env = { CODES_AI_URL: aiUrl, CODES_AI_INTERNAL_URL: aiUrl };
    const off = await boot({ run, env });
    const t = await boot({ run, env: { ...env, CODES_HOSTED_JOBS: '1', CODES_HOSTED_MAX_USD: '2', CODES_HOSTED_MAX_MINUTES: '20' } });
    let keys = 0;
    const body = (over = {}) => ({ idempotency_key: `owner-try-${String((keys += 1)).padStart(4, '0')}`, project: PROJECT, repo: 'https://github.com/octocat/Hello-World', prompt: 'Add a line to the README.', budget: { usd: 1, minutes: 10 }, ...over });
    const db = t.ctx.store.db;
    const rowOf = (id) => db.one('SELECT * FROM codes_hosted_jobs WHERE id = $1', [id]);
    const jobOf = async (id) => (await rowOf(id)).job_id;
    const tokensOf = async (id) => { const v = (await rowOf(id)).tokens; return Array.isArray(v) ? v : JSON.parse(v); };
    const tokenOf = (id) => ({ jti: tokenOfTask.get(`codes:${id}`) });

    try {
        await check('off by default: nothing is listed and nothing starts', async () => {
            const owner = off.network.addUser('ola', { role: 'owner' });
            const list = await off.get('/api/v1/admin/hosted-jobs', { as: owner });
            assert.strictEqual(list.status, 200);
            assert.deepStrictEqual(list.json(), { enabled: false, max_usd: 2, max_minutes: 30, jobs: [] });
            const r = await off.get('/api/v1/admin/hosted-jobs', { as: owner, json: body() });
            assert.strictEqual(r.status, 409);
            assert.strictEqual(r.json().code, 'codes.hosted_off');
            assert.strictEqual(submitted.length, 0);
        });

        const owner = t.network.addUser('ola', { role: 'owner' });
        const start = (b, as = owner) => t.get('/api/v1/admin/hosted-jobs', { as, json: b });
        const settle = async (id, as = owner) => {
            const r = await t.get(`/api/v1/admin/hosted-jobs/${id}/settle`, { as, method: 'POST' });
            assert.strictEqual(r.status, 200, r.text);
            return r.json();
        };
        const hostedJob = (id, over = {}) => ({
            id, state: 'succeeded', requirements: { trust: ['first-party'] }, placement: { node: 'dev_hosted01', provider: null, region: null },
            timings: { created_at: '2026-12-22T10:00:00Z', placed_at: '2026-12-22T10:00:01Z', started_at: '2026-12-22T10:00:02Z', finished_at: '2026-12-22T10:05:00Z' },
            usage: { seconds: 298, wall_ms: 298000, cpu_ms: null, mem_peak_bytes: null }, ...over,
        });

        await check('only the owner starts one', async () => {
            const ada = t.network.addUser('ada');
            const r = await start(body(), ada);
            assert.strictEqual(r.status, 403);
            assert.strictEqual((await t.get('/api/v1/admin/hosted-jobs', { json: body() })).status, 401);
            assert.strictEqual(submitted.length, 0);
        });

        await check('no budget, one past the cap, or no idempotency key is refused before anything is minted or submitted', async () => {
            for (const budget of [undefined, { usd: 0 }, { usd: 2.5 }, { usd: 1, minutes: 21 }]) {
                const r = await start(body({ budget }));
                assert.strictEqual(r.status, 422, JSON.stringify(budget));
                assert.strictEqual(r.json().code, 'codes.hosted_budget');
            }
            const r = await start(body({ idempotency_key: undefined }));
            assert.strictEqual(r.status, 422);
            assert.strictEqual(r.json().code, 'codes.hosted_key');
            assert.strictEqual(budgets.size, 0);
            assert.strictEqual(submitted.length, 0);
        });

        // capped-provider-admission
        await check('capped-provider-admission: only a metered harness, and only a budget AI reserves before each request', async () => {
            // A harness whose requests go through another meter (deepseek rides the Exchange) is not admitted at all.
            let r = await start(body({ agent: 'deepseek' }));
            assert.strictEqual(r.status, 422, r.text);
            assert.strictEqual(r.json().code, 'codes.hosted_unmetered');
            assert.strictEqual(budgets.size, 0, 'nothing minted');

            // AI registers the budget but only checks it after the fact: simultaneous requests near the cap would
            // all pass, so the job is refused and Run never sees it.
            ai.confirm = false;
            r = await start(body());
            ai.confirm = true;
            assert.strictEqual(r.status, 503, r.text);
            assert.strictEqual(r.json().code, 'run_token.unmetered');
            assert.strictEqual(puts[puts.length - 1].admission, 'reserve', 'the reservation is asked for');
            // AI answers another budget than the one asked: not this job's cap.
            ai.echoUsd = 5;
            r = await start(body());
            ai.echoUsd = null;
            assert.strictEqual(r.status, 503);
            assert.strictEqual(r.json().code, 'run_token.unmetered');
            // AI cannot register it at all.
            ai.refuse = true;
            r = await start(body());
            ai.refuse = false;
            assert.strictEqual(r.status, 503);
            assert.strictEqual(submitted.length, 0, 'never submitted');
            const rows = await db.many("SELECT state, job_id FROM codes_hosted_jobs ORDER BY created_at");
            assert.ok(rows.length === 3 && rows.every((x) => x.state === 'refused' && x.job_id === null), JSON.stringify(rows));

            // Admitted: the reservation confirmed, every model request sent to OpenVibe.AI and nowhere else.
            r = await start(body());
            assert.strictEqual(r.status, 201, r.text);
            const out = r.json();
            assert.ok(/^hjb_/.test(out.id));
            assert.strictEqual(out.jti, undefined, 'the token id is never answered');
            assert.strictEqual(out.tokens, undefined);
            const registered = puts[puts.length - 1];
            assert.deepStrictEqual([registered.budget_usd, registered.admission, registered.task_ref], [1, 'reserve', `codes:${out.id}`]);
            assert.strictEqual(submitted.length, 1);
            const sent = submitted[0];
            assert.strictEqual(sent.hosted, true);
            assert.strictEqual(sent.node, undefined, 'never pinned to a machine');
            assert.strictEqual(sent.key, out.id);
            assert.strictEqual(sent.limits.wall_ms, 10 * 60_000);
            assert.strictEqual(sent.args.agent, 'openvibe-ai');
            assert.strictEqual(sent.args.limits.usd, 1);
            assert.ok(Object.keys(sent.args.env).every((k) => !/EXCHANGE/.test(k)), Object.keys(sent.args.env).join());
            assert.ok(String(sent.args.env.OPENVIBE_AI_URL).startsWith(`${aiUrl}/`));
            assert.strictEqual(sent.subject, owner.subject);
        });

        // recover-start-and-results
        let lostId;
        await check('recover-start-and-results: a lost reply is the same job, found again by a retry; a stop waits for it', async () => {
            const b = body();
            // Run took the job, and neither its answer nor the answer to the same body again arrived.
            runMode.lose = 2;
            const before = byKey.size;
            let r = await start(b);
            assert.strictEqual(r.status, 202, r.text);
            lostId = r.json().id;
            assert.strictEqual(r.json().state, 'submit_unknown', 'never "failed": the job may be running');
            assert.strictEqual(byKey.size, before + 1, 'one job at Run');
            // A stop asked for while the job is unknown is kept, not lost.
            r = await t.get(`/api/v1/admin/hosted-jobs/${lostId}/stop`, { as: owner, method: 'POST' });
            assert.strictEqual(r.status, 200, r.text);
            assert.ok(r.json().stop_requested_at);
            assert.strictEqual(cancels.length, 0);
            // The settlement of a job Run never named still reads the money its token could spend, never within.
            ai.spent = 0.1;
            assert.strictEqual((await settle(lostId)).verdict, 'pending');
            // The retry: the same key and body. A new admitted token goes under the same Run key; Run says the key
            // was first used by the job; Codes reads it (authorized) and adopts it. Still one job, and the stop is sent.
            const sends = submitted.length;
            r = await start(b);
            assert.strictEqual(r.status, 200, r.text);
            const out = r.json();
            assert.strictEqual(out.id, lostId);
            assert.strictEqual(out.created, false);
            assert.strictEqual(out.job_id, byKey.get(lostId).job.id);
            assert.strictEqual(submitted.length, sends + 1);
            assert.strictEqual(byKey.size, before + 1, 'still one job at Run');
            assert.deepStrictEqual(cancels, [out.job_id], 'the stop asked for earlier is sent now');
            assert.strictEqual(out.state, 'cancelled');
            assert.strictEqual((await tokensOf(lostId)).length, 2, 'both tokens are part of the bill');
            // Another intent under the same key is refused.
            r = await start({ ...b, prompt: 'Something else.' });
            assert.strictEqual(r.status, 409);
            assert.strictEqual(r.json().code, 'codes.hosted_intent_conflict');
            // A reply lost once: the same body at once is answered the same job.
            runMode.lose = 1;
            r = await start(body());
            assert.strictEqual(r.status, 201, r.text);
            assert.ok(r.json().job_id);
            assert.strictEqual(byKey.get(r.json().id).job.id, r.json().job_id);
        });

        await check('recover-start-and-results: a refusal of the resend after a lost reply leaves the job unknown, never failed', async () => {
            const refusals = [
                Object.assign(new Error('too many requests'), { status: 429, code: 'run.rate_limited' }),
                Object.assign(new Error('OpenVibe.Run did not answer: no token'), { status: 503, code: 'run.unavailable', unsent: true }),
            ];
            for (const refusal of refusals) {
                const b = body();
                runMode.lose = 1; runMode.lostOnce = false; runMode.refuseAfterLost = refusal;
                let r = await start(b);
                runMode.lostOnce = false;
                assert.strictEqual(r.status, 202, `${refusal.code}: ${r.text}`);
                const id = r.json().id;
                assert.strictEqual(r.json().state, 'submit_unknown', 'Run took the first body: the job may be running');
                assert.ok(byKey.has(id), 'Run holds the job');
                // The stop is kept for it, and the retry finds the job and sends the stop.
                r = await t.get(`/api/v1/admin/hosted-jobs/${id}/stop`, { as: owner, method: 'POST' });
                assert.ok(r.json().stop_requested_at, r.text);
                r = await start(b);
                assert.strictEqual(r.status, 200, r.text);
                assert.strictEqual(r.json().job_id, byKey.get(id).job.id);
                assert.strictEqual(r.json().state, 'cancelled');
            }
        });

        // A start held while AI registers its budget; `during` runs then, with the row as it is.
        const holdStart = async (b, during) => {
            let release;
            const released = new Promise((res) => { release = res; });
            const arrived = new Promise((res) => { ai.hold = { arrived: res, released }; });
            const pending = start(b);
            await arrived;
            const row = await db.one('SELECT * FROM codes_hosted_jobs WHERE subject = $1 AND intent_key = $2', [owner.subject, b.idempotency_key]);
            await during(row);
            release();
            return { row, r: await pending };
        };

        await check('stop-before-send: a stop asked for while the budget is registered keeps the job from Run', async () => {
            // Every kind of Run client: Run's own (its check runs after its sign-in, the last step before the request), a
            // stand-in with the same hook, and one without it.
            const runPosts = [];
            const real = createRunClient({ config: { oauth: { clientId: 'codes', clientSecret: 'codes-secret' }, networkInternalUrl: t.network.url, run: { url: 'http://run.test' } },
                fetchImpl: async (url, init) => {
                    if (String(url).startsWith(t.network.url)) return fetch(url, init);
                    runPosts.push(url);
                    return new Response(JSON.stringify({ job: { id: 'job_01J8Z3Q4R5S6T7V8W9X0Y1ZR01', state: 'queued' } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
                } });
            const submit = run.submit;
            for (const hook of ['client', true, false]) {
                if (hook) run.admitsBeforeSubmit = true;
                if (hook === 'client') run.submit = real.submit;
                try {
                    const sends = submitted.length;
                    const { row, r } = await holdStart(body(), async (held) => {
                        assert.strictEqual(held.state, 'starting');
                        const s = await t.get(`/api/v1/admin/hosted-jobs/${held.id}/stop`, { as: owner, method: 'POST' });
                        assert.strictEqual(s.status, 200, s.text);
                    });
                    assert.strictEqual(submitted.length, sends, `hook ${hook}: a stopped job is never sent to Run`);
                    assert.ok(!byKey.has(row.id));
                    assert.strictEqual(r.status, 201, r.text);
                    assert.deepStrictEqual([r.json().state, r.json().job_id], ['cancelled', null]);
                    // The same key again is the same stopped job, never a new send; settling it bills nothing.
                    const again = await start({ ...body(), idempotency_key: row.intent_key });
                    assert.deepStrictEqual([again.status, again.json().state], [200, 'cancelled']);
                    const out = await settle(row.id);
                    assert.deepStrictEqual([out.state, out.verdict, out.final], ['cancelled', null, false]);
                    assert.strictEqual(submitted.length, sends);
                    assert.strictEqual((await t.get(`/api/v1/admin/hosted-jobs/${row.id}/stop`, { as: owner, method: 'POST' })).json().state, 'cancelled');
                    assert.deepStrictEqual(runPosts, [], 'nothing reached Run');
                } finally { delete run.admitsBeforeSubmit; run.submit = submit; }
            }
            // Not stopped: the check lets the job go, as before.
            run.admitsBeforeSubmit = true;
            try {
                const r = await start(body());
                assert.strictEqual(r.status, 201, r.text);
                assert.ok(r.json().job_id);
            } finally { delete run.admitsBeforeSubmit; }
        });

        await check('stop-before-send: a row erased, or one that cannot be read, is never sent', async () => {
            const sends = submitted.length;
            let { r } = await holdStart(body(), (held) => db.exec('DELETE FROM codes_hosted_jobs WHERE id = $1', [held.id]));
            assert.strictEqual(r.status, 404, r.text);
            let row;
            ({ row, r } = await holdStart(body(), async (held) => {
                const maybe = db.maybe;
                db.maybe = async (sql, params, ...rest) => {
                    if (/^SELECT \* FROM codes_hosted_jobs WHERE id = \$1$/.test(sql) && params[0] === held.id) { db.maybe = maybe; throw new Error('connection terminated'); }
                    return maybe.call(db, sql, params, ...rest);
                };
            }));
            assert.strictEqual(r.status, 503, r.text);
            assert.strictEqual(r.json().code, 'codes.hosted_unchecked');
            assert.strictEqual((await rowOf(row.id)).state, 'failed', 'nothing sent, nothing created');
            assert.strictEqual(submitted.length, sends, 'nothing was sent');
        });

        await check('recover-start-and-results: two retries at once: a lost answer never undoes the job the other found', async () => {
            runMode.lose = 2;
            const b = body();
            const id = (await start(b)).json().id;
            assert.strictEqual((await rowOf(id)).state, 'submit_unknown');
            // Retry C's sends: the first waits, then both are lost. Retry B, meanwhile, finds the job.
            const submit = run.submit;
            let calls = 0;
            let release;
            const gate = new Promise((res) => { release = res; });
            let arrived;
            const atRun = new Promise((res) => { arrived = res; });
            run.submit = async (req) => {
                calls += 1;
                if (calls === 1) { arrived(); await gate; throw lost(); }
                if (calls === 3) throw lost();
                return submit.call(run, req);
            };
            try {
                const c = start(b);
                await atRun;
                const rb = await start(b);
                assert.strictEqual(rb.json().job_id, byKey.get(id).job.id, rb.text);
                release();
                const rc = await c;
                assert.strictEqual(calls, 3);
                assert.deepStrictEqual([rc.json().job_id, rc.json().state], [byKey.get(id).job.id, 'queued'], rc.text);
                assert.strictEqual((await rowOf(id)).state, 'queued');
            } finally { run.submit = submit; }
        });

        await check('recover-start-and-results: a start that died after Run took the job is found again, and its token is billed', async () => {
            // The write of Run's answer fails (Codes restarted, the database went away): the row stays `starting`.
            const deadStart = async (b) => {
                const one = db.one;
                db.one = async (sql, ...rest) => { if (/SET job_id = \$2/.test(sql)) { db.one = one; throw new Error('connection terminated'); } return one.call(db, sql, ...rest); };
                const r = await start(b);
                db.one = one;
                assert.strictEqual(r.status, 503, r.text);
                return db.one('SELECT * FROM codes_hosted_jobs WHERE subject = $1 AND intent_key = $2', [owner.subject, b.idempotency_key]);
            };
            const age = (id) => db.exec(`UPDATE codes_hosted_jobs SET created_at = created_at - interval '11 minutes' WHERE id = $1`, [id]);
            const b = body();
            const row = await deadStart(b);
            assert.strictEqual(row.state, 'starting');
            assert.ok(byKey.has(row.id), 'Run holds the job');
            // Still within the time a start can take: it may be in flight, and is answered as it is.
            let r = await start(b);
            assert.deepStrictEqual([r.status, r.json().state], [200, 'starting']);
            // Past it: the start died, the retry finds the job (still one) and both tokens are part of the bill.
            await age(row.id);
            const jobs = byKey.size;
            r = await start(b);
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.json().job_id, byKey.get(row.id).job.id);
            assert.strictEqual(byKey.size, jobs, 'no second job');
            assert.strictEqual((await tokensOf(row.id)).length, 2);

            // Settled without a retry: the token that may be the job's is read, never left unbilled.
            const other = await deadStart(body());
            await age(other.id);
            spent.set(tokenOf(other.id).jti, 0.3);
            const out = await settle(other.id);
            assert.deepStrictEqual([out.state, out.verdict, out.spent_usd], ['submit_unknown', 'pending', 0.3]);
        });

        await check('recover-start-and-results: off stops new jobs, never the stop, the list or the settlement of running ones', async () => {
            const r0 = await start(body());
            const id = r0.json().id;
            const jobId = r0.json().job_id;
            views.set(jobId, hostedJob(jobId, { state: 'running' }));
            t.ctx.config.hosted.enabled = false;
            try {
                assert.strictEqual((await start(body())).json().code, 'codes.hosted_off');
                const list = (await t.get('/api/v1/admin/hosted-jobs', { as: owner })).json();
                assert.ok(list.jobs.some((j) => j.id === id), 'still listed');
                // The stop's answer is lost: the stop stays asked for, and settling sends it again until Run confirms.
                runMode.loseCancel = true;
                let r = await t.get(`/api/v1/admin/hosted-jobs/${id}/stop`, { as: owner, method: 'POST' });
                assert.strictEqual(r.status, 200, r.text);
                assert.ok(r.json().stop_requested_at);
                assert.strictEqual(r.json().state, 'queued');
                runMode.loseCancel = false;
                const out = await settle(id);
                assert.strictEqual(out.state, 'cancelled');
                assert.strictEqual(cancels.filter((c) => c === jobId).length, 2);
                assert.ok(out.verdict, 'an ended job is settled while off');
                // A job of another person is not this owner's to stop or settle.
                const ole = t.network.addUser('ole', { role: 'owner' });
                r = await t.get(`/api/v1/admin/hosted-jobs/${id}/settle`, { as: ole, method: 'POST' });
                assert.strictEqual(r.status, 404);
                r = await t.get(`/api/v1/admin/hosted-jobs/${id}/stop`, { as: ole, method: 'POST' });
                assert.strictEqual(r.status, 404);
            } finally {
                t.ctx.config.hosted.enabled = true;
                runMode.loseCancel = false;
            }
        });

        await check('recover-start-and-results: only Run\'s answer about this job is taken as its result', async () => {
            const r0 = await start(body());
            const id = r0.json().id;
            runMode.readOther = true;
            const out = await settle(id);
            runMode.readOther = false;
            assert.strictEqual(out.state, 'queued', 'another job\'s state is not this one\'s');
            assert.strictEqual(out.hosted, false);
            assert.strictEqual(out.verdict, null);
        });

        // settlement-monotonic-final
        await check('settlement-monotonic-final: unknown stays unknown, the receipt only rises, and final is final', async () => {
            const r0 = await start(body());
            const id = r0.json().id;
            const jobId = r0.json().job_id;
            const token = tokenOf(id);
            views.set(jobId, hostedJob(jobId, { state: 'running', timings: { ...hostedJob(jobId).timings, finished_at: null } }));
            let out = await settle(id);
            assert.strictEqual(out.verdict, null, 'a running job is not settled');
            assert.strictEqual(out.hosted, true);

            views.set(jobId, hostedJob(jobId));
            // AI holds no budget for the token (gone, or never there): its zeros are not a reading.
            gone.add(token.jti);
            out = await settle(id);
            assert.strictEqual(out.verdict, 'unread', 'no budget at AI is unknown, never within');
            assert.strictEqual(out.spent_usd, null);
            gone.delete(token.jti);
            ai.unreadable = true;
            assert.strictEqual((await settle(id)).verdict, 'unread');
            ai.unreadable = false;

            // A partial bill: read, inside, but not final while a request may still add to it.
            spent.set(token.jti, 0.42);
            out = await settle(id);
            assert.deepStrictEqual([out.verdict, out.final, out.spent_usd, out.run_seconds], ['pending', false, 0.42, 298]);
            assert.strictEqual(out.evidence.node, 'dev_hosted01');
            const v1 = out.receipt_version;
            // A late, higher counter is taken, and the receipt's version moves.
            spent.set(token.jti, 0.6);
            out = await settle(id);
            assert.strictEqual(out.spent_usd, 0.6);
            assert.ok(out.receipt_version > v1);
            const v2 = out.receipt_version;
            // An older, lower counter and an older Run state never take it back.
            spent.set(token.jti, 0.42);
            views.set(jobId, hostedJob(jobId, { state: 'running', usage: { seconds: 100 } }));
            out = await settle(id);
            assert.deepStrictEqual([out.spent_usd, out.state, out.run_seconds, out.receipt_version], [0.6, 'succeeded', 298, v2]);
            views.set(jobId, hostedJob(jobId));

            // The token expired and AI's row is gone: the receipt keeps what it read, and is not final.
            const past = new Date(Date.now() - 60 * 60_000).toISOString();
            await db.exec('UPDATE codes_hosted_jobs SET tokens = $2::jsonb WHERE id = $1', [id, JSON.stringify([{ ...(await tokensOf(id))[0], expires_at: past }])]);
            gone.add(token.jti);
            out = await settle(id);
            assert.deepStrictEqual([out.spent_usd, out.verdict, out.final], [0.6, 'pending', false]);
            gone.delete(token.jti);
            // Read after the expiry and its grace: final and within, with when it settled.
            spent.set(token.jti, 0.6);
            out = await settle(id);
            assert.deepStrictEqual([out.verdict, out.final, out.spent_usd], ['within', true, 0.6]);
            assert.ok(out.settled_at);
            const vf = out.receipt_version;
            // A final receipt never changes.
            spent.set(token.jti, 1.5);
            out = await settle(id);
            assert.deepStrictEqual([out.verdict, out.spent_usd, out.receipt_version], ['within', 0.6, vf]);
        });

        await check('a bill past the budget, or a run past its minutes, is over', async () => {
            let r0 = await start(body());
            let token = tokenOf(r0.json().id);
            views.set(r0.json().job_id, hostedJob(r0.json().job_id));
            spent.set(token.jti, 1.07);
            assert.strictEqual((await settle(r0.json().id)).verdict, 'over');
            r0 = await start(body());
            token = tokenOf(r0.json().id);
            spent.set(token.jti, 0.42);
            views.set(r0.json().job_id, hostedJob(r0.json().job_id, { usage: { seconds: 11 * 60 + 30 } }));
            assert.strictEqual((await settle(r0.json().id)).verdict, 'over');
        });

        await check('a job Run placed on a person\'s own machine, or never started, is not hosted', async () => {
            for (const [over, why] of [[{ requirements: { trust: ['user-owned'] } }, 'not_hosted_trust'], [{ placement: null }, 'not_placed'], [{ timings: { ...hostedJob('x').timings, started_at: null } }, 'never_started']]) {
                const r0 = await start(body());
                views.set(r0.json().job_id, hostedJob(r0.json().job_id, over));
                const out = await settle(r0.json().id);
                assert.strictEqual(out.hosted, false, why);
                assert.strictEqual(out.evidence.why, why);
            }
        });

        await check('the owner\'s list shows the jobs, without a token id', async () => {
            const out = (await t.get('/api/v1/admin/hosted-jobs', { as: owner })).json();
            assert.strictEqual(out.enabled, true);
            assert.ok(out.jobs.length > 5);
            assert.ok(out.jobs.every((j) => !('jti' in j) && !('tokens' in j) && !('intent_hash' in j)));
            const text = JSON.stringify(out);
            for (const jti of budgets.keys()) assert.ok(!text.includes(jti));
        });

        await check('another owner\'s newer jobs never push this owner\'s out of the list', async () => {
            const mine = (await start(body())).json().id;
            const oda = t.network.addUser('oda', { role: 'owner' });
            for (let i = 0; i < 60; i += 1) {
                await db.exec(`INSERT INTO codes_hosted_jobs (id, subject, project_id, intent_key, intent_hash, agent, budget_usd, budget_minutes, state, created_at)
                    VALUES ($1, $2, $3, $4, 'x', 'openvibe-ai', 1, 10, 'refused', now() + interval '1 hour')`, [`hjb_oda${String(i).padStart(4, '0')}`, oda.subject, PROJECT, `oda-key-${String(i).padStart(4, '0')}`]);
            }
            const out = (await t.get('/api/v1/admin/hosted-jobs', { as: owner })).json();
            assert.ok(out.jobs.some((j) => j.id === mine), 'the owner\'s newest job is listed');
            assert.ok(out.jobs.length > 1 && out.jobs.every((j) => j.subject === owner.subject));
            const theirs = (await t.get('/api/v1/admin/hosted-jobs', { as: oda })).json();
            assert.ok(theirs.jobs.length === 50 && theirs.jobs.every((j) => j.subject === oda.subject));
        });

        await check('the Run client asks for first-party workers only, and never pins a hosted job', async () => {
            const calls = [];
            const fetchImpl = async (url, init) => {
                if (String(url).startsWith(t.network.url)) return fetch(url, init);
                calls.push(JSON.parse(init.body));
                return new Response(JSON.stringify({ job: { id: 'job_x', state: 'queued' } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
            };
            const client = createRunClient({ config: { oauth: { clientId: 'codes', clientSecret: 'codes-secret' }, networkInternalUrl: t.network.url, run: { url: 'http://run.test' } }, fetchImpl });
            await client.submit({ subject: owner.subject, project: PROJECT, args: {}, key: 'k1', hosted: true });
            await client.submit({ subject: owner.subject, project: PROJECT, args: {}, key: 'k2' });
            assert.deepStrictEqual(calls.map((c) => c.requirements.trust), [['first-party'], ['user-owned']]);
            await assert.rejects(client.submit({ subject: owner.subject, project: PROJECT, args: {}, hosted: true, node: 'dev_1' }), (e) => e.code === 'run.hosted_pinned');
        });
    } finally {
        await off.close();
        await t.close();
        await new Promise((r) => aiServer.close(r));
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
