'use strict';

/**
 * Plan 59 (one agent runtime across products): the restart test Actor has (OpenVibe.Actor
 * test/resume-keeps-choices.test.js), for a coding task in Codes.
 *
 * The person's worker restarts in the middle of a job. Run then ends the job with run.job.worker_failed and no result.
 * Codes itself restarts too, so the delivery is applied by a second app over the same database while the first one
 * is still up (it gets the same delivery: a redelivery). Checked here:
 *
 *   - the coding task goes on with the same agent and the same model: it is not handed to another agent, and an
 *     agent the person chose does not end the task;
 *   - the budget is what was left: the task's budget minus what the first attempt spent, never a fresh one;
 *   - the permission the task was started with: a read-only review stays read-only, a task that may run anything still
 *     may; a task written before the permission was kept still gets edit;
 *   - a worker that keeps restarting does not start jobs forever, a job the worker never started is not a restart, a
 *     lost job whose spend AI cannot answer for is not restarted on a guess, and a failure after Stop starts nothing;
 *   - a conductor (the kind of task that asks the person to approve a tool call): its pending approval still waits after
 *     the restart, is shown by the new process, and the resumed turn asking the same thing gets the same card, with one
 *     notice only. Its next turn keeps its agent, model and safety level.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');
const { parseArgs } = require('../harness/job');

const NODE = 'lnk_01J8Z3Q4R5S6T7V8W9X0Y1Z2N3';
const DEVICE = 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2N3';
const PROJECT = 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P3';

(async () => {
    // A stand-in for OpenVibe.AI: the budget Codes registers for each run token, and what that run spent.
    const budgets = new Map();
    const registered = [];
    const unreadable = new Set();   // run tokens whose spend AI cannot answer for (503)
    const unreadableOnce = new Set();   // run tokens whose spend AI answers 503 for once, then answers again
    const whileRead = new Map();   // run token -> what happens elsewhere while AI is reading its spend (once)
    const ai = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', async () => {
            const send = (status, doc) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(doc)); };
            if (req.url.startsWith('/api/v1/credentials')) return send(404, { detail: 'no key for this provider' });
            const jti = decodeURIComponent(req.url.split('/').pop());
            if (req.method === 'PUT') {
                const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
                budgets.set(jti, { budget_usd: body.budget_usd ?? null, budget_tokens: body.budget_tokens ?? null, spent_usd: 0, spent_tokens: 0 });
                registered.push({ jti, body });
                return send(200, { jti, ...body });
            }
            const meanwhile = req.method === 'GET' && whileRead.get(jti);
            if (meanwhile) { whileRead.delete(jti); await meanwhile(); }
            if (unreadable.has(jti)) return send(503, { detail: 'AI is restarting too' });
            if (unreadableOnce.delete(jti)) return send(503, { detail: 'AI is restarting too' });
            const row = budgets.get(jti) || { budget_usd: null, budget_tokens: null, spent_usd: 0, spent_tokens: 0 };
            return send(200, { jti, ...row, reached: false });
        });
    });
    await new Promise((r) => ai.listen(0, '127.0.0.1', r));
    const aiUrl = `http://127.0.0.1:${ai.address().port}`;

    const submits = [];
    let counter = 0;
    const run = {
        enabled: true,
        async submit(o) {
            counter++;
            submits.push(o);
            return { id: `job_01J8Z3Q4R5S6T7V8W9X0Y1Z3${String(counter).padStart(2, '0')}`, state: 'queued' };
        },
        async read(jobId) { return { id: jobId, state: 'running' }; },
        // Run answers a cancel with the job document: only a reply naming this job confirms its cancel.
        async cancel(id) { return { id, state: 'cancelled' }; },
        async streamUrl() { throw new Error('no stream in this test'); },
    };
    // No key of the person's own and no plan: every attempt runs on a run token, so its budget is visible.
    const connections = { async list() { return { keys: [], plans: [] }; } };
    const notices = [];
    const notify = { enabled: true, async push(n) { notices.push(n); return { sent: true }; } };

    const t = await boot({ run, connections, notify, env: { CODES_AI_URL: aiUrl, CODES_AI_INTERNAL_URL: aiUrl } });
    const db = t.ctx.store.db;
    const ada = t.network.addUser('ada');
    t.network.addNode(ada.subject, { principal: NODE, node_id: 'node_ada', name: 'ada-laptop', status: 'active', last_seen_at: new Date().toISOString() });
    t.bot.addMachine({ id: DEVICE, node_id: NODE, name: 'ada-laptop', online: true });

    // Codes after its own restart: a second app over the same database, while the first one is still up.
    const configLib = require('../server/config');
    const { createApp } = require('../server/app');
    const second = await createApp({ config: configLib.load(t.env), env: t.env, store: t.ctx.store, log: t.log, run, connections, notify });
    await second.ctx.keys.ensure();
    const server = await new Promise((resolve) => { const s = http.createServer(second.app); s.listen(0, '127.0.0.1', () => resolve(s)); });
    const secondBase = `http://127.0.0.1:${server.address().port}`;
    const A = t.ctx.tasks;
    const B = second.ctx.tasks;

    const token = t.network.userToken(ada);
    const call = async (base, method, path, body) => {
        const res = await fetch(base + path, {
            method, headers: { Accept: 'application/json', Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
            body: body ? JSON.stringify(body) : undefined,
        });
        return { status: res.status, json: await res.json().catch(() => null) };
    };
    const rowOf = async (id) => await db.one('SELECT * FROM run_tasks WHERE id = $1', [id]);
    const attemptsOf = async (id) => await db.many('SELECT * FROM codes_attempts WHERE task_id = $1 ORDER BY n ASC', [id]);
    const lastToken = () => registered[registered.length - 1];

    const startTask = async (fields) => {
        const args = parseArgs(JSON.stringify({ repo: 'https://github.com/octocat/Hello-World', prompt: 'Review the parser and fix what is wrong.', ...fields }));
        return await A.start({ subject: ada.subject, project: PROJECT, args, via: 'test' });
    };
    const STARTED = '2026-12-23T09:00:00.000Z';
    /** The job runs: Run said it started. */
    const running = async (id) => A.applyEvent(await rowOf(id), { state: 'running', timings: { started_at: STARTED } });
    /** The person's worker restarted mid-job: Run ends the job with run.job.worker_failed and no result. */
    const workerRestarted = async (tasks, id, { started = true } = {}) => {
        const row = await rowOf(id);
        const job = {
            id: row.job_id, state: 'failed', result: null,
            error: { code: 'run.job.worker_failed', detail: started ? 'the worker restarted' : 'the worker refused the job' },
            timings: started ? { started_at: STARTED, finished_at: '2026-12-23T09:04:00.000Z' } : {},
        };
        return await tasks.applyEvent(row, { state: 'failed', job });
    };

    try {
        let reviewId = null;
        await check('a review task on Codex: the first job has its agent, model, read-only permission and budget', async () => {
            const row = await startTask({ agent: 'codex', model: 'gpt-5-codex', permission: 'review', limits: { usd: 0.5, tokens: 5000 } });
            reviewId = row.id;
            assert.strictEqual(row.state, 'queued', JSON.stringify(row));
            const job = submits.at(-1);
            assert.strictEqual(job.args.agent, 'codex');
            assert.strictEqual(job.args.model, 'gpt-5-codex');
            assert.strictEqual(job.args.permission, 'read');
            assert.strictEqual(lastToken().body.budget_usd, 0.5);
            assert.strictEqual(lastToken().body.budget_tokens, 5000);
        });

        await check('the worker restarts: the next attempt keeps the agent, the model, the permission and what is left of the budget', async () => {
            await running(reviewId);
            const first = lastToken();
            budgets.get(first.jti).spent_usd = 0.2;
            budgets.get(first.jti).spent_tokens = 2000;
            const jobsBefore = submits.length;
            await workerRestarted(B, reviewId);
            // The restarted Codes decides; the old one, still up, gets the same ending at the same time.
            await Promise.all([B.afterEnd(reviewId), A.afterEnd(reviewId)]);

            const attempts = await attemptsOf(reviewId);
            assert.strictEqual(attempts.length, 2, `one next attempt, not ${attempts.length - 1}`);
            assert.strictEqual(submits.length, jobsBefore + 1, 'one job, even with the ending delivered twice');
            assert.strictEqual(attempts[0].state, 'interrupted', 'a worker restart is an interruption, not the agent failing');
            assert.strictEqual(attempts[1].agent, 'codex', 'the same agent: not handed to another one');
            assert.strictEqual(attempts[1].model, 'gpt-5-codex', 'the same model');
            const job = submits.at(-1);
            assert.strictEqual(job.args.agent, 'codex');
            assert.strictEqual(job.args.model, 'gpt-5-codex');
            assert.strictEqual(job.args.permission, 'read', 'a read-only review stays read-only after the restart');
            assert.strictEqual(Number(attempts[1].budget_usd), 0.3, 'the dollars that were left, not a fresh budget');
            assert.strictEqual(Number(attempts[1].budget_tokens), 3000, 'the tokens that were left');
            assert.strictEqual(lastToken().body.budget_usd, 0.3, 'the new run token carries what was left');
            assert.strictEqual(lastToken().body.budget_tokens, 3000);
            const row = await rowOf(reviewId);
            assert.strictEqual(row.state, 'queued');
            assert.strictEqual(row.outcome, null, 'the task goes on: no outcome yet');
        });

        await check('an agent the person chose goes on after a restart too, and a worker that keeps restarting stops at a person', async () => {
            const row = await startTask({ agent: 'opencode', model: 'deepseek-v4' });
            assert.strictEqual((await rowOf(row.id)).agent_chosen, true);
            for (let i = 0; i < 2; i++) {
                await running(row.id);
                await workerRestarted(B, row.id);
                await B.afterEnd(row.id);
                const a = (await attemptsOf(row.id)).at(-1);
                assert.strictEqual(a.agent, 'opencode', `restart ${i + 1}: the same agent`);
                assert.strictEqual(a.model, 'deepseek-v4', `restart ${i + 1}: the same model`);
                assert.strictEqual((await rowOf(row.id)).outcome, null, `restart ${i + 1}: the task goes on`);
            }
            const jobsBefore = submits.length;
            await running(row.id);
            await workerRestarted(B, row.id);
            await B.afterEnd(row.id);
            assert.strictEqual(submits.length, jobsBefore, 'no fourth job');
            const ended = await rowOf(row.id);
            assert.strictEqual(ended.outcome, 'unfinished');
            assert.match(ended.outcome_note, /restarted/, ended.outcome_note);
        });

        await check('a restart of a follow-up resumes the known conversation and takes nothing of the attempt before', async () => {
            const row = await startTask({ agent: 'codex', model: 'gpt-5-codex' });
            await running(row.id);
            // The first attempt stops early, with its own result: the engine carries it on in the same session.
            const first = await rowOf(row.id);
            await A.applyEvent(first, { state: 'failed', job: { id: first.job_id, state: 'failed', result: {
                ok: false, summary: 'I will continue with the rest of it', cost_usd: 0.11,
                log: [{ t: 'agent', agent: 'codex', session: 'sess-cx-1' }, { t: 'done', ok: false, text: 'I will continue with the rest of it' }],
            } } });
            await A.afterEnd(row.id);
            assert.strictEqual((await attemptsOf(row.id)).length, 2);
            await running(row.id);
            await workerRestarted(B, row.id);
            await B.afterEnd(row.id);
            const attempts = await attemptsOf(row.id);
            assert.strictEqual(attempts[1].state, 'interrupted');
            assert.strictEqual(attempts[1].cost_usd, null, 'the lost job is not given the cost of the attempt before it');
            assert.strictEqual(attempts[2].kind, 'continue');
            assert.strictEqual(attempts[2].session, 'sess-cx-1');
            assert.strictEqual(submits.at(-1).args.resume, 'sess-cx-1', 'the same conversation goes on');
            assert.strictEqual(submits.at(-1).args.model, 'gpt-5-codex');
        });

        await check('what the lost job spent cannot be read: the task is not restarted on a guessed budget', async () => {
            const row = await startTask({ agent: 'codex', model: 'gpt-5-codex', limits: { usd: 0.5 } });
            await running(row.id);
            unreadable.add(lastToken().jti);
            const jobsBefore = submits.length;
            await workerRestarted(B, row.id);
            await B.afterEnd(row.id);
            assert.strictEqual(submits.length, jobsBefore, 'no job on a budget nobody could read');
            const held = await rowOf(row.id);
            assert.strictEqual(held.outcome, 'unfinished');
            assert.match(held.outcome_note, /could not be read/, held.outcome_note);
        });

        await check('AI cannot say what the lost job spent once, then can: the restart still does not start on the guess', async () => {
            // The budget left is worked out from the first read (503: the lost job counts as $0); a second read that
            // answers must not let the restart go on with a budget that never took off the lost job's $0.40.
            const row = await startTask({ agent: 'codex', model: 'gpt-5-codex', limits: { usd: 0.5 } });
            await running(row.id);
            const first = lastToken();
            budgets.get(first.jti).spent_usd = 0.4;
            unreadableOnce.add(first.jti);
            const jobsBefore = submits.length;
            await workerRestarted(B, row.id);
            await B.afterEnd(row.id);
            const next = (await attemptsOf(row.id))[1] || null;
            assert.ok(!next || Number(next.budget_usd) <= 0.1, `the restart was given $${next && next.budget_usd} of a $0.50 task that had spent $0.40`);
            assert.strictEqual(submits.length, jobsBefore, 'no job on a budget worked out from an unread spend');
            const held = await rowOf(row.id);
            assert.strictEqual(held.outcome, 'unfinished');
            assert.match(held.outcome_note, /could not be read/, held.outcome_note);
        });

        await check('both processes get the ending and only one of them can read the spend: one decision, held or carried on', async () => {
            const row = await startTask({ agent: 'codex', model: 'gpt-5-codex', limits: { usd: 0.5 } });
            await running(row.id);
            const first = lastToken();
            budgets.get(first.jti).spent_usd = 0.1;
            unreadableOnce.add(first.jti);
            const noticesBefore = notices.length;
            const jobsBefore = submits.length;
            await workerRestarted(B, row.id);
            await Promise.all([B.afterEnd(row.id), A.afterEnd(row.id)]);
            const after = await rowOf(row.id);
            const attempts = await attemptsOf(row.id);
            const seen = JSON.stringify({ state: after.state, outcome: after.outcome, jobs: submits.length - jobsBefore, notices: notices.length - noticesBefore, budgets: attempts.map((a) => a.budget_usd) });
            const carried = submits.length === jobsBefore + 1 && after.outcome === null && notices.length === noticesBefore && attempts.length === 2;
            const held = submits.length === jobsBefore && after.outcome === 'unfinished' && /could not be read/.test(after.outcome_note || '') && notices.length === noticesBefore + 1 && attempts.length === 1;
            assert.ok(carried || held, `told one thing and doing another: ${seen}`);
            if (carried) assert.strictEqual(Number(attempts[1].budget_usd), 0.4, `carried on with what was left: ${seen}`);
        });

        await check('a Stop accepted while the lost job\'s spend is read is not overwritten by the hold', async () => {
            const row = await startTask({ agent: 'codex', model: 'gpt-5-codex', limits: { usd: 0.5 } });
            await running(row.id);
            const first = lastToken();
            unreadable.add(first.jti);
            // The owner's Stop is accepted by Run (the other process) between afterEnd's read of the task and the hold.
            whileRead.set(first.jti, () => db.exec('UPDATE run_tasks SET stop_job_id = job_id WHERE id = $1', [row.id]));
            const noticesBefore = notices.length;
            const jobsBefore = submits.length;
            await workerRestarted(B, row.id);
            await B.afterEnd(row.id);
            assert.ok(!whileRead.has(first.jti), 'the spend was read');
            const after = await rowOf(row.id);
            assert.strictEqual(submits.length, jobsBefore, 'no job after an accepted Stop');
            assert.strictEqual(after.outcome, null, `the hold did not overwrite the Stop: ${after.outcome_note}`);
            assert.strictEqual(notices.length, noticesBefore, 'nobody is told to continue a task they stopped');
            assert.strictEqual((await attemptsOf(row.id)).length, 1);
        });

        await check('a worker failure that comes after Stop starts nothing', async () => {
            const row = await startTask({ agent: 'codex', model: 'gpt-5-codex' });
            await running(row.id);
            const stopped = await B.stopTask(await rowOf(row.id));
            assert.ok(stopped.row, JSON.stringify(stopped.error || null));
            const jobsBefore = submits.length;
            await workerRestarted(A, row.id);
            await A.afterEnd(row.id);
            assert.strictEqual(submits.length, jobsBefore);
            assert.strictEqual((await rowOf(row.id)).outcome, 'stopped');
        });

        await check('a job the worker never started is not a restart: the old handling stands', async () => {
            const row = await startTask({ agent: 'codex', model: 'gpt-5-codex' });
            await workerRestarted(B, row.id, { started: false });
            await B.afterEnd(row.id);
            const attempts = await attemptsOf(row.id);
            assert.strictEqual(attempts[0].state, 'failed');
        });

        await check('the owner\'s own continue keeps the permission too; a task from before the column gets edit', async () => {
            const row = await startTask({ agent: 'codex', model: 'gpt-5-codex', permission: 'full' });
            assert.strictEqual(submits.at(-1).args.permission, 'full');
            await running(row.id);
            await workerRestarted(B, row.id);
            await B.afterEnd(row.id);
            assert.strictEqual(submits.at(-1).args.permission, 'full', 'a task allowed to run anything still may after the restart');
            await A.applyEvent(await rowOf(row.id), { state: 'succeeded', job: { id: (await rowOf(row.id)).job_id, state: 'succeeded', result: { ok: true, summary: 'done', log: [{ t: 'done', ok: true, text: 'done' }] } } });
            const carried = await B.continueTask(await rowOf(row.id), { note: 'one more thing' });
            assert.ok(carried.job, JSON.stringify(carried.error || null));
            assert.strictEqual(submits.at(-1).args.permission, 'full', 'the owner\'s continue keeps it');

            const old = await startTask({ agent: 'codex', model: 'gpt-5-codex', permission: 'review' });
            await db.exec('UPDATE run_tasks SET permission = NULL WHERE id = $1', [old.id]);
            await running(old.id);
            await workerRestarted(B, old.id);
            await B.afterEnd(old.id);
            assert.strictEqual(submits.at(-1).args.permission, 'edit', 'a task with no permission kept runs as before');
        });

        await check('a conductor\'s pending approval waits through the restart, and the resumed turn gets the same card', async () => {
            const made = await call(t.base, 'POST', '/api/v1/conductor', { folder: '/home/ada/openvibe', machine: NODE, model: 'opus', safety: 'ask' });
            assert.strictEqual(made.status, 201, JSON.stringify(made.json));
            const id = made.json.task.id;
            const ask = { tool: 'Bash', input: { command: 'npm test' } };
            const asked = await call(t.base, 'POST', `/api/v1/tasks/${id}/approvals`, ask);
            assert.strictEqual(asked.status, 201, JSON.stringify(asked.json));
            const sent = notices.length;
            assert.ok(sent >= 1, 'the person was told once');

            await running(id);
            await workerRestarted(B, id);
            await B.afterEnd(id);

            const view = await call(secondBase, 'GET', `/api/v1/conductor/${id}`);
            assert.strictEqual(view.status, 200, JSON.stringify(view.json));
            assert.deepStrictEqual(view.json.approvals.map((a) => [a.id, a.decision]), [[asked.json.id, null]], 'the same approval still waits');
            const inbox = await call(secondBase, 'GET', '/api/v1/approvals');
            assert.ok(inbox.json.approvals.some((a) => a.id === asked.json.id), 'the inbox still shows it');

            const before = submits.length;
            const msg = await call(secondBase, 'POST', `/api/v1/conductor/${id}/messages`, { text: 'go on' });
            assert.strictEqual(msg.status, 201, JSON.stringify(msg.json));
            assert.strictEqual(submits.length, before + 1, 'the next turn started');
            const turn = submits.at(-1).args;
            assert.strictEqual(turn.agent, 'claude-code');
            assert.strictEqual(turn.model, 'opus');
            assert.strictEqual(turn.safety, 'ask', 'the safety level is kept, so the turn still asks');
            assert.strictEqual(turn.mcp, true);

            const again = await call(secondBase, 'POST', `/api/v1/tasks/${id}/approvals`, ask);
            assert.strictEqual(again.status, 201, JSON.stringify(again.json));
            assert.strictEqual(again.json.id, asked.json.id, 'the same card, not a second one');
            assert.strictEqual(notices.length, sent, 'no second notice');
            const pending = await db.many('SELECT id FROM codes_approvals WHERE task_id = $1 AND decision IS NULL', [id]);
            assert.strictEqual(pending.length, 1);

            const allowed = await call(secondBase, 'POST', `/api/v1/approvals/${asked.json.id}`, { decision: 'allow' });
            assert.strictEqual(allowed.status, 200, JSON.stringify(allowed.json));
            const read = await call(t.base, 'GET', `/api/v1/tasks/${id}/approvals/${asked.json.id}?wait=0`);
            assert.strictEqual(read.json.decision, 'allow', 'the old process reads the same decision');
        });
    } finally {
        await new Promise((r) => server.close(r));
        second.ctx.keys.client.stop();
        await t.close();
        await new Promise((r) => ai.close(r));
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
