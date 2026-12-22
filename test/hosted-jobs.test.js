'use strict';
/**
 * Hosted coding jobs (plan 271): off by default; the owner alone starts one; a job needs a dollar budget within the
 * cap, and its budget must be registered with OpenVibe.AI before Run ever sees the job; the job asks Run for
 * OpenVibe's own workers (never a machine of the person's); "hosted" is what Run's answer proves; and settling an
 * ended job reconciles what AI billed and Run metered against the budget.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');
const { createRunClient } = require('../server/domain/run-client');

const PROJECT = 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1';

(async () => {
    // A stand-in for OpenVibe.AI: the run budgets Codes registers, and what each run spent (set by the test).
    const budgets = new Map();
    const ai = { refuse: false, spent: 0.42, unreadable: false };
    const aiServer = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const send = (status, doc) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(doc)); };
            if (req.url.startsWith('/api/v1/credentials')) return send(200, { keys: [] });
            const jti = decodeURIComponent(req.url.split('/').pop());
            if (req.method === 'PUT') {
                if (ai.refuse) return send(500, { title: 'down' });
                budgets.set(jti, JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
                return send(200, { jti });
            }
            if (ai.unreadable || !budgets.has(jti)) return send(503, { title: 'down' });
            return send(200, { jti, ...budgets.get(jti), spent_usd: ai.spent, spent_tokens: 1200, reached: false });
        });
    });
    await new Promise((r) => aiServer.listen(0, '127.0.0.1', r));
    const aiUrl = `http://127.0.0.1:${aiServer.address().port}`;

    // A stand-in for OpenVibe.Run: what Codes submitted, and the job as Run answers it (set by the test).
    const submitted = [];
    let job = null;
    const run = {
        enabled: true,
        async submit(req) { submitted.push(req); job = { id: `job_01J8Z3Q4R5S6T7V8W9X0Y1Z${String(submitted.length).padStart(3, '0')}`, state: 'queued' }; return job; },
        async read() { return job; },
        async cancel() { return job; },
        async streamUrl() { throw new Error('not used'); },
    };
    const env = { CODES_AI_URL: aiUrl, CODES_AI_INTERNAL_URL: aiUrl };
    const off = await boot({ run, env });
    const t = await boot({ run, env: { ...env, CODES_HOSTED_JOBS: '1', CODES_HOSTED_MAX_USD: '2', CODES_HOSTED_MAX_MINUTES: '20' } });
    const body = { project: PROJECT, repo: 'https://github.com/octocat/Hello-World', prompt: 'Add a line to the README.', budget: { usd: 1, minutes: 10 } };

    try {
        await check('off by default: nothing is listed and nothing starts', async () => {
            const owner = off.network.addUser('ola', { role: 'owner' });
            const list = await off.get('/api/v1/admin/hosted-jobs', { as: owner });
            assert.strictEqual(list.status, 200);
            assert.deepStrictEqual(list.json(), { enabled: false, max_usd: 2, max_minutes: 30, jobs: [] });
            const r = await off.get('/api/v1/admin/hosted-jobs', { as: owner, json: body });
            assert.strictEqual(r.status, 409);
            assert.strictEqual(r.json().code, 'codes.hosted_off');
            assert.strictEqual(submitted.length, 0);
        });

        const owner = t.network.addUser('ola', { role: 'owner' });
        await check('only the owner starts one', async () => {
            const ada = t.network.addUser('ada');
            const r = await t.get('/api/v1/admin/hosted-jobs', { as: ada, json: body });
            assert.strictEqual(r.status, 403);
            assert.strictEqual((await t.get('/api/v1/admin/hosted-jobs', { json: body })).status, 401);
            assert.strictEqual(submitted.length, 0);
        });

        await check('no budget, or one past the cap, is refused before anything is minted or submitted', async () => {
            for (const budget of [undefined, { usd: 0 }, { usd: 2.5 }, { usd: 1, minutes: 21 }]) {
                const r = await t.get('/api/v1/admin/hosted-jobs', { as: owner, json: { ...body, budget } });
                assert.strictEqual(r.status, 422, JSON.stringify(budget));
                assert.strictEqual(r.json().code, 'codes.hosted_budget');
            }
            assert.strictEqual(budgets.size, 0);
            assert.strictEqual(submitted.length, 0);
        });

        await check('a budget AI cannot register stops the job before Run sees it', async () => {
            ai.refuse = true;
            const r = await t.get('/api/v1/admin/hosted-jobs', { as: owner, json: body });
            ai.refuse = false;
            assert.strictEqual(r.status, 503);
            assert.strictEqual(submitted.length, 0, 'never submitted');
            const row = await t.ctx.store.db.one("SELECT state, job_id FROM codes_hosted_jobs ORDER BY created_at DESC LIMIT 1");
            assert.deepStrictEqual([row.state, row.job_id], ['refused', null]);
        });

        let id;
        await check('a budgeted job registers its budget, then asks Run for a hosted worker', async () => {
            const r = await t.get('/api/v1/admin/hosted-jobs', { as: owner, json: body });
            assert.strictEqual(r.status, 201, r.text);
            const out = r.json();
            id = out.id;
            assert.ok(/^hjb_/.test(id));
            assert.strictEqual(out.jti, undefined, 'the token id is never answered');
            assert.strictEqual(budgets.size, 1);
            const [registered] = budgets.values();
            assert.strictEqual(registered.budget_usd, 1);
            assert.strictEqual(registered.task_ref, `codes:${id}`);
            assert.strictEqual(submitted.length, 1);
            assert.strictEqual(submitted[0].hosted, true);
            assert.strictEqual(submitted[0].node, undefined, 'never pinned to a machine');
            assert.strictEqual(submitted[0].limits.wall_ms, 10 * 60_000);
            assert.strictEqual(submitted[0].args.limits.usd, 1);
            assert.strictEqual(submitted[0].subject, owner.subject);
        });

        const settle = async () => {
            const r = await t.get(`/api/v1/admin/hosted-jobs/${id}/settle`, { as: owner, method: 'POST' });
            assert.strictEqual(r.status, 200, r.text);
            return r.json();
        };
        const hostedJob = (over = {}) => ({
            id: job.id, state: 'succeeded', requirements: { trust: ['first-party'] }, placement: { node: 'dev_hosted01', provider: null, region: null },
            timings: { created_at: '2026-12-22T10:00:00Z', placed_at: '2026-12-22T10:00:01Z', started_at: '2026-12-22T10:00:02Z', finished_at: '2026-12-22T10:05:00Z' },
            usage: { seconds: 298, wall_ms: 298000, cpu_ms: null, mem_peak_bytes: null }, ...over,
        });

        await check('a running job is not settled yet', async () => {
            job = hostedJob({ state: 'running', timings: { ...hostedJob().timings, finished_at: null } });
            const out = await settle();
            assert.strictEqual(out.verdict, null);
            assert.strictEqual(out.hosted, true);
        });

        await check('an unreadable bill stays unread, never within; settling again reads it', async () => {
            job = hostedJob();
            ai.unreadable = true;
            assert.strictEqual((await settle()).verdict, 'unread');
            ai.unreadable = false;
            const out = await settle();
            assert.strictEqual(out.verdict, 'within');
            assert.strictEqual(out.spent_usd, 0.42);
            assert.strictEqual(out.run_seconds, 298);
            assert.strictEqual(out.evidence.node, 'dev_hosted01');
        });

        await check('a bill past the budget, or a run past its minutes, is over', async () => {
            await t.ctx.store.db.exec('UPDATE codes_hosted_jobs SET settled_at = NULL, verdict = NULL WHERE id = $1', [id]);
            ai.spent = 1.07;
            assert.strictEqual((await settle()).verdict, 'over');
            await t.ctx.store.db.exec('UPDATE codes_hosted_jobs SET settled_at = NULL, verdict = NULL WHERE id = $1', [id]);
            ai.spent = 0.42;
            job = hostedJob({ usage: { seconds: 11 * 60 + 30, wall_ms: 690000, cpu_ms: null, mem_peak_bytes: null } });
            assert.strictEqual((await settle()).verdict, 'over');
        });

        await check('a job Run placed on a person\'s own machine, or never started, is not hosted', async () => {
            for (const [over, why] of [[{ requirements: { trust: ['user-owned'] } }, 'not_hosted_trust'], [{ placement: null }, 'not_placed'], [{ timings: { ...hostedJob().timings, started_at: null } }, 'never_started']]) {
                await t.ctx.store.db.exec('UPDATE codes_hosted_jobs SET settled_at = NULL, verdict = NULL WHERE id = $1', [id]);
                job = hostedJob(over);
                const out = await settle();
                assert.strictEqual(out.hosted, false, why);
                assert.strictEqual(out.evidence.why, why);
            }
        });

        await check('the owner\'s list shows the jobs, without the token id', async () => {
            const r = await t.get('/api/v1/admin/hosted-jobs', { as: owner });
            const out = r.json();
            assert.strictEqual(out.enabled, true);
            assert.strictEqual(out.jobs.length, 2);
            assert.ok(out.jobs.every((j) => !('jti' in j)));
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
