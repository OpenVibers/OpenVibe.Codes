'use strict';

/**
 * A ticket follows its pull request (AL5).
 *
 * A binding is one row per ticket (task): the repo, the PR number, the role this ticket plays there
 * (review|verify|fix) and how the PR was found (created|worktree|review). A red check, a merge conflict or
 * a review comment on the PR wakes the SAME worker: a follow-up Run job on the PR branch, with the failing
 * evidence in its prompt. A wake keeps a separate durable claim, so racing red checks do not replace the ticket or start
 * the same work twice. At most 3 automatic fixes per PR; a person's "stop" ends the binding; a merged or
 * closed PR ends it too. A bot's comment or a CI result never wakes an ended binding. A person's comment can
 * re-open one that was stopped, and wakes it once, but only after GitHub confirms the PR is open now; while GitHub's
 * answer cannot be read the binding stays stopped and the event is retried (PrStateUnavailable), and a re-open that
 * starts no worker is undone.
 *
 * Terminal state wins, whatever order or concurrency the lifecycle updates arrive in. Every one of them (bind, merge,
 * close, stop, re-open, wake claim) first locks the PR's one pr_lifecycle row, so they run one at a time per PR, even
 * before any binding exists. That row keeps GitHub's final word (merged replaces closed, never the other way round) and
 * the PR's one binding:
 *   - a PR binds once: a task result recorded again, late or concurrently (after a stop, a merge or a close, or after
 *     the binding moved to a follow-up) never adds a second binding nor re-opens an ended one;
 *   - a PR GitHub merged or closed binds nothing afterwards, and its bindings end with the reason kept there: a merge
 *     or close replaces a person's stop, a stop never replaces a merge or close, a close never replaces a merge, and
 *     the outcome reported is the reason persisted (a late close of a merged PR answers ended:merged);
 *   - every worker launch first reads the PR's state from GitHub: merged or closed ends the PR's bindings (as the
 *     webhook would have) and starts nothing; unreadable starts nothing and the event is retried;
 *   - when the PR's bindings end (a person's stop, a merge, a close, also one written while Run had the request), the
 *     follow-ups a wake started that still run are stopped (tasks.stopTask: Run's job is cancelled).
 *
 * Who a binding's worker is: a task binds only a pull request of the repository it ran on, naming the branch it pushed;
 * and a wake starts a worker only for a binding whose branch GitHub names, at that read, as the PR's head in the PR's own
 * repository (ignored:not_pr_branch otherwise), so a task result that claims someone else's PR never receives its
 * comments or logs.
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
 *     throws PermissionUnavailable; the consumer answers 503, so OpenVibe.Events delivers it again later; nothing
 *     was written.
 * None of them steers or stops anything. The worker never merges its own PR: a follow-up pushes the
 * same branch again (push.update, never a force push) and opens no new pull request; the harness has no merge
 * step at all.
 *
 * No polling for new events: GitHub webhooks arrive through OpenVibe.Events (server/github.js there) as github.* envelopes,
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
const { TERMINAL, personWords } = require('./run-tasks');
const { parseArgs } = require('../../harness/job');
const { githubRepo } = require('./github');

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
/** The head followupPrompt() writes; its group is the task the follow-up followed. */
const FOLLOWUP_HEAD = /^(?:Automatic follow-up \d+ of \d+|Follow-up requested by a person) for \S+ pull request #\d+ \(ticket task ([A-Za-z0-9_]+)\)\./;
/** How many follow-ups ownerWordsOf() walks back at most (automatic fixes are capped; manual ones are not). */
const MAX_CHAIN = 50;
/** A comment's author could not be checked against GitHub now: the event is retried, never read as "allowed". */
class PermissionUnavailable extends Error {
    constructor(message) { super(message); this.name = 'PermissionUnavailable'; this.code = 'codes.pr_permission_unavailable'; this.retry = true; }
}
/** The PR's state could not be read from GitHub now: no worker starts and nothing re-opens; the event is retried. */
class PrStateUnavailable extends Error {
    constructor(message) { super(message); this.name = 'PrStateUnavailable'; this.code = 'codes.pr_state_unavailable'; this.retry = true; }
}
/** A follow-up of an ended binding still runs at Run because Run did not confirm its cancel: the event is retried (the
 *  task is not marked stopped, so the retry cancels it again), never read as "stopped". */
class HaltUnconfirmed extends Error {
    constructor(message) { super(message); this.name = 'HaltUnconfirmed'; this.code = 'codes.pr_halt_unconfirmed'; this.retry = true; }
}
const MAX_BODY = 4000;
const MAX_EVIDENCE = 6000;

const slug = (v) => (typeof v === 'string' ? v.toLowerCase() : null);
const num = (v) => (Number.isInteger(v) && v > 0 ? v : null);
const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : null);
const actorOf = (v) => {
    try { return typeof v === 'string' ? JSON.parse(v) : v; } catch { return null; }
};

/** Whether a task's repository URL is the GitHub repository `slug` (owner/name, lowercased). */
const sameRepo = (url, slug) => {
    const home = githubRepo(url);
    return Boolean(home && `${home.owner}/${home.name}`.toLowerCase() === slug);
};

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
    // The PR on GitHub now: { state: 'open' | 'merged' | 'closed', head_ref, head_same_repo }, or null when it cannot be
    // read (without a reader too).
    const prState = async (repo, number) => {
        const s = github && typeof github.pullRequestNow === 'function' ? await github.pullRequestNow(repo, number) : null;
        return s && typeof s === 'object' && ['open', 'merged', 'closed'].includes(s.state) ? s : null;
    };
    // A binding is the PR's worker only while GitHub says the PR merges the very branch the binding pushes, from the PR's
    // own repository: a task result is the machine's word, so a branch GitHub does not name as the PR's head wakes
    // nothing (it would not reach the PR, and the PR's comments and logs are not that task's to read).
    const onPrBranch = (b, live) => Boolean(live && live.head_same_repo === true && typeof live.head_ref === 'string'
        && typeof b.branch === 'string' && b.branch === live.head_ref);

    const emit = async (topic, subject, payload) => {
        if (!outbox || typeof outbox.emitPr !== 'function' || !subject) return null;
        try { return await outbox.emitPr(topic, subject, payload); } catch (e) { log.warn(`[Codes] pr-bindings outbox: ${e.message}`); return null; }
    };

    /**
     * The PR's lifecycle row, created on first use and locked until the transaction ends: every lifecycle update of
     * one PR (bind, merge, close, stop, re-open, wake claim) takes it first, so they never interleave, even when no
     * binding exists yet. Always taken before the PR's binding rows (lockPr), never after one.
     */
    const lockHead = (repo, number) => db.one(`INSERT INTO pr_lifecycle (repo, pr_number) VALUES ($1, $2)
        ON CONFLICT (repo, pr_number) DO UPDATE SET repo = EXCLUDED.repo RETURNING *`, [repo, number]);

    /**
     * Bind a finished task to the PR its result pushed (role fix, found when created). A PR binds once: any binding it
     * already has (active, stopped, merged or closed, on this task or on a follow-up the binding moved to) is returned
     * as it is, so a result recorded again, late or concurrently never re-opens an ended ticket nor adds a second one; a
     * PR GitHub already merged or closed binds nothing. Uses the ambient transaction when called from run-tasks'
     * recordState (a savepoint in it).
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
        // Only a pull request of the repository the task ran on, naming the branch it pushed, is the task's: a result
        // that names another repository's PR (or no branch) would take that PR's one binding from its own ticket and
        // follow a PR its pushes never reach.
        if (!sameRepo(row.repo, pr.repo) || !branch) {
            log.info(`[Codes] pr-bind ${row.id}: not bound, ${pr.repo}#${pr.number} is not a pull request of the task's own repository and branch`);
            return null;
        }
        return store.tx(async () => {
            const head = await lockHead(pr.repo, pr.number);
            const own = head.binding_id ? await db.maybe('SELECT * FROM pr_bindings WHERE id = $1', [head.binding_id]) : null;
            if (own) return own;
            // A PR bound before its lifecycle row existed: its newest binding is the one, as it is.
            const seen = await db.maybe('SELECT * FROM pr_bindings WHERE repo = $1 AND pr_number = $2 ORDER BY created_at DESC, id DESC LIMIT 1', [pr.repo, pr.number]);
            if (seen) {
                await db.exec('UPDATE pr_lifecycle SET binding_id = $3 WHERE repo = $1 AND pr_number = $2', [pr.repo, pr.number, seen.id]);
                return seen;
            }
            if (head.ended_reason) {
                log.info(`[Codes] pr-bind ${pr.repo}#${pr.number}: not bound, GitHub already ${head.ended_reason} it`);
                return null;
            }
            const now = store.now();
            const bound = await db.one(
                `INSERT INTO pr_bindings (id, task_id, repo, pr_number, role, how_found, branch, state, fix_count, created_at, updated_at)
                 VALUES ($1, $2, $3, $4, 'fix', 'created', $5, 'active', 0, $6, $6) RETURNING *`,
                [store.newId('prb'), row.id, pr.repo, pr.number, branch, now],
            );
            await db.exec('UPDATE pr_lifecycle SET binding_id = $3 WHERE repo = $1 AND pr_number = $2', [pr.repo, pr.number, bound.id]);
            await emit('codes.pr.bound',
                row.subject, { task_id: row.id, repo: pr.repo, pr_number: pr.number, role: 'fix', branch });
            return bound;
        });
    }

    const forPr = (repo, number, { activeOnly = false } = {}) => db.many(
        `SELECT * FROM pr_bindings WHERE repo = $1 AND pr_number = $2${activeOnly ? ` AND state = 'active'` : ''} ORDER BY created_at ASC`,
        [repo, number],
    );

    // Lock in one order for the short claim and lifecycle transactions, never over the Run request: the PR's lifecycle
    // row, then its bindings. → the lifecycle row.
    const lockPr = async (repo, number) => {
        const head = await lockHead(repo, number);
        await db.many('SELECT id FROM pr_bindings WHERE repo = $1 AND pr_number = $2 ORDER BY id FOR UPDATE', [repo, number]);
        return head;
    };

    /**
     * End the PR's bindings, under the PR's lock and guarded in each UPDATE: a person's stop ends only a binding that is
     * still active (and not one re-opened by a later event); GitHub's close also replaces a stop; a merge replaces
     * anything but a merge. GitHub's merge or close is kept on the lifecycle row first (merged replaces closed), and
     * once kept it is the reason every binding of the PR ends with, whatever the event says: a terminal state wins.
     * → { rows: the PR's bindings, changed: those this ended (each with its codes.pr.ended), reason: the one persisted }.
     */
    const END_GUARD = {
        merged: `ended_reason IS DISTINCT FROM 'merged'`,
        closed: `(ended_reason IS NULL OR ended_reason NOT IN ('merged', 'closed'))`,
        stopped_by_person: `state = 'active'`,
    };
    async function endAll(repo, number, reason, at) {
        return store.tx(async () => {
            let head = await lockPr(repo, number);
            if (FINAL_REASONS.has(reason)) {
                head = (await db.maybe(`UPDATE pr_lifecycle SET ended_reason = $3, ended_at = $4 WHERE repo = $1 AND pr_number = $2
                    AND (ended_reason IS NULL OR ($3 = 'merged' AND ended_reason <> 'merged')) RETURNING *`,
                [repo, number, reason, store.now()])) || head;
            }
            const persisted = FINAL_REASONS.has(head.ended_reason) ? head.ended_reason : reason;
            const final = FINAL_REASONS.has(persisted);
            const rows = await forPr(repo, number);
            const changed = [];
            for (const b of rows) {
                // A stop older than the binding's last control (a later re-open) changes nothing; GitHub's end always applies.
                if (!final && b.last_control_at != null && at < Number(b.last_control_at)) continue;
                const row = await db.maybe(`UPDATE pr_bindings SET state = 'ended', ended_reason = $2, updated_at = $3,
                    last_control_at = GREATEST(last_control_at, $4) WHERE id = $1 AND ${END_GUARD[persisted]} RETURNING *`,
                [b.id, persisted, store.now(), at]);
                if (!row) continue;
                changed.push(row);
                const owner = await db.maybe('SELECT subject FROM run_tasks WHERE id = $1', [row.task_id]);
                await emit('codes.pr.ended', owner && owner.subject,
                    { task_id: row.task_id, repo: row.repo, pr_number: row.pr_number, reason: persisted });
            }
            return { rows, changed, reason: persisted };
        });
    }

    /**
     * The follow-ups a wake started on the PR's ended bindings that still run at Run: stopped (Run's job cancelled, the
     * task stopped), so a person's stop, a merge or a close also ends the worker, not only the binding. Only tasks a wake
     * started (pr_wake_deliveries) with a Run job; the ticket's own task is never touched. When Run does not confirm a
     * cancel, that task is left as it is and HaltUnconfirmed is thrown after the others were tried, so the event is
     * retried: a delivery for a PR whose bindings ended calls this again first, and the PR is kept
     * (pr_lifecycle.halt_unconfirmed_at) so sweepUnsettled calls it again when no delivery is left. → the ids stopped.
     */
    async function haltEnded(repo, number) {
        if (!tasks || typeof tasks.stopTask !== 'function') return [];
        const since = store.now();
        const live = await db.many(`SELECT t.* FROM run_tasks t WHERE t.job_id IS NOT NULL AND t.id IN (
            SELECT d.wake_id FROM pr_wake_deliveries d JOIN pr_bindings b ON b.id = d.binding_id
            WHERE b.repo = $1 AND b.pr_number = $2 AND b.state = 'ended')`, [repo, number]);
        const halted = [];
        const unconfirmed = [];
        for (const t of live) {
            if (TERMINAL.has(t.state)) continue;
            try {
                const out = await tasks.stopTask(t, { confirmCancel: true });
                if (out && !out.error) halted.push(t.id);
                else if (out && out.retry) unconfirmed.push(t.id);
            } catch (e) {
                unconfirmed.push(t.id);
                log.warn(`[Codes] pr-follow ${repo}#${number}: could not stop ${t.id}: ${String(e && e.message).slice(0, 160)}`);
            }
        }
        if (halted.length) log.info(`[Codes] pr-follow ${repo}#${number}: stopped ${halted.join(', ')} (the binding ended)`);
        if (unconfirmed.length) {
            // Kept, so the settlement sweep cancels it again when no delivery is left to retry (a wake the sweep sent,
            // a Run receipt): the person was told the worker stopped. Its own statement, never under another lock.
            await db.exec(`INSERT INTO pr_lifecycle (repo, pr_number, halt_unconfirmed_at) VALUES ($1, $2, $3)
                ON CONFLICT (repo, pr_number) DO UPDATE SET halt_unconfirmed_at = GREATEST(pr_lifecycle.halt_unconfirmed_at, EXCLUDED.halt_unconfirmed_at)`,
            [repo, number, store.now()]);
            throw new HaltUnconfirmed(`Run did not confirm the cancel of ${unconfirmed.join(', ')} on ${repo}#${number}; retry later`);
        }
        // Every follow-up read above is stopped; a halt another call could not confirm meanwhile stays kept.
        await db.exec(`UPDATE pr_lifecycle SET halt_unconfirmed_at = NULL WHERE repo = $1 AND pr_number = $2
            AND halt_unconfirmed_at < $3`, [repo, number, since]);
        return halted;
    }

    /** endAll, then the follow-ups still running on the PR's ended bindings are stopped. */
    async function endPr(repo, number, reason, at) {
        const out = await endAll(repo, number, reason, at);
        await haltEnded(repo, number);
        return out;
    }

    /** Whether the binding's current task has finished, so a follow-up may start (one worker per ticket at a time). */
    const idleTask = async (b) => {
        const current = await db.maybe('SELECT id, state FROM run_tasks WHERE id = $1', [b.task_id]);
        return !current || TERMINAL.has(current.state);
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

    // A reclaimed lease reuses the task and the Run key, even after a restart. Never release a possibly
    // accepted job just because a later request was refused (e.g. credentials changed in the meantime).
    const LEASE_MS = 30_000; // Run's submit timeout is 15 seconds; admission refreshes this clock after preparation.
    async function claimWake(b, { evidence, automatic, eventId, eventAt, sweep }) {
        return store.tx(async () => {
            const head = await lockPr(b.repo, b.pr_number);
            // GitHub's merge or close, written by any event before this claim, wins: nothing is reserved.
            if (FINAL_REASONS.has(head.ended_reason)) return { ended: true };
            const rows = await forPr(b.repo, b.pr_number);
            const current = rows.find((r) => r.id === b.id);
            if (current && current.state !== 'active') return { ended: true };
            if (!current || current.task_id !== b.task_id
                || (current.last_control_at != null && eventAt < Number(current.last_control_at))) return {};
            const old = current.wake_claim;
            // The sweep is a retry of this exact reservation, never permission for a new one.
            // Recheck after GitHub's read, under the same lock as delivery, Stop and acceptance.
            if (sweep && (!old?.automatic || old.swept || old.id !== sweep.id || old.lease !== sweep.lease
                || old.eventId !== eventId || store.now() - old.at < LEASE_MS)) return {};
            const prior = await db.maybe('SELECT wake_id, settled FROM pr_wake_deliveries WHERE binding_id = $1 AND event_id = $2', [b.id, eventId]);
            if (prior?.settled || (prior && prior.wake_id !== old?.id)) return {};
            const sameDelivery = old && (old.eventId === eventId || prior?.wake_id === old.id);
            // A distinct manual comment must not submit or be consumed by an old wake. Another automatic
            // event may recover only an existing automatic slot, preserving that slot's original input.
            if (old && !sameDelivery && (!automatic || !old.automatic)) return { waiting: !automatic };
            const now = store.now();
            if (old && old.phase !== 'unknown' && now - old.at < LEASE_MS) return { waiting: Boolean(sameDelivery) };
            const fixes = rows.reduce((n, r) => n + Number(r.fix_count), 0);
            if (!old && automatic && fixes >= MAX_FIXES_PER_PR) return { capped: true };
            // One unresolved automatic slot per PR. This also keeps its "N of 3" stable over a refusal/retry.
            if (!old && automatic && rows.some((r) => r.wake_claim?.automatic)) return {};
            const parent = await db.maybe('SELECT * FROM run_tasks WHERE id = $1', [b.task_id]);
            // A binding the previous release made for a task of another repository is not the PR's worker.
            if (!parent || !current.branch || !sameRepo(parent.repo, current.repo)) return {};
            if (!TERMINAL.has(parent.state)) return { waiting: !automatic };
            const claim = old ? { ...old, uncertain: old.uncertain || old.phase !== 'reserved' } : {
                id: store.newId('tsk'), eventId, automatic, fixN: fixes + 1, reason: evidence.slice(0, 120),
                args: await followupArgs(current, parent, evidence, { automatic, fixN: fixes + 1 }),
            };
            if (sweep) claim.swept = true;
            claim.lease = store.newId('wc');
            claim.at = now;
            claim.phase = 'reserved';
            await db.exec('UPDATE pr_bindings SET wake_claim = $2::jsonb WHERE id = $1', [b.id, JSON.stringify(claim)]);
            for (const delivery of new Set([claim.eventId, eventId])) {
                await db.exec('INSERT INTO pr_wake_deliveries (binding_id, event_id, wake_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
                    [b.id, delivery, claim.id]);
            }
            return { claim, parent, binding: current };
        });
    }

    /**
     * The person's own words behind a binding's current task. Acceptance moves the binding to each follow-up, whose
     * stored prompt is followupPrompt() — Codes' head and the PR's evidence (a CI log, a comment) — so a follow-up is
     * never read as the owner's words: the walk goes back through the follow-ups (each one a recorded wake, its head
     * naming the task it followed) to the task the person started, and takes that task's words. A broken chain
     * answers null: the caller then sends no match text at all.
     */
    async function ownerWordsOf(parent) {
        let row = parent;
        for (let hop = 0; row && hop <= MAX_CHAIN; hop++) {
            const wake = await db.maybe('SELECT wake_id FROM pr_wake_deliveries WHERE wake_id = $1 LIMIT 1', [row.id]);
            if (!wake) return personWords(row);
            const prev = (FOLLOWUP_HEAD.exec(String(row.prompt || '')) || [])[1];
            if (!prev || prev === row.id) return null;
            row = await db.maybe('SELECT * FROM run_tasks WHERE id = $1 AND subject = $2', [prev, row.subject]);
        }
        return null;
    }

    async function followupArgs(binding, parent, evidence, { automatic, fixN }) {
        const last = await db.maybe('SELECT agent, session FROM codes_attempts WHERE task_id = $1 ORDER BY n DESC LIMIT 1', [parent.id]);
        const agent = (last && last.agent) || parent.agent || null;
        const resume = last && typeof last.session === 'string' && last.session ? last.session : null;
        // The PR's evidence (comments, checks) is not the person's, and neither is an earlier follow-up's prompt, which
        // carries the evidence of its own wake: only the original task's own words select the repository's skills on
        // the machine. With none found, the follow-up asks for no skills brief rather than match the evidence.
        const words = String((await ownerWordsOf(parent)) || '').trim();
        return parseArgs(JSON.stringify({
            repo: parent.repo, ref: binding.branch,
            prompt: followupPrompt({ binding, parent, evidence, fixN, automatic }), agent,
            ...(words ? { brief_text: words } : { skills: false }),
            permission: 'edit',
            push: { branch: binding.branch, pull_request: false, update: true }, ...(resume ? { resume } : {}),
        }));
    }

    async function endStoppedWake(binding, owner) {
        if (!binding || binding.state !== 'active') return;
        const now = store.now();
        const ended = await db.maybe("UPDATE pr_bindings SET state = 'ended', ended_reason = 'stopped_by_person', updated_at = $2, last_control_at = GREATEST(last_control_at, $2) WHERE id = $1 AND state = 'active' RETURNING id",
            [binding.id, now]);
        if (ended) await emit('codes.pr.ended', owner, { task_id: binding.task_id, repo: binding.repo, pr_number: binding.pr_number, reason: 'stopped_by_person' });
    }

    async function stopWake(taskId) {
        return store.tx(async () => {
            const binding = await db.maybe(`SELECT b.* FROM pr_bindings b WHERE b.wake_claim->>'id' = $1 OR
                (b.task_id = $1 AND EXISTS (SELECT 1 FROM pr_wake_deliveries d WHERE d.binding_id = b.id AND d.wake_id = $1))
                FOR UPDATE OF b`, [taskId]);
            if (!binding) return;
            const task = await db.maybe('SELECT subject, outcome FROM run_tasks WHERE id = $1 FOR UPDATE', [taskId]);
            if (task?.outcome === 'stopped') await endStoppedWake(binding, task.subject);
        });
    }

    async function admit(binding, claim) {
        // The same binding -> task lock order as acceptance. Local Stop, close or merge wins before admission.
        return store.tx(async () => {
            const current = await db.maybe('SELECT * FROM pr_bindings WHERE id = $1 FOR UPDATE', [binding.id]);
            if (!current || current.state !== 'active' || current.task_id !== binding.task_id ||
                current.wake_claim?.lease !== claim.lease || current.wake_claim.phase !== 'reserved') return false;
            // GitHub's merge or close is final even where a binding row was missed (read only: the lifecycle row is never
            // locked after a binding row).
            const head = await db.maybe('SELECT ended_reason FROM pr_lifecycle WHERE repo = $1 AND pr_number = $2', [current.repo, current.pr_number]);
            if (FINAL_REASONS.has(head?.ended_reason)) return false;
            const task = await db.maybe('SELECT state, outcome, subject FROM run_tasks WHERE id = $1 FOR UPDATE', [claim.id]);
            if (task?.outcome === 'stopped') await endStoppedWake(current, task.subject);
            if (!task || task.state !== 'queued' || task.outcome) return false;
            const sent = { ...claim, phase: 'sent', at: store.now() };
            await db.exec('UPDATE pr_bindings SET wake_claim = $2::jsonb WHERE id = $1', [binding.id, JSON.stringify(sent)]);
            return true;
        });
    }

    async function accept(taskId, jobId) {
        return store.tx(async () => {
            const b = await db.maybe("SELECT * FROM pr_bindings WHERE wake_claim->>'id' = $1 FOR UPDATE", [taskId]);
            if (!b) {
                // An earlier receipt may already have settled this claim; a refusal that released it in the meantime
                // has told the person the fix could not start, so a job is never attached to it here.
                const row = await db.maybe('SELECT * FROM run_tasks WHERE id = $1 AND job_id = $2', [taskId, jobId]);
                return row || null;
            }
            const attached = await tasks.attachWakeJob(taskId, jobId);
            if (!attached) return attached;
            const w = b.wake_claim;
            if (attached.outcome === 'stopped') await endStoppedWake(b, attached.subject);
            await db.exec('UPDATE pr_wake_deliveries SET settled = true WHERE wake_id = $1', [taskId]);
            await db.exec(`UPDATE pr_bindings SET task_id = $2, fix_count = fix_count + $3, last_wake_at = $4,
                last_wake_reason = $5, updated_at = $4, wake_claim = NULL WHERE id = $1`,
            [b.id, taskId, w.automatic ? 1 : 0, store.now(), w.reason]);
            // Acceptance after the end is still counted, but never emits a new active binding after its end.
            if (b.state === 'active' && attached.outcome !== 'stopped') await emit('codes.pr.followup', attached.subject,
                { task_id: taskId, parent_task_id: b.task_id, repo: b.repo, pr_number: b.pr_number, fix_n: w.fixN, automatic: w.automatic });
            return attached;
        });
    }

    /** Events arriving before the submit reply must prove the exact scoped Run key, not just the owner/project. */
    async function recoverRunJob(jobId, subject, project, run) {
        if (!subject || !project) return null;
        const pending = await db.maybe(`SELECT t.id FROM pr_bindings b JOIN run_tasks t ON t.id = b.wake_claim->>'id'
            WHERE t.subject = $1 AND t.project_id = $2 AND t.job_id IS NULL LIMIT 1`, [subject, project])
            || await settledWake(subject, project, null);
        if (!pending) return null;
        let job;
        try { job = await run.read(jobId, { subject, project }); }
        catch (e) {
            if ([403, 404].includes(e.status)) return null; // unrelated delegated job
            throw e;
        }
        if (job?.id !== jobId || job.requester?.id !== subject || job.project_id !== project || typeof job.idempotency_key !== 'string') return null;
        const matched = await db.maybe(`SELECT t.id FROM pr_bindings b JOIN run_tasks t ON t.id = b.wake_claim->>'id'
            WHERE t.id = $1 AND t.subject = $2 AND t.project_id = $3
                AND (b.wake_claim->>'phase' <> 'reserved' OR b.wake_claim->>'uncertain' = 'true')`, [job.idempotency_key, subject, project]);
        let row = matched ? await accept(matched.id, jobId)
            : await db.maybe('SELECT * FROM run_tasks WHERE id = $1 AND job_id = $2 AND subject = $3 AND project_id = $4',
                [job.idempotency_key, jobId, subject, project]);
        if (row && matched) {
            // Accepted after its binding ended (a stop, a merge or a close while Run had the request): the worker stops.
            const b = await db.maybe('SELECT repo, pr_number FROM pr_bindings WHERE task_id = $1', [row.id]);
            // A cancel Run does not confirm is left to the GitHub delivery that started this wake: it is unsettled while
            // Run had not answered it, and its retry halts the PR's ended follow-ups first; this Run event still applies.
            let halted = [];
            try { halted = b ? await haltEnded(b.repo, b.pr_number) : []; }
            catch (e) { if (!(e instanceof HaltUnconfirmed)) throw e; log.warn(`[Codes] ${String(e.message).slice(0, 200)}`); }
            if (halted.includes(row.id)) row = await db.maybe('SELECT * FROM run_tasks WHERE id = $1', [row.id]);
        }
        if (row) return { row, job };
        if (!await settledWake(subject, project, job.idempotency_key)) return null;
        // The fix's free-minutes hold, kept when Run refused the retry, now names this job: its events (the caller's
        // not-a-task path) record when it started and settle the hold with what it ran.
        if (tasks.freeAttachKey) await tasks.freeAttachKey(job.idempotency_key, jobId);
        // Run said no to a retry after accepting the lost first send: the person was told the fix could not start,
        // its slot was given back and another fix may run on the branch, so this job is stopped, not adopted.
        if (!TERMINAL.has(job.state)) {
            let how = 'cancelled';
            try { await run.cancel(jobId, { subject, project }); }
            catch (e) {
                if (![403, 404, 409].includes(e.status)) throw e; // Events delivers again on any other failure
                how = `could not cancel (${e.status} ${e.code})`;
            }
            log.warn(`[Codes] pr-follow: ${how} Run job ${jobId}, accepted for a fix already settled as refused`);
        }
        return null;
    }

    /** A wake settled with no job (refused, or ended with its binding while Run refused it), recently enough that a
     *  job Run accepted for it may still run. */
    const SETTLED_WINDOW_MS = 6 * 3600_000; // Run's queued TTL (45 min) plus its longest wall time (90 min), with room
    function settledWake(subject, project, taskId) {
        return db.maybe(`SELECT t.id FROM run_tasks t WHERE t.subject = $1 AND t.project_id = $2 AND t.job_id IS NULL
                AND t.state IN ('failed', 'cancelled') AND t.updated_at > $3 AND ($4::text IS NULL OR t.id = $4)
                AND EXISTS (SELECT 1 FROM pr_wake_deliveries d WHERE d.wake_id = t.id AND d.settled) LIMIT 1`,
        [subject, project, store.now() - SETTLED_WINDOW_MS, taskId]);
    }

    // An earlier send of this claim may have been accepted: only Run's own definite no to the retry (start answers
    // 'refused' for it) settles it; a Stop or a failure before this send keeps the key until Run proves the outcome.
    const unsettled = (claim, outcome) => outcome === 'unknown' || (claim.uncertain && outcome !== 'refused');

    async function settleUnaccepted(binding, claim, outcome, error) {
        if (unsettled(claim, outcome)) {
            await db.exec(`UPDATE pr_bindings SET wake_claim = wake_claim || '{"phase":"unknown","uncertain":true}'::jsonb
                WHERE id = $1 AND wake_claim->>'lease' = $2`, [binding.id, claim.lease]);
        } else {
            const rejected = await store.tx(async () => {
                const released = await db.maybe("UPDATE pr_bindings SET wake_claim = NULL WHERE id = $1 AND wake_claim->>'lease' = $2 RETURNING id, state",
                    [binding.id, claim.lease]);
                if (!released) return null;
                await db.exec('UPDATE pr_wake_deliveries SET settled = true WHERE wake_id = $1', [claim.id]);
                // A close, merge or Stop comment that ended the binding first wins, as at admission: the wake ended
                // before it was sent, and nobody is told a fix for an ended pull request could not start.
                return tasks.rejectWake(claim.id, released.state === 'active' ? outcome : 'stopped', error);
            });
            // Outside the transaction, as for any task that could not start; the refusal itself is settled.
            if (rejected && tasks.wakeRejected) {
                try { await tasks.wakeRejected(rejected); }
                catch (e) { log.warn(`[Codes] pr-follow ${binding.repo}#${binding.pr_number}: the refusal notice failed: ${String(e && e.message).slice(0, 200)}`); }
            }
        }
    }

    /**
     * One wake across the PR's bindings of the given roles; each claim is rechecked immediately before send. Before any
     * claim the PR's state is read from GitHub (`verified` when the caller has just read it): unreadable throws
     * PrStateUnavailable, so nothing starts on a PR not verified open; merged or closed ends the PR's bindings and
     * starts nothing (→ terminal: the reason persisted). A merge or close written after that read still wins: the claim
     * and the admission right before Run's request both run under the PR's lock and check it.
     */
    async function wake(rows, { roles, evidence, reason, eventId, eventAt, automatic = true, verified = null, sweep = null }) {
        const started = [];
        if (!enabled) return { started, disabled: true };
        if (!rows.some((b) => roles.has(b.role))) return { started };
        const live = verified || await prState(rows[0].repo, rows[0].pr_number);
        if (live === null) throw new PrStateUnavailable(`the state of ${rows[0].repo}#${rows[0].pr_number} cannot be read from GitHub now; retry later`);
        if (live.state !== 'open') {
            const out = await endPr(rows[0].repo, rows[0].pr_number, live.state, store.now());
            return { started, terminal: out.reason };
        }
        // A binding is the PR's worker only when its task ran on the PR's repository: maybeBind binds nothing else now, but
        // a binding the previous release made (it took any PR a result named) may belong to a task of another repository.
        const homes = new Map((await db.many('SELECT id, repo FROM run_tasks WHERE id = ANY($1::text[])', [rows.map((b) => b.task_id)]))
            .map((t) => [t.id, t.repo]));
        // (A task a later pass meets, a follow-up the binding moved to, is checked by claimWake under the lock.)
        const foreign = (b) => homes.has(b.task_id) && !sameRepo(homes.get(b.task_id), b.repo);
        const mine = (list) => list.filter((b) => roles.has(b.role) && onPrBranch(b, live) && !foreign(b));
        if (!mine(rows).length) {
            log.warn(`[Codes] pr-follow ${rows[0].repo}#${rows[0].pr_number}: no binding pushes the PR's head branch on GitHub, nothing wakes (${eventId})`);
            return { started, foreign: true };
        }
        let ended = false;
        let capped = false;
        let unknown = false;
        let refused = false;
        let waiting = false;
        // A PR has one automatic slot at a time, so a concurrent automatic wake passes the bindings it finds while this
        // one holds that slot, and does not come back. Whoever settles a slot (started or refused, so it is free again)
        // therefore looks at the PR's active bindings once more; the automatic fixes are not left short of the cap.
        // Each binding is claimed at most once per event (pr_wake_deliveries), so this ends.
        let pass = rows;
        for (;;) {
            let released = false;
            // When resuming, settle the outstanding slot before considering any other binding.
            for (const b of [...mine(pass)].sort((a, b) => Number(!!b.wake_claim) - Number(!!a.wake_claim))) {
                const picked = await claimWake(b, { evidence, automatic, eventId, eventAt, sweep });
                if (picked.capped) capped = true;
                if (picked.waiting) waiting = true;
                if (picked.ended) ended = true;
                if (!picked.claim) continue;
                const { claim, parent, binding } = picked;
                try {
                    const task = await tasks.start({
                        subject: parent.subject, project: parent.project_id, args: claim.args, via: parent.via,
                        actorRef: actorOf(parent.actor_ref),
                        prWake: { id: claim.id, uncertain: claim.uncertain, admit: () => admit(binding, claim), accept: (job) => accept(claim.id, job.id) },
                    });
                    if (task.job_id) {
                        released = true;
                        // A stop, a merge or a close written while Run had the request: the binding ended, so the worker
                        // Run accepted stops too. Run not confirming that cancel leaves the event unsettled (retried).
                        let halted;
                        try { halted = await haltEnded(b.repo, b.pr_number); } catch (e) {
                            if (!(e instanceof HaltUnconfirmed)) throw e;
                            log.warn(`[Codes] ${String(e.message).slice(0, 200)}`);
                            unknown = true;
                            continue;
                        }
                        if (halted.includes(task.id)) ended = true;
                        else if (task.outcome !== 'stopped') started.push(task.id);
                        log.info(`[Codes] pr-follow ${b.repo}#${b.pr_number} woke ${task.id} (${reason}, ${eventId})`);
                    } else {
                        await settleUnaccepted(binding, claim, task.wakeOutcome, task.wakeError);
                        if (unsettled(claim, task.wakeOutcome)) unknown = true;
                        else {
                            released = true;
                            if (task.wakeOutcome === 'refused') refused = true;
                            else if (task.wakeOutcome === 'stopped') ended = true;
                        }
                    }
                } catch (e) {
                    // A local unexpected failure may be after dispatch. Keep the key until Run proves the outcome.
                    await settleUnaccepted(binding, claim, 'unknown');
                    unknown = true;
                    log.warn(`[Codes] pr-follow ${b.repo}#${b.pr_number} could not confirm a wake`);
                }
            }
            if (sweep || !automatic || !released) break;
            pass = await forPr(rows[0].repo, rows[0].pr_number, { activeOnly: true });
        }
        return { started, capped, unknown, refused, waiting, ended };
    }

    // Older accepted deliveries may have no further webhook coming. Visit a bounded page per tick,
    // rotating past unavailable PRs. Only a claimed retry spends the one sweep attempt; ordinary
    // redelivery and Run receipts can still settle an unknown result with the original key.
    // A follow-up that runs on although its binding ended, whose cancel Run did not confirm, is cancelled again here: only
    // haltEnded, never a wake. A PR whose cancel fails again is kept with a later time, so the oldest go first.
    let sweepAfter = '';
    async function sweepUnsettled() {
        if (!enabled || config.drill) return;
        const halts = await db.many(`SELECT repo, pr_number FROM pr_lifecycle WHERE halt_unconfirmed_at IS NOT NULL
            ORDER BY halt_unconfirmed_at, repo, pr_number LIMIT 10`);
        for (const h of halts) {
            try { await haltEnded(h.repo, h.pr_number); }
            catch { log.warn(`[Codes] pr-follow: could not stop the ended follow-ups of ${h.repo}#${h.pr_number}`); }
        }
        const rows = await db.many(`SELECT * FROM pr_bindings
            WHERE state = 'active' AND role IN ('verify', 'fix') AND id > $1
              AND wake_claim IS NOT NULL AND wake_claim->>'automatic' = 'true'
              AND wake_claim->>'swept' IS DISTINCT FROM 'true'
              AND (wake_claim->>'at')::bigint <= $2
            ORDER BY id LIMIT 10`, [sweepAfter, store.now() - LEASE_MS]);
        sweepAfter = rows.length === 10 ? rows[rows.length - 1].id : '';
        for (const b of rows) {
            const claim = b.wake_claim;
            try {
                await wake([b], { roles: new Set([b.role]), eventId: claim.eventId, eventAt: claim.at,
                    reason: 'settlement', sweep: claim });
                // Its result is not read: a cancel Run did not confirm after acceptance is kept by haltEnded for the
                // next tick, because this binding, now ended, is not swept again.
            } catch {
                log.warn(`[Codes] pr-follow: could not reconcile ${b.repo}#${b.pr_number}`);
            }
        }
    }

    const wakeOutcome = (r) => r.foreign ? 'ignored:not_pr_branch' : r.unknown ? 'ignored:fix_unknown' : r.waiting ? 'ignored:fix_waiting' : r.refused ? 'ignored:fix_refused'
        : r.capped ? 'ignored:max_fixes' : r.ended ? 'ignored:ended' : 'ignored:fix_running';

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
        const at = Date.parse(event.timestamp);
        const eventAt = Number.isFinite(at) ? at : store.now();
        const payload = event.payload && typeof event.payload === 'object' ? event.payload : {};
        // The subject is the routing key (a check fans out one envelope per PR, so its payload names no number);
        // a payload that names another repo or PR is not ours.
        if (payload.repo !== undefined && slug(payload.repo) !== repo) return { outcome: 'ignored:payload', task_ids: [], followed_up: [] };
        if (payload.pr_number !== undefined && num(payload.pr_number) !== number) return { outcome: 'ignored:payload', task_ids: [], followed_up: [] };
        // GitHub merged or closed it: kept before anything else, even with no binding yet, so a task result that
        // arrives later binds nothing (terminal state wins before a bind). The outcome is the reason persisted.
        if (event.event_type === 'github.pr.updated' && payload.action === 'closed') {
            const out = await endPr(repo, number, payload.merged === true ? 'merged' : 'closed', eventAt);
            if (!out.rows.length) return { outcome: 'ignored:no_binding', task_ids: [], followed_up: [] };
            return { outcome: `ended:${out.reason}`, task_ids: out.rows.map((b) => b.task_id), followed_up: [] };
        }
        const rows = await forPr(repo, number);
        if (!rows.length) return { outcome: 'ignored:no_binding', task_ids: [], followed_up: [] };
        // A follow-up of an ended binding whose cancel Run did not confirm (the event that ended it, or that started it,
        // was answered 503): this delivery, often that event again, cancels it first, or is retried itself.
        if (rows.some((b) => b.state === 'ended')) await haltEnded(repo, number);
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
            const r = await wake(active, { roles: new Set(['verify', 'fix']), evidence, reason: 'red-check', eventId: event.event_id, eventAt });
            if (r.disabled) return { outcome: 'ignored:follow_disabled', task_ids: active.map((b) => b.task_id), followed_up: [] };
            if (r.terminal) return { outcome: `ended:${r.terminal}`, task_ids: active.map((b) => b.task_id), followed_up: [] };
            return { outcome: r.started.length ? 'woke' : wakeOutcome(r), task_ids: active.map((b) => b.task_id), followed_up: r.started, retry: r.unknown || r.waiting };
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
                const r = await wake(active, { roles: new Set(['fix']), evidence, reason: 'conflict', eventId: event.event_id, eventAt });
                if (r.disabled) return { outcome: 'ignored:follow_disabled', task_ids: active.map((b) => b.task_id), followed_up: [] };
                if (r.terminal) return { outcome: `ended:${r.terminal}`, task_ids: active.map((b) => b.task_id), followed_up: [] };
                return { outcome: r.started.length ? 'woke' : wakeOutcome(r), task_ids: active.map((b) => b.task_id), followed_up: r.started, retry: r.unknown || r.waiting };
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
            // trusted). No stable account id: unverified (final for this envelope). Unavailable permission is retried:
            // the throw makes the consumer answer 503.
            const may = await writer(repo, payload);
            if (may === 'unverified') {
                log.warn(`[Codes] pr-follow ${repo}#${number}: a comment without the author's GitHub account id steers nothing (${event.event_id})`);
                return { outcome: 'ignored:author_unverified', task_ids: ids, followed_up: [] };
            }
            if (may === null) throw new PermissionUnavailable(`write access on ${repo}#${number} cannot be read from GitHub now; retry later`);
            if (may !== true) return { outcome: 'ignored:not_eligible', task_ids: ids, followed_up: [] };
            if (stop) {
                // Under the PR's lock: a merge or close written while the permission was read stays, and is reported.
                const out = await endPr(repo, number, 'stopped_by_person', eventAt);
                if (!out.changed.length) return { outcome: 'ignored:ended', task_ids: ids, followed_up: [] };
                return { outcome: out.reason === 'stopped_by_person' ? 'stopped' : `ended:${out.reason}`, task_ids: ids, followed_up: [] };
            }
            // A writer's comment: on a stopped binding it re-opens the ticket and wakes it once, but only when GitHub
            // confirms the PR is open now; otherwise it is review feedback for the active bindings. The automatic cap
            // does not apply.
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
                if (verified.state !== 'open') {
                    const out = await endPr(repo, number, verified.state, store.now());
                    return { outcome: `ended:${out.reason}`, task_ids: ids, followed_up: [] };
                }
                const revived = await store.tx(async () => {
                    const head = await lockPr(repo, number);
                    if (FINAL_REASONS.has(head.ended_reason)) return { targets: [], reopened: false };
                    const current = await forPr(repo, number);
                    const activeNow = current.filter((b) => b.state === 'active');
                    if (activeNow.length) return { targets: activeNow, reopened: false };
                    const lastNow = current[current.length - 1];
                    if (lastNow?.ended_reason !== 'stopped_by_person' || eventAt < Number(lastNow.last_control_at || 0)) return { targets: [], reopened: false };
                    // A delivery that already owned a reservation cannot undo a later Stop on replay.
                    if (await db.maybe('SELECT wake_id FROM pr_wake_deliveries WHERE binding_id = $1 AND event_id = $2', [lastNow.id, event.event_id])) {
                        return { targets: [], reopened: false };
                    }
                    if (lastNow.wake_claim) return { targets: [], reopened: false, waiting: true };
                    const b = await db.one("UPDATE pr_bindings SET state = 'active', ended_reason = NULL, updated_at = $2, last_control_at = $3 WHERE id = $1 RETURNING *", [lastNow.id, store.now(), eventAt]);
                    return { targets: [b], reopened: true };
                });
                ({ targets, reopened } = revived);
                if (revived.waiting) return { outcome: 'ignored:fix_waiting', task_ids: [], followed_up: [], retry: true };
                if (!targets.length) return { outcome: 'ignored:ended', task_ids: ids, followed_up: [] };
            }
            const where = payload.path ? ` on ${payload.path}${payload.line ? `:${payload.line}` : ''}` : '';
            const evidence = `${payload.author || 'someone'} commented${where} on the pull request${payload.html_url ? ` (${payload.html_url})` : ''}:\n${body}\n— address it on the branch and push it again.`;
            // A person's comment is manual: it can start a fix past the automatic cap.
            const r = await wake(targets, { roles: new Set(['review', 'fix']), evidence, reason: 'comment', eventId: event.event_id, eventAt, automatic: false, verified });
            if (reopened && !r.started.length && !r.unknown && !r.waiting) {
                // The re-open started no worker and none is pending: the ticket stays stopped (a merge or close written
                // meanwhile is kept: the UPDATE only touches a binding still active with no claim).
                await db.exec(`UPDATE pr_bindings SET state = 'ended', ended_reason = 'stopped_by_person', updated_at = $2
                    WHERE id = $1 AND state = 'active' AND wake_claim IS NULL`, [targets[0].id, store.now()]);
            }
            if (r.disabled) return { outcome: 'ignored:follow_disabled', task_ids: targets.map((b) => b.task_id), followed_up: [] };
            if (r.terminal) return { outcome: `ended:${r.terminal}`, task_ids: targets.map((b) => b.task_id), followed_up: [] };
            if (!r.started.length) return { outcome: wakeOutcome(r), task_ids: targets.map((b) => b.task_id), followed_up: [], retry: r.unknown || r.waiting };
            return { outcome: reopened ? 'reopened' : 'woke', task_ids: targets.map((b) => b.task_id), followed_up: r.started, retry: r.unknown || r.waiting };
        }

        return { outcome: 'ignored:type', task_ids: rows.map((b) => b.task_id), followed_up: [] };
    }

    /** This ticket's bindings, newest first (for pages and the portal). */
    const listForTask = (taskId) => db.many('SELECT * FROM pr_bindings WHERE task_id = $1 ORDER BY created_at DESC', [taskId]);

    return { maybeBind, handleGithubEvent, sweepUnsettled, recoverRunJob, stopWake, listForTask, forPr, parsePrUrl, MAX_FIXES_PER_PR, RED_CONCLUSIONS };
}

module.exports = { createPrBindings, parsePrUrl, MAX_FIXES_PER_PR, RED_CONCLUSIONS, STOP_RE, FINAL_REASONS, PermissionUnavailable, PrStateUnavailable, HaltUnconfirmed };
