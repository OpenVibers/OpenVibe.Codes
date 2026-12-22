'use strict';

/**
 * A ticket follows its pull request (AL5).
 *
 * A binding is one row per ticket (task): the repo, the PR number, the role this ticket plays there
 * (review|verify|fix) and how the PR was found (created|worktree|review). A red check, a merge conflict or
 * a review comment on the PR wakes the SAME worker: a follow-up Run job on the PR branch, with the failing
 * evidence in its prompt. At most 3 automatic fixes per PR; a person's "stop" ends the binding; a merged or
 * closed PR ends it too. A bot's comment or a CI result never wakes an ended binding. A person's comment can
 * re-open one that was stopped, and wakes it once, but only after GitHub confirms the PR is open now; while GitHub's
 * answer cannot be read the binding stays stopped and the event is retried (PrStateUnavailable), and a re-open that
 * starts no worker is undone. A merged or closed binding stays ended, whichever order the events arrive in: a merge or
 * close replaces a person's stop, a stop never replaces a merge or close, and a wake or stop decided before a merge or
 * close was written changes nothing (each one is a guarded UPDATE on a binding that is still active).
 *
 * Terminal state wins before a bind and before a launch. A PR binds once: a task result recorded again, or late (after
 * a stop, a merge or a close, or after the binding moved to a follow-up), never adds an active binding, and a PR that
 * GitHub ended before any ticket was bound to it (table pr_ended) binds nothing. Every worker launch first reads the PR's
 * state from GitHub: merged or closed ends the PR's bindings (as the webhook would have) and starts nothing; unreadable
 * starts nothing and the event is retried.
 *
 * Only a person whom GitHub reports as able to write to the repository now steers or stops the worker
 * (github.writeAccess: the collaborator permission admin or write, read on every comment). The producer contract: a
 * github.pr.commented envelope names its author by the stable numeric GitHub account id (payload.author_id); GitHub is
 * asked who that id is now and what that account may do, so a renamed login claimed by someone else is not them. The
 * comment's author_association and its login are not trusted for this. Three answers stay apart:
 *   - no account id in the envelope (OpenVibe.Events does not send one yet): the identity is unverified, recorded as
 *     ignored:author_unverified; a redelivery carries the same envelope, so it is not retried;
 *   - GitHub answered and the account is not a writer (or no longer exists, or is not a person): ignored:not_eligible;
 *   - the evidence is unavailable now (no token, refused, rate-limited, hidden, malformed, no answer): the event
 *     throws PermissionUnavailable; the consumer rolls back its inbox claim and answers 503, so OpenVibe.Events
 *     delivers it again later; nothing was written.
 * None of them steers or stops anything. The worker never merges its own PR: a follow-up pushes the
 * same branch again (push.update, never a force push) and opens no new pull request; the harness has no merge
 * step at all.
 *
 * No polling: GitHub webhooks arrive through OpenVibe.Events (server/github.js there) as github.* envelopes,
 * delivered to Codes' /internal/events consumer, which calls handleGithubEvent here. The binding follows the
 * newest task: after a follow-up starts, the binding's task_id moves to it, so the next wake carries the same
 * ticket forward. Every bind, follow-up and end also writes a codes.pr.* outbox row (bound|followup|ended),
 * so the portal can show the ticket without reading this table.
 *
 * The switch is default-off: with CODES_PR_FOLLOW_ENABLED unset, red checks are recorded (ignored:
 * follow_disabled), no follow-up starts and an ended binding is not re-opened.
 *
 *   const bindings = createPrBindings({ store, tasks, outbox, config, log, github });   // github: server/domain/github.js
 *   await bindings.maybeBind(taskRow);            // after a task ends with a PR: idempotent, in-tx safe
 *   await bindings.handleGithubEvent(envelope);   // → { outcome, task_ids, followed_up }
 */
const { parseArgs } = require('../../harness/job');

const ROLES = new Set(['review', 'verify', 'fix']);
const MAX_FIXES_PER_PR = 3;
/** Check conclusions that wake a verify|fix binding (a cancelled run is usually superseded, not broken). */
const RED_CONCLUSIONS = new Set(['failure', 'timed_out', 'action_required']);
/** A person's comment that is only "stop" (or starts "stop:" / "stop —") ends the binding instead of waking it.
 *  A sentence that happens to begin with the word ("stop the flaky retry loop") is a normal comment. */
const STOP_RE = /^\s*stop\s*(?:[:—–-]\s*.*)?[.!]?\s*$/i;
/** Ended reasons that are final: GitHub merged or closed the PR, so no comment re-opens the binding. */
const FINAL_REASONS = new Set(['merged', 'closed']);
const MAX_PROMPT = 16000;
/** A comment's author could not be checked against GitHub now: the event is retried, never read as "allowed". */
class PermissionUnavailable extends Error {
    constructor(message) { super(message); this.name = 'PermissionUnavailable'; this.code = 'codes.pr_permission_unavailable'; this.retry = true; }
}
/** The PR's state could not be read from GitHub now: no worker starts and nothing re-opens; the event is retried. */
class PrStateUnavailable extends Error {
    constructor(message) { super(message); this.name = 'PrStateUnavailable'; this.code = 'codes.pr_state_unavailable'; this.retry = true; }
}
const MAX_BODY = 4000;
const MAX_EVIDENCE = 6000;

const slug = (v) => (typeof v === 'string' ? v.toLowerCase() : null);
const num = (v) => (Number.isInteger(v) && v > 0 ? v : null);
const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : null);

/** owner/name and the PR number of a github.com pull URL, or null. */
function parsePrUrl(url) {
    if (typeof url !== 'string') return null;
    const m = /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d+)(?:\/|$)/.exec(url.trim());
    if (!m) return null;
    return { repo: `${m[1]}/${m[2]}`.toLowerCase(), number: Number(m[3]) };
}

function createPrBindings({ store, tasks, outbox = null, config = {}, log = console, github = null } = {}) {
    if (!store) throw new TypeError('pr-bindings need a store');
    const db = store.db;
    const enabled = Boolean(config.prFollow && config.prFollow.enabled);
    // A comment's author as a writer: 'unverified' when the envelope names no stable account id; else true, false, or
    // null when GitHub cannot say now (without a reader too).
    const writer = async (repo, payload) => {
        const id = payload.author_id;
        if (!Number.isSafeInteger(id) || id <= 0) return 'unverified';
        if (!github || typeof github.writeAccess !== 'function') return null;
        const may = await github.writeAccess(repo, { id });
        return may === true ? true : (may === false ? false : null);
    };
    // The PR's state on GitHub now: 'open' | 'merged' | 'closed', or null when it cannot be read (without a reader too).
    const prState = async (repo, number) => {
        const s = github && typeof github.pullRequestState === 'function' ? await github.pullRequestState(repo, number) : null;
        return ['open', 'merged', 'closed'].includes(s) ? s : null;
    };

    const emit = async (topic, subject, payload) => {
        if (!outbox || typeof outbox.emitPr !== 'function' || !subject) return null;
        try { return await outbox.emitPr(topic, subject, payload); } catch (e) { log.warn(`[Codes] pr-bindings outbox: ${e.message}`); return null; }
    };

    /**
     * Bind a finished task to the PR its result pushed (role fix, found when created). A PR binds once: any binding it
     * already has (active, stopped, merged or closed, on this task or on a follow-up the binding moved to) is returned
     * as it is, so a result recorded again or late never re-opens an ended ticket nor adds a second one; a PR GitHub
     * already merged or closed (pr_ended) binds nothing. Uses the ambient transaction when called from run-tasks'
     * recordState.
     */
    async function maybeBind(row) {
        if (!row || !row.id || !row.result) return null;
        let result = row.result;
        if (typeof result === 'string') { try { result = JSON.parse(result); } catch { return null; } }
        const push = result && typeof result.push === 'object' ? result.push : null;
        if (!push || push.pushed !== true || typeof push.pull_request !== 'string') return null;
        const pr = parsePrUrl(push.pull_request);
        if (!pr) return null;
        const branch = str(push.branch, 200);
        const seen = await db.maybe('SELECT * FROM pr_bindings WHERE repo = $1 AND pr_number = $2 ORDER BY created_at DESC LIMIT 1', [pr.repo, pr.number]);
        if (seen) return seen;
        const gone = await db.maybe('SELECT reason FROM pr_ended WHERE repo = $1 AND pr_number = $2', [pr.repo, pr.number]);
        if (gone) {
            log.info(`[Codes] pr-bind ${pr.repo}#${pr.number}: not bound, GitHub already ${gone.reason} it`);
            return null;
        }
        const now = store.now();
        const bound = await db.one(
            `INSERT INTO pr_bindings (id, task_id, repo, pr_number, role, how_found, branch, state, fix_count, created_at, updated_at)
             VALUES ($1, $2, $3, $4, 'fix', 'created', $5, 'active', 0, $6, $6) RETURNING *`,
            [store.newId('prb'), row.id, pr.repo, pr.number, branch, now],
        );
        await emit('codes.pr.bound',
            row.subject, { task_id: row.id, repo: pr.repo, pr_number: pr.number, role: 'fix', branch });
        return bound;
    }

    const forPr = (repo, number, { activeOnly = false } = {}) => db.many(
        `SELECT * FROM pr_bindings WHERE repo = $1 AND pr_number = $2${activeOnly ? ` AND state = 'active'` : ''} ORDER BY created_at ASC`,
        [repo, number],
    );

    /**
     * End bindings, guarded in the UPDATE itself so a stale read never decides: a person's stop ends only a binding
     * that is still active; GitHub's close also replaces a stop; a merge replaces anything but a merge. → the rows
     * that changed (each with its codes.pr.ended).
     */
    const END_GUARD = {
        merged: `ended_reason IS DISTINCT FROM 'merged'`,
        closed: `(ended_reason IS NULL OR ended_reason NOT IN ('merged', 'closed'))`,
    };
    async function endAll(rows, reason) {
        const guard = END_GUARD[reason] || `state = 'active'`;
        const changed = [];
        for (const b of rows) {
            const row = await db.maybe(`UPDATE pr_bindings SET state = 'ended', ended_reason = $2, updated_at = $3 WHERE id = $1 AND ${guard} RETURNING *`,
                [b.id, reason, store.now()]);
            if (!row) continue;
            changed.push(row);
            const owner = await db.maybe('SELECT subject FROM run_tasks WHERE id = $1', [row.task_id]);
            await emit('codes.pr.ended', owner && owner.subject,
                { task_id: row.task_id, repo: row.repo, pr_number: row.pr_number, reason });
        }
        return changed;
    }

    /** GitHub merged or closed the PR: remember it (even with no binding yet) and end every binding it has. */
    async function endPr(repo, number, reason) {
        await db.exec(`INSERT INTO pr_ended (repo, pr_number, reason, ended_at) VALUES ($1, $2, $3, $4)
            ON CONFLICT (repo, pr_number) DO UPDATE SET reason = 'merged', ended_at = EXCLUDED.ended_at
            WHERE EXCLUDED.reason = 'merged' AND pr_ended.reason <> 'merged'`, [repo, number, reason, store.now()]);
        return endAll(await forPr(repo, number), reason);
    }

    const fixesForPr = async (repo, number) => {
        const r = await db.maybe('SELECT COALESCE(SUM(fix_count), 0) AS n FROM pr_bindings WHERE repo = $1 AND pr_number = $2', [repo, number]);
        return Number((r && r.n) || 0);
    };

    /** The follow-up prompt: the failing evidence first, the original task after, the no-merge rule in both. */
    function followupPrompt({ binding, parent, evidence, fixN, automatic = true }) {
        const lead = automatic
            ? `Automatic follow-up ${fixN} of ${MAX_FIXES_PER_PR}`
            : 'Follow-up requested by a person';
        const head = `${lead} for ${binding.repo} pull request #${binding.pr_number} (ticket task ${parent.id}).\n\nEvidence from the PR:\n${evidence}\n\nThe branch is ${binding.branch || '(the PR branch)'}: it is already checked out, fix it there, and push the same branch again — no new branch, no new pull request, and never merge anything yourself.`;
        const tail = `\n\nThe original task was:\n${typeof parent.prompt === 'string' ? parent.prompt : ''}`;
        return (head + tail).slice(0, MAX_PROMPT);
    }

    /**
     * Start one follow-up Run job for the binding's ticket: same repo, the PR branch checked out and pushed
     * again (update, non-force), no new PR. The binding moves to the new task. Throws when Run refuses. → null when
     * the binding is no longer active on that ticket (a merge, close or stop was written since it was read): the
     * claim is a guarded UPDATE, which in the consumer's transaction also holds the row until the wake is recorded.
     */
    async function startFollowup(read, evidence, { automatic = true } = {}) {
        const binding = await db.maybe(`UPDATE pr_bindings SET updated_at = $2 WHERE id = $1 AND state = 'active' AND task_id = $3 RETURNING *`,
            [read.id, store.now(), read.task_id]);
        if (!binding) return null;
        const parent = await db.maybe('SELECT * FROM run_tasks WHERE id = $1', [binding.task_id]);
        if (!parent) throw new Error(`ticket task ${binding.task_id} is gone`);
        if (!binding.branch) throw new Error('the binding names no branch to push again');
        const fixes = await fixesForPr(binding.repo, binding.pr_number);
        const prompt = followupPrompt({ binding, parent, evidence, fixN: fixes + 1, automatic });
        // The worker's own harness session, when the task's last attempt recorded one: the follow-up continues the
        // same conversation instead of re-reading the repository from nothing. A machine without it falls back to
        // the prompt (harness/job.js treats an unknown resume as the agent's own error and hands off normally).
        const last = await db.maybe('SELECT agent, session FROM codes_attempts WHERE task_id = $1 ORDER BY n DESC LIMIT 1', [parent.id]);
        const agent = (last && last.agent) || parent.agent || null;
        const resume = last && typeof last.session === 'string' && last.session ? last.session : null;
        const args = parseArgs(JSON.stringify({
            repo: parent.repo, ref: binding.branch, prompt, agent,
            permission: 'edit',
            push: { branch: binding.branch, pull_request: false, update: true },
            ...(resume ? { resume } : {}),
        }));
        let actorRef = null;
        if (parent.actor_ref) { try { const p = typeof parent.actor_ref === 'string' ? JSON.parse(parent.actor_ref) : parent.actor_ref; if (p && typeof p === 'object') actorRef = p; } catch { actorRef = null; } }
        const task = await tasks.start({ subject: parent.subject, project: parent.project_id, args, via: parent.via, key: null, actorRef });
        await db.exec(`UPDATE pr_bindings SET task_id = $2, fix_count = fix_count + $5, last_wake_at = $3, last_wake_reason = $4, updated_at = $3 WHERE id = $1`,
            [binding.id, task.id, store.now(), evidence.slice(0, 120), automatic ? 1 : 0]);
        await emit('codes.pr.followup', parent.subject,
            { task_id: task.id, parent_task_id: parent.id, repo: binding.repo, pr_number: binding.pr_number, fix_n: fixes + 1, automatic });
        return task;
    }

    /** Whether the binding's current task has finished, so a follow-up may start (one worker per ticket at a time). */
    const idleTask = async (b) => {
        const current = await db.maybe('SELECT id, state FROM run_tasks WHERE id = $1', [b.task_id]);
        return !current || ['succeeded', 'failed', 'cancelled', 'expired'].includes(current.state);
    };

    /**
     * One wake across the PR's active bindings of the given roles. → { started, skipped, ended } of task ids, and
     * terminal: 'merged'|'closed' when GitHub says the PR ended (its bindings are ended, nothing starts). Before any
     * launch the PR's state is read from GitHub (`verified` when the caller has just read it): unreadable throws
     * PrStateUnavailable, so nothing starts on a PR not verified open.
     */
    async function wake(rows, { roles, evidence, reason, eventId, automatic = true, verified = null }) {
        const started = [];
        const skipped = [];
        const ended = [];
        if (!enabled) return { started, skipped, ended, disabled: true };
        // The cap bounds automatic fixes only: a person's comment is a new instruction and may start a manual one.
        if (automatic && await fixesForPr(rows[0].repo, rows[0].pr_number) >= MAX_FIXES_PER_PR) return { started, skipped, ended, capped: true };
        const ready = [];
        for (const b of rows) {
            if (!roles.has(b.role) || !await idleTask(b)) skipped.push(b.task_id); else ready.push(b);
        }
        if (!ready.length) return { started, skipped, ended };
        const state = verified || await prState(rows[0].repo, rows[0].pr_number);
        if (state === null) throw new PrStateUnavailable(`the state of ${rows[0].repo}#${rows[0].pr_number} cannot be read from GitHub now; retry later`);
        if (state !== 'open') {
            await endPr(rows[0].repo, rows[0].pr_number, state);
            return { started, skipped, ended: ready.map((b) => b.task_id), terminal: state };
        }
        for (const b of ready) {
            try {
                const task = await startFollowup(b, evidence, { automatic });
                if (!task) { ended.push(b.task_id); continue; }
                started.push(task.id);
                log.info(`[Codes] pr-follow ${b.repo}#${b.pr_number} woke ${task.id} (${reason}, ${eventId})`);
            } catch (e) {
                log.warn(`[Codes] pr-follow ${b.repo}#${b.pr_number} failed to wake: ${e.message}`);
                skipped.push(b.task_id);
            }
        }
        return { started, skipped, ended };
    }
    /** What a wake that started nothing records: ended when the binding ended under it, else a fix is running. */
    const idle = (r) => (r.ended.length && !r.skipped.length ? 'ignored:ended' : 'ignored:fix_running');

    /**
     * A github.* envelope (already inbox-deduped by the consumer). → { outcome, task_ids, followed_up }.
     * outcome is what the consumer records: woke, stopped, reopened, ended:<reason>, ignored:<why>.
     */
    async function handleGithubEvent(event) {
        if (!event || typeof event.event_type !== 'string') return { outcome: 'ignored:payload', task_ids: [], followed_up: [] };
        const subject = event.subject && typeof event.subject === 'object' ? event.subject : null;
        const m = subject && typeof subject.id === 'string' ? /^([a-z0-9-]+(?:\/[a-z0-9._-]+))#(\d+)$/.exec(subject.id) : null;
        if (!m) return { outcome: 'ignored:payload', task_ids: [], followed_up: [] };
        const repo = m[1];
        const number = Number(m[2]);
        const payload = event.payload && typeof event.payload === 'object' ? event.payload : {};
        // The subject is the routing key (a check fans out one envelope per PR, so its payload names no number);
        // a payload that names another repo or PR is not ours.
        if (payload.repo !== undefined && slug(payload.repo) !== repo) return { outcome: 'ignored:payload', task_ids: [], followed_up: [] };
        if (payload.pr_number !== undefined && num(payload.pr_number) !== number) return { outcome: 'ignored:payload', task_ids: [], followed_up: [] };
        // GitHub merged or closed it: recorded before anything else, even with no binding yet, so a task result that
        // arrives later binds nothing (terminal state wins before a bind).
        if (event.event_type === 'github.pr.updated' && payload.action === 'closed') {
            const reason = payload.merged === true ? 'merged' : 'closed';
            const before = await forPr(repo, number);
            await endPr(repo, number, reason);
            if (!before.length) return { outcome: 'ignored:no_binding', task_ids: [], followed_up: [] };
            return { outcome: `ended:${reason}`, task_ids: before.map((b) => b.task_id), followed_up: [] };
        }
        const rows = await forPr(repo, number);
        if (!rows.length) return { outcome: 'ignored:no_binding', task_ids: [], followed_up: [] };
        const active = rows.filter((b) => b.state === 'active');
        const isPerson = payload.author_type === 'User';

        if (event.event_type === 'github.check.completed') {
            if (!RED_CONCLUSIONS.has(payload.conclusion)) return { outcome: 'ignored:green', task_ids: rows.map((b) => b.task_id), followed_up: [] };
            if (!active.length) return { outcome: 'ignored:ended', task_ids: rows.map((b) => b.task_id), followed_up: [] };
            const out = payload.output && typeof payload.output === 'object' ? payload.output : null;
            const parts = [`check "${payload.check_name || 'ci'}" concluded "${payload.conclusion}"`
                + `${payload.head_sha ? ` at ${String(payload.head_sha).slice(0, 12)}` : ''}`
                + `${payload.html_url ? ` (${payload.html_url})` : ''}`];
            if (out && out.title) parts.push(`title: ${String(out.title).slice(0, 500)}`);
            if (out && out.summary) parts.push(`summary: ${String(out.summary).slice(0, 2000)}`);
            if (out && out.text) parts.push(`log tail:\n${String(out.text).slice(0, 4000)}`);
            if (payload.details_url) parts.push(`details: ${String(payload.details_url).slice(0, 500)}`);
            parts.push('— find why it failed on this branch and fix it.');
            const evidence = parts.join('\n').slice(0, MAX_EVIDENCE);
            const r = await wake(active, { roles: new Set(['verify', 'fix']), evidence, reason: 'red-check', eventId: event.event_id });
            if (r.disabled) return { outcome: 'ignored:follow_disabled', task_ids: active.map((b) => b.task_id), followed_up: [] };
            if (r.capped) return { outcome: 'ignored:max_fixes', task_ids: active.map((b) => b.task_id), followed_up: [] };
            if (r.terminal) return { outcome: `ended:${r.terminal}`, task_ids: active.map((b) => b.task_id), followed_up: [] };
            return { outcome: r.started.length ? 'woke' : idle(r), task_ids: active.map((b) => b.task_id), followed_up: r.started };
        }

        if (event.event_type === 'github.pr.updated') {
            if (payload.mergeable_state === 'dirty' || payload.mergeable === false) {
                if (!active.length) return { outcome: 'ignored:ended', task_ids: rows.map((b) => b.task_id), followed_up: [] };
                const where = [payload.head_ref ? `branch ${payload.head_ref}` : null, payload.base ? `onto ${payload.base}` : null].filter(Boolean).join(' ');
                const evidence = [`the pull request reports mergeable_state "${payload.mergeable_state || 'dirty'}"`
                    + `${where ? ` (${where})` : ''}`
                    + `${payload.changed_files ? `, ${payload.changed_files} file${payload.changed_files === 1 ? '' : 's'} changed` : ''}`
                    + `${payload.html_url ? ` (${payload.html_url})` : ''}`,
                    payload.files_url ? `the changed files: ${payload.files_url}` : null,
                    '— fetch the base branch, run `git merge-tree` (or a local merge) to list the conflicted files, resolve them on this branch, and push it again.']
                    .filter(Boolean).join('\n').slice(0, MAX_EVIDENCE);
                const r = await wake(active, { roles: new Set(['fix']), evidence, reason: 'conflict', eventId: event.event_id });
                if (r.disabled) return { outcome: 'ignored:follow_disabled', task_ids: active.map((b) => b.task_id), followed_up: [] };
                if (r.capped) return { outcome: 'ignored:max_fixes', task_ids: active.map((b) => b.task_id), followed_up: [] };
                if (r.terminal) return { outcome: `ended:${r.terminal}`, task_ids: active.map((b) => b.task_id), followed_up: [] };
                return { outcome: r.started.length ? 'woke' : idle(r), task_ids: active.map((b) => b.task_id), followed_up: r.started };
            }
            return { outcome: 'ignored:no_conflict', task_ids: rows.map((b) => b.task_id), followed_up: [] };
        }

        if (event.event_type === 'github.pr.commented') {
            const body = str(payload.body, MAX_BODY) || '';
            const ids = rows.map((b) => b.task_id);
            if (!isPerson) return { outcome: active.length ? 'ignored:bot' : 'ignored:ended', task_ids: ids, followed_up: [] };
            const stop = STOP_RE.test(body);
            if (stop && !active.length) return { outcome: 'ignored:ended', task_ids: ids, followed_up: [] };
            // With the switch off nothing wakes, so an ended binding stays ended (the portal still shows it ended).
            if (!stop && !enabled) return { outcome: 'ignored:follow_disabled', task_ids: ids, followed_up: [] };
            // GitHub merged or closed the PR: that is final, whoever comments afterwards.
            if (!stop && !active.length && rows.some((b) => FINAL_REASONS.has(b.ended_reason))) return { outcome: 'ignored:ended', task_ids: ids, followed_up: [] };
            // Only an account GitHub verifies as a writer now steers or stops the worker (author_association is not
            // trusted). No stable account id: unverified (final for this envelope). Unreadable permission is retried:
            // throwing rolls the consumer's inbox claim back (503).
            const may = await writer(repo, payload);
            if (may === 'unverified') {
                log.warn(`[Codes] pr-follow ${repo}#${number}: a comment without the author's GitHub account id steers nothing (${event.event_id})`);
                return { outcome: 'ignored:author_unverified', task_ids: ids, followed_up: [] };
            }
            if (may === null) throw new PermissionUnavailable(`write access on ${repo}#${number} cannot be read from GitHub now; retry later`);
            if (may !== true) return { outcome: 'ignored:not_eligible', task_ids: ids, followed_up: [] };
            if (stop) {
                // Guarded: a merge or close written while the permission was read stays.
                const stopped = await endAll(active, 'stopped_by_person');
                return { outcome: stopped.length ? 'stopped' : 'ignored:ended', task_ids: ids, followed_up: [] };
            }
            // A writer's comment: on a stopped binding it re-opens the ticket and wakes it once, but only when GitHub
            // confirms the PR is open now; otherwise it is review feedback for the active bindings. Never past the per-PR fix cap.
            let targets = active;
            let reopened = false;
            let verified = null;
            if (!targets.length) {
                const last = rows[rows.length - 1];
                // Its worker still runs: nothing to start, so the ticket stays stopped.
                if (!await idleTask(last)) return { outcome: 'ignored:fix_running', task_ids: ids, followed_up: [] };
                // GitHub's word on the PR now. Unreadable: the binding stays stopped and the event is retried (503), so
                // the feedback is not lost; merged or closed: that ends the PR, as the webhook would have.
                verified = await prState(repo, number);
                if (verified === null) throw new PrStateUnavailable(`the state of ${repo}#${number} cannot be read from GitHub now; retry later`);
                if (verified !== 'open') {
                    await endPr(repo, number, verified);
                    return { outcome: `ended:${verified}`, task_ids: ids, followed_up: [] };
                }
                const back = await db.maybe(`UPDATE pr_bindings SET state = 'active', ended_reason = NULL, updated_at = $2
                    WHERE id = $1 AND state = 'ended' AND (ended_reason IS NULL OR ended_reason NOT IN ('merged', 'closed')) RETURNING *`, [last.id, store.now()]);
                if (!back) return { outcome: 'ignored:ended', task_ids: ids, followed_up: [] };
                targets = [back];
                reopened = true;
            }
            const where = payload.path ? ` on ${payload.path}${payload.line ? `:${payload.line}` : ''}` : '';
            const evidence = `${payload.author || 'someone'} commented${where} on the pull request${payload.html_url ? ` (${payload.html_url})` : ''}:\n${body}\n— address it on the branch and push it again.`;
            // A person's comment is manual: it can start a fix past the automatic cap.
            const r = await wake(targets, { roles: new Set(['review', 'fix']), evidence, reason: 'comment', eventId: event.event_id, automatic: false, verified });
            if (reopened && !r.started.length) {
                // The re-open started no worker (the follow-up could not be started): the ticket stays stopped.
                await db.exec(`UPDATE pr_bindings SET state = 'ended', ended_reason = 'stopped_by_person', updated_at = $2 WHERE id = $1 AND state = 'active'`,
                    [targets[0].id, store.now()]);
            }
            if (r.disabled) return { outcome: 'ignored:follow_disabled', task_ids: targets.map((b) => b.task_id), followed_up: [] };
            if (r.capped) return { outcome: 'ignored:max_fixes', task_ids: targets.map((b) => b.task_id), followed_up: [] };
            if (r.terminal) return { outcome: `ended:${r.terminal}`, task_ids: targets.map((b) => b.task_id), followed_up: [] };
            if (!r.started.length) return { outcome: idle(r), task_ids: targets.map((b) => b.task_id), followed_up: [] };
            return { outcome: reopened ? 'reopened' : 'woke', task_ids: targets.map((b) => b.task_id), followed_up: r.started };
        }

        return { outcome: 'ignored:type', task_ids: rows.map((b) => b.task_id), followed_up: [] };
    }

    /** This ticket's bindings, newest first (for pages and the portal). */
    const listForTask = (taskId) => db.many('SELECT * FROM pr_bindings WHERE task_id = $1 ORDER BY created_at DESC', [taskId]);

    return { maybeBind, handleGithubEvent, listForTask, startFollowup, forPr, parsePrUrl, MAX_FIXES_PER_PR, RED_CONCLUSIONS };
}

module.exports = { createPrBindings, parsePrUrl, MAX_FIXES_PER_PR, RED_CONCLUSIONS, STOP_RE, FINAL_REASONS, PermissionUnavailable, PrStateUnavailable };
