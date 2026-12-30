'use strict';
/**
 * User JSON API for coding tasks (server/http/me-api.js): a signed-in person can list, start, read and cancel their own
 * tasks at /api/v1/me/tasks without a service token. A first task auto-creates a project when the person has none.
 */
const assert = require('assert');
const { validate } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const calls = [];
    const owners = new Map();   // job id -> the person the fake Run started it for
    let state = 'queued';
    let jobError = null;
    const run = {
        enabled: true,
        async submit(o) {
            calls.push(['submit', o]);
            const id = o.args && o.args.mode === 'login' ? `job_01J8Z3Q4R5S6T7V8W9X0Y1Z2L${owners.size}` : 'job_01J8Z3Q4R5S6T7V8W9X0Y1Z2J1';
            owners.set(id, o.subject);
            return { id, state: 'queued' };
        },
        // As Run reads a delegated job: only for the person the service started it for (an unknown job is 404 too).
        async read(jobId, who) {
            calls.push(['read', jobId, who]);
            const owner = owners.get(jobId);
            if (owner && who && owner !== who.subject) throw Object.assign(new Error('no such job'), { status: 404, code: 'run.job_not_found' });
            if (!owner && !/Z2J1$/.test(jobId)) throw Object.assign(new Error('no such job'), { status: 404, code: 'run.job_not_found' });
            return { id: jobId, state, result: null, error: jobError };
        },
        async stdin(jobId, who, input) { calls.push(['stdin', jobId, who, input]); return { sent: true }; },
        async cancel(jobId, who) { calls.push(['cancel', jobId, who]); state = 'cancelled'; return { id: jobId, state }; },
        async streamUrl() { throw new Error('not used'); },
    };
    const t = await boot({ run });
    const ada = t.network.addUser('ada');
    const bo = t.network.addUser('bo');

    const call = async (method, path, { as = null, body = undefined, origin } = {}) => {
        const headers = {};
        if (origin) headers.origin = origin;
        return t.get(`/api/v1/me${path}`, { as, method, ...(body !== undefined ? { json: body } : {}), headers });
    };

    const ask = { repo: 'https://github.com/OpenVibers/OpenVibe.Codes', prompt: 'Add a test.' };

    try {
        await check('a guest is refused', async () => {
            assert.strictEqual((await call('GET', '/tasks')).status, 401);
            assert.strictEqual((await call('POST', '/tasks', { body: ask })).status, 401);
        });

        await check('a first task creates a project, starts the Run job and validates as codes.task-start-result@1', async () => {
            const r = await call('POST', '/tasks', { as: ada, body: ask });
            assert.strictEqual(r.status, 201, r.text);
            const json = r.json();
            assert.ok(validate('codes.task-start-result@1', json).valid, JSON.stringify(validate('codes.task-start-result@1', json).errors));
            assert.strictEqual(json.task.state, 'queued');
            assert.strictEqual(json.task.repo, ask.repo);
            const submit = calls.find((c) => c[0] === 'submit')[1];
            assert.strictEqual(submit.subject, ada.subject);
            assert.ok(submit.project, 'a project was created');
            // The harness's environment (Codes C3) is not part of the task's own arguments: it carries the run token.
            const { env, ...submitted } = submit.args;
            const args = Object.fromEntries(['repo', 'ref', 'prompt', 'permission', 'push', 'agent', 'model'].map((key) => [key, submitted[key]]));
            // A task with no agent named is auto (Codes C9c): the router names the agent it picked, so the task and its
            // first attempt carry it (no fleet has been reported here, so the standard ladder starts at MiniMax).
            assert.deepStrictEqual(args, { repo: ask.repo, ref: null, prompt: ask.prompt, permission: 'edit', push: null, agent: 'minimax-code', model: null });
            assert.deepStrictEqual(Object.keys(env || {}).sort(), ['OPENAI_API_KEY', 'OPENAI_BASE_URL'], 'the harness gets a run token and OpenVibe.AI\'s address');
        });

        await check('the task is listed and readable by its owner, not by another person', async () => {
            const list = await call('GET', '/tasks', { as: ada });
            assert.strictEqual(list.status, 200);
            const tasks = list.json().tasks;
            assert.strictEqual(tasks.length, 1);
            const id = tasks[0].id;
            const one = await call('GET', `/tasks/${id}`, { as: ada });
            assert.strictEqual(one.status, 200);
            assert.ok(validate('codes.task@1', one.json()).valid);
            assert.strictEqual(one.json().id, id);
            const other = await call('GET', `/tasks/${id}`, { as: bo });
            assert.strictEqual(other.status, 404);
        });

        await check('cancel reaches Run and returns the final state', async () => {
            const list = await call('GET', '/tasks', { as: ada });
            const id = list.json().tasks[0].id;
            // REVIEW-0 (11-03): a cross-site post cannot cancel it, as it cannot start one.
            const cross = await call('POST', `/tasks/${id}/cancel`, { as: ada, origin: 'https://evil.example' });
            assert.strictEqual(cross.status, 403);
            assert.ok(!calls.some((x) => x[0] === 'cancel'), 'nothing reached Run');
            const approval = await t.ctx.approvals.create({ task: { id, subject: ada.subject }, tool: 'Read', input: {} });
            const c = await call('POST', `/tasks/${id}/cancel`, { as: ada });
            assert.strictEqual(c.status, 200);
            assert.strictEqual(c.json().state, 'cancelled');
            assert.ok(calls.some((x) => x[0] === 'cancel'));
            const saved = await t.ctx.approvals.get(id, approval.id);
            assert.deepStrictEqual([saved.decision, saved.decided_by, saved.decided_via], ['deny', 'conductor', 'stop']);
        });

        await check('a cross-site JSON post is refused', async () => {
            const r = await call('POST', '/tasks', { as: ada, body: ask, origin: 'https://evil.example' });
            assert.strictEqual(r.status, 403);
        });

        await check('signing an agent in on a machine: only yours, only a known agent, and only by its person (2026-11-16)', async () => {
            const codeOf = (r) => { try { return JSON.parse(r.text).code; } catch { return undefined; } };   // problem+json
            assert.strictEqual((await call('POST', '/agents/claude-code/sign-in', { body: { machine: 'lnk_x' } })).status, 401, 'a guest');
            const unknown = await call('POST', '/agents/no-such-agent/sign-in', { as: ada, body: { machine: 'lnk_x' } });
            assert.deepStrictEqual([unknown.status, codeOf(unknown)], [422, 'codes.agent_unknown']);
            const none = await call('POST', '/agents/claude-code/sign-in', { as: ada, body: {} });
            assert.deepStrictEqual([none.status, codeOf(none)], [422, 'codes.machine_required']);
            const notHers = await call('POST', '/agents/claude-code/sign-in', { as: ada, body: { machine: 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2ZZ' } });
            assert.ok([404, 503].includes(notHers.status), `a machine that is not hers is never pinned (${notHers.status} ${notHers.text})`);
            assert.ok(!calls.some((c) => c[0] === 'submit' && c[1] && c[1].args && c[1].args.mode === 'login'), 'nothing was started');
            const cross = await call('POST', '/agents/claude-code/sign-in', { as: ada, body: { machine: 'lnk_x' }, origin: 'https://evil.example' });
            assert.strictEqual(cross.status, 403);
            const code = await call('POST', '/agents/sign-in/job_01J8Z3Q4R5S6T7V8W9X0Y1Z2J9/code', { as: bo, body: { code: 'x' } });
            assert.deepStrictEqual([code.status, codeOf(code)], [404, 'codes.sign_in_not_found'], 'nobody types to a sign-in that is not theirs');
        });

        await check('a sign-in this process never saw (Codes restarted, 12-10) takes its owner\'s code; Run says whose it is', async () => {
            // The job was started for ada before a deploy restarted Codes: this process has no record of it.
            const codeOf = (r) => { try { return JSON.parse(r.text).code; } catch { return undefined; } };
            const job = 'job_01J8Z3Q4R5S6T7V8W9X0Y1Z2J1';
            const ownersCode = await call('POST', `/agents/sign-in/${job}/code`, { as: ada, body: { code: 'ABCD-1234' } });
            assert.strictEqual(ownersCode.status, 200, ownersCode.text);
            assert.strictEqual(ownersCode.json().sent, true);
            const typed = calls.filter((c) => c[0] === 'stdin' && c[1] === job);
            assert.strictEqual(typed.length, 1);
            assert.strictEqual(typed[0][3].data, 'ABCD-1234\n');
            assert.strictEqual(typed[0][2].subject, ada.subject, 'typed as its owner');
            const someoneElse = await call('POST', `/agents/sign-in/${job}/code`, { as: bo, body: { code: 'x' } });
            assert.deepStrictEqual([someoneElse.status, codeOf(someoneElse)], [404, 'codes.sign_in_not_found'], 'Run refuses another person, so Codes does too');
            assert.strictEqual(calls.filter((c) => c[0] === 'stdin').length, 1, 'nothing typed for bo');
        });

        await check('how a sign-in ended: busy when the machine refused it, offline when none took it (12-10, plan 8.9)', async () => {
            const job = 'job_01J8Z3Q4R5S6T7V8W9X0Y1Z2J1';
            const keep = state;
            try {
                state = 'failed'; jobError = { code: 'run.job.worker_failed', detail: 'bot:not_ready' };
                const busy = await call('GET', `/agents/sign-in/${job}`, { as: ada });
                assert.strictEqual(busy.status, 200, busy.text);
                assert.deepStrictEqual(busy.json(), { state: 'failed', reason: 'busy' });
                state = 'expired'; jobError = { code: 'run.job.unplaceable', detail: 'ttl_ms ran out before any node offering worker:code' };
                assert.deepStrictEqual((await call('GET', `/agents/sign-in/${job}`, { as: ada })).json(), { state: 'expired', reason: 'offline' });
                state = 'failed'; jobError = { code: 'run.job.failed', detail: 'exit 1' };
                assert.deepStrictEqual((await call('GET', `/agents/sign-in/${job}`, { as: ada })).json(), { state: 'failed' }, 'anything else: no reason word');
                assert.strictEqual((await call('GET', `/agents/sign-in/${job}`, { as: bo })).status, 404, 'only its owner reads it');
            } finally { state = keep; jobError = null; }
        });

        await check('the map of OpenVibe: signed in only; the whole map, a task\'s repositories, or the brief (2026-11-16)', async () => {
            assert.strictEqual((await call('GET', '/system-map')).status, 401);
            let map = null;
            try { map = require('openvibe-contracts/lib/system-map'); } catch { map = null; }
            const whole = await call('GET', '/system-map', { as: ada });
            if (!map) { assert.strictEqual(whole.status, 503, 'an older openvibe-contracts: said plainly'); return; }
            assert.strictEqual(whole.status, 200);
            const body = JSON.parse(whole.text);
            assert.ok(body.services.length > 20 && body.libraries.length === 3, 'services and the three libraries');
            assert.ok(!JSON.stringify(body).includes('127.0.0.1'), 'no internal origins');
            const picked = JSON.parse((await call('GET', `/system-map?task=${encodeURIComponent('the search box in the menu shows its label twice')}`, { as: ada })).text);
            assert.strictEqual(picked.picks[0].name, 'OpenVibe.Shared');
            const md = await call('GET', `/system-map?format=md&task=${encodeURIComponent('Actor shows its bookkeeping as thoughts')}`, { as: ada });
            assert.match(md.headers.get('content-type') || '', /text\/markdown/);
            assert.match(md.text, /OpenVibe\.Actor/);
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
