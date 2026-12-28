'use strict';
/**
 * A pull request wake that Run refuses is a task that could not start, so the person is told, as for any other
 * task (notices: "a task that could not start"). Before the wake claim (#764) a refused follow-up went through
 * the ordinary start failure, which sent the "needs you" notice; the claim's settlement marked the task failed
 * but no longer told anyone. A wake that ended before it was sent (the PR closed) is not a failure: no notice.
 */
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { parseArgs } = require('../harness/job');
const { RunError } = require('../server/domain/run-client');
const { boot, check, done } = require('./helpers/boot');

const REPO = 'https://github.com/OpenVibers/OpenVibe.Codes';
const SLUG = 'openvibers/openvibe.codes';
const PROJECT = 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1';
let time = Date.now();
const at = () => new Date(time = Math.max(time + 1, Date.now())).toISOString();
const gh = (n, type, payload) => ({
    event_id: ids.newId('event'), event_type: type, version: 1, source: 'github', actor: { type: 'service', id: 'github' },
    timestamp: at(), subject: { type: 'pr', id: `${SLUG}#${n}` }, payload: { repo: SLUG, pr_number: n, ...payload },
});
const red = (n) => gh(n, 'github.check.completed', { conclusion: 'failure', check_name: 'build' });

(async () => {
    const pushes = [];
    const sent = [];
    let next = null;
    const run = {
        enabled: true,
        async submit(o) {
            if (o.args.push?.update) sent.push(o);
            const step = o.args.push?.update ? next : null;
            next = null;
            if (step) return step(o);
            return { id: `job_${ids.ulid()}`, state: 'queued', idempotency_key: o.key };
        },
        async read() { throw new Error('not used'); },
        async cancel() { return { state: 'cancelled' }; },
    };
    const notify = { async push(n) { pushes.push(n); return { sent: true }; } };
    // GitHub as Codes reads it before a comment steers and before any launch (AW-07): a writer, an open PR.
    const github = { async writeAccess(repo, { id }) { return id === 4242; },
        async pullRequestNow(repo, n) { return { state: 'open', head_ref: `fixture-${n}`, head_same_repo: true }; } };
    const t = await boot({ run, notify, github, env: { CODES_PR_FOLLOW_ENABLED: '1' } });
    const db = t.ctx.store.db;
    const ada = t.network.addUser('ada');
    const bindings = t.ctx.prBindings;
    const seed = async (n) => {
        const args = parseArgs(JSON.stringify({ repo: REPO, prompt: 'Fix a fixture typo', permission: 'edit', push: { pull_request: true } }));
        const initial = await t.ctx.tasks.start({ subject: ada.subject, project: PROJECT, args });
        const job = { state: 'succeeded', result: { ok: true, summary: 'done', push: { pushed: true, branch: `fixture-${n}`, pull_request: `${REPO}/pull/${n}` } },
            timings: { finished_at: at() }, error: null };
        return t.ctx.tasks.applyEvent(initial, { state: 'succeeded', job, timings: job.timings });
    };
    const needsFor = (id) => pushes.filter((p) => p.title === 'Your task needs you' && p.url.endsWith(`/tasks/${encodeURIComponent(id)}`));

    try {
        await check('a refused wake tells the person once that the follow-up could not start', async () => {
            const n = 3101;
            await seed(n);
            const before = sent.length;
            next = () => { throw new RunError(409, 'run.job.node_offline', 'the machine is away'); };
            const r = await bindings.handleGithubEvent(red(n));
            assert.equal(r.outcome, 'ignored:fix_refused');
            const id = sent[before].key;
            const row = await db.one('SELECT * FROM run_tasks WHERE id = $1', [id]);
            assert.equal(row.state, 'failed');
            const told = needsFor(id);
            assert.equal(told.length, 1, 'the person hears that the automatic fix could not start');
            assert.match(told[0].message, /could not start: run\.job\.node_offline/);
            assert.equal((await db.many("SELECT 1 FROM codes_notices WHERE task_id = $1 AND kind = 'needs'", [id])).length, 1);
        });

        await check('a wake that ended before it was sent (the PR closed) tells no one', async () => {
            const n = 3102;
            await seed(n);
            const before = sent.length;
            const pushesBefore = pushes.length;
            // The PR closes while the follow-up is being prepared: admission refuses to send it.
            const real = t.ctx.tasks.start;
            t.ctx.tasks.start = async (o) => {
                await db.exec("UPDATE pr_bindings SET state = 'ended', ended_reason = 'closed' WHERE repo = $1 AND pr_number = $2", [SLUG, n]);
                return real(o);
            };
            try {
                await bindings.handleGithubEvent(red(n));
            } finally { t.ctx.tasks.start = real; }
            assert.equal(sent.length, before, 'nothing reaches Run');
            const stopped = await db.one("SELECT * FROM run_tasks WHERE subject = $1 AND outcome = 'stopped' ORDER BY created_at DESC LIMIT 1", [ada.subject]);
            assert.equal(stopped.state, 'cancelled');
            assert.equal(pushes.length, pushesBefore, 'an ended wake is not a task that needs the person');
        });

        // The real Run client admits the wake only after its service token arrives; a token failure before that
        // (Network answers 5xx) is a refusal with nothing sent. If the PR was merged, or the person said "stop",
        // during that wait, the end wins as it does at admission: the wake is cancelled and nobody is told.
        for (const [label, n, end] of [
            ['merged', 3103, () => gh(3103, 'github.pr.updated', { action: 'closed', merged: true })],
            ['stopped by a comment', 3104, () => gh(3104, 'github.pr.commented', { body: 'stop', author_type: 'User', author_id: 4242 })],
        ]) {
            await check(`a wake refused before admission after the PR was ${label} tells no one`, async () => {
                await seed(n);
                const pushesBefore = pushes.length;
                run.admitsBeforeSubmit = true;
                next = async () => {
                    await bindings.handleGithubEvent(end());
                    throw new RunError(503, 'run.unavailable', 'OpenVibe.Run did not answer: the token endpoint answered 502');
                };
                try {
                    await bindings.handleGithubEvent(red(n));
                } finally { delete run.admitsBeforeSubmit; }
                const id = sent[sent.length - 1].key;
                const row = await db.one('SELECT * FROM run_tasks WHERE id = $1', [id]);
                assert.equal(row.state, 'cancelled');
                assert.equal(row.outcome, 'stopped');
                assert.equal(needsFor(id).length, 0, 'no "needs you" for a pull request the person ended');
                assert.equal(pushes.length, pushesBefore);
                const b = await db.one('SELECT state, wake_claim FROM pr_bindings WHERE repo = $1 AND pr_number = $2', [SLUG, n]);
                assert.equal(b.state, 'ended');
                assert.equal(b.wake_claim, null, 'the claim is released');
            });
        }
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { process.stderr.write((e.stack || String(e)) + '\n'); process.exit(1); });
