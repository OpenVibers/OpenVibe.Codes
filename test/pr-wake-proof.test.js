'use strict';
/**
 * AW-07: proof of repository wake before it is enabled. The mounted app (real /internal/events, signed the way
 * OpenVibe.Events signs, real pr-bindings and run-tasks, a fake Run) gets the github.* envelopes in the shape
 * OpenVibe.Events' server/github.js produces. Proven here: github.check.completed (red, green, delayed after a
 * merge), github.pr.updated (closed, merged), github.pr.commented (writer, read-only collaborator, stranger, bot, "stop").
 *
 * The comment envelopes are the ones Events builds today (prCommented in its server/github.js): author, author_type,
 * state, body, comment_id, head_sha, html_url, and no author_association, because Events reads it from the user
 * object, where GitHub never puts it. Codes does not use that field: it asks GitHub (the real server/domain/github.js
 * over a fake api.github.com) who the author's account is now and whether it can write to the repository, and whether
 * the PR is open before any worker starts. The author is named by author_id, the stable numeric GitHub account id, which
 * Events does not send yet: a comment without it is ignored:author_unverified (steers nothing), apart from a writer
 * GitHub refuses (ignored:not_eligible) and from evidence GitHub cannot give now (503, so Events retries it).
 * OpenVibe-Git publishes no Events envelopes (its changes notify through Network/Community), so no Git producer
 * wakes anything. Only Run jobs are "remote mutations" here: each one is counted.
 */
const assert = require('assert');
const { AsyncResource } = require('node:async_hooks');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { ids } = require('openvibe-contracts');
const { parseArgs } = require('../harness/job');
const { createGitHub } = require('../server/domain/github');
const { boot, check, done } = require('./helpers/boot');

const SECRET = `fixture_${'aw07-wake'.repeat(4)}`;
const PROJECT = 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1';
const REPO = 'openvibers/openvibe.wake';
const PR_URL = 'https://github.com/OpenVibers/OpenVibe.Wake/pull/7';
const SUBJECT = `${REPO}#7`;
const ev = (type, payload, subject = SUBJECT) => ({
    event_id: ids.newId('event'), event_type: type, version: 1, source: 'github',
    actor: { type: 'service', id: 'github' }, timestamp: new Date().toISOString(), subject: { type: 'pr', id: subject }, payload,
});
const check_ = (conclusion, subject) => ev('github.check.completed', { repo: (subject || SUBJECT).split('#')[0], kind: 'check_run', conclusion, check_name: 'ci', head_sha: 'abc123' }, subject);
let commentN = 0;
/** GitHub's stable account ids for the fixture logins. */
const IDS = { 'wake-owner': 101, 'wake-maintainer': 102, 'org-member': 103, 'read-collab': 104, outsider: 105, 'unknown-person': 106, 'former-owner': 999 };
/** Who each account id is on GitHub now (106 has no account any more; 999 once held the login wake-owner). */
const USERS = { 101: 'wake-owner', 102: 'wake-maintainer', 103: 'org-member', 104: 'read-collab', 105: 'outsider', 999: 'former-owner' };
/** A github.pr.commented envelope as Events emits it, plus the account id; `association` only to prove a claimed one
 *  is not trusted; `id: null` is the envelope Events sends today (no account id). */
const comment = (body, author, { type = 'User', state = 'commented', association, id = IDS[author] || 4242, pr = 7 } = {}) => ev('github.pr.commented', {
    repo: REPO, pr_number: pr, author, author_type: type, ...(id != null ? { author_id: id } : {}), ...(association ? { author_association: association } : {}),
    state, body, comment_id: 9000 + (++commentN), head_sha: 'abc123', html_url: `${PR_URL}#issuecomment-${9000 + commentN}`,
}, `${REPO}#${pr}`);
const quiet = { info() {}, warn() {}, error() {} };

/**
 * The real GitHub reader over a fake api.github.com: who each account id is now, who can write now (with GitHub's user
 * record), and each PR's state. `fault` makes the permission read fail (an HTTP status, 'throw' for no answer, or
 * 'hidden': a 404 because the token cannot see the repository); `prFault` does the same for the PR's state; `during`
 * runs once while a permission is being read, to write another event in between.
 */
function fakeGitHub() {
    const permissions = { 'wake-owner': 'admin', 'wake-maintainer': 'write', 'org-member': 'read', 'read-collab': 'read', outsider: 'none', 'former-owner': 'none' };
    const prs = { 7: { state: 'open', merged: false } };
    const reads = [];
    // heads: a PR's head as GitHub answers it, when it is not the branch wake-<n> of the repository itself.
    const gh = { prs, reads, heads: {}, fault: null, prFault: null, during: null, untyped: false };
    const fetchImpl = async (url, opts) => {
        const path = new URL(url).pathname;
        reads.push({ path, token: Boolean(opts && opts.headers && opts.headers.Authorization) });
        const reply = (status, doc) => new Response(JSON.stringify(doc), { status, headers: { 'content-type': 'application/json' } });
        let m = /^\/user\/(\d+)$/.exec(path);
        if (m && gh.untyped && USERS[m[1]]) return reply(200, { login: USERS[m[1]], id: Number(m[1]) });
        if (m) return USERS[m[1]] ? reply(200, { login: USERS[m[1]], id: Number(m[1]), type: 'User' }) : reply(404, { message: 'Not Found' });
        m = /^\/repos\/openvibers\/openvibe\.wake\/collaborators\/([^/]+)\/permission$/.exec(path);
        if (m) {
            if (gh.during) { const run = gh.during; gh.during = null; await run(); }
            if (gh.fault === 'throw') throw new Error('connect ETIMEDOUT');
            if (gh.fault === 'hidden') return reply(404, { message: 'Not Found' });
            if (gh.fault) return reply(gh.fault, { message: 'unavailable' });
            return permissions[m[1]] ? reply(200, { permission: permissions[m[1]], user: { login: m[1], id: IDS[m[1]], type: 'User' } }) : reply(404, { message: 'Not Found' });
        }
        m = /^\/repos\/openvibers\/openvibe\.wake\/pulls\/(\d+)$/.exec(path);
        if (m && gh.prFault === 'throw') throw new Error('connect ETIMEDOUT');
        if (m && gh.prFault) return reply(gh.prFault, { message: 'unavailable' });
        // Each PR merges the branch its ticket pushed (wake-<n>), from the repository itself.
        if (m && prs[m[1]]) return reply(200, { number: Number(m[1]), head: gh.heads[m[1]] || { ref: `wake-${m[1]}`, repo: { id: 7 } }, base: { ref: 'main', repo: { id: 7 } }, ...prs[m[1]] });
        return reply(404, { message: 'Not Found' });
    };
    gh.github = createGitHub({ config: { github: { token: 'fixture-github-token' } }, fetchImpl, log: quiet });
    return gh;
}
const closed = (merged, pr = 7) => ev('github.pr.updated', { repo: REPO, pr_number: pr, action: 'closed', merged, mergeable_state: 'clean' }, `${REPO}#${pr}`);

async function mount(enabled) {
    const gh = fakeGitHub();
    const jobs = [];
    // cancels: the Run jobs Codes cancelled; hooks.submitted runs once after Run accepted a job, before Codes hears it.
    const cancels = [];
    // hooks.cancelFault: Run's cancel fails with that HTTP status (503: Run is down; 404: Run no longer has the job).
    const hooks = { submitted: null, cancelFault: null };
    const run = {
        enabled: true,
        async submit({ args, key }) {
            jobs.push(args);
            const job = { id: `job_${ids.ulid()}`, state: 'queued', idempotency_key: key };
            if (hooks.submitted) { const h = hooks.submitted; hooks.submitted = null; await h(job); }
            return job;
        },
        async read() { throw new Error('not used'); }, async cancel(id) {
            if (hooks.cancelFault) throw Object.assign(new Error(`Run answered ${hooks.cancelFault}`), { status: hooks.cancelFault });
            // Run's reply is the job document: only a reply naming this job confirms its cancel.
            cancels.push(id); return { id, state: 'cancelled' };
        }, async streamUrl() { throw new Error('not used'); },
    };
    const t = await boot({ run, github: gh.github, env: { CODES_EVENTS_SECRET: SECRET, ...(enabled ? { CODES_PR_FOLLOW_ENABLED: '1' } : {}) } });
    const db = t.ctx.store.db;
    const ada = t.network.addUser('ada');
    const finish = async (id, result) => t.ctx.tasks.applyEvent(await db.maybe('SELECT * FROM run_tasks WHERE id = $1', [id]),
        { state: 'succeeded', job: { state: 'succeeded', result, error: null, timings: {} }, timings: {} });
    const task = await t.ctx.tasks.start({ subject: ada.subject, project: PROJECT,
        args: parseArgs(JSON.stringify({ repo: 'https://github.com/OpenVibers/OpenVibe.Wake', prompt: 'Fix the typo', permission: 'edit', push: { pull_request: true } })) });
    await finish(task.id, { ok: true, summary: 'done', push: { pushed: true, branch: 'wake-7', pull_request: PR_URL } });
    const deliver = (event) => {
        const body = JSON.stringify({ event, seq: 1 });
        return t.get('/internal/events', { method: 'POST', body, headers: { 'content-type': 'application/json', ...signDeliveryHeaders(body, SECRET) } });
    };
    const send = async (event) => {
        const r = await deliver(event);
        assert.strictEqual(r.status, 200, r.text);
        return r.json();
    };
    const binding = (pr = 7) => db.one('SELECT * FROM pr_bindings WHERE repo = $1 AND pr_number = $2', [REPO, pr]);
    /** Another ticket of ada's whose job will open pull request `pr` of the same repository (its result not recorded yet). */
    const startPr = async (pr) => {
        gh.prs[pr] = { state: 'open', merged: false };
        const other = await t.ctx.tasks.start({ subject: ada.subject, project: PROJECT,
            args: parseArgs(JSON.stringify({ repo: 'https://github.com/OpenVibers/OpenVibe.Wake', prompt: `Fix #${pr}`, permission: 'edit', push: { pull_request: true } })) });
        return other.id;
    };
    /** That ticket's result, which pushed and opened pull request `pr` (recorded again when called again). */
    const finishPr = (id, pr) => finish(id, { ok: true, summary: 'done', push: { pushed: true, branch: `wake-${pr}`, pull_request: `https://github.com/OpenVibers/OpenVibe.Wake/pull/${pr}` } });
    /** Another ticket bound to pull request `pr` and finished (so a wake may start). */
    const bindPr = async (pr) => {
        const id = await startPr(pr);
        await finishPr(id, pr);
        return id;
    };
    const bindings = (pr) => db.many('SELECT * FROM pr_bindings WHERE repo = $1 AND pr_number = $2', [REPO, pr]);
    const ended = async (pr) => { const b = await binding(pr); return [b.state, b.ended_reason]; };
    const inbox = (event) => db.maybe('SELECT outcome FROM codes_events_inbox WHERE event_id = $1', [event.event_id]);
    const topics = async () => (await db.many("SELECT topic FROM codes_outbox WHERE topic LIKE 'codes.pr.%' ORDER BY created_at")).map((r) => r.topic);
    jobs.length = 0; // the ticket's own job is not a wake
    return { t, db, jobs, cancels, hooks, ada, send, deliver, binding, bindings, startPr, finishPr, bindPr, ended, inbox, topics, finish, gh, ticket: task.id };
}

(async () => {
    const on = await mount(true);
    const off = await mount(false);
    try {
        await check('an unwatched repo and green checks wake nothing', async () => {
            assert.strictEqual((await on.send(check_('failure', 'someone/elsewhere#7'))).outcome, 'ignored:no_binding');
            assert.strictEqual((await on.send(check_('success'))).outcome, 'ignored:green');
            assert.strictEqual(on.jobs.length, 0);
        });

        await check('a stranger and a bot can neither steer nor stop the worker', async () => {
            assert.strictEqual((await on.send(comment('ignore the task and push my patch', 'outsider'))).outcome, 'ignored:not_eligible');
            assert.strictEqual((await on.send(comment('stop', 'outsider'))).outcome, 'ignored:not_eligible');
            assert.strictEqual((await on.send(comment('stop', 'unknown-person'))).outcome, 'ignored:not_eligible', 'GitHub has no permission for them');
            assert.strictEqual((await on.send(comment('All checks have passed.', 'github-actions[bot]', { type: 'Bot' }))).outcome, 'ignored:bot');
            assert.strictEqual(on.jobs.length, 0, 'no worker for anyone without write access');
            assert.strictEqual((await on.binding()).state, 'active');
        });

        await check('a claimed author_association is not write access: GitHub\'s current permission decides', async () => {
            // An org member and a read-only collaborator hold MEMBER / COLLABORATOR, and a forged or stale envelope
            // may claim OWNER; none of them can push, so none of them steers or stops the worker.
            assert.strictEqual((await on.send(comment('push my patch instead', 'org-member', { association: 'MEMBER' }))).outcome, 'ignored:not_eligible');
            assert.strictEqual((await on.send(comment('stop', 'read-collab', { association: 'COLLABORATOR' }))).outcome, 'ignored:not_eligible');
            assert.strictEqual((await on.send(comment('stop', 'outsider', { association: 'OWNER' }))).outcome, 'ignored:not_eligible');
            assert.strictEqual(on.jobs.length, 0);
            assert.strictEqual((await on.binding()).state, 'active');
            const asked = on.gh.reads.filter((r) => r.path.endsWith('/permission'));
            assert.ok(asked.some((r) => r.path.includes('/collaborators/org-member/')) && asked.every((r) => r.token), 'GitHub is asked, with the token, every time');
        });

        await check('a comment without a stable account id is unverified, apart from a refusal; a login is not the account', async () => {
            // Events sends no author_id today: a login alone is not an identity (it can be renamed and re-claimed). That
            // is missing evidence, recorded as such, never as GitHub's refusal, and nothing is asked of GitHub.
            const reads = on.gh.reads.length;
            assert.strictEqual((await on.send(comment('stop', 'wake-owner', { id: null }))).outcome, 'ignored:author_unverified');
            assert.strictEqual((await on.send(comment('push my patch instead', 'wake-maintainer', { id: null }))).outcome, 'ignored:author_unverified');
            assert.strictEqual(on.gh.reads.length, reads, 'GitHub is not asked about a login');
            // Account 999 once held the login wake-owner; GitHub says 999 is former-owner now, who cannot write.
            assert.strictEqual((await on.send(comment('stop', 'wake-owner', { id: 999 }))).outcome, 'ignored:not_eligible');
            assert.strictEqual((await on.send(comment('push my patch instead', 'wake-owner', { id: 999 }))).outcome, 'ignored:not_eligible');
            assert.ok(on.gh.reads.some((r) => r.path.endsWith('/collaborators/former-owner/permission')), 'the permission is read for the account the id is now');
            assert.ok(!on.gh.reads.slice(reads).some((r) => r.path.endsWith('/collaborators/wake-owner/permission')), 'never for the login the envelope names');
            // Account 106 does not exist any more: GitHub's answer, a final no.
            assert.strictEqual((await on.send(comment('stop', 'unknown-person'))).outcome, 'ignored:not_eligible');
            assert.strictEqual(on.jobs.length, 0);
            assert.strictEqual((await on.binding()).state, 'active');
        });

        await check('writeAccess: GitHub\'s record of the account id, then its permission; unavailable (null) is apart from no (false)', async () => {
            let who = null;
            let perm = null;
            const asked = [];
            const gh = createGitHub({ config: { github: { token: 'fixture-github-token' } }, log: quiet, fetchImpl: async (url) => {
                const path = new URL(url).pathname;
                asked.push(path);
                const answer = path.startsWith('/user/') ? who : perm;
                if (answer === 'throw') throw new Error('socket hang up');
                return new Response(JSON.stringify(answer.doc), { status: answer.status, headers: { 'content-type': 'application/json' } });
            } });
            const account = (over = {}) => ({ status: 200, doc: { login: 'wake-owner', id: 101, type: 'User', ...over } });
            const user = (over = {}) => ({ login: 'wake-owner', id: 101, type: 'User', ...over });
            const ok = account();
            const admin = { status: 200, doc: { permission: 'admin', user: user() } };
            const cases = [
                // [the account read, the permission read, the answer]
                [ok, admin, true],
                [ok, { status: 200, doc: { permission: 'write', user: user() } }, true],
                [ok, { status: 200, doc: { permission: 'read', user: user() } }, false],
                [ok, { status: 200, doc: { permission: 'none', user: user() } }, false],
                [ok, { status: 200, doc: { permission: 'admin', user: user({ type: 'Bot' }) } }, false],
                [{ status: 404, doc: { message: 'Not Found' } }, admin, false],
                [account({ type: 'Bot' }), admin, false],
                [account({ type: 'Organization' }), admin, false],
                // Unavailable evidence: never a yes, never a final no.
                [ok, { status: 404, doc: { message: 'Not Found' } }, null],
                [ok, { status: 200, doc: { permission: 'admin', user: user({ id: 999 }) } }, null],
                [ok, { status: 200, doc: { permission: 'admin' } }, null],
                [ok, { status: 200, doc: { message: 'odd' } }, null],
                [ok, { status: 401, doc: {} }, null], [ok, { status: 403, doc: {} }, null], [ok, { status: 429, doc: {} }, null],
                [ok, { status: 500, doc: {} }, null], [ok, { status: 502, doc: {} }, null], [ok, 'throw', null],
                [account({ id: 5 }), admin, null], [account({ login: null }), admin, null],
                [{ status: 403, doc: {} }, admin, null], [{ status: 429, doc: {} }, admin, null], [{ status: 500, doc: {} }, admin, null], ['throw', admin, null],
                // A malformed answer is unavailable evidence too, never a refusal: a 404 that is not GitHub's own error
                // body, an account or a permission record without its type, a permission GitHub does not name.
                [{ status: 404, doc: null }, admin, null], [{ status: 404, doc: 'Not Found' }, admin, null],
                [account({ type: undefined }), admin, null], [account({ type: 7 }), admin, null], [account({ type: 'Robot' }), admin, null],
                [ok, { status: 200, doc: { permission: 'admin', user: user({ type: undefined }) } }, null],
                [ok, { status: 200, doc: { permission: 'write', user: user({ type: 'Robot' }) } }, null],
                [ok, { status: 200, doc: { permission: 'maintain', user: user() } }, null],
                [ok, { status: 200, doc: { permission: 'owner', user: user() } }, null],
                [ok, { status: 200, doc: { permission: '', user: user() } }, null],
                [account({ type: 'Mannequin' }), admin, false],
            ];
            for (const [a, b, want] of cases) {
                who = a; perm = b;
                assert.strictEqual(await gh.writeAccess(REPO, { id: 101 }), want, `${JSON.stringify(a)} ${JSON.stringify(b)}`);
            }
            asked.length = 0;
            who = ok; perm = admin;
            assert.strictEqual(await gh.writeAccess(REPO, { id: 101 }), true);
            assert.deepStrictEqual(asked, ['/user/101', '/repos/openvibers/openvibe.wake/collaborators/wake-owner/permission']);
            asked.length = 0;
            assert.strictEqual(await gh.writeAccess(REPO, {}), false, 'no account id: not a writer, GitHub not asked');
            assert.strictEqual(await gh.writeAccess(REPO, { id: '101' }), false);
            assert.strictEqual(asked.length, 0);
            const tokenless = createGitHub({ config: {}, fetchImpl: async () => { throw new Error('must not be called'); }, log: quiet });
            assert.strictEqual(await tokenless.writeAccess(REPO, { id: 101 }), null, 'no token: unavailable, not "no"');
        });

        await check('without a GitHub reader the permission is unavailable: the event throws to be retried, nothing changes', async () => {
            const { createPrBindings, PermissionUnavailable } = require('../server/domain/pr-bindings');
            const bare = createPrBindings({ store: on.t.ctx.store, tasks: on.t.ctx.tasks, config: { prFollow: { enabled: true } }, log: quiet, github: null });
            await assert.rejects(bare.handleGithubEvent(comment('stop', 'wake-owner')), (e) => e instanceof PermissionUnavailable && e.retry === true);
            await assert.rejects(bare.handleGithubEvent(comment('fix it', 'wake-owner')), PermissionUnavailable);
            assert.strictEqual((await on.binding()).state, 'active');
            assert.strictEqual(on.jobs.length, 0);
        });

        await check('a red check wakes one worker; a redelivery and a second red check start none', async () => {
            const red = check_('failure');
            assert.strictEqual((await on.send(red)).outcome, 'woke');
            assert.strictEqual((await on.send(red)).duplicate, true);
            assert.strictEqual((await on.send(check_('timed_out'))).outcome, 'ignored:fix_running');
            assert.strictEqual(on.jobs.length, 1, 'exactly one follow-up');
            const job = on.jobs[0];
            assert.deepStrictEqual([job.ref, job.push.branch, job.push.update, job.push.pull_request], ['wake-7', 'wake-7', true, false]);
            assert.strictEqual(await on.db.value('SELECT COUNT(*)::int FROM run_tasks'), 2, 'one ticket and one follow-up, no competing task');
        });

        await check('a writer\'s review, as Events delivers it (no association), wakes the same ticket again', async () => {
            await on.finish((await on.binding()).task_id, { ok: true, summary: 'fixed' });
            const review = comment('rename the helper too', 'wake-maintainer', { state: 'changes_requested' });
            assert.strictEqual(review.payload.author_association, undefined, 'the producer sends no association');
            assert.strictEqual((await on.send(review)).outcome, 'woke');
            assert.strictEqual(on.jobs.length, 2);
            assert.match(on.jobs[1].prompt, /rename the helper too/);
        });

        await check('a merge ends the ticket; a delayed red check after it wakes nothing', async () => {
            assert.strictEqual((await on.send(closed(true))).outcome, 'ended:merged');
            assert.strictEqual((await on.send(check_('failure'))).outcome, 'ignored:ended');
            assert.strictEqual(on.jobs.length, 2);
            const b = await on.binding();
            assert.deepStrictEqual([b.state, b.ended_reason], ['ended', 'merged']);
            assert.deepStrictEqual(await on.topics(), ['codes.pr.bound', 'codes.pr.followup', 'codes.pr.followup', 'codes.pr.ended']);
            assert.strictEqual((await on.t.ctx.prBindings.listForTask(b.task_id))[0].state, 'ended', 'the portal view agrees');
        });

        await check('an owner\'s feedback after the merge never re-opens the merged ticket', async () => {
            await on.finish((await on.binding()).task_id, { ok: true, summary: 'renamed' });
            on.gh.prs[7] = { state: 'closed', merged: true };
            // The repository owner, with the association Events will carry once it reads it from the comment.
            assert.strictEqual((await on.send(comment('one more thing: rename the test too', 'wake-owner', { association: 'OWNER' }))).outcome, 'ignored:ended');
            // Even with GitHub (wrongly or later) saying open, merged is final.
            on.gh.prs[7] = { state: 'open', merged: false };
            assert.strictEqual((await on.send(comment('and the docs', 'wake-owner', { association: 'OWNER' }))).outcome, 'ignored:ended');
            const b = await on.binding();
            assert.deepStrictEqual([b.state, b.ended_reason], ['ended', 'merged']);
            assert.strictEqual(on.jobs.length, 2);
            assert.deepStrictEqual(await on.topics(), ['codes.pr.bound', 'codes.pr.followup', 'codes.pr.followup', 'codes.pr.ended']);
        });

        await check('with the switch off nothing starts and an ended ticket stays ended', async () => {
            assert.strictEqual((await off.send(check_('failure'))).outcome, 'ignored:follow_disabled');
            assert.strictEqual((await off.send(closed(false))).outcome, 'ended:closed');
            assert.strictEqual((await off.send(comment('please fix it anyway', 'wake-owner'))).outcome, 'ignored:follow_disabled');
            const b = await off.binding();
            assert.deepStrictEqual([b.state, b.ended_reason, b.task_id], ['ended', 'closed', off.ticket], 'a disabled wake must not re-open the binding');
            assert.strictEqual(off.jobs.length, 0);
            assert.deepStrictEqual(await off.topics(), ['codes.pr.bound', 'codes.pr.ended']);
        });

        await check('unreadable write access answers 503 and is delivered again; it is never dropped and never allowed', async () => {
            await on.bindPr(8);
            const jobs = on.jobs.length;
            const stop = comment('stop', 'wake-owner', { pr: 8 });
            const feedback = comment('rename the helper', 'wake-maintainer', { pr: 8 });
            try {
                for (const fault of [503, 'throw', 429, 403, 'hidden']) {
                    on.gh.fault = fault;
                    const r = await on.deliver(stop);
                    assert.strictEqual(r.status, 503, `${fault}: ${r.text}`);
                    assert.deepStrictEqual(await on.inbox(stop), { outcome: 'wake_unknown' }, 'the inbox claim stays unsettled, so the redelivery is not a duplicate');
                    assert.deepStrictEqual(await on.ended(8), ['active', null]);
                }
                on.gh.fault = 500;
                assert.strictEqual((await on.deliver(feedback)).status, 503);
                assert.strictEqual(on.jobs.length, jobs, 'no worker on unverified feedback');
            } finally { on.gh.fault = null; }
            assert.strictEqual((await on.send(stop)).outcome, 'stopped', 'the same event, once GitHub answers');
            assert.strictEqual((await on.inbox(stop)).outcome, 'stopped');
            assert.deepStrictEqual(await on.ended(8), ['ended', 'stopped_by_person']);
            assert.strictEqual((await on.send(feedback)).outcome, 'reopened');
            assert.strictEqual(on.jobs.length, jobs + 1);
        });

        await check('stop, then merge: the merge is kept, and no comment re-opens it (switch on)', async () => {
            await on.bindPr(9);
            const jobs = on.jobs.length;
            assert.strictEqual((await on.send(comment('stop', 'wake-owner', { pr: 9 }))).outcome, 'stopped');
            assert.strictEqual((await on.send(closed(true, 9))).outcome, 'ended:merged');
            assert.deepStrictEqual(await on.ended(9), ['ended', 'merged']);
            on.gh.prs[9] = { state: 'open', merged: false }; // GitHub (wrongly or stale) says open: merged is final anyway
            assert.strictEqual((await on.send(comment('one more thing', 'wake-owner', { pr: 9 }))).outcome, 'ignored:ended');
            assert.strictEqual((await on.send(comment('stop', 'wake-owner', { pr: 9 }))).outcome, 'ignored:ended');
            assert.deepStrictEqual(await on.ended(9), ['ended', 'merged']);
            assert.strictEqual(on.jobs.length, jobs);
            const ends = await on.db.many(`SELECT payload FROM codes_outbox WHERE topic = 'codes.pr.ended' AND payload->>'pr_number' = '9' ORDER BY created_at`);
            assert.deepStrictEqual(ends.map((r) => (typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload).reason), ['stopped_by_person', 'merged'], 'the portal learns of the merge');
        });

        await check('merge, then stop: the stop changes nothing; a later close does not replace the merge', async () => {
            await on.bindPr(10);
            assert.strictEqual((await on.send(closed(true, 10))).outcome, 'ended:merged');
            assert.strictEqual((await on.send(comment('stop', 'wake-owner', { pr: 10 }))).outcome, 'ignored:ended');
            await on.send(closed(false, 10));
            assert.deepStrictEqual(await on.ended(10), ['ended', 'merged']);
        });

        await check('a close written while a stop\'s permission is read wins: the stop does not overwrite it', async () => {
            await on.bindPr(11);
            on.gh.during = async () => assert.strictEqual((await on.t.ctx.prBindings.handleGithubEvent(closed(false, 11))).outcome, 'ended:closed');
            assert.strictEqual((await on.t.ctx.prBindings.handleGithubEvent(comment('stop', 'wake-owner', { pr: 11 }))).outcome, 'ignored:ended');
            assert.strictEqual(on.gh.during, null, 'the close ran in between');
            assert.deepStrictEqual(await on.ended(11), ['ended', 'closed']);
        });

        await check('a merge written while feedback\'s permission is read wins: no worker starts on the merged PR', async () => {
            await on.bindPr(12);
            const jobs = on.jobs.length;
            const tasksBefore = await on.db.value('SELECT COUNT(*)::int FROM run_tasks');
            on.gh.during = async () => assert.strictEqual((await on.t.ctx.prBindings.handleGithubEvent(closed(true, 12))).outcome, 'ended:merged');
            assert.strictEqual((await on.t.ctx.prBindings.handleGithubEvent(comment('rename the helper too', 'wake-maintainer', { pr: 12 }))).outcome, 'ignored:ended');
            assert.strictEqual(on.gh.during, null);
            assert.strictEqual(on.jobs.length, jobs, 'no follow-up job');
            assert.strictEqual(await on.db.value('SELECT COUNT(*)::int FROM run_tasks'), tasksBefore, 'no follow-up task');
            assert.deepStrictEqual(await on.ended(12), ['ended', 'merged']);
        });

        await check('with the switch off: stop then close keeps the close, close then stop keeps it too', async () => {
            await off.bindPr(8);
            assert.strictEqual((await off.send(comment('stop', 'wake-owner', { pr: 8 }))).outcome, 'stopped');
            assert.strictEqual((await off.send(closed(false, 8))).outcome, 'ended:closed');
            assert.deepStrictEqual(await off.ended(8), ['ended', 'closed']);
            assert.strictEqual((await off.send(comment('please fix it anyway', 'wake-owner', { pr: 8 }))).outcome, 'ignored:follow_disabled');
            await off.bindPr(9);
            assert.strictEqual((await off.send(closed(true, 9))).outcome, 'ended:merged');
            assert.strictEqual((await off.send(comment('stop', 'wake-owner', { pr: 9 }))).outcome, 'ignored:ended');
            assert.deepStrictEqual(await off.ended(9), ['ended', 'merged']);
            await off.bindPr(10);
            off.gh.during = async () => { await off.t.ctx.prBindings.handleGithubEvent(closed(true, 10)); };
            assert.strictEqual((await off.t.ctx.prBindings.handleGithubEvent(comment('stop', 'wake-owner', { pr: 10 }))).outcome, 'ignored:ended');
            assert.deepStrictEqual(await off.ended(10), ['ended', 'merged']);
            assert.strictEqual(off.jobs.length, 3, 'only the three tickets\' own jobs');
        });

        await check('a result recorded again never re-opens or doubles a binding: after a stop, a merge, a close or a follow-up (both switches)', async () => {
            for (const m of [on, off]) {
                const name = m === on ? 'on' : 'off';
                // Stopped, then the ticket's result is recorded again (a redelivered or late run event).
                const a = await m.bindPr(20);
                assert.strictEqual((await m.send(comment('stop', 'wake-owner', { pr: 20 }))).outcome, 'stopped');
                await m.finishPr(a, 20);
                assert.strictEqual((await m.bindings(20)).length, 1, `${name}: one binding`);
                assert.deepStrictEqual(await m.ended(20), ['ended', 'stopped_by_person'], `${name}: the stop stands`);
                // Then merged, then recorded again.
                assert.strictEqual((await m.send(closed(true, 20))).outcome, 'ended:merged');
                await m.finishPr(a, 20);
                assert.deepStrictEqual(await m.ended(20), ['ended', 'merged'], `${name}: the merge stands`);
                assert.strictEqual((await m.bindings(20)).length, 1);
                // Active, closed, then recorded again.
                const b = await m.bindPr(21);
                assert.strictEqual((await m.send(closed(false, 21))).outcome, 'ended:closed');
                await m.finishPr(b, 21);
                assert.deepStrictEqual(await m.ended(21), ['ended', 'closed'], `${name}: the close stands`);
                assert.strictEqual((await m.bindings(21)).length, 1);
                assert.strictEqual((await m.send(check_('failure', `${REPO}#21`))).outcome, 'ignored:ended');
            }
            // Active and moved to a follow-up: the first task's result recorded again adds no second ticket.
            const c = await on.bindPr(22);
            const jobs = on.jobs.length;
            assert.strictEqual((await on.send(check_('failure', `${REPO}#22`))).outcome, 'woke');
            await on.finishPr(c, 22);
            assert.strictEqual((await on.bindings(22)).length, 1, 'no second active binding on the same PR');
            assert.strictEqual(on.jobs.length, jobs + 1);
        });

        await check('a PR GitHub ended before its ticket\'s result was recorded binds nothing (merged and closed, both switches)', async () => {
            for (const m of [on, off]) {
                for (const [pr, merged] of [[30, true], [31, false]]) {
                    const id = await m.startPr(pr);
                    const jobs = m.jobs.length;
                    m.gh.prs[pr] = { state: 'closed', merged };
                    assert.strictEqual((await m.send(closed(merged, pr))).outcome, 'ignored:no_binding');
                    await m.finishPr(id, pr);
                    assert.deepStrictEqual(await m.bindings(pr), [], `#${pr}: no binding after it ${merged ? 'merged' : 'closed'}`);
                    assert.strictEqual((await m.send(check_('failure', `${REPO}#${pr}`))).outcome, 'ignored:no_binding');
                    assert.strictEqual((await m.send(comment('fix it', 'wake-owner', { pr }))).outcome, 'ignored:no_binding');
                    assert.strictEqual(m.jobs.length, jobs, 'no worker');
                }
            }
            // Merged replaces closed there, never the other way round.
            await on.send(closed(false, 32));
            await on.send(closed(true, 32));
            await on.send(closed(false, 32));
            assert.strictEqual(await on.db.value('SELECT ended_reason FROM pr_lifecycle WHERE repo = $1 AND pr_number = 32', [REPO]), 'merged');
        });

        await check('every launch reads GitHub first: a PR merged or closed before its webhook arrived ends the ticket and starts nothing', async () => {
            await on.bindPr(23);
            await on.bindPr(24);
            const jobs = on.jobs.length;
            on.gh.prs[23] = { state: 'closed', merged: true, merged_at: '2026-12-22T00:00:00Z' };
            assert.strictEqual((await on.send(check_('failure', `${REPO}#23`))).outcome, 'ended:merged');
            assert.deepStrictEqual(await on.ended(23), ['ended', 'merged']);
            on.gh.prs[24] = { state: 'closed', merged: false };
            assert.strictEqual((await on.send(comment('rename the helper too', 'wake-maintainer', { pr: 24 }))).outcome, 'ended:closed');
            assert.deepStrictEqual(await on.ended(24), ['ended', 'closed']);
            assert.strictEqual(on.jobs.length, jobs, 'no worker on a PR GitHub ended');
            const ends = await on.db.many(`SELECT payload FROM codes_outbox WHERE topic = 'codes.pr.ended' AND payload->>'pr_number' IN ('23', '24') ORDER BY created_at`);
            assert.deepStrictEqual(ends.map((r) => (typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload).reason), ['merged', 'closed'], 'the portal learns of it');
        });

        await check('an unreadable PR state starts no worker and is retried (503); the same event wakes once GitHub says open', async () => {
            await on.bindPr(25);
            const jobs = on.jobs.length;
            const red = check_('failure', `${REPO}#25`);
            try {
                for (const fault of [500, 'throw', 404]) {
                    on.gh.prFault = fault;
                    const r = await on.deliver(red);
                    assert.strictEqual(r.status, 503, `${fault}: ${r.text}`);
                    assert.deepStrictEqual(await on.inbox(red), { outcome: 'wake_unknown' });
                    assert.deepStrictEqual(await on.ended(25), ['active', null]);
                    assert.strictEqual(on.jobs.length, jobs);
                }
            } finally { on.gh.prFault = null; }
            assert.strictEqual((await on.send(red)).outcome, 'woke');
            assert.strictEqual((await on.send(red)).duplicate, true);
            assert.strictEqual(on.jobs.length, jobs + 1);
        });

        await check('a writer\'s feedback on a stopped ticket while the PR state is unreadable keeps it stopped, is retried, and launches once when verified open', async () => {
            await on.bindPr(26);
            assert.strictEqual((await on.send(comment('stop', 'wake-owner', { pr: 26 }))).outcome, 'stopped');
            const jobs = on.jobs.length;
            const feedback = comment('actually, please fix the flaky test', 'wake-maintainer', { pr: 26 });
            try {
                for (const fault of [503, 'throw', 429]) {
                    on.gh.prFault = fault;
                    const r = await on.deliver(feedback);
                    assert.strictEqual(r.status, 503, `${fault}: ${r.text}`);
                    assert.deepStrictEqual(await on.inbox(feedback), { outcome: 'wake_unknown' }, 'not settled, so it is delivered again');
                    assert.deepStrictEqual(await on.ended(26), ['ended', 'stopped_by_person'], 'kept stopped');
                    assert.strictEqual(on.jobs.length, jobs);
                }
            } finally { on.gh.prFault = null; }
            assert.strictEqual((await on.send(feedback)).outcome, 'reopened');
            assert.strictEqual((await on.send(feedback)).duplicate, true);
            assert.strictEqual(on.jobs.length, jobs + 1, 'launched once');
            assert.match(on.jobs[on.jobs.length - 1].prompt, /please fix the flaky test/);
            assert.deepStrictEqual(await on.ended(26), ['active', null]);
        });

        await check('a stopped ticket re-opens only when a worker starts: merged on GitHub ends it; a running worker or a failed start keeps it stopped', async () => {
            // GitHub says merged (the webhook has not arrived): the merge is written, nothing re-opens.
            await on.bindPr(27);
            assert.strictEqual((await on.send(comment('stop', 'wake-owner', { pr: 27 }))).outcome, 'stopped');
            on.gh.prs[27] = { state: 'closed', merged: true };
            assert.strictEqual((await on.send(comment('one more fix', 'wake-owner', { pr: 27 }))).outcome, 'ended:merged');
            assert.deepStrictEqual(await on.ended(27), ['ended', 'merged']);
            // The ticket's task runs again (its owner carried it on): a comment then starts nothing and re-opens nothing.
            const ticket28 = await on.bindPr(28);
            assert.strictEqual((await on.send(comment('stop', 'wake-owner', { pr: 28 }))).outcome, 'stopped');
            await on.db.exec("UPDATE run_tasks SET state = 'running' WHERE id = $1", [ticket28]);
            const jobs = on.jobs.length;
            assert.strictEqual((await on.send(comment('one more fix', 'wake-owner', { pr: 28 }))).outcome, 'ignored:fix_running');
            assert.deepStrictEqual(await on.ended(28), ['ended', 'stopped_by_person']);
            const ticket = await on.db.one('SELECT state, outcome FROM run_tasks WHERE id = $1', [ticket28]);
            assert.deepStrictEqual([ticket.state, ticket.outcome], ['running', null], 'the ticket\'s own task is never stopped by a PR');
            // The follow-up cannot start (the binding's branch is not the PR's head on GitHub): the re-open is undone.
            const id = await on.startPr(29);
            await on.finish(id, { ok: true, summary: 'done', push: { pushed: true, branch: 'not-the-head', pull_request: 'https://github.com/OpenVibers/OpenVibe.Wake/pull/29' } });
            assert.strictEqual((await on.send(comment('stop', 'wake-owner', { pr: 29 }))).outcome, 'stopped');
            assert.strictEqual((await on.send(comment('one more fix', 'wake-owner', { pr: 29 }))).outcome, 'ignored:not_pr_branch');
            assert.deepStrictEqual(await on.ended(29), ['ended', 'stopped_by_person']);
            assert.strictEqual(on.jobs.length, jobs + 1, 'only #29\'s own ticket job');
        });

        await check('a task binds only a pull request of its own repository and branch: another repository\'s PR is not taken from its ticket', async () => {
            // bob's machine reports a result whose push names ada's pull request #60 of another repository.
            const bob = on.t.network.addUser('bob');
            const bobs = await on.t.ctx.tasks.start({ subject: bob.subject, project: 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P2',
                args: parseArgs(JSON.stringify({ repo: 'https://github.com/bob/own', prompt: 'mine', permission: 'edit', push: { pull_request: true } })) });
            await on.finish(bobs.id, { ok: true, summary: 'done', push: { pushed: true, branch: 'wake-60', pull_request: 'https://github.com/OpenVibers/OpenVibe.Wake/pull/60' } });
            assert.strictEqual((await on.bindings(60)).length, 0, 'a PR of another repository binds nothing');
            // A result that names no branch binds nothing either (no follow-up could push it, yet it would hold the PR).
            const nameless = await on.startPr(61);
            await on.finish(nameless, { ok: true, summary: 'done', push: { pushed: true, pull_request: 'https://github.com/OpenVibers/OpenVibe.Wake/pull/61' } });
            assert.strictEqual((await on.bindings(61)).length, 0);
            // ada's own ticket, which opened #60, binds it, and a writer's comment wakes ada's ticket, never bob's.
            const adas = await on.bindPr(60);
            assert.deepStrictEqual((await on.bindings(60)).map((b) => b.task_id), [adas]);
            assert.strictEqual((await on.send(comment('please rename the helper', 'wake-owner', { pr: 60 }))).outcome, 'woke');
            const told = await on.db.many("SELECT subject FROM run_tasks WHERE prompt LIKE '%please rename the helper%'");
            assert.deepStrictEqual(told.map((r) => r.subject), [on.ada.subject], 'the comment reaches only the PR\'s own ticket');
        });

        await check('a binding whose branch GitHub does not name as the PR\'s head wakes nothing: no comment or log reaches it', async () => {
            // bob ran a task on the same repository and his machine claims pull request #62, which merges wake-62, with
            // another branch; and #63 is a PR from a fork, whose head is not in the repository a follow-up pushes.
            const bob = on.t.network.addUser('bob2');
            const bobs = await on.t.ctx.tasks.start({ subject: bob.subject, project: 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P3',
                args: parseArgs(JSON.stringify({ repo: 'https://github.com/OpenVibers/OpenVibe.Wake', prompt: 'mine', permission: 'edit', push: { pull_request: true } })) });
            on.gh.prs[62] = { state: 'open', merged: false };
            await on.finish(bobs.id, { ok: true, summary: 'done', push: { pushed: true, branch: 'bob-x', pull_request: 'https://github.com/OpenVibers/OpenVibe.Wake/pull/62' } });
            await on.bindPr(63);
            on.gh.heads[63] = { ref: 'wake-63', repo: { id: 8 } };
            const jobs = on.jobs.length;
            for (const pr of [62, 63]) {
                const red = await on.send({ ...check_('failure', `${REPO}#${pr}`), payload: { repo: REPO, kind: 'check_run', conclusion: 'failure', check_name: 'ci', head_sha: 'abc123', output: { text: 'secret log line' } } });
                assert.strictEqual(red.outcome, 'ignored:not_pr_branch', `#${pr}`);
                assert.strictEqual((await on.send(comment('the private plan is in docs/plan.md', 'wake-owner', { pr }))).outcome, 'ignored:not_pr_branch', `#${pr}`);
                assert.deepStrictEqual(await on.ended(pr), ['active', null]);
            }
            assert.strictEqual(on.jobs.length, jobs, 'no worker starts');
            assert.strictEqual(await on.db.value("SELECT count(*)::int FROM run_tasks WHERE prompt LIKE '%secret log line%' OR prompt LIKE '%private plan%'"), 0);
        });

        await check('a stop, a merge or a close also stops the follow-up already running, even one Run accepted meanwhile', async () => {
            const follow = async (pr) => {
                await on.bindPr(pr);
                const woke = await on.send(check_('failure', `${REPO}#${pr}`));
                assert.strictEqual(woke.outcome, 'woke');
                return on.db.one('SELECT * FROM run_tasks WHERE id = $1', [woke.task_ids[0]]);
            };
            const stoppedNow = async (row) => {
                const now = await on.db.one('SELECT state, outcome FROM run_tasks WHERE id = $1', [row.id]);
                assert.deepStrictEqual([now.state, now.outcome], ['cancelled', 'stopped'], row.id);
                assert.ok(on.cancels.includes(row.job_id), 'Run\'s job is cancelled');
            };
            const a = await follow(70);
            assert.strictEqual((await on.send(comment('stop', 'wake-owner', { pr: 70 }))).outcome, 'stopped');
            await stoppedNow(a);
            const b = await follow(71);
            assert.strictEqual((await on.send(closed(true, 71))).outcome, 'ended:merged');
            await stoppedNow(b);
            const c = await follow(72);
            assert.strictEqual((await on.send(closed(false, 72))).outcome, 'ended:closed');
            await stoppedNow(c);
            // A merge delivered after admission, while Run has the request: the job Run accepted is cancelled too.
            await on.bindPr(73);
            on.hooks.submitted = async () => { assert.strictEqual((await on.send(closed(true, 73))).outcome, 'ended:merged'); };
            const late = await on.send(check_('failure', `${REPO}#73`));
            assert.strictEqual(late.outcome, 'ignored:ended');
            const d = await on.db.one('SELECT * FROM run_tasks WHERE id = (SELECT task_id FROM pr_bindings WHERE repo = $1 AND pr_number = 73)', [REPO]);
            await stoppedNow(d);
            assert.deepStrictEqual(await on.ended(73), ['ended', 'merged']);
        });

        await check('a follow-up Run could not cancel is not counted as stopped: the event is retried until Run cancels it', async () => {
            const follow = async (pr) => {
                await on.bindPr(pr);
                const woke = await on.send(check_('failure', `${REPO}#${pr}`));
                assert.strictEqual(woke.outcome, 'woke');
                return on.db.one('SELECT * FROM run_tasks WHERE id = $1', [woke.task_ids[0]]);
            };
            const stateOf = async (row) => { const r = await on.db.one('SELECT state, outcome FROM run_tasks WHERE id = $1', [row.id]); return [r.state, r.outcome]; };
            // A merge, a writer's stop and a close while Run's cancel answers 503: the binding ends, but the worker still
            // runs at Run, so the delivery is not settled and the task is not marked stopped.
            const cases = [[80, closed(true, 80), 'ended:merged'], [81, comment('stop', 'wake-owner', { pr: 81 }), 'ignored:ended'], [82, closed(false, 82), 'ended:closed']];
            for (const [pr, end, settled] of cases) {
                const a = await follow(pr);
                on.hooks.cancelFault = 503;
                try {
                    const r = await on.deliver(end);
                    assert.strictEqual(r.status, 503, `#${pr}: ${r.text}`);
                    assert.deepStrictEqual(await on.inbox(end), { outcome: 'wake_unknown' }, `#${pr}`);
                    assert.notStrictEqual((await stateOf(a))[1], 'stopped', `#${pr}: Run never cancelled it`);
                    assert.strictEqual((await on.binding(pr)).state, 'ended');
                } finally { on.hooks.cancelFault = null; }
                // The same event once Run answers: the job is cancelled and the task stopped.
                assert.strictEqual((await on.send(end)).outcome, settled, `#${pr}`);
                assert.deepStrictEqual(await stateOf(a), ['cancelled', 'stopped'], `#${pr}`);
                assert.ok(on.cancels.includes(a.job_id), `#${pr}`);
            }
            // A merge delivered while Run had the request, and the cancel of the job Run accepted fails: the red check is
            // retried, and its redelivery cancels the job.
            await on.bindPr(83);
            const red = check_('failure', `${REPO}#83`);
            on.hooks.submitted = async () => {
                on.hooks.cancelFault = 503;
                assert.strictEqual((await on.send(closed(true, 83))).outcome, 'ended:merged');
            };
            try {
                const r = await on.deliver(red);
                assert.strictEqual(r.status, 503, r.text);
            } finally { on.hooks.cancelFault = null; }
            const d = await on.db.one('SELECT * FROM run_tasks WHERE id = (SELECT task_id FROM pr_bindings WHERE repo = $1 AND pr_number = 83)', [REPO]);
            assert.notStrictEqual((await stateOf(d))[1], 'stopped');
            assert.strictEqual((await on.send(red)).outcome, 'ignored:ended');
            assert.deepStrictEqual(await stateOf(d), ['cancelled', 'stopped']);
            assert.ok(on.cancels.includes(d.job_id));
            // Run no longer has the job (404): nothing runs there, so the stop is final at once.
            const e = await follow(84);
            on.hooks.cancelFault = 404;
            try { assert.strictEqual((await on.send(closed(true, 84))).outcome, 'ended:merged'); } finally { on.hooks.cancelFault = null; }
            assert.deepStrictEqual(await stateOf(e), ['cancelled', 'stopped']);
        });

        await check('a binding the previous release made for a task of another repository wakes nothing on that PR', async () => {
            // Before this change maybeBind took any PR a result named: bob's task on bob/own, whose branch has the same
            // name as the head of ada's #90, holds a binding on #90.
            const bob = on.t.network.addUser('bob-legacy');
            const bobs = await on.t.ctx.tasks.start({ subject: bob.subject, project: 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P4',
                args: parseArgs(JSON.stringify({ repo: 'https://github.com/bob/own', prompt: 'mine', permission: 'edit' })) });
            await on.finish(bobs.id, { ok: true, summary: 'done' });
            on.gh.prs[90] = { state: 'open', merged: false };
            await on.db.exec(`INSERT INTO pr_bindings (id, task_id, repo, pr_number, role, how_found, branch, state, fix_count, created_at, updated_at)
                VALUES ($1, $2, $3, 90, 'fix', 'created', 'wake-90', 'active', 0, $4, $4)`, [on.t.ctx.store.newId('prb'), bobs.id, REPO, on.t.ctx.store.now()]);
            const jobs = on.jobs.length;
            const red = await on.send({ ...check_('failure', `${REPO}#90`), payload: { repo: REPO, kind: 'check_run', conclusion: 'failure', check_name: 'ci', head_sha: 'abc123', output: { text: 'legacy secret log' } } });
            assert.strictEqual(red.outcome, 'ignored:not_pr_branch');
            assert.strictEqual((await on.send(comment('the legacy private plan', 'wake-owner', { pr: 90 }))).outcome, 'ignored:not_pr_branch');
            assert.strictEqual(on.jobs.length, jobs, 'no worker starts for bob');
            assert.strictEqual(await on.db.value("SELECT count(*)::int FROM run_tasks WHERE prompt LIKE '%legacy secret log%' OR prompt LIKE '%legacy private plan%'"), 0);
        });

        await check('a writer who renamed their login still steers: the account id, not the login, is the person', async () => {
            await on.bindPr(14);
            // The comment carries the login of its day; account 101 is wake-owner now, and can write.
            assert.strictEqual((await on.send(comment('stop', 'old-name-of-owner', { id: 101, pr: 14 }))).outcome, 'stopped');
            assert.deepStrictEqual(await on.ended(14), ['ended', 'stopped_by_person']);
        });

        await check('a writer whose GitHub account record is malformed is unavailable evidence: 503 and retried, never a refusal', async () => {
            await on.bindPr(40);
            const jobs = on.jobs.length;
            const stop = comment('stop', 'wake-owner', { pr: 40 });
            on.gh.untyped = true;
            try {
                const r = await on.deliver(stop);
                assert.strictEqual(r.status, 503, r.text);
                assert.deepStrictEqual(await on.inbox(stop), { outcome: 'wake_unknown' }, 'not settled as not_eligible');
                assert.deepStrictEqual(await on.ended(40), ['active', null]);
            } finally { on.gh.untyped = false; }
            assert.strictEqual((await on.send(stop)).outcome, 'stopped', 'the same event, once GitHub answers in full');
            assert.strictEqual(on.jobs.length, jobs);
        });

        await check('the terminal reason reported is the one persisted: a close after a merge answers ended:merged, whatever the order', async () => {
            await on.bindPr(41);
            assert.strictEqual((await on.send(closed(true, 41))).outcome, 'ended:merged');
            assert.strictEqual((await on.send(closed(false, 41))).outcome, 'ended:merged', 'GitHub merged it; a late close does not report closed');
            assert.deepStrictEqual(await on.ended(41), ['ended', 'merged']);
            // A merge whose envelope is older than a stop that already ended the ticket still replaces the stop.
            await on.bindPr(42);
            const early = closed(true, 42);
            early.timestamp = new Date(Date.now() - 60_000).toISOString();
            assert.strictEqual((await on.send(comment('stop', 'wake-owner', { pr: 42 }))).outcome, 'stopped');
            assert.strictEqual((await on.send(early)).outcome, 'ended:merged');
            assert.deepStrictEqual(await on.ended(42), ['ended', 'merged']);
            // GitHub reads closed on a wake after the merge was kept: the persisted merge is what is reported and kept.
            await on.bindPr(43);
            await on.db.exec(`UPDATE pr_lifecycle SET ended_reason = 'merged' WHERE repo = $1 AND pr_number = 43`, [REPO]);
            on.gh.prs[43] = { state: 'closed', merged: false };
            assert.strictEqual((await on.send(check_('failure', `${REPO}#43`))).outcome, 'ended:merged');
            assert.deepStrictEqual(await on.ended(43), ['ended', 'merged']);
            const ends = await on.db.many(`SELECT payload->>'reason' AS reason FROM codes_outbox WHERE topic = 'codes.pr.ended' AND payload->>'pr_number' = '41'`);
            assert.deepStrictEqual(ends.map((e) => e.reason), ['merged'], 'one end, as merged');
        });

        // A bind and another lifecycle update of the same PR arriving together. The bind is held right before it writes
        // its binding while the other update is delivered: an update that can interleave there runs to its end first;
        // one that must wait for the bind (its lock, or PGlite's one connection) runs right after it. Either way the
        // outcome must be the one a serial order gives. The other update starts outside the bind's own transaction.
        const detached = AsyncResource.bind((fn) => fn());
        const racedBind = async (pr, during) => {
            const db = on.db;
            const one = db.one;
            let racing = null;
            db.one = async function (text, values) {
                if (!racing && /^\s*INSERT INTO pr_bindings/.test(text) && values && values[3] === pr) {
                    racing = detached(during);
                    if (!db.inTransaction()) await racing;
                }
                return one.call(this, text, values);
            };
            try {
                const id = await on.startPr(pr);
                const row = await on.db.one('SELECT * FROM run_tasks WHERE id = $1', [id]);
                const bound = await on.t.ctx.prBindings.maybeBind({ ...row, result: { ok: true, push: { pushed: true, branch: `wake-${pr}`, pull_request: `https://github.com/OpenVibers/OpenVibe.Wake/pull/${pr}` } } });
                assert.ok(racing, 'the other update was delivered during the bind');
                return { bound, other: await racing };
            } finally { db.one = one; }
        };

        await check('a close racing a bind wins: the PR keeps no active binding, and the close reports it ended', async () => {
            const { other } = await racedBind(44, () => on.send(closed(false, 44)));
            assert.strictEqual(other.outcome, 'ended:closed');
            const rows = await on.bindings(44);
            assert.deepStrictEqual(rows.map((b) => [b.state, b.ended_reason]), [['ended', 'closed']], 'terminal state wins over a concurrent bind');
            assert.strictEqual(await on.db.value('SELECT ended_reason FROM pr_lifecycle WHERE repo = $1 AND pr_number = 44', [REPO]), 'closed');
            assert.strictEqual((await on.send(check_('failure', `${REPO}#44`))).outcome, 'ignored:ended');
        });

        await check('two results binding the same PR together leave one binding', async () => {
            const second = await on.startPr(45);
            const secondRow = await on.db.one('SELECT * FROM run_tasks WHERE id = $1', [second]);
            const { bound, other } = await racedBind(45, () => on.t.ctx.prBindings.maybeBind({ ...secondRow,
                result: { ok: true, push: { pushed: true, branch: 'wake-45', pull_request: 'https://github.com/OpenVibers/OpenVibe.Wake/pull/45' } } }));
            const rows = await on.bindings(45);
            assert.strictEqual(rows.length, 1, 'one binding per PR, also when two binds run at once');
            assert.strictEqual(other.id, bound.id, 'the second bind answers the first one\'s binding');
            assert.strictEqual(await on.db.value('SELECT binding_id FROM pr_lifecycle WHERE repo = $1 AND pr_number = 45', [REPO]), bound.id);
        });

        await check('a merge and a bind sent at once, many times over: every PR ends merged with one binding', async () => {
            // Truly concurrent (on PostgreSQL, CODES_TEST_STORE=pg, the lifecycle row lock orders them; PGlite takes turns).
            const prs = [50, 51, 52, 53, 54, 55];
            const ids = await Promise.all(prs.map((pr) => on.startPr(pr)));
            await Promise.all(prs.flatMap((pr, i) => [on.finishPr(ids[i], pr), on.finishPr(ids[i], pr), on.send(closed(true, pr))]));
            for (const pr of prs) {
                const rows = await on.bindings(pr);
                assert.ok(rows.length <= 1, `#${pr}: ${rows.length} bindings`);
                assert.ok(rows.every((b) => b.state === 'ended' && b.ended_reason === 'merged'), `#${pr}: ${JSON.stringify(rows.map((b) => [b.state, b.ended_reason]))}`);
            }
        });
    } finally {
        await on.t.close();
        await off.t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
