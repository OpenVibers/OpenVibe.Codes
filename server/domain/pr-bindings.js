'use strict';

/**
 * A ticket follows its pull request (AL5).
 *
 * A binding is one row per ticket (task): the repo, the PR number, the role this ticket plays there
 * (review|verify|fix) and how the PR was found (created|worktree|review). A red check, a merge conflict or
 * a review comment on the PR wakes the SAME worker: a follow-up Run job on the PR branch, with the failing
 * evidence in its prompt. A wake keeps a separate durable claim, so racing red checks do not replace the ticket or start
 * the same work twice. At most 3 automatic fixes per PR; a person's "stop" ends the binding; a merged or
 * closed PR ends it too. A bot's comment or a CI result never wakes an ended binding; a person's comment can
 * (it re-opens the binding and wakes it once). The worker never merges its own PR: a follow-up pushes the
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
 * follow_disabled) and no follow-up starts.
 *
 *   const bindings = createPrBindings({ store, tasks, outbox, config, log });
 *   await bindings.maybeBind(taskRow);            // after a task ends with a PR: idempotent, in-tx safe
 *   await bindings.handleGithubEvent(envelope);   // → { outcome, task_ids, followed_up }
 */
const { TERMINAL } = require('./run-tasks');
const { parseArgs } = require('../../harness/job');

const ROLES = new Set(['review', 'verify', 'fix']);
const MAX_FIXES_PER_PR = 3;
/** Check conclusions that wake a verify|fix binding (a cancelled run is usually superseded, not broken). */
const RED_CONCLUSIONS = new Set(['failure', 'timed_out', 'action_required']);
/** A person's comment that is only "stop" (or starts "stop:" / "stop —") ends the binding instead of waking it.
 *  A sentence that happens to begin with the word ("stop the flaky retry loop") is a normal comment. */
const STOP_RE = /^\s*stop\s*(?:[:—–-]\s*.*)?[.!]?\s*$/i;
const MAX_PROMPT = 16000;
const MAX_BODY = 4000;
const MAX_EVIDENCE = 6000;

const slug = (v) => (typeof v === 'string' ? v.toLowerCase() : null);
const num = (v) => (Number.isInteger(v) && v > 0 ? v : null);
const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : null);
const actorOf = (v) => {
    try { return typeof v === 'string' ? JSON.parse(v) : v; } catch { return null; }
};

/** owner/name and the PR number of a github.com pull URL, or null. */
function parsePrUrl(url) {
    if (typeof url !== 'string') return null;
    const m = /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d+)(?:\/|$)/.exec(url.trim());
    if (!m) return null;
    return { repo: `${m[1]}/${m[2]}`.toLowerCase(), number: Number(m[3]) };
}

function createPrBindings({ store, tasks, outbox = null, config = {}, log = console } = {}) {
    if (!store) throw new TypeError('pr-bindings need a store');
    const db = store.db;
    const enabled = Boolean(config.prFollow && config.prFollow.enabled);

    const emit = async (topic, subject, payload) => {
        if (!outbox || typeof outbox.emitPr !== 'function' || !subject) return null;
        try { return await outbox.emitPr(topic, subject, payload); } catch (e) { log.warn(`[Codes] pr-bindings outbox: ${e.message}`); return null; }
    };

    /**
     * Bind a finished task to the PR its result pushed (role fix, found when created). Idempotent: a task
     * binds its PR once. Uses the ambient transaction when called from run-tasks' recordState.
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
        const seen = await db.maybe(
            'SELECT id FROM pr_bindings WHERE task_id = $1 AND repo = $2 AND pr_number = $3',
            [row.id, pr.repo, pr.number],
        );
        if (seen) return seen;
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

    // Lock in one order for the short claim and lifecycle transactions, never over the Run request.
    const lockPr = (repo, number) => db.many('SELECT id FROM pr_bindings WHERE repo = $1 AND pr_number = $2 ORDER BY id FOR UPDATE', [repo, number]);
    async function endAll(repo, number, reason, at) {
        return store.tx(async () => {
            await lockPr(repo, number);
            const rows = await forPr(repo, number);
            for (const b of rows) {
                if (b.last_control_at != null && at < Number(b.last_control_at)) continue;
                if (b.state === 'ended') {
                    // A closed/merged PR must not become active on a comment, even if already stopped.
                    if (b.ended_reason === 'stopped_by_person') {
                        await db.exec('UPDATE pr_bindings SET ended_reason = $2, updated_at = $3, last_control_at = $4 WHERE id = $1', [b.id, reason, store.now(), at]);
                    }
                    continue;
                }
                await db.exec("UPDATE pr_bindings SET state = 'ended', ended_reason = $2, updated_at = $3, last_control_at = $4 WHERE id = $1",
                    [b.id, reason, store.now(), at]);
                const owner = await db.maybe('SELECT subject FROM run_tasks WHERE id = $1', [b.task_id]);
                await emit('codes.pr.ended', owner && owner.subject,
                    { task_id: b.task_id, repo: b.repo, pr_number: b.pr_number, reason });
            }
            return rows;
        });
    }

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
    async function claimWake(b, { evidence, automatic, eventId, eventAt }) {
        return store.tx(async () => {
            await lockPr(b.repo, b.pr_number);
            const rows = await forPr(b.repo, b.pr_number);
            const current = rows.find((r) => r.id === b.id);
            if (!current || current.state !== 'active' || current.task_id !== b.task_id
                || (current.last_control_at != null && eventAt < Number(current.last_control_at))) return {};
            const old = current.wake_claim;
            const prior = await db.maybe('SELECT wake_id, settled FROM pr_wake_deliveries WHERE binding_id = $1 AND event_id = $2', [b.id, eventId]);
            if (prior?.settled || (prior && prior.wake_id !== old?.id)) return {};
            const sameDelivery = old && (old.eventId === eventId || prior?.wake_id === old.id);
            // A distinct manual comment must not submit or be consumed by an old wake. Another automatic
            // event may recover only an existing automatic slot, preserving that slot's original input.
            if (old && !sameDelivery && (!automatic || !old.automatic)) return { waiting: !automatic };
            const now = store.now();
            // Another red check holds this slot: this delivery passes over it (busy) and may look again later.
            if (old && old.phase !== 'unknown' && now - old.at < LEASE_MS) return { waiting: Boolean(sameDelivery), busy: !sameDelivery };
            const fixes = rows.reduce((n, r) => n + Number(r.fix_count), 0);
            if (!old && automatic && fixes >= MAX_FIXES_PER_PR) return { capped: true };
            // One unresolved automatic slot per PR. This also keeps its "N of 3" stable over a refusal/retry.
            if (!old && automatic && rows.some((r) => r.wake_claim?.automatic)) return { busy: true };
            const parent = await db.maybe('SELECT * FROM run_tasks WHERE id = $1', [b.task_id]);
            if (!parent || !current.branch) return {};
            if (!TERMINAL.has(parent.state)) return { waiting: !automatic };
            const claim = old ? { ...old, uncertain: old.uncertain || old.phase !== 'reserved' } : {
                id: store.newId('tsk'), eventId, automatic, fixN: fixes + 1, reason: evidence.slice(0, 120),
                args: await followupArgs(current, parent, evidence, { automatic, fixN: fixes + 1 }),
            };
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

    async function followupArgs(binding, parent, evidence, { automatic, fixN }) {
        const last = await db.maybe('SELECT agent, session FROM codes_attempts WHERE task_id = $1 ORDER BY n DESC LIMIT 1', [parent.id]);
        const agent = (last && last.agent) || parent.agent || null;
        const resume = last && typeof last.session === 'string' && last.session ? last.session : null;
        return parseArgs(JSON.stringify({
            repo: parent.repo, ref: binding.branch,
            prompt: followupPrompt({ binding, parent, evidence, fixN, automatic }), agent, permission: 'edit',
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
        const row = matched ? await accept(matched.id, jobId)
            : await db.maybe('SELECT * FROM run_tasks WHERE id = $1 AND job_id = $2 AND subject = $3 AND project_id = $4',
                [job.idempotency_key, jobId, subject, project]);
        if (row) return { row, job };
        // Run said no to a retry after accepting the lost first send: the person was told the fix could not start,
        // its slot was given back and another fix may run on the branch, so this job is stopped, not adopted.
        if (!TERMINAL.has(job.state) && await settledWake(subject, project, job.idempotency_key)) {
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

    /** One wake across the PR's bindings of the given roles; each claim is rechecked immediately before send. */
    async function wake(rows, { roles, evidence, reason, eventId, eventAt, automatic = true }) {
        const started = [];
        if (!enabled) return { started, disabled: true };
        let capped = false;
        let unknown = false;
        let refused = false;
        let waiting = false;
        // When resuming, settle the outstanding slot before considering any other binding.
        const order = [...rows].sort((a, b) => Number(!!b.wake_claim) - Number(!!a.wake_claim));
        // Two racing red checks each pass over a binding while the other holds the PR's one automatic slot, so
        // both can pass the same binding and leave the budget unspent. A delivery that was passed over a binding
        // but started a wake itself looks at its bindings again; its settled deliveries and the cap stay checked
        // under the PR lock. One pass per binding at most: every further pass needs a new claim.
        for (let pass = 0; pass <= order.length; pass++) {
            let busy = false;
            let claimed = false;
            for (const b of order) {
                if (!roles.has(b.role)) continue;
                const picked = await claimWake(b, { evidence, automatic, eventId, eventAt });
                if (picked.capped) capped = true;
                if (picked.waiting) waiting = true;
                if (picked.busy) busy = true;
                if (!picked.claim) continue;
                claimed = true;
                const { claim, parent, binding } = picked;
                try {
                    const task = await tasks.start({
                        subject: parent.subject, project: parent.project_id, args: claim.args, via: parent.via,
                        actorRef: actorOf(parent.actor_ref),
                        prWake: { id: claim.id, uncertain: claim.uncertain, admit: () => admit(binding, claim), accept: (job) => accept(claim.id, job.id) },
                    });
                    if (task.job_id) {
                        if (task.outcome !== 'stopped') started.push(task.id);
                        log.info(`[Codes] pr-follow ${b.repo}#${b.pr_number} woke ${task.id} (${reason}, ${eventId})`);
                    } else {
                        await settleUnaccepted(binding, claim, task.wakeOutcome, task.wakeError);
                        if (unsettled(claim, task.wakeOutcome)) unknown = true;
                        else if (task.wakeOutcome === 'refused') refused = true;
                    }
                } catch (e) {
                    // A local unexpected failure may be after dispatch. Keep the key until Run proves the outcome.
                    await settleUnaccepted(binding, claim, 'unknown');
                    unknown = true;
                    log.warn(`[Codes] pr-follow ${b.repo}#${b.pr_number} could not confirm a wake`);
                }
            }
            if (!busy || !claimed || unknown) break;
        }
        return { started, capped, unknown, refused, waiting };
    }

    const wakeOutcome = (r) => r.unknown ? 'ignored:fix_unknown' : r.waiting ? 'ignored:fix_waiting' : r.refused ? 'ignored:fix_refused' : r.capped ? 'ignored:max_fixes' : 'ignored:fix_running';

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
            const r = await wake(active, { roles: new Set(['verify', 'fix']), evidence, reason: 'red-check', eventId: event.event_id, eventAt });
            if (r.disabled) return { outcome: 'ignored:follow_disabled', task_ids: active.map((b) => b.task_id), followed_up: [] };
            return { outcome: r.started.length ? 'woke' : wakeOutcome(r), task_ids: active.map((b) => b.task_id), followed_up: r.started, retry: r.unknown || r.waiting };
        }

        if (event.event_type === 'github.pr.updated') {
            if (payload.action === 'closed') {
                const reason = payload.merged === true ? 'merged' : 'closed';
                await endAll(repo, number, reason, eventAt);
                return { outcome: `ended:${reason}`, task_ids: rows.map((b) => b.task_id), followed_up: [] };
            }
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
                    return { outcome: r.started.length ? 'woke' : wakeOutcome(r), task_ids: active.map((b) => b.task_id), followed_up: r.started, retry: r.unknown || r.waiting };
            }
            return { outcome: 'ignored:no_conflict', task_ids: rows.map((b) => b.task_id), followed_up: [] };
        }

        if (event.event_type === 'github.pr.commented') {
            const body = str(payload.body, MAX_BODY) || '';
            if (STOP_RE.test(body) && isPerson) {
                await endAll(repo, number, 'stopped_by_person', eventAt);
                return { outcome: active.length ? 'stopped' : 'ignored:ended', task_ids: rows.map((b) => b.task_id), followed_up: [] };
            }
            if (!isPerson) return { outcome: active.length ? 'ignored:bot' : 'ignored:ended', task_ids: rows.map((b) => b.task_id), followed_up: [] };
            // A person's comment: on an ended binding it re-opens the ticket and wakes it once; otherwise it is
            // review feedback for the active bindings. The automatic cap does not apply.
            let targets = active;
            let reopened = false;
            if (!targets.length) {
                if (!enabled) return { outcome: 'ignored:follow_disabled', task_ids: rows.map((b) => b.task_id), followed_up: [] };
                const revived = await store.tx(async () => {
                    await lockPr(repo, number);
                    const current = await forPr(repo, number);
                    const activeNow = current.filter((b) => b.state === 'active');
                    if (activeNow.length) return { targets: activeNow, reopened: false };
                    const last = current[current.length - 1];
                    if (last?.ended_reason !== 'stopped_by_person' || eventAt < Number(last.last_control_at || 0)) return { targets: [], reopened: false };
                    // A delivery that already owned a reservation cannot undo a later Stop on replay.
                    if (await db.maybe('SELECT wake_id FROM pr_wake_deliveries WHERE binding_id = $1 AND event_id = $2', [last.id, event.event_id])) {
                        return { targets: [], reopened: false };
                    }
                    if (last.wake_claim) return { targets: [], reopened: false, waiting: true };
                    const b = await db.one("UPDATE pr_bindings SET state = 'active', ended_reason = NULL, updated_at = $2, last_control_at = $3 WHERE id = $1 RETURNING *", [last.id, store.now(), eventAt]);
                    return { targets: [b], reopened: true };
                });
                ({ targets, reopened } = revived);
                if (revived.waiting) return { outcome: 'ignored:fix_waiting', task_ids: [], followed_up: [], retry: true };
                if (!targets.length) return { outcome: 'ignored:ended', task_ids: rows.map((b) => b.task_id), followed_up: [] };
            }
            const where = payload.path ? ` on ${payload.path}${payload.line ? `:${payload.line}` : ''}` : '';
            const evidence = `${payload.author || 'someone'} commented${where} on the pull request${payload.html_url ? ` (${payload.html_url})` : ''}:\n${body}\n— address it on the branch and push it again.`;
            // A person's comment is manual: it can start a fix past the automatic cap.
            const r = await wake(targets, { roles: new Set(['review', 'fix']), evidence, reason: 'comment', eventId: event.event_id, eventAt, automatic: false });
            if (r.disabled) return { outcome: 'ignored:follow_disabled', task_ids: targets.map((b) => b.task_id), followed_up: [] };
            if (!r.started.length) return { outcome: wakeOutcome(r), task_ids: targets.map((b) => b.task_id), followed_up: [], retry: r.unknown || r.waiting };
            return { outcome: reopened ? 'reopened' : 'woke', task_ids: targets.map((b) => b.task_id), followed_up: r.started, retry: r.unknown || r.waiting };
        }

        return { outcome: 'ignored:type', task_ids: rows.map((b) => b.task_id), followed_up: [] };
    }

    /** This ticket's bindings, newest first (for pages and the portal). */
    const listForTask = (taskId) => db.many('SELECT * FROM pr_bindings WHERE task_id = $1 ORDER BY created_at DESC', [taskId]);

    return { maybeBind, handleGithubEvent, recoverRunJob, stopWake, listForTask, forPr, parsePrUrl, MAX_FIXES_PER_PR, RED_CONCLUSIONS };
}

module.exports = { createPrBindings, parsePrUrl, MAX_FIXES_PER_PR, RED_CONCLUSIONS, STOP_RE };
