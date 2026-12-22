'use strict';
/**
 * Run locally (server/http/run.js, plan T16): a guest is asked to sign in; a person with no project they may
 * run jobs in creates one; a task is checked like the job runner checks it, recorded, and started as an OpenVibe Run job
 * for that person in their project (the task id is the idempotency key); its page streams the job's lines through
 * Codes and then shows the summary, the changed files and the patch; another person never sees it; cancelling reaches
 * Run; a form posted from another site is refused.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    // A stand-in OpenVibe.Run: what Codes asked, and the job each read answers.
    const calls = [];
    let state = 'queued';
    let result = null;
    let failSubmit = null;
    const sse = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('event: output\nid: 1\ndata: {"type":"output","seq":1,"chunk":"{\\"t\\":\\"step\\",\\"text\\":\\"Cloning\\"}\\n"}\n\n');
        res.end('event: end\nid: 2\ndata: {"type":"end","seq":2,"state":"succeeded"}\n\n');
    });
    await new Promise((ok) => sse.listen(0, '127.0.0.1', ok));
    const run = {
        enabled: true,
        async submit(o) { calls.push(['submit', o]); if (failSubmit) throw failSubmit; return { id: 'job_01J8Z3Q4R5S6T7V8W9X0Y1Z2J1', state: 'queued' }; },
        async read(jobId, who) { calls.push(['read', jobId, who]); return { id: jobId, state, result, error: state === 'failed' ? { code: 'run.job.worker_failed', detail: 'the machine went away' } : null }; },
        async cancel(jobId, who) { calls.push(['cancel', jobId, who]); return { id: jobId, state: 'cancelled' }; },
        async streamUrl(jobId, who) { calls.push(['stream', jobId, who]); return `http://127.0.0.1:${sse.address().port}/stream`; },
    };
    const t = await boot({ run });
    const ada = t.network.addUser('ada');
    const bo = t.network.addUser('bo');
    const post = (p, as, form, headers = {}) => t.get(p, { as, form, headers, method: 'POST' });

    await check('a guest is told what it is and asked to sign in', async () => {
        const r = await t.get('/run');
        assert.strictEqual(r.status, 200);
        // The visible H1 itself (not the title/meta phrase, which repeats it): removing the guest H1 must fail here.
        const h1 = r.text.match(/<h1>([^<]*)<\/h1>/);
        assert.ok(h1 && h1[1] === 'Run AI Coding Tasks on Your Own Machine', `guest H1: ${h1 && h1[1]}`);
        assert.strictEqual((r.text.match(/<h1>/g) || []).length, 1, 'exactly one guest H1');
        assert.ok(r.text.includes('/auth/login?next=%2Frun') && r.text.includes('openvibe.my'), 'guest is asked to sign in, with openvibe.my named');
    });

    let project;
    await check('with no project to run in, the person creates one first', async () => {
        const first = await t.get('/run', { as: ada });
        assert.ok(first.text.includes('One thing first: a project') && first.text.includes('type="hidden" name="repo"'));
        // UI note #242 (12-08): the empty list says the order and its action is the next step (the project here).
        assert.ok(first.text.includes('Three steps: a project (above), a computer of yours with OpenVibe Link'), first.text.slice(0, 200));
        assert.ok(first.text.includes('id="run-project"') && first.text.includes('href="#run-project"'), 'Make the project goes to the project form');
        // The project leads; who can open new tasks follows the list, with no "apply to existing" while there are none
        // (12-09, UI note #272).
        const projectAt = first.text.indexOf('One thing first: a project');
        const defaultsAt = first.text.indexOf('run-share-defaults');
        assert.ok(defaultsAt === -1 || defaultsAt > projectAt, 'the project form comes before the defaults');
        assert.ok(!first.text.includes('Apply to all my existing tasks'), 'nothing to apply to yet');
        const repo = 'https://github.com/OpenVibers/OpenVibe.Codes';
        const prompt = 'Review the mobile workspace';
        const prefilled = await t.get(`/run?prompt=${encodeURIComponent(prompt)}&repo=${encodeURIComponent(repo)}`, { as: ada });
        assert.ok(prefilled.text.includes(`name="repo" value="${repo}"`) && prefilled.text.includes(`name="prompt" value="${prompt}"`));
        assert.strictEqual((await post('/run/project', ada, { name: 'My code' }, { origin: 'https://evil.example' })).status, 403, 'cross-site');
        const made = await post('/run/project', ada, { name: 'My code', prompt, repo });
        assert.strictEqual(made.status, 303);
        assert.ok(made.headers.get('location').includes(`repo=${encodeURIComponent(repo)}`));
        const page = await t.get(made.headers.get('location'), { as: ada });
        assert.ok(page.text.includes(`name="repo" type="url" required`) && page.text.includes('My code'), page.text.slice(0, 400));
        project = /<option value="(prj_[0-9A-Z]{26})"/.exec(page.text)[1];
    });

    await check('each agent says whether it is ready on your machine (12-08 walk: which agent is signed in?)', async () => {
        t.network.addNode(ada.subject, { principal: 'lnk_01J8Z3Q4R5S6T7V8W9X0Y1Z2R1', node_id: 'node_run_ada', name: 'ada-laptop', status: 'active', last_seen_at: new Date().toISOString() });
        t.bot.addMachine({ id: 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2R1', node_id: 'lnk_01J8Z3Q4R5S6T7V8W9X0Y1Z2R1', name: 'ada-laptop', online: true, fleet_at: new Date().toISOString(), fleet: [
            { agent: 'claude-code', installed: true, signed_in: true, windows: [{ name: 'week', pct: 41, resets_at: new Date(Date.now() + 86400000).toISOString() }] },
            { agent: 'opencode', installed: true, signed_in: false, windows: [] },
        ] });
        const page = await t.get('/run', { as: ada });
        assert.match(page.text, /<option value="claude-code"[^>]*data-state="ok"[^>]*>Claude Code · 41% used<\/option>/, `ready, with its use: ${(page.text.match(/<option value="claude-code"[^\n]{0,160}/) || [''])[0]}`);
        assert.match(page.text, /<option value="opencode"[^>]*data-state="bad"[^>]*>OpenCode · Sign in<\/option>/, 'installed, not signed in');
        assert.match(page.text, /<option value="codex"[^>]*>Codex( · [^<]+)?<\/option>/, 'an agent with no reading still listed');
    });

    let taskId;
    await check('a task is checked like the runner checks it, then started as a Run job for that person', async () => {
        const bad = await post('/run', ada, { repo: 'http://github.com/a/b', prompt: 'x', project });
        assert.strictEqual(bad.status, 422);
        assert.ok(bad.text.includes('https'));
        assert.strictEqual(calls.length, 0, 'nothing was started');
        assert.strictEqual((await post('/run', ada, { repo: 'https://github.com/a/b', prompt: 'x', project }, { origin: 'https://evil.example' })).status, 403);
        const other = await post('/run', ada, { repo: 'https://github.com/a/b', prompt: 'x', project: 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P9' });
        assert.strictEqual(other.status, 422, 'only one of the person’s own projects');
        const ok = await post('/run', ada, { repo: 'https://github.com/OpenVibers/OpenVibe.Codes', ref: 'main', prompt: 'Fix the typo in README', agent: 'claude-code', project, push: '1', pull_request: '1' });
        assert.strictEqual(ok.status, 303, ok.text);
        taskId = /\/run\/tasks\/(tsk_[0-9A-Z]{26})$/.exec(ok.headers.get('location'))[1];
        const [kind, sent] = calls.find((c) => c[0] === 'submit');
        assert.strictEqual(kind, 'submit');
        assert.deepStrictEqual([sent.subject, sent.project, sent.key], [ada.subject, project, taskId]);
        // The harness's environment (Codes C3) is not part of the task's own arguments: it carries the run token.
        const { env, ...submitted } = sent.args;
        const args = Object.fromEntries(['repo', 'ref', 'prompt', 'permission', 'push', 'agent', 'model'].map((key) => [key, submitted[key]]));
        assert.deepStrictEqual(args, { repo: 'https://github.com/OpenVibers/OpenVibe.Codes', ref: 'main', prompt: 'Fix the typo in README', permission: 'edit', push: { branch: null, pull_request: true }, agent: 'claude-code', model: null });
        assert.deepStrictEqual(Object.keys(env || {}).sort(), ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS']);
        assert.strictEqual(env.ANTHROPIC_CUSTOM_HEADERS, 'x-openvibe-pay: person', 'with no key of their own, the person pays if they said yes to Codes (12-11)');
        assert.ok(env.ANTHROPIC_AUTH_TOKEN && env.ANTHROPIC_BASE_URL, 'the harness gets a run token and OpenVibe.AI\'s address');
        const row = await t.ctx.store.db.one('SELECT subject, project_id, job_id, state FROM run_tasks WHERE id = $1', [taskId]);
        assert.deepStrictEqual({ ...row }, { subject: ada.subject, project_id: project, job_id: 'job_01J8Z3Q4R5S6T7V8W9X0Y1Z2J1', state: 'queued' });
    });

    await check('its page is its owner’s: live lines through Codes while it runs, the result after', async () => {
        const theirs = await t.get(`/run/tasks/${taskId}`, { as: bo });
        assert.strictEqual(theirs.status, 404, 'another person');
        // UI note #243 (12-08): a task that is not yours and one that does not exist read the same, and a visitor can sign in.
        const missing = await t.get('/run/tasks/tsk_01J8Z3Q4R5S6T7V8W9X0Y1Z2ZZ', { as: bo });
        assert.ok(theirs.text.includes('No task here for you') && missing.text.includes('No task here for you'), 'the same words either way');
        const guest = await t.get(`/run/tasks/${taskId}`);
        assert.strictEqual(guest.status, 404);
        assert.ok(guest.text.includes(`href="/auth/login?next=${encodeURIComponent(`/run/tasks/${taskId}`)}"`), 'a visitor is offered Sign in back to this task');
        const guestMissing = await t.get('/run/tasks/tsk_01J8Z3Q4R5S6T7V8W9X0Y1Z2ZZ');
        assert.ok(guestMissing.text.includes('If someone shared this task with you, sign in to open it.'), 'never says which it is');
        const live = await t.get(`/run/tasks/${taskId}`, { as: ada });
        assert.ok(live.text.includes(`data-events="/run/tasks/${taskId}/events"`) && live.text.includes('Waiting for your machine'));
        const events = await t.get(`/run/tasks/${taskId}/events`, { as: ada });
        assert.strictEqual(events.status, 200);
        assert.match(events.headers.get('content-type'), /text\/event-stream/);
        assert.ok(events.text.includes('Cloning') && events.text.includes('event: end'));
        assert.strictEqual((await t.get(`/run/tasks/${taskId}/events`, { as: bo })).status, 404);
        const stream = calls.find((c) => c[0] === 'stream');
        assert.deepStrictEqual(stream[2], { subject: ada.subject, project });
        state = 'succeeded';
        result = { protocol: '1.0.0', lines: '1.1', log: [{ t: 'agent', agent: 'claude-code' }, { t: 'text', text: 'I fix <b>it</b></script>' }, { t: 'tool', id: 'e1', name: 'Edit', input: { file_path: 'README.md', old_string: 'teh', new_string: 'the' } }, { t: 'tool_result', id: 'e1', ok: true, output: 'ok' }, { t: 'mystery', x: 1 }, { t: 'done', ok: true, text: 'Fixed', duration_ms: 900 }], ok: true, agents: ['claude-code'], summary: 'Fixed <the> typo', files: [{ path: 'README.md', added: 1, removed: 1 }], patch: '@@ -1 +1 @@\n-teh\n+the\n', patch_truncated: false, push: { pushed: true, branch: 'openvibe-codes/x', branch_url: 'https://github.com/OpenVibers/OpenVibe.Codes/tree/openvibe-codes%2Fx', pull_request: 'https://github.com/OpenVibers/OpenVibe.Codes/pull/9' }, duration_ms: 42000 };
        // The page view is not a poll: age the row past the 10-minute fallback so this read checks Run once.
        await t.ctx.store.db.exec('UPDATE run_tasks SET updated_at = updated_at - $2 WHERE id = $1', [taskId, 11 * 60_000]);
        const done_ = await t.get(`/run/tasks/${taskId}`, { as: ada });
        // With the session on the page, its closing card says how it ended and what the agents said: the page does not repeat it.
        assert.ok(!done_.text.includes('The agents finished the task') && !done_.text.includes('What the agent said') && done_.text.includes('README.md'));
        assert.ok(done_.text.includes('pull/9') && done_.text.includes('data-patch') && !done_.text.includes('data-events'));
        // The session the result kept, for openvibe-shared/agent-session.js: known lines only, and nothing in them can end
        // the page's script early.
        assert.ok(done_.text.includes('data-session') && /<script src="[^"]*agent-session\.js[^"]*" defer>/.test(done_.text), 'the session and the component');
        const kept = JSON.parse(/<script type="application\/json" data-session-log>([\s\S]*?)<\/script>/.exec(done_.text)[1]);
        assert.deepStrictEqual(kept.map((l) => l.t), ['step', 'agent', 'text', 'tool', 'tool_result', 'done'], 'the streamed line first, then the result log’s known lines');
        assert.ok(!/<\/script>I|<b>it/.test(/data-session-log>([\s\S]*?)<\/script>/.exec(done_.text)[1]), 'no markup inside the data');
        assert.strictEqual(kept[2].text, 'I fix <b>it</b></script>', 'and the text reads back as it was');
        const api = await t.get(`/api/v1/tasks/${taskId}`, { as: ada });
        if (api.status === 200) assert.ok(!('log' in ((api.json && api.json.result) || {})), 'the task API passes codes.task@1\'s fields only');
        const row = await t.ctx.store.db.one('SELECT state, result FROM run_tasks WHERE id = $1', [taskId]);
        assert.strictEqual(row.state, 'succeeded');
        assert.strictEqual(row.result.summary, 'Fixed <the> typo');
        const list = await t.get('/run', { as: ada });
        assert.ok(list.text.includes(`/run/tasks/${taskId}`) && list.text.includes('Finished'));
    });

    await check('cancel reaches Run for a running task; a Run refusal at start leaves a failed task that says why', async () => {
        state = 'running';
        result = null;
        const ok = await post('/run', ada, { repo: 'https://github.com/a/b', prompt: 'Long task', project });
        const id = /tsk_[0-9A-Z]{26}/.exec(ok.headers.get('location'))[0];
        await t.ctx.store.db.exec("UPDATE run_tasks SET job_id = 'job_01J8Z3Q4R5S6T7V8W9X0Y1Z2J2' WHERE id = $1", [id]);
        assert.strictEqual((await post(`/run/tasks/${id}/cancel`, bo, {})).status, 404);
        const c = await post(`/run/tasks/${id}/cancel`, ada, {});
        assert.strictEqual(c.status, 303);
        assert.ok(calls.some((x) => x[0] === 'cancel' && x[1] === 'job_01J8Z3Q4R5S6T7V8W9X0Y1Z2J2'));
        const { RunError } = require('../server/domain/run-client');
        failSubmit = new RunError(403, 'project.not_delegated', 'not an admin of that project');
        const refused = await post('/run', ada, { repo: 'https://github.com/a/b', prompt: 'x', project });
        const rid = /tsk_[0-9A-Z]{26}/.exec(refused.headers.get('location'))[0];
        state = 'failed';
        const page = await t.get(`/run/tasks/${rid}`, { as: ada });
        assert.ok(page.text.includes('project.not_delegated'), page.text.slice(-800));
    });

    await t.close();
    sse.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
