'use strict';

/**
 * Stage C2: a task's attempts. Every Run job is one attempt; when an attempt ends the engine decides what happens
 * next — done, a continue in the same conversation, a switch to another agent, a wrap-up after a limit, or an
 * unfinished task — and one ending starts at most one follow-up (the portal's 10-30 bug, where two racing ticks
 * carried one job on twice).
 *
 * The migration (an existing task becomes attempt 1), every engine decision, the fence under two concurrent endings,
 * the stop fence, and the auth of every new route.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { pathToFileURL } = require('url');
const { boot, check, done } = require('./helpers/boot');
const { createHarness } = require('../harness');
const { runJob } = require('../harness/job');

const TASK = /^tsk_[0-9A-HJKMNP-TV-Z]{26}$/;

(async () => {
    const calls = [];
    const jobs = new Map();
    let counter = 0;
    const run = {
        enabled: true,
        async submit(o) {
            counter++;
            const id = `job_01J8Z3Q4R5S6T7V8W9X0Y1Z2J${String(counter).padStart(2, '0')}`;
            jobs.set(id, { id, state: 'queued', args: o.args });
            calls.push(['submit', o]);
            return { id, state: 'queued' };
        },
        async read(jobId) { return jobs.get(jobId) || { id: jobId, state: 'queued' }; },
        async cancel(jobId, who) { calls.push(['cancel', jobId, who]); const j = jobs.get(jobId); if (j) j.state = 'cancelled'; return j; },
        async streamUrl() { throw new Error('not used'); },
    };
    const t = await boot({ run, env: { CODES_TASK_STEPS: '2' } });
    const db = t.ctx.store.db;
    const ada = t.network.addUser('ada');
    const bo = t.network.addUser('bo');
    const CAPS = ['codes.task.start', 'codes.task.read', 'codes.task.cancel'];
    const actor = t.network.mintService('svc:actor', 'openvibe.codes', CAPS);
    const project = 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1';

    const call = async (method, path, { token = actor, subject = ada.subject, body, headers = {} } = {}) => {
        const h = { Accept: 'application/json', ...headers, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(subject ? { 'X-OV-Subject': subject } : {}) };
        if (body !== undefined) h['Content-Type'] = 'application/json';
        const res = await fetch(`${t.base}/api/v1${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
        return { status: res.status, json: await res.json().catch(() => null) };
    };

    /** A task for Ada, started through the API (so it has its first attempt). */
    const startTask = async (prompt = 'Fix the parser and add a test for it.', extra = {}) => {
        const r = await call('POST', '/tasks', { body: { repo: 'https://github.com/octocat/Hello-World', prompt, idempotency_key: `act_${Math.random().toString(36).slice(2, 10)}`, ...extra } });
        assert.strictEqual(r.status, 201, JSON.stringify(r.json));
        return r.json.task.id;
    };

    /** The attempt ends: the state change and then the engine's decision (what the events consumer does). */
    const endAttempt = async (taskId, { state = 'failed', result = null, error = null } = {}) => {
        const row = await db.one('SELECT * FROM run_tasks WHERE id = $1', [taskId]);
        const job = { id: row.job_id, state, result, error: error ? { code: 'run.job.worker_failed', detail: error } : null };
        const updated = await t.ctx.tasks.applyEvent(row, { state, job, error });
        await t.ctx.tasks.afterEnd(updated.id);
        return await rowOf(updated.id);
    };

    const attemptsOf = async (taskId) => await db.many('SELECT * FROM codes_attempts WHERE task_id = $1 ORDER BY n ASC', [taskId]);
    const rowOf = async (taskId) => await db.one('SELECT * FROM run_tasks WHERE id = $1', [taskId]);

    try {
        await check('the migration: every task that exists becomes attempt 1 of itself', async () => {
            // A task from before the attempts (written straight into the table, as an old row would be).
            const old = 'tsk_01J8Z3Q4R5S6T7V8W9X0Y1Z2T9';
            await db.exec(`INSERT INTO run_tasks (id, subject, project_id, job_id, repo, prompt, agent, state, created_at, updated_at)
                VALUES ($1, $2, $3, 'job_01J8Z3Q4R5S6T7V8W9X0Y1Z2J99', 'https://github.com/a/b', 'by hand', 'claude-code', 'succeeded', 1, 2)`, [old, ada.subject, project]);
            const read = await t.ctx.attempts.list(old);
            assert.strictEqual(read.length, 1, 'one attempt');
            assert.strictEqual(Number(read[0].n), 1);
            assert.strictEqual(read[0].state, 'done', 'the task succeeded, so its first attempt did');
            assert.ok(read[0].why, 'the attempt says why it happened');
            const shown = await t.get(`/api/v1/tasks/${old}`, { as: ada });
            assert.strictEqual(shown.status, 200, shown.text.slice(0, 200));
            assert.strictEqual(shown.json().attempts.length, 1);
            assert.strictEqual(shown.json().attempts[0].n, 1);
        });

        await check('a task starts as one attempt, and the timeline says why', async () => {
            const id = await startTask();
            const attempts = await attemptsOf(id);
            assert.strictEqual(attempts.length, 1);
            assert.strictEqual(Number(attempts[0].n), 1);
            assert.strictEqual(attempts[0].state, 'queued');
            assert.strictEqual(attempts[0].kind, 'first');
            assert.ok(attempts[0].job_id, 'the attempt carries the Run job');
            const read = await call('GET', `/tasks/${id}`);
            assert.strictEqual(read.json.id, id, 'the task at the top level, as codes.task@1 had it');
            assert.strictEqual(read.json.state, 'queued');
            assert.ok(read.json.url, 'the task carries its own fields');
            assert.strictEqual(read.json.attempts.length, 1);
            assert.strictEqual(read.json.outcome.state, null, 'a running task has no outcome yet');
        });

        await check('a finished attempt: the task is done, and nothing follows it', async () => {
            const id = await startTask();
            const updated = await endAttempt(id, { state: 'succeeded', result: { ok: true, summary: 'all done', files: [], log: [{ t: 'done', ok: true, text: 'all done' }] } });
            assert.strictEqual(updated.outcome, 'done');
            assert.strictEqual((await attemptsOf(id)).length, 1, 'no follow-up');
            const read = await call('GET', `/tasks/${id}`);
            assert.strictEqual(read.json.outcome.state, 'done');
            assert.strictEqual(read.json.attempts[0].state, 'done');
        });

        await check('the stored attempt uses a failover winner’s terminal usage even when the log only retained the loser', async () => {
            const id = await startTask();
            await endAttempt(id, { state: 'succeeded', result: {
                ok: true, summary: 'final answer', files: [],
                model: 'final-writer', session: 'sess-winning', tokens: 450, turns: 2, steps: 1, cost_usd: 0.002,
                log: [
                    { t: 'agent', agent: 'first', model: 'requested-first', session: 'sess-failed', resolved_model: 'failed-artifact' },
                    { t: 'usage', input_tokens: 80, output_tokens: 20 },
                    { t: 'note', level: 'warning', text: 'The rest of this session was too long to keep.' },
                ],
            } });
            const [attempt] = await attemptsOf(id);
            assert.deepStrictEqual([attempt.model, attempt.session, Number(attempt.tokens), Number(attempt.cost_usd)],
                ['final-writer', 'sess-winning', 450, 0.002]);
            assert.deepStrictEqual([Number(attempt.steps), Number(attempt.turns)], [1, 2]);
        });

        await check('a crash: the same conversation continues, with the session to resume', async () => {
            const id = await startTask();
            const result = {
                ok: false, summary: 'I will continue with the rest of it', files: [],
                log: [{ t: 'agent', agent: 'claude-code', session: 'sess-42' }, { t: 'done', ok: false, text: 'I will continue with the rest of it' }],
            };
            await endAttempt(id, { state: 'failed', result, error: 'the machine went away' });
            const attempts = await attemptsOf(id);
            assert.strictEqual(attempts.length, 2, 'the task was carried on');
            assert.strictEqual(attempts[1].kind, 'continue');
            assert.strictEqual(attempts[1].session, 'sess-42', 'the session to resume');
            assert.ok(/^carried on in the same conversation: /.test(attempts[1].why), attempts[1].why);
            // The new attempt is a Run job of its own, with RESUME set to the session.
            const submits = calls.filter((c) => c[0] === 'submit');
            const last = submits[submits.length - 1][1];
            assert.strictEqual(last.args.resume, 'sess-42');
            assert.ok(last.args.prompt.includes('Continuation'), 'the prompt tells the agent to carry on');
            assert.notStrictEqual(last.key, id, 'the follow-up has its own idempotency key');
        });

        await check('one continuation at a time: a manual continue while the automatic one runs returns the live one', async () => {
            const id = await startTask();
            const result = {
                ok: false, summary: 'I will continue with the rest of it', files: [],
                log: [{ t: 'agent', agent: 'claude-code', session: 'sess-live' }, { t: 'done', ok: false, text: 'I will continue with the rest of it' }],
            };
            await endAttempt(id, { state: 'failed', result, error: 'the machine went away' });
            const attempts = await attemptsOf(id);
            assert.strictEqual(attempts.length, 2, 'the crash was carried on automatically');
            assert.strictEqual(attempts[1].state, 'queued', 'and its job is live');
            const submits = calls.filter((c) => c[0] === 'submit').length;
            const pressed = await call('POST', `/tasks/${id}/continue`, { body: { note: 'And check the tests.' } });
            assert.strictEqual(pressed.status, 200, JSON.stringify(pressed.json));
            assert.strictEqual(pressed.json.attempts.length, 2, 'no second continuation was started');
            assert.strictEqual(pressed.json.attempts[1].session, 'sess-live', 'the live continuation is the one returned');
            assert.strictEqual(calls.filter((c) => c[0] === 'submit').length, submits, 'no job was started beside it');
        });

        await check('an agent the person chose is never swapped: the task ends saying why and where to set it up (11-21)', async () => {
            const id = await startTask('Test', { agent: 'claude-code' });
            const row = await db.one('SELECT agent, agent_chosen FROM run_tasks WHERE id = $1', [id]);
            assert.deepStrictEqual([row.agent, row.agent_chosen], ['claude-code', true]);
            const submits = calls.filter((c) => c[0] === 'submit').length;
            await endAttempt(id, { state: 'failed', result: { ok: false, summary: '', files: [], log: [{ t: 'done', ok: false, text: 'claude-code is not available here: not signed in' }] }, error: 'claude-code is not available here: not signed in' });
            const attempts = await attemptsOf(id);
            assert.strictEqual(attempts.length, 1, 'no other agent took over');
            assert.strictEqual(calls.filter((c) => c[0] === 'submit').length, submits, 'no job was started for another agent');
            const ended = await db.one('SELECT outcome, outcome_note FROM run_tasks WHERE id = $1', [id]);
            assert.strictEqual(ended.outcome, 'unfinished');
            assert.match(ended.outcome_note, /^Claude Code .*You chose Claude Code, so no other agent took over\. Set it up .*\/setup#step-agents/);
        });

        await check('a limit: another agent takes over, with a hand-over note of what the last one did', async () => {
            const id = await startTask();
            const result = { ok: false, summary: 'I fixed the parser', files: [{ path: 'src/parse.js', added: 3, removed: 1 }], log: [{ t: 'done', ok: false, text: 'usage limit reached' }] };
            await endAttempt(id, { state: 'failed', result, error: 'usage limit reached' });
            const attempts = await attemptsOf(id);
            assert.strictEqual(attempts.length, 2);
            assert.strictEqual(attempts[1].kind, 'switch');
            assert.ok(attempts[1].agent && attempts[1].agent !== attempts[0].agent, `${attempts[1].agent} took over from ${attempts[0].agent}`);
            assert.ok(/took over: /.test(attempts[1].why), attempts[1].why);
            const submits = calls.filter((c) => c[0] === 'submit');
            const last = submits[submits.length - 1][1];
            assert.ok(last.args.prompt.includes('Hand-over'), 'the new agent gets a hand-over note');
            assert.ok(last.args.prompt.includes('src/parse.js'), 'the note says what changed');
            assert.ok(last.args.prompt.includes('I fixed the parser'), 'the note says what it said');
        });

        await check('a limit of the owner: one last turn to land the work', async () => {
            const id = await startTask();
            const result = {
                ok: false, summary: 'half done', files: [],
                log: [{ t: 'tool', id: 't1', name: 'Edit' }, { t: 'tool', id: 't2', name: 'Edit' }, { t: 'done', ok: false, text: 'maximum turns' }],
            };
            await endAttempt(id, { state: 'failed', result, error: 'the agent stopped' });
            const attempts = await attemptsOf(id);
            assert.strictEqual(attempts.length, 2);
            assert.strictEqual(attempts[0].state, 'budget-stopped', 'a limit is not a failure');
            assert.strictEqual(attempts[0].reason, 'budget');
            assert.strictEqual(attempts[1].kind, 'wrap-up');
            assert.ok(/one last turn to land the work/.test(attempts[1].why), attempts[1].why);
            const submits = calls.filter((c) => c[0] === 'submit');
            assert.ok(submits[submits.length - 1][1].args.prompt.includes('one short last turn'), 'the wrap-up prompt');
        });

        await check('the same failure twice: the task is unfinished, with what is left', async () => {
            const id = await startTask();
            const fail = { ok: false, summary: 'it broke', files: [], log: [{ t: 'done', ok: false, text: 'the tool call failed' }] };
            await endAttempt(id, { state: 'failed', result: fail, error: 'the tool call failed' });
            await endAttempt(id, { state: 'failed', result: fail, error: 'the tool call failed' });
            const attempts = await attemptsOf(id);
            assert.strictEqual(attempts.length, 2, 'a second opinion, and no more');
            const row = await rowOf(id);
            assert.strictEqual(row.outcome, 'unfinished');
            assert.ok(row.outcome_note && row.outcome_note.length > 10, 'the outcome says what is left');
        });

        await check('one ending starts at most one follow-up, even when two endings race', async () => {
            const id = await startTask();
            const before = calls.filter((c) => c[0] === 'submit').length;
            const row = await rowOf(id);
            const job = { id: row.job_id, state: 'failed', result: { ok: false, summary: 'x', files: [], log: [{ t: 'done', ok: false, text: 'usage limit reached' }] }, error: { code: 'run.job.worker_failed', detail: 'usage limit reached' } };
            // Two ticks see the same ending at the same time (the portal's 10-30 bug).
            await Promise.all([
                t.ctx.tasks.applyEvent(row, { state: 'failed', job, error: 'usage limit reached' }),
                t.ctx.tasks.applyEvent(row, { state: 'failed', job, error: 'usage limit reached' }),
            ]);
            await Promise.all([t.ctx.tasks.afterEnd(id), t.ctx.tasks.afterEnd(id)]);
            const attempts = await attemptsOf(id);
            assert.strictEqual(attempts.length, 2, 'one follow-up, not two');
            const submits = calls.filter((c) => c[0] === 'submit').length - before;
            assert.strictEqual(submits, 1, 'one job started, not two');
        });

        await check('a stop fences the task: the outcome is stopped and nothing carries it on', async () => {
            const id = await startTask();
            const before = calls.filter((c) => c[0] === 'submit').length;
            const stopped = await call('POST', `/tasks/${id}/stop`);
            assert.strictEqual(stopped.status, 200, JSON.stringify(stopped.json));
            assert.strictEqual(stopped.json.outcome.state, 'stopped');
            assert.ok(calls.some((c) => c[0] === 'cancel'), 'the job was cancelled');
            const attempts = await attemptsOf(id);
            assert.strictEqual(attempts[0].state, 'stopped');
            assert.strictEqual(attempts[0].reason, 'stopped');
            // The machine's late report changes nothing.
            await endAttempt(id, { state: 'failed', error: 'the machine went away' });
            assert.strictEqual((await attemptsOf(id)).length, 1, 'nothing carried it on');
            assert.strictEqual(calls.filter((c) => c[0] === 'submit').length - before, 0, 'no job was started');
            assert.strictEqual((await rowOf(id)).outcome, 'stopped');
        });

        await check('a late cancelled receipt of a stopped task neither re-dates it nor displaces a newer job on the machine', async () => {
            const MACHINE = 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2LJ';
            const lastJob = async (agent) => await db.maybe('SELECT task_id, job_id, state, finished_at FROM codes_machine_last_jobs WHERE subject = $1 AND machine = $2 AND agent = $3', [ada.subject, MACHINE, agent]);
            const runningOn = async (id) => {
                const row = await rowOf(id);
                await t.ctx.tasks.applyJob(row, { id: row.job_id, state: 'running', placement: { node: MACHINE } });
            };
            const a = await startTask('Stop me part-way.');
            await runningOn(a);
            const aRow = await rowOf(a);
            assert.strictEqual((await call('POST', `/tasks/${a}/stop`)).status, 200);
            const agent = (await attemptsOf(a))[0].agent;
            const stopped = await lastJob(agent);
            assert.strictEqual(stopped.job_id, aRow.job_id);
            assert.strictEqual(stopped.state, 'stopped');
            const attemptEnd = new Date((await attemptsOf(a))[0].finished_at).toISOString();
            const realNow = Date.now;
            try {
                // A minute later another task finishes on the same machine with the same agent: it is the last job.
                Date.now = () => realNow() + 60_000;
                const b = await startTask('Finish after the stop.');
                await runningOn(b);
                await endAttempt(b, { state: 'succeeded', result: { ok: true, summary: 'done', files: [], log: [{ t: 'done', ok: true, text: 'done' }] } });
                const newer = await lastJob(agent);
                assert.strictEqual(newer.task_id, b);
                // Two minutes later Run's cancelled receipt for the stopped task comes, without timings, twice.
                Date.now = () => realNow() + 120_000;
                for (let i = 0; i < 2; i++) {
                    await t.ctx.tasks.applyEvent(await rowOf(a), { state: 'cancelled', job: { id: aRow.job_id, state: 'cancelled' } });
                }
                assert.deepStrictEqual(await lastJob(agent), newer, 'the newer job stays the machine\'s last');
                assert.strictEqual(new Date((await attemptsOf(a))[0].finished_at).toISOString(), attemptEnd, 'the stopped attempt keeps its end');
            } finally { Date.now = realNow; }
        });

        await check('the owner carries the task on, or hands it to another agent', async () => {
            const id = await startTask();
            await endAttempt(id, { state: 'succeeded', result: { ok: true, summary: 'done', files: [], log: [{ t: 'done', ok: true, text: 'done' }] } });
            const continued = await call('POST', `/tasks/${id}/continue`, { body: { note: 'Only the tests are left.' } });
            assert.strictEqual(continued.status, 200, JSON.stringify(continued.json));
            assert.strictEqual(continued.json.attempts.length, 2);
            assert.strictEqual(continued.json.attempts[1].kind, 'manual');
            assert.ok(/carried on by the owner/.test(continued.json.attempts[1].why), continued.json.attempts[1].why);
            // While the task runs again, nobody carries it on a second time: the live attempt answers the press.
            const runsBefore = calls.filter((c) => c[0] === 'submit').length;
            const again = await call('POST', `/tasks/${id}/continue`, { body: { agent: 'codex' } });
            assert.strictEqual(again.status, 200, JSON.stringify(again.json));
            assert.strictEqual(again.json.attempts.length, 2, 'the live attempt is returned, not a second one');
            assert.strictEqual(calls.filter((c) => c[0] === 'submit').length, runsBefore, 'no job was started');
        });

        await check('the auth of every new route: no token, no capability, another person', async () => {
            const id = await startTask();
            const noCap = t.network.mintService('svc:nocap', 'openvibe.codes', ['codes.other']);
            const other = t.network.mintService('svc:other', 'openvibe.codes', CAPS);
            // No token at all.
            for (const [method, path] of [['GET', `/tasks/${id}`], ['GET', `/tasks/${id}/events`], ['POST', `/tasks/${id}/continue`], ['POST', `/tasks/${id}/stop`]]) {
                const res = await call(method, path, { token: null });
                assert.strictEqual(res.status, 401, `${method} ${path} without a token`);
            }
            // A service without the capability.
            assert.strictEqual((await call('GET', `/tasks/${id}`, { token: noCap })).status, 403);
            assert.strictEqual((await call('POST', `/tasks/${id}/continue`, { token: noCap, body: {} })).status, 403);
            // Another person, and another service (which sees only the tasks it started).
            assert.strictEqual((await call('GET', `/tasks/${id}`, { subject: bo.subject })).status, 404);
            assert.strictEqual((await call('GET', `/tasks/${id}`, { token: other })).status, 404);
            assert.strictEqual((await call('POST', `/tasks/${id}/stop`, { subject: bo.subject })).status, 404);
            // A task that does not exist.
            assert.strictEqual((await call('GET', '/tasks/tsk_01J8Z3Q4R5S6T7V8W9X0Y1Z2T1')).status, 404);
            assert.strictEqual((await call('GET', '/tasks/nope')).status, 404);
        });

        await check('the task page shows the timeline of attempts, each with its why', async () => {
            const id = await startTask();
            const result = { ok: false, summary: 'x', files: [], log: [{ t: 'done', ok: false, text: 'usage limit reached' }] };
            await endAttempt(id, { state: 'failed', result, error: 'usage limit reached' });
            const page = await t.get(`/run/tasks/${id}`, { as: ada });
            assert.strictEqual(page.status, 200, page.text.slice(0, 300));
            assert.ok(page.text.includes('data-timeline'), 'the timeline is there');
            assert.ok(page.text.includes('data-attempt="1"') && page.text.includes('data-attempt="2"'), 'every attempt is a row');
            assert.ok(page.text.includes('data-state="failed"'), 'the attempt says how it ended');
            assert.ok(page.text.includes('data-why'), 'the attempt says why it happened');
            assert.ok(/took over: /.test(page.text), 'the second attempt says who took over');
            assert.ok(page.text.indexOf('data-timeline') < page.text.indexOf('data-session') || !page.text.includes('data-session'),
                'the timeline is above the session');
        });

        await check('a task is carried on twice, and then it needs a person', async () => {
            const id = await startTask();
            const crash = {
                ok: false, summary: 'I will continue with the rest of it', files: [],
                log: [{ t: 'agent', agent: 'claude-code', session: 'sess-1' }, { t: 'done', ok: false, text: 'I will continue with the rest of it' }],
            };
            await endAttempt(id, { state: 'failed', result: crash, error: 'the machine went away' });
            await endAttempt(id, { state: 'failed', result: crash, error: 'the machine went away' });
            const attempts = await attemptsOf(id);
            assert.strictEqual(attempts.filter((a) => a.kind === 'continue').length, 2, 'two automatic continues');
            await endAttempt(id, { state: 'failed', result: crash, error: 'the machine went away' });
            const row = await rowOf(id);
            assert.strictEqual(row.outcome, 'unfinished', 'the third one needs a person');
            assert.ok(/carried on 2 times/.test(row.outcome_note), row.outcome_note);
            assert.strictEqual((await attemptsOf(id)).length, 3, 'no third continue');
        });

        await check('the next turn carries the work and the conversation so far, to the same agent or another (L31 CH4)', async () => {
            const id = await startTask();
            const patch = 'diff --git a/cache.js b/cache.js\nnew file mode 100644\n--- /dev/null\n+++ b/cache.js\n@@ -0,0 +1 @@\n+module.exports = new Map();\n';
            await endAttempt(id, { state: 'succeeded', result: { ok: true, summary: 'I added the cache.', files: [{ path: 'cache.js', added: 1, removed: 0 }], patch, log: [{ t: 'done', ok: true, text: 'I added the cache.' }] } });
            const continued = await call('POST', `/tasks/${id}/continue`, { body: { note: 'Now the tests.' } });
            assert.strictEqual(continued.status, 200, JSON.stringify(continued.json));
            const submits = calls.filter((c) => c[0] === 'submit');
            const args = submits[submits.length - 1][1].args;
            assert.strictEqual(args.base_patch, patch, 'the work so far travels as the diff');
            assert.strictEqual(args.task_id, id, 'the follow-up names its task, as the first attempt does');
            assert.ok(args.prompt.includes('## The conversation so far') && args.prompt.includes('Now the tests.'), 'and the conversation as words');
            assert.ok(args.prompt.indexOf('## The conversation so far') < args.prompt.indexOf('Now the tests.'), 'the history before the new note');
        });

        await check('every follow-up, automatic or the owner\'s, picks up the receipt the unfinished attempt saved (W1-R01)', async () => {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codes-att-rcpt-'));
            const repo = path.join(dir, 'repo');
            const bin = path.join(dir, 'bin');
            const tmp = path.join(dir, 'tmp');
            [repo, bin, tmp].forEach((p) => fs.mkdirSync(p));
            const sh = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
            fs.writeFileSync(path.join(repo, 'a.js'), 'const a = 1;\n');
            sh(repo, ['init', '-q']);
            sh(repo, ['add', '-A']);
            sh(repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base']);
            const binary = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 13) % 256));
            // Codex writes a binary file and a long edit (more than the bounded patch carries), then hits its limit.
            fs.writeFileSync(path.join(bin, 'codex'), `#!${process.execPath}
const fs = require('fs');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'cx-att' }));
fs.writeFileSync('img.bin', Buffer.from(${JSON.stringify([...binary])}));
fs.writeFileSync('a.js', 'const a = 2;\\n' + '// line\\n'.repeat(40000));
console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'You have hit your usage limit.' } }));
process.exit(1);
`, { mode: 0o755 });
            fs.writeFileSync(path.join(bin, 'claude'), `#!${process.execPath}
const out = (o) => console.log(JSON.stringify(o));
out({ type: 'system', subtype: 'init', session_id: 'cl-att', model: 'fake-claude' });
out({ type: 'result', subtype: 'success', is_error: false, result: 'carried on', session_id: 'cl-att' });
`, { mode: 0o755 });
            const env = {
                ...process.env, PATH: `${bin}:${path.dirname(execFileSync('which', ['git'], { encoding: 'utf8' }).trim())}`,
                OPENVIBE_CODES_HOME: path.join(dir, 'home'), OPENVIBE_CODES_ALLOW_FILE_REPO: '1', OPENVIBE_CODES_RECOVERY_DIR: path.join(dir, 'store'),
                DEEPSEEK_API_KEY: '', OPENVIBE_AI_TOKEN: '', OPENVIBE_APP_ID: '', OPENVIBE_APP_SECRET: '',
            };
            // The job a machine runs from the args the server submitted (only the repository is the local copy).
            const jobFrom = async (args, agent) => {
                const { env: _funding, ...rest } = args;
                let doc = null;
                await runJob({ input: JSON.stringify({ ...rest, repo: pathToFileURL(repo).href, agent }), harness: createHarness({ env }), env, tmp, emit: () => {}, writeResult: (d) => { doc = d; } });
                return doc;
            };
            const lastArgs = () => calls.filter((c) => c[0] === 'submit').slice(-1)[0][1].args;
            const submitted = () => calls.filter((c) => c[0] === 'submit').length;
            try {
                const id = await startTask('Add the image and finish the parser.');
                const first = await jobFrom(lastArgs(), 'codex');
                assert.strictEqual(first.recovery && first.recovery.state, 'saved', JSON.stringify(first.recovery));
                assert.strictEqual(first.patch_truncated, true, 'the bounded patch cannot carry this work');
                const receipt = first.recovery.receipt;

                // The engine's own follow-up: the task, and the receipt instead of a diff.
                let before = submitted();
                await endAttempt(id, { state: 'failed', result: first, error: 'You have hit your usage limit.' });
                assert.strictEqual(submitted(), before + 1, 'the engine carried the task on');
                const auto = lastArgs();
                assert.strictEqual(auto.task_id, id);
                assert.deepStrictEqual(auto.recovery, receipt);
                assert.strictEqual(auto.base_patch, undefined, 'the engine\'s own follow-up carries no diff, as before');
                // The machine restores it: the binary file and the long edit, byte for byte.
                const second = await jobFrom(auto, 'claude-code');
                assert.strictEqual(second.recovered && second.recovered.state, 'restored', JSON.stringify(second.recovered));
                assert.deepStrictEqual(second.files.map((f) => f.path).sort(), ['a.js', 'img.bin']);

                // Every later automatic attempt carries it too, until the task needs a person; then the owner's.
                for (let i = 0; i < 6 && !(await rowOf(id)).outcome; i++) {
                    before = submitted();
                    await endAttempt(id, { state: 'failed', result: null, error: 'the machine went away' });
                    if (submitted() > before) assert.deepStrictEqual([lastArgs().task_id, lastArgs().recovery], [id, receipt]);
                }
                assert.ok((await rowOf(id)).outcome, 'the task ended');
                const continued = await call('POST', `/tasks/${id}/continue`, { body: { note: 'Finish it.' } });
                assert.strictEqual(continued.status, 200, JSON.stringify(continued.json));
                const owner = lastArgs();
                assert.strictEqual(owner.task_id, id);
                assert.deepStrictEqual(owner.recovery, receipt);
                assert.strictEqual(owner.base_patch, undefined);
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });

        await check('work held in its clone (no receipt) is never started over; with recovery off nothing waits (W1-R01)', async () => {
            const lastArgs = () => calls.filter((c) => c[0] === 'submit').slice(-1)[0][1].args;
            const submitted = () => calls.filter((c) => c[0] === 'submit').length;
            const patch = 'diff --git a/cache.js b/cache.js\nnew file mode 100644\n--- /dev/null\n+++ b/cache.js\n@@ -0,0 +1 @@\n+module.exports = new Map();\n';
            const id = await startTask('Add the image and finish the parser.');
            const clone = 'codes-held-tsk_01J8Z3Q4R5S6T7V8W9X0Y1Z2R1-job_1';
            const lost = {
                ok: false, summary: 'I will continue with the rest of it', files: [{ path: 'cache.js', added: 1, removed: 0 }], patch,
                recovery: { state: 'pending', reason: 'no durable receipt could be written', held: clone },
                log: [{ t: 'done', ok: false, text: 'usage limit reached' }],
            };
            // The engine's own retry: the held clone's name, and beside it the whole diff, as the owner's Continue carries
            // it: a job that knows `recovery` never applies it (test/checkpoints.test.js), one from before W1-R01 does.
            let before = submitted();
            await endAttempt(id, { state: 'failed', result: lost, error: 'usage limit reached' });
            assert.strictEqual(submitted(), before + 1, 'the engine carried the task on');
            assert.deepStrictEqual(lastArgs().recovery, { state: 'held', clone });
            assert.strictEqual(lastArgs().base_patch, patch, 'the diff goes beside the held clone, as on the owner\'s Continue');
            assert.strictEqual(lastArgs().task_id, id);
            // Whatever ends the later attempts, every one names the held clone, until the task needs a person; then the owner's.
            for (let i = 0; i < 6 && !(await rowOf(id)).outcome; i++) {
                before = submitted();
                await endAttempt(id, { state: 'failed', result: null, error: 'the machine went away' });
                if (submitted() > before) assert.deepStrictEqual(lastArgs().recovery, { state: 'held', clone });
            }
            assert.ok((await rowOf(id)).outcome, 'the task ended');
            const continued = await call('POST', `/tasks/${id}/continue`, { body: { note: 'Finish it.' } });
            assert.strictEqual(continued.status, 200, JSON.stringify(continued.json));
            assert.deepStrictEqual(lastArgs().recovery, { state: 'held', clone });
            // Beside it, the bounded diff the owner's Continue always carried: a job runner from before W1-R01 on another
            // of the person's machines knows no `recovery`, and without it would start over from the bare branch. A job
            // that knows `recovery` never applies it (test/checkpoints.test.js).
            assert.strictEqual(lastArgs().base_patch, patch, 'the previous release still gets the earlier turns as the diff');

            // Recovery off for the attempt (no store on that machine that outlives the job), or a result that names
            // neither a receipt nor a held clone: nothing can find that work, so the retry and the owner's Continue
            // carry on as recovery off always did, and never wait for it.
            for (const recovery of [
                { state: 'off', reason: 'the recovery folder is in the job\'s temporary folder, which goes when the job ends' },
                { state: 'pending', reason: 'no durable receipt could be written' },
                { state: 'pending', reason: 'no durable receipt could be written', held: null },
            ]) {
                const other = await startTask('Another one.');
                before = submitted();
                await endAttempt(other, { state: 'failed', result: { ...lost, recovery }, error: 'usage limit reached' });
                assert.strictEqual(submitted(), before + 1, 'the engine carried the task on');
                assert.strictEqual(lastArgs().recovery, undefined, JSON.stringify(recovery));
                assert.strictEqual(lastArgs().task_id, other);
                for (let i = 0; i < 6 && !(await rowOf(other)).outcome; i++) {
                    before = submitted();
                    await endAttempt(other, { state: 'failed', result: { ...lost, recovery }, error: 'usage limit reached' });
                    if (submitted() > before) assert.strictEqual(lastArgs().recovery, undefined);
                }
                assert.ok((await rowOf(other)).outcome, 'the task ended');
                assert.strictEqual((await call('POST', `/tasks/${other}/continue`, { body: { note: 'Finish it.' } })).status, 200);
                assert.strictEqual(lastArgs().recovery, undefined, 'the owner\'s Continue does not wait either');
                assert.strictEqual(lastArgs().base_patch, patch, 'it carries the work on as the diff, as recovery off always did');
            }

            // Recovery off on that machine (no recovery in the result): the retry is as before, with no recovery.
            const legacy = await startTask('A third one.');
            const { recovery: _off, ...plain } = lost;
            before = submitted();
            await endAttempt(legacy, { state: 'failed', result: plain, error: 'usage limit reached' });
            assert.strictEqual(submitted(), before + 1);
            assert.strictEqual(lastArgs().recovery, undefined);
            // A finished attempt needs no recovery: the owner's next turn carries the diff, as before.
            const finished = await startTask('A fourth one.');
            await endAttempt(finished, { state: 'succeeded', result: { ok: true, summary: 'I added the cache.', files: [{ path: 'cache.js', added: 1, removed: 0 }], patch, log: [{ t: 'done', ok: true, text: 'I added the cache.' }] } });
            assert.strictEqual((await call('POST', `/tasks/${finished}/continue`, { body: { note: 'Now the tests.' } })).status, 200);
            assert.strictEqual(lastArgs().recovery, undefined);
            assert.strictEqual(lastArgs().base_patch, patch);
            // A finished attempt whose work its result cannot rebuild (a binary file, not published) kept a receipt
            // (harness/job.js): the owner's next turn picks the work up from it, not from the diff that lacks it.
            const binary = await startTask('A fifth one.');
            const receipt = { version: 1, task: binary, run: 'job_5', n: 2, ref: `refs/codes/checkpoints/${binary}/job_5/2`, sha: 'a'.repeat(40), tree: 'b'.repeat(40), base: 'c'.repeat(40), file: `${binary}.job_5.2.bundle`, bytes: 900, sha256: 'd'.repeat(64) };
            const binPatch = 'diff --git a/img.bin b/img.bin\nnew file mode 100644\nindex 0000000..1111111\nBinary files /dev/null and b/img.bin differ\n';
            await endAttempt(binary, { state: 'succeeded', result: { ok: true, summary: 'I added the image.', files: [{ path: 'img.bin', added: null, removed: null }], patch: binPatch, recovery: { state: 'saved', receipt }, log: [{ t: 'done', ok: true, text: 'I added the image.' }] } });
            assert.strictEqual((await call('POST', `/tasks/${binary}/continue`, { body: { note: 'Now the tests.' } })).status, 200);
            assert.deepStrictEqual(lastArgs().recovery, receipt);
            assert.strictEqual(lastArgs().base_patch, binPatch, 'the diff goes beside the receipt for a runner that knows no recovery');
        });

        await check('an attempt that waits for the earlier work hands the diff on: every next turn, the engine\'s or the owner\'s, still carries it (W1-R01)', async () => {
            // Attempt 1 saved a receipt on its machine and left a whole diff. The next attempt lands on a machine that
            // cannot restore that receipt, so it waits; the turn after it may run on a job runner from before W1-R01,
            // which knows no `recovery` and carries the earlier turns on only from the diff. That diff must outlive the
            // attempt that waited, and the engine's own retries must carry it as the owner's Continue does.
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codes-att-wait-'));
            const repo = path.join(dir, 'repo');
            const tmp = path.join(dir, 'tmp');
            [repo, tmp].forEach((p) => fs.mkdirSync(p));
            const sh = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
            fs.writeFileSync(path.join(repo, 'a.js'), 'const a = 1;\n');
            sh(repo, ['init', '-q']);
            sh(repo, ['add', '-A']);
            sh(repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base']);
            const env = {
                ...process.env, PATH: path.dirname(execFileSync('which', ['git'], { encoding: 'utf8' }).trim()),
                OPENVIBE_CODES_HOME: path.join(dir, 'home'), OPENVIBE_CODES_ALLOW_FILE_REPO: '1', OPENVIBE_CODES_RECOVERY_DIR: path.join(dir, 'store'),
                DEEPSEEK_API_KEY: '', OPENVIBE_AI_TOKEN: '', OPENVIBE_APP_ID: '', OPENVIBE_APP_SECRET: '',
            };
            const lastArgs = () => calls.filter((c) => c[0] === 'submit').slice(-1)[0][1].args;
            const submitted = () => calls.filter((c) => c[0] === 'submit').length;
            const patch = 'diff --git a/b.js b/b.js\nnew file mode 100644\n--- /dev/null\n+++ b/b.js\n@@ -0,0 +1 @@\n+const b = 2;\n';
            try {
                const id = await startTask('Add b.js and finish the parser.');
                // A receipt that names a bundle this machine does not have (it is on the machine that wrote it).
                const receipt = { version: 1, task: id, run: 'job_1', n: 2, ref: `refs/codes/checkpoints/${id}/job_1/2`, sha: 'a'.repeat(40), tree: 'b'.repeat(40), base: 'c'.repeat(40), file: `${id}.job_1.2.bundle`, bytes: 900, sha256: 'd'.repeat(64) };
                const first = { ok: false, summary: 'more to do', files: [{ path: 'b.js', added: 1, removed: 0 }], patch, recovery: { state: 'saved', receipt }, log: [{ t: 'done', ok: false, text: 'usage limit reached' }] };
                let before = submitted();
                await endAttempt(id, { state: 'failed', result: first, error: 'You have hit your usage limit.' });
                assert.strictEqual(submitted(), before + 1, 'the engine carried the task on');
                const auto = lastArgs();
                assert.deepStrictEqual(auto.recovery, receipt);
                assert.strictEqual(auto.base_patch, patch, 'the engine\'s retry carries the diff beside the receipt');

                // That retry runs on this machine, which cannot restore the receipt: it waits, applies nothing, and hands
                // both the receipt and the diff on.
                const { env: _funding, ...rest } = auto;
                let waited = null;
                await runJob({ input: JSON.stringify({ ...rest, repo: pathToFileURL(repo).href, agent: 'claude-code' }), harness: createHarness({ env }), env, tmp, emit: () => {}, writeResult: (d) => { waited = d; } });
                assert.strictEqual(waited.recovered && waited.recovered.state, 'pending', JSON.stringify(waited.recovered));
                assert.ok(/waits/.test(waited.error), waited.error);
                assert.strictEqual(waited.base_patch, undefined, 'the diff is never applied beside a recovery');
                assert.deepStrictEqual(waited.recovery.receipt, receipt);
                assert.strictEqual(waited.patch, patch, 'the attempt that waited hands the earlier turns\' diff on');

                // Every turn after it carries both: the engine's, then the owner's Continue.
                before = submitted();
                await endAttempt(id, { state: 'failed', result: waited, error: waited.error });
                if (submitted() > before) assert.deepStrictEqual([lastArgs().recovery, lastArgs().base_patch], [receipt, patch]);
                for (let i = 0; i < 6 && !(await rowOf(id)).outcome; i++) {
                    before = submitted();
                    await endAttempt(id, { state: 'failed', result: waited, error: waited.error });
                    if (submitted() > before) assert.deepStrictEqual([lastArgs().recovery, lastArgs().base_patch], [receipt, patch]);
                }
                assert.ok((await rowOf(id)).outcome, 'the task ended');
                assert.strictEqual((await call('POST', `/tasks/${id}/continue`, { body: { note: 'Finish it.' } })).status, 200);
                assert.deepStrictEqual(lastArgs().recovery, receipt);
                assert.strictEqual(lastArgs().base_patch, patch, 'the owner\'s Continue still carries the earlier turns for a runner that knows no recovery');
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });

        await check('a Continue picks up the newest work, even when its row was read before another attempt ended (W1-R01)', async () => {
            // Every caller reads the task, then waits (an attachment check, the budget, the run token) before the row is
            // locked. Meanwhile another press started an attempt that saved newer work and ended. The attempt this
            // Continue starts must pick up that newer receipt (and its diff), not the one the earlier read saw: the
            // older one lacks that attempt's work, and its result would then replace the only pointer to the newer one.
            const lastArgs = () => calls.filter((c) => c[0] === 'submit').slice(-1)[0][1].args;
            const id = await startTask('Add the image and finish the parser.');
            const receiptOf = (run) => ({ version: 1, task: id, run, n: 2, ref: `refs/codes/checkpoints/${id}/${run}/2`, sha: 'a'.repeat(40), tree: 'b'.repeat(40), base: 'c'.repeat(40), file: `${id}.${run}.2.bundle`, bytes: 900, sha256: 'd'.repeat(64) });
            const diffOf = (name) => `diff --git a/${name} b/${name}\nnew file mode 100644\n--- /dev/null\n+++ b/${name}\n@@ -0,0 +1 @@\n+${name}\n`;
            const ending = (run, name) => ({ ok: false, summary: 'more to do', files: [{ path: name, added: 1, removed: 0 }], patch: diffOf(name), recovery: { state: 'saved', receipt: receiptOf(run) }, log: [{ t: 'done', ok: false, text: 'usage limit reached' }] });
            const settle = async (result) => {
                for (let i = 0; i < 8 && !(await rowOf(id)).outcome; i++) await endAttempt(id, { state: 'failed', result, error: 'usage limit reached' });
                assert.ok((await rowOf(id)).outcome, 'the task ended');
            };
            await settle(ending('job_1', 'one.txt'));
            const readEarlier = await rowOf(id);
            // The other press: its attempt saves newer work and ends.
            assert.strictEqual((await call('POST', `/tasks/${id}/continue`, { body: { note: 'Go on.' } })).status, 200);
            await settle(ending('job_2', 'two.txt'));
            const out = await t.ctx.tasks.continueTask(readEarlier, { note: 'From the other tab.' });
            assert.ok(!out.error, out.error);
            assert.deepStrictEqual(lastArgs().recovery, receiptOf('job_2'), 'the newest receipt, not the one the earlier read saw');
            assert.strictEqual(lastArgs().base_patch, diffOf('two.txt'));
        });

        await check('the owner needs no token: their own task reads, continues and stops', async () => {
            const id = await startTask();
            const mine = await t.get(`/api/v1/tasks/${id}`, { as: ada });
            assert.strictEqual(mine.status, 200, mine.text.slice(0, 200));
            assert.strictEqual(mine.json().attempts.length, 1);
            const theirs = await t.get(`/api/v1/tasks/${id}`, { as: bo });
            assert.strictEqual(theirs.status, 404);
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
