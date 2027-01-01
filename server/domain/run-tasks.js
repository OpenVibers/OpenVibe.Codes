'use strict';

/**
 * Coding tasks on a person's own machine (run_tasks, plan T16): what the /run pages (server/http/run.js) and the
 * service API (server/http/tasks-api.js, codes.task.*) share.
 *
 *   createRunTasks({ store, run, config, log, sessions, outbox, runTokens, connections, attempts })
 *     start({ subject, project, args, via, key }) → the row: queued (Run took the job) or failed (Run's reason)
 *     refresh(row, { force })                     → the row, read from Run only as a fallback after 10 quiet minutes
 *     applyEvent(row, event)                      → a run.job.* delivery: state, timings, result, event, in one tx
 *     afterEnd(taskId)                            → the engine's decision after an attempt ended
 *     continueTask(row, { note, agent })          → the next attempt now (a switch when an agent is named)
 *     stopTask(row, { confirmCancel })            → stop the running attempt; nothing carries it on
 *     withdrawBench(row)                          → a stopped benchmark task's matrix lets go of its waiting cells
 *     failUnsent(row, why)                        → a task whose start stopped before Run had its job ends failed
 *     latestProject(subject)                      → the project of the person's latest task, or null
 *     present(row)                                → codes.task@1
 *   TERMINAL, STATE_LABEL, STALE_MS
 *
 * Every state change writes its codes.task.* outbox row in the same transaction; a terminal state also back-fills
 * the session's missing lines and marks it complete. A task's result comes from the person's machine: present() passes
 * on only the contract's fields, each checked and cut to its limit.
 *
 * Stage C2: every Run job is one attempt on the task's timeline (server/domain/attempts.js). When an attempt ends,
 * the engine decides what happens next — done, a continue in the same session, a switch to another agent, a wrap-up or
 * an unfinished task — and this module carries the decision out. One ending starts at most one follow-up: the
 * follow-up's follow_up_of is unique, so two racing ticks never carry one job on twice.
 *
 * Every attempt that calls models through OpenVibe.AI runs on a run token of its own, carrying what is left of the
 * task's budget: the task's budget minus what the earlier attempts spent, as OpenVibe.AI counted it. When nothing
 * is left of it, the follow-up does not start and the task ends at its budget. An attempt on the person's own plan
 * (their CLI subscription on their machine) needs no token at all; the attempt's run_mode says which it was.
 */
const { RunError } = require('./run-client');
const { chain, budget } = require('../../engine');
const { parseArgs } = require('../../harness/job');
const childReport = require('./child-report');
const benchSlots = require('./bench-queue').slots;

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'expired']);
/** The permissions a job runs at (harness/job.js parseArgs): read (a review), edit, full. */
const PERMISSIONS = new Set(['read', 'edit', 'full']);
/**
 * The states a task that really ran can end in: the count is of work done, not of work refused. A task stopped by
 * its owner is not counted even when it ran: it is work the person called off, not work that ended (a decision of
 * plan-ai-activity-1217, docs/ai-activity.md).
 */
const COUNTED = new Set(['succeeded', 'failed']);
/** A time as epoch milliseconds, or NaN. */
const msOf = (value) => (value instanceof Date ? value.getTime() : (value ? Date.parse(String(value)) : NaN));
/** The minutes between a start and a finish, rounded to whole minutes (0 when the finish is not after the start). */
function minutesBetween(startedAt, finishedAt) {
    const started = msOf(startedAt);
    const finished = msOf(finishedAt);
    if (!Number.isFinite(started) || !Number.isFinite(finished) || finished <= started) return 0;
    return Math.round((finished - started) / 60000);
}
const STATE_LABEL = {
    queued: 'Waiting for your machine', placed: 'Sent to your machine', running: 'Running', succeeded: 'Finished',
    failed: 'Failed', cancelled: 'Cancelled', expired: 'Expired (no machine took it in time)',
};
const STATES = new Set(Object.keys(STATE_LABEL));
const RANK = { queued: 0, placed: 1, running: 2, succeeded: 3, failed: 3, cancelled: 3, expired: 3 };
/** A non-terminal task is read from Run at most once after this long without an event (the fallback, not polling). */
const STALE_MS = 10 * 60_000;
// Run bounds its cancel call at 15 seconds. A Codes restart must not leave an unconfirmed Stop holding work forever.
const STOP_REPLY_WINDOW_MS = 30_000;

const iso = (ms) => new Date(Number(ms)).toISOString();
const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : undefined);
const count = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
const httpsUrl = (v) => {
    if (typeof v !== 'string' || v.length > 2000) return undefined;
    try { return new URL(v).protocol === 'https:' ? v : undefined; } catch { return undefined; }
};
const drop = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
const asObject = (v) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    if (typeof v === 'string') { try { const p = JSON.parse(v); return p && typeof p === 'object' && !Array.isArray(p) ? p : null; } catch { return null; } }
    return null;
};

/** The goal line start() adds to a goal task's prompt (and personWords() takes off again). */
const goalLine = (goal) => `\n\nGoal: ${goal.goal}\nCheck (${goal.check.kind}): ${goal.check.value}\nWork toward this outcome, show the check output as evidence, and propose completion when ready. The independent verifier decides whether the task is accepted.`;
/** The report paragraph start() adds to a conductor child's prompt. */
const reportLine = (conductor) => `\n\n${childReport.instruction(typeof conductor.report_path === 'string' && conductor.report_path ? conductor.report_path : childReport.DEFAULT_PATH)}`;
/** The note the composer and the Dock add to each part of a request that spans several repositories. */
const SPAN_NOTE = /\n\n\(This request spans [^\n]*\)$/;
const MAX_BRIEF_TEXT = 16_000;

/**
 * The person's own words in a task's stored prompt: the row keeps what the caller sent plus the lines start() wrote
 * (the goal line, a conductor child's report paragraph) and, for one part of a multi-repository request, the span
 * note. The skills brief on the person's machine is matched against these words only (job input `brief_text`), never
 * against text Codes wrote.
 */
function personWords(row) {
    let text = String((row && row.prompt) || '');
    const ref = asObject(row && row.actor_ref);
    if (ref && ref.conductor && typeof ref.conductor === 'object') {
        const tail = reportLine(ref.conductor);
        if (text.endsWith(tail)) text = text.slice(0, -tail.length);
    }
    const goal = asObject(row && row.goal);
    if (goal && typeof goal.goal === 'string' && goal.check && typeof goal.check === 'object') {
        const tail = goalLine(goal);
        if (text.endsWith(tail)) text = text.slice(0, -tail.length);
    }
    return text.replace(SPAN_NOTE, '');
}
// Run intentionally has no result for failed, cancelled and expired jobs. A successful Codes turn needs its
// result; a missing, stale or unreadable document must not consume the terminal event or complete the session.
function matchingTerminalJob(row, state, job) {
    if (!job || !row.job_id || job.id !== row.job_id || job.state !== state) return false;
    if (job.project_id != null && job.project_id !== row.project_id) return false;
    if (job.requester != null && job.requester.id !== row.subject) return false;
    const result = asObject(job.result);
    if (job.result != null && result === null) return false;
    if (state !== 'succeeded') return true;
    // The runner writes a terminal answer even when it has no text (summary: ''). Older results may carry a
    // completed transcript or only proof. Session/model/usage metadata on its own cannot complete a turn.
    // Run succeeded means the runner delivered its document; the contained work can still have ok: false.
    return typeof result?.ok === 'boolean' && (
        typeof result.summary === 'string'
        || (Array.isArray(result.log) && result.log.some((line) => line?.t === 'done' && line.ok === result.ok))
        || (Array.isArray(result.proof?.items) && result.proof.items.some((item) => typeof item?.kind === 'string' && typeof item.label === 'string' && typeof item.ok === 'boolean'))
    );
}
const asArray = (v) => {
    if (Array.isArray(v)) return v;
    if (typeof v === 'string') { try { const p = JSON.parse(v); return Array.isArray(p) ? p : null; } catch { return null; } }
    return null;
};
const presentRoleRuns = (value) => (asArray(value) || []).slice(0, 30).map((run) => drop({
    role: run.role, model: str(run.model, 200), effort: run.effort, outcome: run.outcome,
    tokens: Number.isFinite(Number(run.tokens)) ? Math.max(0, Math.round(Number(run.tokens))) : 0,
    cost_usd: Number.isFinite(Number(run.cost_usd)) ? Math.max(0, Number(run.cost_usd)) : 0,
    duration_ms: Number.isFinite(Number(run.duration_ms)) ? Math.max(0, Math.round(Number(run.duration_ms))) : 0,
    reason: str(run.reason, 1000),
}));

/**
 * What the next attempt of a task needs to pick up the unfinished work its last attempt left (harness/job.js, W1-R01),
 * as the job's `recovery`, or null when there is none (recovery off on that machine, or the attempt finished).
 *
 * - A receipt (names and hashes of a bundle on that machine, never a path): passed back as it is; the job restores it
 *   or waits.
 * - Work held in its clone in that machine's recovery store (no receipt could be written): the next attempt is told
 *   which (`{ state: 'held', clone }`, a name, never a path) and works in that clone or waits; it never starts over in
 *   a fresh clone while the work is somewhere else.
 * - Nothing that says where the work is (recovery `off`: no store that outlives the job on that machine, or an old
 *   result that names neither): recovery is off for the next attempt too, which carries on from the bounded diff as
 *   it always did, rather than wait for work nothing can find.
 */
function recoveryOf(result) {
    const recovery = result && typeof result.recovery === 'object' && result.recovery && !Array.isArray(result.recovery) ? result.recovery : null;
    if (!recovery || (recovery.state !== 'saved' && recovery.state !== 'pending')) return null;
    const receipt = recovery.receipt;
    if (receipt && typeof receipt === 'object' && !Array.isArray(receipt) && JSON.stringify(receipt).length <= 4096) return receipt;
    const clone = typeof recovery.held === 'string' && /^codes-held-[A-Za-z0-9._-]{1,200}$/.test(recovery.held) ? recovery.held : null;
    return clone ? { state: 'held', clone } : null;
}

/**
 * The last attempt's diff, when it carries that attempt's work whole (against the branch the task started from), or
 * null: never one cut to fit the result channel (it would not apply), nor one whose bytes its text could not carry
 * (harness/job.js `patch_lossy`: it would apply, with U+FFFD where the person's bytes were).
 */
function wholePatchOf(result) {
    const r = result && typeof result === 'object' && !Array.isArray(result) ? result : {};
    return typeof r.patch === 'string' && r.patch && r.patch_truncated !== true && r.patch_lossy !== true ? r.patch : null;
}

/** The job's result document (harness/job.js) as codes.task@1's `result`, or undefined. */
function presentResult(d) {
    if (!d || typeof d !== 'object' || Array.isArray(d)) return undefined;
    const files = Array.isArray(d.files) ? d.files.slice(0, 2000).filter((f) => f && typeof f.path === 'string' && f.path)
        .map((f) => ({ path: f.path.slice(0, 500), added: count(f.added), removed: count(f.removed) })) : undefined;
    const p = d.push && typeof d.push === 'object' ? drop({
        pushed: d.push.pushed === true, branch: str(d.push.branch, 200), branch_url: httpsUrl(d.push.branch_url),
        pull_request: httpsUrl(d.push.pull_request), pull_request_error: str(d.push.pull_request_error, 500), reason: str(d.push.reason, 500),
    }) : undefined;
    return drop({
        ok: d.ok === true,
        agents: Array.isArray(d.agents) ? d.agents.filter((a) => typeof a === 'string').slice(0, 20).map((a) => a.slice(0, 41)) : undefined,
        summary: str(d.summary, 4000),
        files,
        patch: str(d.patch, 262144),
        patch_truncated: d.patch_truncated === true || (typeof d.patch === 'string' && d.patch.length > 262144) ? true : undefined,
        push: p,
        cost_usd: typeof d.cost_usd === 'number' && Number.isFinite(d.cost_usd) && d.cost_usd >= 0 ? d.cost_usd : undefined,
        duration_ms: Number.isInteger(d.duration_ms) && d.duration_ms >= 0 ? d.duration_ms : undefined,
        error: str(d.error, 1000),
    });
}

// The job lines a session log may hold (harness/job.js, lines 1.1; openvibe-shared/agent-session.js reads them).
const LINE_KINDS = new Set(['agent', 'text', 'tool', 'tool_progress', 'tool_result', 'handoff', 'note', 'usage', 'done', 'step']);
/**
 * The session a finished task's result keeps (`log`), for its page: the lines whose kind is known, at most 4000, each a
 * plain object no larger than 20 KB. Not part of codes.task@1 (the API passes the result's contract fields only).
 */
function sessionLogOf(row) {
    let d = row && row.result;
    if (typeof d === 'string') { try { d = JSON.parse(d); } catch { return null; } }
    if (!d || !Array.isArray(d.log)) return null;
    const lines = d.log.filter((l) => l && typeof l === 'object' && !Array.isArray(l) && LINE_KINDS.has(l.t) && JSON.stringify(l).length <= 20000).slice(0, 4000);
    return lines.length ? lines : null;
}

function errorOf(job) {
    if (!job || !job.error) return null;
    if (typeof job.error === 'string') return job.error.slice(0, 1000);
    return `${job.error.code || 'run.error'}${job.error.detail ? `: ${job.error.detail}` : ''}`.slice(0, 1000);
}

/** The machine a job ran on: the worker's device id, or the hosted sandbox. */
function machineOf(job) {
    if (!job || typeof job !== 'object') return null;
    const node = job.placement && typeof job.placement === 'object' ? job.placement.node : null;
    if (typeof node === 'string' && node) return node.slice(0, 128);
    return typeof job.machine === 'string' && job.machine ? job.machine.slice(0, 128) : null;
}

/** The attempt's own state for a Run job's state. */
const ATTEMPT_STATE = { queued: 'queued', placed: 'queued', running: 'running', succeeded: 'done', failed: 'failed', cancelled: 'stopped', expired: 'failed' };

/** The reason an attempt ended: the engine's own words (engine/chain.js reason), plus the two it reads from the text. */
function reasonOf(state, text) {
    if (state === 'cancelled') return 'stopped';
    if (state === 'expired') return 'capacity';
    const s = String(text || '');
    if (/went quiet|hung|stale/i.test(s)) return 'hung';
    if (/prompt is too long|context length|maximum context|context window|too many tokens|input too long/i.test(s)) return 'context';
    const why = chain.reason(s);
    return why === 'unknown' ? 'error' : why;
}

/**
 * The person's worker restarted mid-job (plan 59): Run ends a job its worker lost with run.job.worker_failed, after it
 * started and with no result from the harness. That is an interruption, not the agent failing: the task goes on with
 * the same agent (server/domain/attempts.js decide). A job the worker refused before it started is not one.
 */
function workerRestarted(state, error, startedAt, result) {
    return state === 'failed' && /^run\.job\.worker_failed\b/.test(String(error || '')) && !!startedAt && result == null;
}

/** What an attempt spent: its cost, its tokens, its steps and the session a resume needs (from the job's result log). */
function usageOf(result) {
    const d = asObject(result) || {};
    const log = Array.isArray(d.log) ? d.log : [];
    let tokens = null; let steps = 0; let init = null; let done = null; let clipped = false;
    for (const line of log) {
        if (!line || typeof line !== 'object') continue;
        if (line.t === 'agent' || line.t === 'handoff') {
            // Old jobs may have only the log; a handoff invalidates the earlier
            // harness's init, calls and usage as evidence for the final result.
            tokens = null; steps = 0; init = line.t === 'agent' ? line : null; done = null;
        } else if (line.t === 'usage') tokens = (tokens || 0) + (Number(line.input_tokens) || 0) + (Number(line.output_tokens) || 0);
        else if (line.t === 'tool') steps++;
        else if (line.t === 'done') done = line;
        else if (line.t === 'note' && line.text === 'The rest of this session was too long to keep.') clipped = true;
    }
    if (clipped && !done) { init = null; tokens = null; steps = 0; }
    const modelOf = (v) => v && (str(v.resolved_model, 300) || str(v.reported_model, 300) || str(v.model, 300));
    const n = (v) => (typeof v === 'number' || (typeof v === 'string' && v.trim())) ? count(Number(v)) : null;
    return {
        cost_usd: typeof d.cost_usd === 'number' && Number.isFinite(d.cost_usd) ? d.cost_usd : null,
        tokens: n(d.tokens) ?? tokens,
        steps: (n(d.steps) ?? steps) || null,
        turns: (n(d.turns) ?? n(done && done.turns)) || null,
        session: str(d.session, 200) || str(done && done.session, 200) || str(init && init.session, 200) || null,
        // Prefer structured terminal evidence, then the terminal line, then that harness's init.
        model: modelOf(d) || modelOf(done) || modelOf(init) || null,
    };
}

function createRunTasks({ store, run, config, log = console, userSettings = null, sessions = null, outbox = null, runTokens = null, connections = null, attempts = null, proof = null, benchAttemptEnded = null, conductor = null, fleet = null, notices = null, placementContext = null, harnesses = null, knowledge = null, report = null, sharing = null, attachments: filesStore = null, modelPlans = null, goalVerifier = null, raceSideEnded = null, freeMinutes = null }) {
    const db = store.db;
    const who = (row) => ({ subject: row.subject, project: row.project_id });
    const sharedNodes = require('./shared-nodes').createSharedNodes({ config });
    // Lazily, so a caller that only reads tasks does not need the session/outbox modules (and there is no cycle).
    const sessionLines = sessions || require('./session-lines').createSessionLines({ store, config, log, media: require('../media').createMedia({ config, log }) });
    const taskOutbox = outbox || require('../events/outbox').createOutbox({ store, log, baseUrl: config && config.baseUrl });
    // The proof of a finished task (stage C8): the tests, the pages, the diff and the second model's opinion.
    const taskProof = proof || require('./proof').createProof({ store, config, log });
    // The session report of a finished task (Agent Streams S3): Codes writes it to OpenVibe.Report when the task ends.
    const reportClient = report || require('../report').createReportClient({ config, log });
    const attemptStore = attempts || require('./attempts').createAttempts({ store, config, log });
    // AL1's independent verifier: created lazily, only when goals are on and an ending actually needs it.
    let goalVerifierClient = goalVerifier;
    const verifierClient = () => {
        if (!goalVerifierClient && config.goals && config.goals.enabled) {
            try { goalVerifierClient = require('./goal-verifier').createGoalVerifier({ config, log }); } catch (e) { log.warn(`[Codes] goal verifier unavailable: ${e.message}`); }
        }
        return goalVerifierClient;
    };
    // One verification per ending, even when two events deliver the same ending.
    const verifying = new Set();
    /**
     * The conductor's turns (server/domain/conductor.js). Wired by the app after both exist, because the conductor
     * starts Run jobs and this module is what applies their events: a constructor argument would be a cycle.
     */
    let conductorTurns = conductor;
    const setConductor = (turns) => { conductorTurns = turns; };
    // A ticket follows its pull request (AL5): wired by the app after both exist, because a follow-up is a task
    // started here. A terminal task whose result pushed a PR binds it, in the same transaction.
    let prBindings = null;
    const attachBindings = (b) => { prBindings = b || null; };
    // Tool approvals (AL1): wired by the app after both exist (approvals are created after tasks). stopTask
    // settles a task's waiting approvals through it, so every stop entry point answers them the same way.
    let approvals = null;
    const attachApprovals = (a) => { approvals = a || null; };
    /** An attempt's state when it ended: a limit reached is a budget-stop, never a plain failure. */
    const ENDED = new Set(['done', 'failed', 'stopped', 'budget-stopped', 'interrupted']);

    /**
     * The person's own machine for the placement's noCloud rule: the harnesses the fleet reports installed, and one
     * name to show. No fleet (Bot unconfigured or quiet) means no own machine, so noCloud refuses every cloud option.
     */
    function ownMachineOf(fleetRows) {
        if (!fleetRows || typeof fleetRows !== 'object') return null;
        const agents = new Set();
        let name = null;
        for (const [runner, row] of Object.entries(fleetRows)) {
            if (!row || row.installed === false) continue;
            const harness = attemptStore.HARNESS_OF[runner] || runner;
            if (!harness) continue;
            agents.add(harness);
            if (!name) name = row.name || row.machine || null;
        }
        return agents.size ? { name, agents: [...agents] } : null;
    }

    /**
     * The shared node for a person's task (plan new 269, domain/shared-nodes.js): only while shared placement is on, and
     * only when Bot was read now and lists no machine of theirs. The stored fleet alone is not enough: it has no row of
     * a machine whose Link has not reported yet. Machines that cannot be read place nothing there.
     */
    async function sharedPin(subject) {
        if (!sharedNodes.enabled || !fleet || typeof fleet.hasMachines !== 'function') return null;
        const f = await fleetFor(subject);
        if (!f || typeof f !== 'object' || Object.keys(f).length) return null;
        if (await fleet.hasMachines(subject) !== false) return null;
        return sharedNodes.pick(subject);
    }

    /**
     * Free minutes on shared nodes (plan new 269, server/domain/free-minutes.js), before anything of a job is written or
     * sent. While the limit is on, the node is chosen here: the task's pin, else the machine the fleet's router picks for
     * the agent, and the job is pinned to it, so Run never places it on a shared node nobody counted. A shared node, or
     * none known (Run may place it on one), takes a bounded hold; the job's wall clock is capped to it. Throws the 429
     * when nothing is left today. Off, it changes nothing: the pin as it was, no hold, no limits.
     * → { node, hold, limits }
     */
    async function freePlacement({ subject, agent, pin, taskId, key, args = null, wallMs = null }) {
        if (!freeMinutes || !freeMinutes.enforced) return { node: pin || null, hold: null, limits: null };
        const node = pin || await routedMachine(subject, agent);
        const hold = await freeMinutes.hold({ subject, taskId, key, node, wallMs: wallMs || freeMinutes.wallOf(args) });
        return { node, hold, limits: hold ? { wall_ms: hold.held_ms } : null };
    }
    /** The device the fleet's router would use for this agent (fleet.forRouter's machine), when it is a Bot device id. */
    async function routedMachine(subject, agent) {
        const runner = agent ? attemptStore.RUNNER_OF[agent] || null : null;
        const f = runner ? await fleetFor(subject) : null;
        const machine = f && f[runner] ? f[runner].machine : null;
        return typeof machine === 'string' && /^dev_[0-9A-HJKMNP-TV-Z]{26}$/.test(machine) ? machine : null;
    }
    /** A job that was never sent gives its hold back. */
    async function freeRelease(free) {
        if (free && free.hold && freeMinutes) await freeMinutes.release(free.hold.id);
    }
    /**
     * A submit that failed. A job Run never had gives its hold back: nothing was sent, or Run refused it (a 4xx other
     * than 408 and an idempotency conflict, or Run is not configured). When Run's answer is unknown — the request timed
     * out, or Run or the way to it answered 5xx — Run may be running the job on the shared node under its key, so the
     * hold stays, charged to its day: an unknown is not free (the same rule as a PR wake's unknown outcome).
     */
    async function freeAfterFailedSubmit(free, e, submitted) {
        if (!free || !free.hold) return;
        const refused = e instanceof RunError && (e.code === 'run.unconfigured' || e.code === 'run.submit_not_admitted'
            || (e.status >= 400 && e.status < 500 && e.status !== 408 && (e.status !== 409 || e.code === 'run.job.node_offline')));
        if (!submitted || refused) { await freeRelease(free); return; }
        log.warn(`[Codes] free minutes: hold ${free.hold.id} kept, Run may hold its job (${String((e && (e.code || e.message)) || 'unknown').slice(0, 120)})`);
    }
    /** The Run job a hold is for, so its end settles it. */
    async function freeAttach(free, jobId) {
        if (free && free.hold && freeMinutes) await freeMinutes.attach(free.hold.id, jobId);
    }
    /** The Run job an open hold is for, found by the job's Run key (a settled PR wake's late first job). */
    async function freeAttachKey(key, jobId) {
        if (freeMinutes) await freeMinutes.attachKey(key, jobId);
    }
    /**
     * A Run job that is not a task's (a race's check, an agent sign-in, an agent-home set-up) moved: its hold learns
     * when it started, and its end settles it, as a task's job does in recordState. `subject` is whose job the event
     * says it is; only that person's hold moves. Run's timings count as said only when they name started_at.
     */
    async function freeJobEvent(jobId, { state, job = null, timings = null, placement = null, subject = null } = {}) {
        if (!freeMinutes || !freeMinutes.enforced || !jobId) return null;
        const jt = job && job.timings && typeof job.timings === 'object' ? job.timings : null;
        const et = timings && typeof timings === 'object' ? timings : null;
        const startedAt = (et && et.started_at) || (jt && jt.started_at) || null;
        if (!TERMINAL.has(state)) {
            if (startedAt) await freeMinutes.started(jobId, startedAt, subject);
            return null;
        }
        return await freeMinutes.settle({
            jobId, subject, state, startedAt,
            finishedAt: (et && et.finished_at) || (jt && jt.finished_at) || null,
            machine: machineOf(job) || machineOf({ placement }) || null,
            timed: !!((et && Object.prototype.hasOwnProperty.call(et, 'started_at')) || (jt && Object.prototype.hasOwnProperty.call(jt, 'started_at'))),
        });
    }

    /** Record one placement outcome at the task's end, exactly once. A stopped task is the person's own act: not counted. */
    async function recordPlacementOutcome(row) {
        if (!row || !row.placement_option_key || !row.placement_step_kind || !placementContext) return row;
        const claimed = await db.maybe(
            'UPDATE run_tasks SET placement_recorded = true WHERE id = $1 AND placement_recorded = false RETURNING *',
            [row.id],
        );
        if (!claimed) return row;
        if (row.state === 'cancelled' || row.outcome === 'stopped') return row;
        try {
            await placementContext.record({
                person: row.subject, key: row.placement_option_key, kind: row.placement_step_kind,
                ok: row.outcome === 'done', at: store.now(),
            });
        } catch (e) {
            // A failure to learn must not turn a finished task into an error; the next task's placement uses the default.
            log.warn(`[Codes] placement outcome for task ${row.id} was not recorded: ${String((e && e.message) || e).slice(0, 200)}`);
        }
        return row;
    }

    // ── The person's connections (Codes C3) ──
    // What they may run: the providers they keep a key for and the plans on their machines. It is read from
    // OpenVibe.AI (the keys) and from the machines' reports (the plans, empty until the machines report them).
    // The answer is cached for a minute, so a task that ends does not ask again for every attempt.
    const connectionCache = new Map();
    const CONNECTION_TTL_MS = 60_000;
    // The fleet the person's machines reported (Codes C9c), cached for a minute like the connections: one task's
    // routing and its follow-ups read the same reading, and a page view does not ask Bot for every task.
    const fleetCache = new Map();
    const FLEET_TTL_MS = Number.isFinite(Number(config.fleet && config.fleet.ttlMs)) ? Math.max(0, Number(config.fleet.ttlMs)) : 60_000;
    let providerMap = null;
    let harnessInfoCache = null;
    async function fleetFor(subject) {
        if (!fleet || !subject) return null;
        const hit = fleetCache.get(subject);
        if (hit && hit.until > store.now()) return hit.value;
        let value = null;
        try { value = await fleet.forRouter(subject, (agent) => attemptStore.RUNNER_OF[agent] || null); } catch (e) {
            log.warn(`[Codes] the fleet of ${subject} could not be read: ${String((e && e.message) || e).slice(0, 200)}`);
        }
        fleetCache.set(subject, { value, until: store.now() + FLEET_TTL_MS });
        return value;
    }
    async function personConnections(subject) {
        if (!connections || !subject) return null;
        const hit = connectionCache.get(subject);
        if (hit && hit.until > store.now()) return hit.value;
        let value = null;
        try {
            const out = await connections.list(subject);
            value = { providers: (out.keys || []).map((k) => k.provider), plans: out.plans || [] };
        } catch (e) {
            log.warn(`[Codes] the connections of ${subject} could not be read: ${String(e && e.message).slice(0, 200)}`);
            value = null;
        }
        connectionCache.set(subject, { value, until: store.now() + CONNECTION_TTL_MS });
        return value;
    }

    /**
     * The environment an attempt's harness gets (Codes C3): a run token that names the person, says where to send
     * its requests and carries the budget that is left for this attempt. A failure to mint one is not fatal: the
     * job runs as it did before, without the token.
     *
     * An attempt on the person's own plan (the CLI's own login on their machine) needs no token at all: the CLI
     * signs in itself, and nothing of it is metered by the task's budget. The attempt says which of the two it was.
     *
     * → { env, mode } with mode 'ai' (through OpenVibe.AI), 'plan' (the person's own subscription) or 'none'
     */
    /**
     * A job's input with its environment: the run token's (attemptEnv), and for a repository on OpenVibe Git the
     * person's Git token line (server/domain/forge.js jobEnv), so their machine clones a private repository and
     * pushes the branch; when Codes shares the host's disk it also names the bare repositories for a local clone.
     * The job keeps both out of the agent's environment (harness/job.js).
     */
    let forge = null;
    async function withEnv(subject, args, env) {
        const git = forge && args && args.repo ? await forge.jobEnv(subject, args.repo).catch(() => null) : null;
        const all = { ...(env || {}), ...(git || {}) };
        // The person's settings for the job's agent (2026-11-18, server/domain/harness-prefs.js): code mode (the agent's
        // own choice, else their switch), the model and reasoning when the task named none, and standing instructions.
        let out = args;
        if (userSettings && subject) {
            try {
                const settings = await userSettings.get(subject);
                const offer = args && args.agent && harnesses && harnesses.get ? harnesses.get(args.agent) : null;
                out = require('./harness-prefs').applyPrefs(args, settings, { name: offer && offer.name });
            } catch { out = args; }
        }
        return Object.keys(all).length ? { ...out, env: all } : out;
    }

    async function attemptEnv({ subject, taskId, attemptId = null, agent = null, budget = null, pin = null }) {
        if (!runTokens) return { env: null, mode: 'none' };
        try {
            const provider = providerFor(agent);
            const own = provider ? await hasOwnKey(subject, provider) : false;
            // The person's own key wins: it is the credential they chose, and the run is metered all the same.
            if (!own && (await planFor(subject, agent) || await signedInThere(subject, agent, pin))) return { env: null, mode: 'plan' };
            const minted = await runTokens.mint({ subject, task: taskId, attempt: attemptId, harness: agent, provider, ownKey: own, budget: budget || budgetFor(null) });
            return { env: minted.env, mode: 'ai' };
        } catch (e) {
            log.warn(`[Codes] no run token for task ${taskId}: ${String(e && e.message).slice(0, 200)}`);
            return { env: null, mode: 'none' };
        }
    }

    /**
     * Signed in on the person's own machine the task is pinned to (12-10, plan 8.9): the fleet (what that machine
     * reports) says the CLI is signed in there, so it runs on its own login, like a declared plan. Without this a task
     * on ov-node-01 was pointed at OpenVibe's hosted gateway (connections' plans are never filled) and Claude Code
     * answered 422. Only the pinned machine counts: a task placed elsewhere has no such login.
     */
    async function signedInThere(subject, agent, pin) {
        if (!fleet || !pin || !agent || !subject) return false;
        try {
            const out = await fleet.latest(subject);
            const m = ((out && out.machines) || []).find((x) => x.id === pin || x.node_id === pin);
            return !!(m && (m.agents || []).some((a) => a.agent === agent && a.signed_in));
        } catch { return false; }
    }

    /**
     * The person's own plan for a harness: the CLI's own login on their machine (their Claude plan, their ChatGPT
     * plan, …). It is not OpenVibe.AI, so an attempt on it spends nothing the task's budget can run out of. Only a
     * CLI can sign in itself: an API harness always needs a token.
     */
    async function planFor(subject, agent) {
        const info = harnessInfo(agent);
        if (!info.provider || info.kind !== 'cli') return null;
        const conns = await personConnections(subject);
        if (!conns || !conns.plans || !conns.plans.length) return null;
        return conns.plans.find((p) => {
            if (!p || typeof p !== 'object') return false;
            const names = [p.provider, p.harness, p.id].filter(Boolean).map((v) => String(v).toLowerCase());
            return names.includes(info.provider.toLowerCase()) || names.includes(String(agent).toLowerCase());
        }) || null;
    }

    /**
     * The budget of one attempt: the task's limits (a benchmark's per-task limits) first, then the person's default
     * in Codes' settings, and nothing at all when neither says (an uncapped run is an uncapped run).
     */
    function budgetFor(limits) {
        const pick = (from, fallback) => {
            const n = Number(from);
            if (Number.isFinite(n) && n > 0) return n;
            const f = Number(fallback);
            return Number.isFinite(f) && f > 0 ? f : null;
        };
        const l = limits && typeof limits === 'object' ? limits : {};
        return {
            usd: pick(l.usd, config.budget && config.budget.usd),
            tokens: pick(l.tokens, config.budget && config.budget.tokens),
        };
    }

    /**
     * The attempt's run token and what it spent, per OpenVibe.AI: the budget the token carried and the counter of
     * what the run really spent (the numbers AI holds, not what the harness reported).
     */
    async function tokenSpend(attemptId) {
        if (!runTokens || !store || !store.db || !attemptId) return null;
        const row = await store.db.maybe('SELECT jti FROM codes_run_tokens WHERE attempt_id = $1 ORDER BY created_at DESC LIMIT 1', [attemptId]);
        if (!row || !row.jti) return null;
        return await runTokens.spend(row.jti);
    }

    /**
     * What the task's attempts spent through OpenVibe.AI: the sum of what AI counted for each of their run tokens
     * (GET /api/v1/run-budgets/:jti). An attempt on the person's own plan has no token and spends nothing here.
     */
    async function taskSpend(taskId) {
        // unread: the attempts whose spend AI could not say in this very read (the sum holds a guess for them).
        const out = { usd: 0, tokens: 0, known: true, unread: [] };
        if (!runTokens || !taskId) return out;
        const tokens = await runTokens.forTask(taskId);
        for (const t of tokens) {
            const s = await runTokens.spend(t.jti);
            if (s) {
                out.usd += Number(s.spent_usd) || 0;
                out.tokens += Number(s.spent_tokens) || 0;
                continue;
            }
            // AI cannot say (its row goes with the token): what the harness reported is the next best thing.
            out.known = false;
            if (t.attempt_id) out.unread.push(t.attempt_id);
            const a = t.attempt_id ? await attemptStore.get(t.attempt_id) : null;
            out.usd += Number(a && a.cost_usd) || 0;
            out.tokens += Number(a && a.tokens) || 0;
        }
        return out;
    }

    /**
     * The budget of the task and what is left of it: the task's budget (the first attempt's) minus what the earlier
     * attempts spent, as OpenVibe.AI counted it. A task with no budget at all has nothing to run out of.
     */
    async function remainingBudget(taskId) {
        const attempts = await attemptStore.list(taskId);
        const first = attempts[0] || null;
        const cap = {
            usd: first && first.budget_usd != null ? Number(first.budget_usd) : null,
            tokens: first && first.budget_tokens != null ? Number(first.budget_tokens) : null,
        };
        if (cap.usd == null && cap.tokens == null) {
            const fallback = budgetFor(null);   // a task written before the budgets: the person's default
            cap.usd = fallback.usd;
            cap.tokens = fallback.tokens;
        }
        if (cap.usd == null && cap.tokens == null) {
            return { cap, spent: { usd: 0, tokens: 0 }, left: { usd: null, tokens: null }, capped: false, exhausted: false };
        }
        const spent = await taskSpend(taskId);
        const left = {
            usd: cap.usd == null ? null : Math.max(0, Math.round((cap.usd - spent.usd) * 10000) / 10000),
            tokens: cap.tokens == null ? null : Math.max(0, cap.tokens - spent.tokens),
        };
        const exhausted = (cap.usd != null && left.usd <= 0) || (cap.tokens != null && left.tokens <= 0);
        return { cap, spent, left, capped: true, exhausted };
    }

    /** What a task that ran out of budget says, in plain words. */
    function budgetLeftNote(left) {
        const parts = [];
        if (left.cap.usd != null) parts.push(`$${(left.spent.usd || 0).toFixed(4)} of $${left.cap.usd.toFixed(2)}`);
        if (left.cap.tokens != null) parts.push(`${left.spent.tokens || 0} of ${left.cap.tokens} tokens`);
        return parts.length ? `stopped at its budget: ${parts.join(', ')} spent` : 'stopped at its budget';
    }

    /** Whether the run was refused for its budget (OpenVibe.AI said 402 ai.run_budget_reached). */
    function budgetRefused(result, error) {
        return /ai\.run_budget_reached/.test(budgetText(result, error));
    }

    /** Which budget ran out, as the refusal says it: the tokens or the dollars. */
    function budgetKind(result, error) {
        const text = budgetText(result, error);
        return /tokens? budget|tokens? of/i.test(text) ? 'tokens' : 'usd';
    }

    /** Everything the run said: the error and the session lines, as one text. */
    function budgetText(result, error) {
        const doc = asObject(result) || {};
        const lines = Array.isArray(doc.log) ? doc.log : [];
        return [String(error || ''), ...lines.map((l) => (l && l.text ? String(l.text) : ''))].join('\n');
    }

    /** The provider a harness runs on: the catalog's own word for it (anthropic, openai, deepseek, …). */
    function providerFor(agent) {
        return harnessInfo(agent).provider;
    }

    /** What the catalog says about a harness: its provider, and whether it is a CLI (which can sign in itself). */
    function harnessInfo(agent) {
        if (!harnessInfoCache) {
            harnessInfoCache = {};
            for (const offer of require('./harnesses').createHarnesses().list()) {
                harnessInfoCache[offer.id] = { provider: offer.provider || null, kind: (offer.address && offer.address.kind) || null };
            }
        }
        return harnessInfoCache[agent] || { provider: null, kind: null };
    }

    /** Whether the person keeps their own key for this provider. */
    async function hasOwnKey(subject, provider) {
        const conns = await personConnections(subject);
        if (!conns) return false;
        return conns.providers.includes(provider);
    }


    const acceptedStop = (row) => row.stop_job_id != null && row.stop_job_id === row.job_id;
    const pendingStop = (row, now = store.now()) => row.conductor_stop_requests > 0 && Number(row.stop_reply_deadline_ms) > now;
    const stopHoldsWork = (row) => acceptedStop(row) || pendingStop(row);

    // This is a fence for future automatic work, not proof that Run cancelled this job.
    function acceptStop(row) {
        return db.one(
            'UPDATE run_tasks SET stop_job_id = job_id, conductor_stop_requests = 0, stop_reply_deadline_ms = NULL WHERE id = $1 RETURNING *',
            [row.id],
        );
    }

    /**
     * The proof that a task's work is public: the task's own share row says so. A task that is private, shared
     * with a link or with named people, whose share was revoked, or that the sharing system does not know at all is
     * not public, and the plan's rule is that such work is never shown, not even as a count
     * (plan-ai-activity-1217: "Never private work").
     */
    async function publiclyVisible(taskId) {
        if (!sharing || !taskId) return false;
        try {
            return await sharing.audienceOf(String(taskId)) === 'public';
        } catch (e) {
            log.warn(`[Codes] task ${taskId}: the sharing check failed: ${String((e && e.message) || e).slice(0, 160)}`);
            return false;
        }
    }

    /**
     * AI at work (plan-ai-activity-1217): work that ran and ended is one anonymous count of what the network's AI did.
     * Nobody is named (no consent switch exists here yet) and nothing about the task leaves Codes: the kind, the
     * minutes it took and the minute it ended. Only work that is public is counted: the task's own share row has to
     * say so, so a task that is private, unlisted, revoked or unknown never reaches the network's counters.
     *
     * The work of one task is counted once: a duplicate delivery, a continue that starts a new attempt and the
     * recovery fallback all find the task's marker and leave it alone. (A conductor is never counted: it has no share
     * row, so it is never public.)
     *
     * The minute is the finish time Run reported. When Run reported none, the ending is placed in the minute Codes
     * learned of it and no minutes are counted: a duration up to that moment would count the delivery's delay as
     * work. Runs in the caller's transaction, with the task row locked.
     */
    async function countActivity(updated, { finishedAt = null } = {}) {
        if (!updated.started_at || updated.activity_counted_at) return;
        if (!(await publiclyVisible(updated.id))) return;
        const counts = { actions: 1 };
        if (finishedAt) counts.minutes = minutesBetween(updated.started_at, finishedAt);
        await taskOutbox.emitActivity(updated, { kind: 'coding_task', site: 'codes', counts, at: finishedAt || store.iso() });
        // The marker is written in the same transaction as the count.
        await db.exec('UPDATE run_tasks SET activity_counted_at = $2::timestamptz WHERE id = $1', [updated.id, store.iso()]);
    }

    /** Whether a task belongs to a benchmark matrix with a spending cap (plan 280): its spend is written under the person's benchmark lock. */
    function spendCapped(task) {
        const ref = asObject(task && task.actor_ref);
        return !!(ref && ref.bench && typeof ref.bench === 'object' && ref.bench.max_usd != null);
    }

    /**
     * One state change: update the row, write its codes.task.* outbox row in the same transaction, and on a terminal
     * state reconcile the session with the result and mark it complete. A late or out-of-order state never moves a
     * task backwards, and a terminal state is final.
     */
    async function recordState(row, next) {
        const state = STATES.has(next && next.state) ? next.state : null;
        if (!state || !row || !row.id) return row;
        let budgetAttempt = null;   // the attempt OpenVibe.AI refused for its budget (its spend is read after the write)
        const saved = await store.tx(async () => {
            let current = await db.maybe('SELECT * FROM run_tasks WHERE id = $1 FOR UPDATE', [row.id]);
            if (!current) return row;
            // A task of a benchmark matrix with a spending cap (plan 280): what it spent (its result, its attempt's end)
            // is written under the person's benchmark lock, taken after the task's own row lock as Continue takes them.
            // A cell's start reads the matrix's spend and writes its task under that lock (bench-queue capAtStart), so
            // it either sees this spend or has written its task before this spend lands: never a decision on a stale sum.
            const capped = spendCapped(current);
            if (capped) await benchSlots.lock(db, current.subject);
            // Free minutes on shared nodes (plan new 269): the job's hold learns when Run started it, and is settled
            // with what it ran when it ends. A conductor's turn is its own job, so the idle time between turns is not.
            // This follows the job, not the task: a job whose end arrives after the task ended otherwise (the owner's
            // stop lost the race with it) is settled too, before the task's own state decides anything below.
            if (freeMinutes && freeMinutes.enforced) {
                const jobId = next.jobId || (next.job && next.job.id) || next.expectedJobId || current.job_id;
                const startedAt = next.startedAt || (next.job && next.job.timings && next.job.timings.started_at) || null;
                if (TERMINAL.has(state)) {
                    await freeMinutes.settle({
                        jobId, state, startedAt, finishedAt: next.finishedAt || (next.job && next.job.timings && next.job.timings.finished_at) || null,
                        machine: machineOf(next.job) || next.machine || null, timed: !!next.timed,
                    });
                } else if (startedAt) {
                    await freeMinutes.started(jobId, startedAt);
                }
            }
            if (next.expectedJobId && current.job_id !== next.expectedJobId) return current;
            // A stopped task (a PR wake's included) takes no later state: its stop is final.
            if (current.outcome === 'stopped') return current;
            // The accepted receipt and terminal evidence can take this lock in either order. A standalone
            // natural ending still belongs to Run: fence its successor, but settle only confirmed cancellation.
            if (next.stop && TERMINAL.has(current.state)) {
                if (current.state === 'cancelled' || current.kind === 'conductor') return await finishStop(current);
                return await acceptStop(current);
            }
            if (next.stop && !TERMINAL.has(state)) current = await acceptStop(current);
            if (RANK[state] < RANK[current.state] || TERMINAL.has(current.state)) return current;
            const changed = current.state !== state;
            const startedAt = next.startedAt || (next.job && next.job.timings && next.job.timings.started_at) || null;
            // Codes dates an ending it learns of without Run's time only once: a repeat of the same ending (the stream
            // and the signed event, a redelivery, Run's cancelled receipt after a Stop) keeps the time already written.
            const finishedAt = next.finishedAt || (next.job && next.job.timings && next.job.timings.finished_at) || (TERMINAL.has(state) && changed ? store.iso() : null);
            const result = next.result === undefined ? null : next.result;
            const error = next.error === undefined ? null : next.error;
            // A conductor's row carries the turn before's result into the next turn. A turn whose job ends without a
            // result of its own must not keep it: onTurnEnd reads the row as this turn's (its agent, session, summary).
            const dropResult = current.kind === 'conductor' && changed && TERMINAL.has(state) && result == null;
            const updated = await db.one(
                `UPDATE run_tasks SET state = $2,
                    result = CASE WHEN $10 THEN NULL ELSE COALESCE($3::jsonb, result) END,
                    error = COALESCE($4, error),
                    started_at = COALESCE($5::timestamptz, started_at),
                    finished_at = COALESCE($6::timestamptz, finished_at),
                    updated_at = $7,
                    model_plan = COALESCE($8::jsonb, model_plan),
                    role_runs = COALESCE($9::jsonb, role_runs),
                    actor_cancel_job_id = CASE WHEN $11::boolean THEN NULL ELSE actor_cancel_job_id END
                 WHERE id = $1 RETURNING *`,
                [current.id, state, result == null ? null : JSON.stringify(result), error, startedAt, finishedAt, store.now(), result?.model_plan ? JSON.stringify(result.model_plan) : null, result?.role_runs ? JSON.stringify(result.role_runs) : null, dropResult, TERMINAL.has(state)],
            );
            if (state === 'cancelled' && current.actor_cancel_job_id && current.actor_cancel_job_id === current.job_id && approvals) {
                await approvals.stop(current.id, db);
            }
            if (changed) {
                await taskOutbox.emitTask(updated, current.state);
                if (COUNTED.has(state)) {
                    await countActivity(updated, {
                        // Only a finish time Run reported dates the work; the time Codes wrote the ending down does not.
                        finishedAt: next.finishedAt || (next.job && next.job.timings && next.job.timings.finished_at) || null,
                    });
                }
            }
            // Every Run job is one attempt: the attempt of this job follows the job.
            const attempt = await attemptStore.byJob(current.job_id);
            if (TERMINAL.has(updated.state) && !updated.session_complete_at) {
                await sessionLines.backfillAndComplete(updated, updated.result, attempt ? Number(attempt.n) : null);
            }
            if (attempt) {
                if (TERMINAL.has(state)) {
                    const used = usageOf(updated.result);
                    // A conductor's attempt outlives every turn: the same session is resumed by the next message, so
                    // its end is not the attempt's end — it waits for the person.
                    if (current.kind === 'conductor') {
                        // A stopped conductor's attempt has ended for good: Run's late receipt never sets it waiting.
                        const waiting = await attemptStore.bind(attempt.id, {
                            state: ENDED.has(attempt.state) ? null : 'waiting', session: used.session, model: used.model, machine: machineOf(next.job),
                            started_at: updated.started_at || null,
                        });
                        // The turn's job still finished on the machine: it is the machine's last job for the agent
                        // that ran the turn, which failover may have made another than the attempt's lead agent. Read
                        // from this job's own result: the row's may still be the turn before's when this one sent none.
                        // Only the first word of an ending is the job's end: a repeat of it (a second observer, Run's
                        // receipt after a Stop that already recorded it) is no new job and writes nothing.
                        if (changed) {
                            await attemptStore.noteLastJob({
                                ...waiting, agent: await turnAgentOf(current, current.job_id, result), job_id: current.job_id,
                                state: ATTEMPT_STATE[state] || 'failed', finished_at: updated.finished_at || store.iso(),
                            }, { turn: true });
                        }
                    } else {
                        let why = reasonOf(state, updated.error);
                        const interrupted = workerRestarted(state, updated.error, updated.started_at, next.result);
                        if (interrupted) why = 'crash';
                        // The row's result is still the attempt before's when the lost job sent none: never read as this one's.
                        const usage = interrupted ? usageOf(null) : used;
                        const localHit = budgetHit(attempt, usage, why);
                        // OpenVibe.AI refused the run for its budget (402 ai.run_budget_reached): the attempt ends at its
                        // budget, not as a crash. Which budget ran out is in the refusal itself.
                        const refused = !localHit && budgetRefused(updated.result, updated.error);
                        const hit = localHit || (refused ? budgetKind(updated.result, updated.error) : null);
                        if (refused) why = 'budget';
                        if (refused) budgetAttempt = { id: attempt.id, subject: current.subject, capped };
                        await attemptStore.end(attempt.id, {
                            state: hit ? 'budget-stopped' : interrupted ? 'interrupted' : (ATTEMPT_STATE[state] || 'failed'),
                            reason: hit ? 'budget' : why,
                            cost_usd: usage.cost_usd, tokens: usage.tokens, steps: usage.steps, turns: usage.turns, session: usage.session,
                            model: usage.model, machine: machineOf(next.job),
                            budget_hit: hit,
                            // What this attempt changed by itself (Codes next (4)): the harness's turn diff, or the
                            // file lists of this result and the one before it.
                            turn_files: require('./turn-files').of(updated.result, current.result),
                            finished_at: updated.finished_at || store.iso(),
                        });
                    }
                } else {
                    await attemptStore.bind(attempt.id, {
                        state: current.kind === 'conductor' ? 'running' : (ATTEMPT_STATE[state] || 'queued'),
                        started_at: updated.started_at || null, machine: machineOf(next.job),
                    });
                }
            }
            if (TERMINAL.has(updated.state) && prBindings) {
                try { await prBindings.maybeBind(updated); } catch (e) { log.warn(`[Codes] pr-bind ${updated.id}: ${String((e && e.message) || e).slice(0, 200)}`); }
            }
            const stopping = next.stop || acceptedStop(current);
            if (stopping && TERMINAL.has(state) && (state === 'cancelled' || current.kind === 'conductor')) {
                return await finishStop(updated);
            }
            return updated;
        });
        // What the refused run really spent: OpenVibe.AI counted it (the harness may have stopped mid-turn).
        if (budgetAttempt) {
            const spend = await tokenSpend(budgetAttempt.id);
            // Spend of a capped matrix's task, so under the person's benchmark lock as above.
            if (spend) {
                await store.tx(async () => {
                    if (budgetAttempt.capped) await benchSlots.lock(db, budgetAttempt.subject);
                    await attemptStore.spend(budgetAttempt.id, { cost_usd: spend.spent_usd, tokens: spend.spent_tokens });
                });
            }
        }
        if (TERMINAL.has(saved.state) && benchAttemptEnded && saved.actor_ref) {
            const meta = asObject(saved.actor_ref);
            if (meta && meta.bench) await benchAttemptEnded(saved).catch((e) => log.warn(`[Codes] benchmark publish failed for task ${saved.id}: ${String(e && e.message).slice(0, 200)}`));
        }
        // A race side is a finished comparison half: the race keeps it and, when both are in, runs the checks.
        if (TERMINAL.has(saved.state) && raceSideEnded && saved.actor_ref) {
            const meta = asObject(saved.actor_ref);
            if (meta && meta.race) await raceSideEnded(saved).catch((e) => log.warn(`[Codes] race side ${saved.id} was not recorded: ${String(e && e.message).slice(0, 200)}`));
        }
        return saved;
    }

    /**
     * The limit an attempt reached, if any (engine/budget.js): steps, minutes or dollars. A provider's own limit
     * (usage limit, signed out) is not the owner's budget and never buys a wrap-up turn.
     */
    function budgetHit(attempt, usage, reason) {
        if (!['error', 'hung', 'context'].includes(reason)) return null;
        const limits = budget.limitsFor(config, attempt.agent, null);
        if (!limits.steps && !limits.minutes && !limits.usd) return null;
        const started = attempt.started_at ? Date.parse(String(attempt.started_at)) : 0;
        const finished = attempt.finished_at ? Date.parse(String(attempt.finished_at)) : 0;
        const minutes = finished > started ? (finished - started) / 60000 : null;
        return budget.evaluate({ steps: usage.steps || 0, minutes, usd: usage.cost_usd }, limits).hit;
    }

    /**
     * The files a message names (ids from the upload API), checked and still unclaimed. They become the turn's files:
     * job input names their routes, and the prompt names the path each one will have in the workspace.
     */
    async function claimFiles(subject, ids) {
        return filesStore && Array.isArray(ids) && ids.length ? await filesStore.pending(subject, ids) : [];
    }

    /** The job's side of a turn's files: an absolute route to fetch, and the message folder to write them under. */
    function fileArgs(rows, messageId) {
        const base = String(config.baseUrl || '').replace(/\/+$/, '');
        return rows.map((r) => ({
            name: r.name, mime: r.mime, size: Number(r.size), dir: messageId,
            url: `${base}/api/v1/attachments/${encodeURIComponent(r.id)}`,
        }));
    }

    function withFiles(prompt, rows, messageId) {
        if (!rows.length) return prompt;
        const section = require('./attachments').promptSection(rows, messageId);
        const base = String(prompt || '');
        return `${base.slice(0, Math.max(0, 16000 - section.length))}${section}`;
    }

    /** Whether start() gives these args the person's model plan (model plans on, none named, not a race or a benchmark). */
    function planned(args) {
        return !!(modelPlans?.enabled() && args && !args.plan && !args.race && args.kind !== 'bench');
    }

    /**
     * The agent start() runs these args on, before it starts: a model plan (named, or the person's own when model plans
     * are on) runs openvibe-ai whatever agent was named; otherwise the named agent, or null for the router to pick. A
     * check made before the start (machine-choice.js check) asks about this agent, not the one the form named.
     */
    function agentOf(args = {}) {
        return args.plan || planned(args) ? 'openvibe-ai' : args.agent || null;
    }

    async function start({ subject, project, args, via = null, key = null, actorRef = null, attachmentIds = [], messageId = null, pin = null, mode = null, prWake = null }) {
        if (pin && !/^dev_[0-9A-HJKMNP-TV-Z]{26}$/.test(pin)) throw new Error('the Link machine id is invalid');
        // Where the request started (the Dock's Code tab, codes.task-summary@1 mode): openvibe or repo. Rows from
        // before it, and tasks other callers start without naming one, read back by their repository.
        const startMode = mode === 'openvibe' || mode === 'repo' ? mode : null;
        const id = prWake ? prWake.id : store.newId('tsk');
        const existing = prWake ? await db.maybe('SELECT * FROM run_tasks WHERE id = $1 AND subject = $2 AND project_id = $3', [id, subject, project]) : null;
        if (existing?.job_id) return existing;
        // OpenVibe's shared nodes (plan new 269, off by default): no machine named and none of their own, so the task is
        // pinned to a shared node; its retries and next turns follow the pin there. A benchmark run never goes there.
        // A PR wake sent again (its reply was lost) is the same Run job: it keeps the node its row was written with.
        if (existing) pin = existing.pin || null;
        else if (!pin && !(args && args.kind === 'bench')) pin = await sharedPin(subject);
        const at = store.now();
        const claims = await claimFiles(subject, attachmentIds);
        const turnId = claims.length ? (messageId || store.newId('msg')) : null;
        // A task with no agent named is `auto` (Codes C9c): the router reads the fleet — who is signed in, whose window
        // still has room — and the task is started on the agent it picks. Never a fixed agent, and never an Anthropic one.
        if (planned(args)) {
            const selected = await modelPlans.select(subject, project);
            args = { ...args, plan: selected.plan, plan_source: selected.source, preset: selected.preset, model_fallbacks: selected.fallbacks };
        }
        let agent = agentOf(args);
        // The person named the agent (not a model plan, not the router): it is theirs, never swapped without them.
        const agentChosen = !args.plan && !!args.agent;
        let model = args.plan ? (args.plan.roles.find((role) => role.role === 'builder')?.model || 'auto') : args.model || null;
        if (model === 'auto') model = 'openvibe/auto';
        let why = agent ? `the first try, with ${attemptStore.nameOf(agent)}` : 'the first try, with the agent that fits the task';
        // Nothing may take it: the task says why, and needs a person. It never starts on an agent without room.
        let refusal = null;
        if (!agent) {
            const f = await fleetFor(subject);
            const picked = attemptStore.nextAgent(args.prompt, { ...attemptStore.routing(f), fleet: f }, null);
            if (picked) { agent = picked.agent; model = picked.model || null; why = picked.why || why; }
            else refusal = attemptStore.whyNoAgent(f);
        }
        const runArgs = { ...args, agent, model };
        // The person's words, before start() writes anything after them: the caller's brief_text (the part of a
        // multi-repository request without its span note), or the prompt as it came in.
        const spoken = typeof args.brief_text === 'string' && args.brief_text ? args.brief_text : String(args.prompt || '');
        if (runArgs.goal) runArgs.prompt = `${runArgs.prompt}${goalLine(runArgs.goal)}`;
        // A conductor's child writes its full output where the parent named it and ends with the shaped return
        // (server/domain/child-report.js). After routing, like the goal: the router reads the parent's own words.
        if (actorRef && actorRef.conductor && typeof actorRef.conductor === 'object') {
            const reportPath = typeof actorRef.conductor.report_path === 'string' && actorRef.conductor.report_path ? actorRef.conductor.report_path : childReport.DEFAULT_PATH;
            runArgs.prompt = `${runArgs.prompt}${reportLine({ report_path: reportPath })}`;
        }
        // Know K5: the lessons and facts earlier runs learned, in the prompt this run's harness gets. A store that
        // cannot be read is skipped, never an error: a run must not fail because the memory is unavailable. The
        // project the run belongs to also scopes the team rows it may read.
        if (knowledge && runArgs.repo && runArgs.repo !== 'bench://') {
            try {
                const recalled = await knowledge.recall({ subject, projectId: project, repo: runArgs.repo, prompt: runArgs.prompt });
                // Previously first: what the last session on this repository was asked, and how it ended.
                const text = [recalled.previousText, knowledge.block(recalled.rows)].filter((t) => t && t.trim()).join('\n\n');
                if (text) runArgs.knowledge = text;
            } catch (e) {
                log.warn(`[Codes] task ${id}: knowledge could not be recalled: ${String((e && e.message) || e).slice(0, 200)}`);
            }
        }
        // The job gets the files and the lines naming them, after the knowledge recall so it is in the same prompt;
        // the task row keeps the person's own words, so the page's "The brief" does not repeat the paths.
        const jobArgs = {
            ...(claims.length
                ? { ...runArgs, attachments: [...(Array.isArray(runArgs.attachments) ? runArgs.attachments : []), ...fileArgs(claims, turnId)], prompt: withFiles(runArgs.prompt, claims, turnId) }
                : runArgs),
            // The harness's per-turn checkpoint refs name the task they belong to: refs/codes/checkpoints/<task>/<run>/<n>
            task_id: id,
        };
        // A prompt Codes added to (a goal, a report paragraph, the files' paths) carries the person's words beside it,
        // so the skills brief is never selected by Codes' own text. An untouched prompt keeps its old shape.
        if (jobArgs.prompt !== spoken) jobArgs.brief_text = spoken.slice(0, MAX_BRIEF_TEXT);
        else delete jobArgs.brief_text;
        const actorRefValue = actorRef && typeof actorRef === 'object' && !Array.isArray(actorRef) ? JSON.stringify(actorRef) : null;
        // Placement A1: the task's kind, its harness, and why the placer put it there. The person's rules, Bench priors
        // and learned counts are read once here; the placement itself is pure. A task whose task kind is review is
        // placed as a review, otherwise as an edit.
        const taskKind = actorRef && actorRef.bench && actorRef.bench.kind === 'review' ? 'review' : 'edit';
        let placed = null;
        if (agent && placementContext && harnesses) {
            try {
                const context = await placementContext.forTask({ subject, task: taskKind, ownMachine: async () => ownMachineOf(await fleetFor(subject)), onlyAgent: agent });
                placed = require('./harness-placement').route({ task: taskKind, harnesses, now: store.now(), context });
            } catch (e) {
                log.warn(`[Codes] task ${id}: placement could not be explained: ${String((e && e.message) || e).slice(0, 200)}`);
            }
        }
        const placementLine = placed ? placed.line : null;
        const placementKey = placed ? placed.option_key : null;
        const placementKind = placed ? `harness.${taskKind}` : null;
        // Free minutes on shared nodes (plan new 269): the node is chosen and its hold taken before the task is written
        // or anything is sent; a person with none left today gets a 429 and nothing of the task exists. A PR wake is the
        // exception below: it is written and refused, so its claim is settled.
        let free;
        try {
            free = refusal ? { node: pin || null, hold: null, limits: null } : await freePlacement({ subject, agent, pin, taskId: id, key: id, args: runArgs });
        } catch (e) {
            // A PR wake is refused like a wake with no agent: its row says why and the binding's claim is released. A throw
            // here would read as "maybe sent" and keep the claim unknown, retried and blocking the person's own comment.
            if (!(prWake && e && e.code === 'codes.free_minutes_used')) throw e;
            free = { node: pin || null, hold: null, limits: null, refused: e };
        }
        let inserted = existing;
        let capped = false;
        if (!inserted) await store.tx(async () => {
            // A benchmark cell whose matrix spent its cap (plan 280) while the cell was handed off: under the person's
            // lock, as its task would be written and before anything goes to Run, the cell is capped and nothing is written.
            if (actorRef && await benchSlots.capAtStart(db, subject, key, (asObject(actorRef) || {}).bench, store.now())) {
                capped = true;
                return null;
            }
            inserted = await db.one(`INSERT INTO run_tasks (id, subject, project_id, repo, ref, prompt, agent, push, pull_request, state, via, idempotency_key, actor_ref, placement_line, placement_option_key, placement_step_kind, pin, goal, mode, model_plan, plan_source, preset, created_at, updated_at, agent_chosen, permission)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'queued', $10, $11, $12::jsonb, $13, $14, $15, $16, $17::jsonb, $18, $19::jsonb, $20, $21, $22, $22, $23, $24) RETURNING *`,
            [id, subject, project, runArgs.repo || 'bench://', runArgs.ref, runArgs.prompt, agent, !!runArgs.push, !!(runArgs.push && runArgs.push.pull_request), via, key, actorRefValue, placementLine, placementKey, placementKind, pin, runArgs.goal ? JSON.stringify(runArgs.goal) : null, startMode, runArgs.plan ? JSON.stringify(runArgs.plan) : null, runArgs.plan_source || null, runArgs.preset || null, at, agentChosen, PERMISSIONS.has(runArgs.permission) ? runArgs.permission : null]);
            if (claims.length) await filesStore.link(subject, claims, { taskId: id, attemptN: 1, messageId: turnId });
            await taskOutbox.emitTask(inserted, null);
            return inserted;
        }).catch(async (e) => { await freeRelease(free); throw e; });
        if (capped) {
            await freeRelease(free);
            throw Object.assign(new Error('this benchmark run has spent its cap: nothing more of it starts'), { code: 'codes.bench_spend_cap' });
        }
        // Sharing (design 2026-11-06): the task is its owner's. The person's default audience for new tasks, then the
        // Share sheet changes just this one. A sharing system that is unavailable leaves the task unreadable to
        // others: every read asks canView, and a missing row answers no.
        if (!existing && sharing) {
            try {
                const audience = await sharing.defaultOf(subject).catch(() => 'private');
                await sharing.register({ subject }, inserted.id, audience);
            } catch (e) {
                log.warn(`[Codes] task ${id}: not registered with the sharing system: ${String((e && e.message) || e).slice(0, 200)}`);
            }
        }
        // The task's first attempt: every Run job is one attempt, and this one is the task as it was asked.
        // The budget of the attempt: the task's limits (a benchmark's per-task limits) or the person's default.
        const budget = budgetFor(runArgs.limits);
        const priorAttempt = existing && await db.maybe('SELECT * FROM codes_attempts WHERE task_id = $1 AND n = 1', [id]);
        const first = priorAttempt ? { attempt: priorAttempt } : await attemptStore.create({
            task: inserted, agent: agent || null, model: model || null, effort: runArgs.effort || null, why,
            kind: 'first', state: 'queued', budget,
        });
        let job;
        let sent = false;
        let submitting = false;
        let denied = false;
        const beforeSend = async () => {
            const allowed = await prWake.admit();
            denied = !allowed;
            sent = allowed;
            return allowed;
        };
        try {
            if (refusal) throw Object.assign(new Error(refusal), { code: 'codes.no_agent' });
            if (free.refused) throw free.refused;
            // The job's harness runs with a short-lived run token that names the person (Codes C3): the environment
            // travels with the job's input and the machine's worker hands it to the harness.
            const funding = await attemptEnv({ subject, taskId: id, attemptId: first.attempt.id, agent: agent || null, budget, pin });
            await attemptStore.bind(first.attempt.id, { run_mode: funding.mode });
            const input = await withEnv(subject, jobArgs, funding.env);
            // The real Run client waits for its auth token first. Gate at the last step before HTTP,
            // not before an async credential lookup during which the owner could have stopped the wake.
            if (prWake && !run.admitsBeforeSubmit && !await beforeSend()) {
                await freeRelease(free);
                const current = await db.maybe('SELECT * FROM run_tasks WHERE id = $1', [id]);
                return current?.job_id ? current : { ...current, wakeOutcome: 'stopped' };
            }
            submitting = true;
            job = await run.submit({ subject, project, args: input, key: id, ...(free.node ? { node: free.node } : {}), ...(free.limits ? { limits: free.limits } : {}),
                ...(prWake && run.admitsBeforeSubmit ? { beforeSend } : {}) });
            if (prWake && (!/^job_[0-9A-HJKMNP-TV-Z]{26}$/.test(job?.id || '') || !STATES.has(job.state)
                || (job.idempotency_key != null && job.idempotency_key !== id))) throw new Error('Run did not confirm this wake');
        } catch (e) {
            if (prWake) {
                job = null; // an unvalidated response is not a receipt
                const current = await db.maybe('SELECT * FROM run_tasks WHERE id = $1', [id]);
                if (current?.job_id) return current; // a scoped Run event can win even if the reply was lost
                if (denied) { await freeRelease(free); return { ...current, wakeOutcome: 'stopped' }; }
                // Short-lived preparation can change between retries. A conflict may name the original
                // job; match its existing delegated receipt before settling, without retaining credentials.
                if (sent && prWake.uncertain && e instanceof RunError && e.status === 409 && e.code === 'run.idempotency.conflict') {
                    const prefix = 'idempotency_key ' + id + ' was first used by ';
                    const match = e.message.startsWith(prefix) && /^(job_[0-9A-HJKMNP-TV-Z]{26}) with a different body$/.exec(e.message.slice(prefix.length));
                    if (match) {
                        const original = await run.read(match[1], { subject, project }).catch(() => null);
                        if (original?.id === match[1] && original.idempotency_key === id && original.requester?.id === subject &&
                            original.project_id === project && STATES.has(original.state)) job = original;
                    }
                }
                if (!job) {
                    const refused = !sent || (e instanceof RunError && (e.code === 'run.unconfigured'
                        || (e.status >= 400 && e.status < 500 && e.status !== 408
                            && (e.status !== 409 || e.code === 'run.job.node_offline'))));
                    // After a lost answer the key may already name a job, so only Run's own no to this very request
                    // settles it: a 4xx it sent back, never one Codes made up, a timeout, an expired token (401), a
                    // rate limit (425/429) or any 409 but node_offline (a conflict may name the first job). A job
                    // Run did accept before saying no is cancelled when its event arrives (pr-bindings recoverRunJob).
                    const definite = sent && e instanceof RunError && e.status >= 400 && e.status < 500
                        && ![401, 408, 425, 429].includes(e.status) && (e.status !== 409 || e.code === 'run.job.node_offline');
                    // Unknown: Run may hold the job, so its hold stays until the job's end settles it.
                    if (!refused || (prWake.uncertain && !definite)) return { ...current, wakeOutcome: 'unknown' };
                    // A definite no to the retry of a lost first send settles the wake, but does not prove that first
                    // send made no job: its free-minutes hold stays, and that job's events settle it with what it ran
                    // (pr-bindings recoverRunJob attaches it by key). A plain refusal gives the hold back.
                    if (!prWake.uncertain) await freeRelease(free);
                    return { ...current, wakeOutcome: 'refused', wakeError: e instanceof RunError ? `${e.code}: ${e.message}` : e.message };
                }
            } else {
                const why = e instanceof RunError ? `${e.code}: ${e.message}` : e.message;
                await freeAfterFailedSubmit(free, e, submitting);
                await attemptStore.end(first.attempt.id, { state: 'failed', reason: refusal ? 'refused' : 'error', finished_at: store.iso() });
                const failed = await store.tx(async () => {
                    const row = await db.one(`UPDATE run_tasks SET state = 'failed', error = $2, outcome = 'unfinished', outcome_note = $3, end_state = CASE WHEN goal IS NOT NULL THEN 'failed' ELSE end_state END, finished_at = $4::timestamptz, updated_at = $5
                        WHERE id = $1 RETURNING *`, [id, why, `the task could not start: ${why}`, store.iso(), store.now()]);
                    await taskOutbox.emitTask(row, 'queued');
                    if (benchAttemptEnded && actorRef && asObject(actorRef).bench) {
                        await benchAttemptEnded(row).catch((publishError) => log.warn(`[Codes] benchmark publish failed for task ${row.id}: ${String(publishError && publishError.message).slice(0, 200)}`));
                    }
                    return row;
                });
                if (notices) await notices.needs(failed, `the task could not start: ${why}`);
                await recordPlacementOutcome(failed);
                return failed;
            }
        }
        if (free.hold) await freeMinutes.attach(free.hold.id, job.id);
        if (prWake) {
            const attached = await prWake.accept(job);
            if (!attached) return { ...inserted, wakeOutcome: 'unknown' };
            // The event may already have recorded a newer or terminal state. Use the normal monotonic path.
            return await applyJob(attached, job);
        }
        await attemptStore.bind(first.attempt.id, { job_id: job.id, state: 'queued' });
        return await store.tx(async () => {
            const state = STATES.has(job.state) ? job.state : 'queued';
            const startedAt = job.timings && job.timings.started_at ? job.timings.started_at : null;
            const updated = await db.one(`UPDATE run_tasks SET job_id = $2, state = $3, started_at = COALESCE($4::timestamptz, started_at), updated_at = $5
                WHERE id = $1 RETURNING *`, [id, job.id, state, startedAt, store.now()]);
            await taskOutbox.emitTask(updated, 'queued');
            return updated;
        });
    }

    /** Associate a PR wake receipt without overwriting an event that arrived first. Called in the claim transaction. */
    async function attachWakeJob(taskId, jobId) {
        const row = await db.maybe('SELECT * FROM run_tasks WHERE id = $1 FOR UPDATE', [taskId]);
        if (!row || (row.job_id && row.job_id !== jobId)) return null;
        if (row.job_id) return row;
        const first = await db.maybe('SELECT id FROM codes_attempts WHERE task_id = $1 AND n = 1', [taskId]);
        if (!first) return null;
        await attemptStore.bind(first.id, { job_id: jobId });
        // The wake's free-minutes hold, kept while the reply was unknown, now names its job so the job's end settles it.
        if (freeMinutes) await freeMinutes.attachKey(taskId, jobId);
        return db.one('UPDATE run_tasks SET job_id = $2, updated_at = $3 WHERE id = $1 RETURNING *', [taskId, jobId, store.now()]);
    }

    /** Settle only the proven refusal (or ended pre-send wake) that owns the released lease. */
    async function rejectWake(taskId, outcome, error) {
        const stopped = outcome === 'stopped';
        const state = stopped ? 'cancelled' : 'failed';
        const at = store.iso();
        const row = await db.maybe(`UPDATE run_tasks SET state = $2, error = $3, outcome = $4, outcome_note = $5,
            finished_at = $6::timestamptz, updated_at = $7 WHERE id = $1 AND job_id IS NULL AND state = 'queued' RETURNING *`,
        [taskId, state, error || null, stopped ? 'stopped' : 'unfinished',
            stopped ? 'the pull request binding ended before submission' : `the task could not start: ${error}`, at, store.now()]);
        if (!row) return null;
        const first = await db.maybe('SELECT id FROM codes_attempts WHERE task_id = $1 AND n = 1', [taskId]);
        if (first) await attemptStore.end(first.id, { state, reason: stopped ? 'stopped' : 'refused', finished_at: at });
        await taskOutbox.emitTask(row, 'queued');
        return row;
    }

    /** After the release commits: a refused wake is a task that could not start, told and learned from like any other. */
    async function wakeRejected(row) {
        if (!row || row.state !== 'failed') return row; // a wake that ended before it was sent needs no one
        if (notices) await notices.needs(row, row.outcome_note);
        return recordPlacementOutcome(row);
    }

    /** A Run job document (run.job-read-result@1) as the task row. */
    async function applyJob(row, job, { stop = false } = {}) {
        if (!job || !job.id || job.id !== row.job_id || !STATES.has(job.state)) return row;
        if (TERMINAL.has(job.state) && !matchingTerminalJob(row, job.state, job)) return row;
        const result = TERMINAL.has(job.state) ? (asObject(job.result) || null) : undefined;
        const updated = await recordState(row, {
            state: job.state,
            result,
            error: TERMINAL.has(job.state) ? errorOf(job) : undefined,
            startedAt: job.timings && job.timings.started_at,
            finishedAt: job.timings && job.timings.finished_at,
            expectedJobId: job.id,
            job, stop,
            timed: !!(job.timings && typeof job.timings === 'object'),
        });
        if (updated.job_id !== job.id) return updated;
        // The attempt ended: the engine decides, and the row carries the outcome (or the next attempt).
        return (await afterEnd(updated.id, job.id)) || updated;
    }

    /**
     * Read Run once when a task has been non-terminal for more than 10 minutes without an event (the single fallback
     * for a missing delivery, not page-view polling). force reads now, for a cancel or an explicit check.
     */
    async function refresh(row, { force = false } = {}) {
        if (!row.job_id) return row;
        if (TERMINAL.has(row.state)) {
            // The task has ended. Its decision (the outcome, or the attempt that follows) is made once, when the
            // attempt ended; if that failed, it is made here, as the fallback reads Run after 10 quiet minutes.
            if (!row.outcome && (force || store.now() - Number(row.updated_at) >= STALE_MS)) {
                return (await afterEnd(row.id, row.job_id)) || row;
            }
            return row;
        }
        if (!force && store.now() - Number(row.updated_at) < STALE_MS) return row;
        let job;
        try { job = await run.read(row.job_id, who(row)); } catch (e) { log.warn(`[Codes] task ${row.id}: ${e.message}`); return row; }
        return await applyJob(row, job);
    }

    /** A run.job.* delivery: the event's state/timings and the result read once from Run, in the caller's tx. */
    async function applyEvent(row, { state, job = null, error = null, timings = null } = {}) {
        if (!STATES.has(state)) return row;
        const result = TERMINAL.has(state) ? (job && asObject(job.result)) || null : undefined;
        const why = error || errorOf(job);
        // The event's own timings first; a terminal event reads the job once, and the job knows when it ran too.
        const jobTimings = (job && job.timings && typeof job.timings === 'object') ? job.timings : {};
        return await recordState(row, {
            state,
            result,
            error: TERMINAL.has(state) ? why : undefined,
            startedAt: (timings && timings.started_at) || jobTimings.started_at,
            finishedAt: (timings && timings.finished_at) || jobTimings.finished_at,
            expectedJobId: row.job_id,
            job,
            // For the free-minutes hold of this job: which job, where Run placed it, and whether Run's timings came.
            jobId: job && typeof job.id === 'string' ? job.id : null,
            machine: machineOf(job),
            timed: !!(timings && typeof timings === 'object') || !!(job && job.timings && typeof job.timings === 'object'),
        });
    }

    /**
     * Tell the person once about a task's outcome (Codes C9c): done, or needs them. The notice module claims the task
     * and state before it sends, so a redelivered event or a second caller changes nothing. A stopped task is the
     * person's own act and tells them nothing.
     */
    async function notifyOutcome(row) {
        if (!notices || !row) return;
        if (row.outcome === 'done') {
            const summary = String((asObject(row.result) || {}).summary || '').trim();
            await notices.done(row, summary || row.outcome_note || 'the task finished');
        } else if (row.outcome === 'unfinished') {
            await notices.needs(row, row.outcome_note || row.error || 'the task needs a person to carry on');
        }
    }

    /**
     * What the goal's budgets say the task has spent (AL1): tokens, model turns and active minutes, summed over every
     * attempt so far. Null while there is room left; the sentence a person reads when there is not.
     */
    function goalBudgetHit(attempts, goal, task) {
        const budget = goal && goal.budget && typeof goal.budget === 'object' && !Array.isArray(goal.budget) ? goal.budget : {};
        if (!Object.keys(budget).length) return null;
        const tokens = (attempts || []).reduce((n, a) => n + (Number(a.tokens) || 0), 0);
        if (budget.tokens && tokens >= Number(budget.tokens)) return `the task spent ${tokens} of its ${budget.tokens} tokens`;
        const turns = (attempts || []).reduce((n, a) => n + (Number(a.turns) || 0), 0) || (attempts || []).length;
        if (budget.turns && turns >= Number(budget.turns)) return `the task used ${turns} of its ${budget.turns} turns`;
        let minutes = 0;
        for (const a of attempts || []) {
            // The clock starts when the attempt did: a row with no start time is not an hour of work, and an old
            // wall-clock stamp is not this task's activity.
            const started = a.started_at ? Date.parse(String(a.started_at)) : (a.created_at ? Date.parse(String(a.created_at)) : 0);
            const finished = a.finished_at ? Date.parse(String(a.finished_at)) : 0;
            if (started && finished > started) minutes += (finished - started) / 60000;
        }
        if (!minutes && task && task.started_at) minutes = Math.max(0, (store.now() - Date.parse(String(task.started_at))) / 60000);
        if (budget.active_minutes && minutes >= Number(budget.active_minutes)) return `the task was active ${Math.round(minutes)} of its ${budget.active_minutes} minutes`;
        return null;
    }

    /** The task ends with an honest end state (AL1): ready, waiting, blocked, failed, dropped or stopped by budget. */
    async function finishGoal(row, { outcome, note, end_state }) {
        const saved = await db.one(`UPDATE run_tasks SET outcome = $2, outcome_note = $3, end_state = $4, updated_at = $5
            WHERE id = $1 RETURNING *`, [row.id, outcome, note, end_state, store.now()]);
        await notifyOutcome(saved);
        await recordPlacementOutcome(saved);
        return saved;
    }

    /**
     * The independent verification of one ending (AL1). The harness ran the typed check in the task's workspace; this
     * sends its bounded output to a cheap model through OpenVibe.AI and keeps the reasoned verdict with the task.
     * One verdict per ending: a redelivered ending returns the verdict already written.
     */
    async function verifyGoalEnding(row, ending, goal) {
        const prior = asObject(goal.verdict);
        if (prior && prior.attempt_id === ending.id) return { verdict: prior, goal, row };
        const key = `${row.id}:${ending.id}`;
        if (verifying.has(key)) return { verdict: prior, goal, row, skipped: true };
        verifying.add(key);
        try {
            const result = asObject(row.result) || {};
            const fromJob = asObject(result.goal) || {};
            const checkOutput = String(fromJob.check_output || '').slice(0, 262144);
            const proposal = String(fromJob.proposal || result.summary || '').slice(0, 4000);
            const evidence = String(fromJob.evidence || '').slice(0, 262144);
            let verdict;
            if (!Object.keys(fromJob).length) {
                verdict = { status: 'failed', reason: 'The harness did not run the goal check, so there is no evidence to verify.' };
            } else if (fromJob.error) {
                verdict = { status: 'failed', reason: `The goal check could not run: ${String(fromJob.error).slice(0, 500)}` };
            } else {
                const verifier = verifierClient();
                verdict = verifier
                    ? await verifier.verify({ goal: goal.goal, check: goal.check, proposal, evidence, checkOutput })
                    : { status: 'failed', reason: 'No independent verifier is configured, so the task needs a person.' };
            }
            verdict = { ...verdict, attempt_id: ending.id, at: store.iso() };
            // The no-progress limit: the same check output and reason twice in a row means the worker did not move.
            const signature = `${verdict.status}
${verdict.reason}
${String(verdict.check_output || '').slice(0, 50000)}`;
            const no_progress = verdict.status === 'rejected' && goal.last_rejection === signature ? (Number(goal.no_progress) || 0) + 1 : verdict.status === 'rejected' ? 1 : 0;
            const merged = {
                ...goal, proposal, check_output: checkOutput, verdict,
                ...(verdict.status === 'rejected' ? { last_rejection: signature, no_progress } : {}),
            };
            const saved = await db.one('UPDATE run_tasks SET goal = $2::jsonb, goal_verdict = $3::jsonb, updated_at = $4 WHERE id = $1 RETURNING *',
                [row.id, JSON.stringify(merged), JSON.stringify(verdict), store.now()]);
            const limit = Math.max(1, Number(goal.no_progress_limit) || 3);
            return {
                verdict, goal: merged, row: saved, no_progress,
                blocked: verdict.status === 'rejected' && no_progress >= limit,
                budgetHit: verdict.status === 'rejected' ? goalBudgetHit(await attemptStore.list(row.id), merged, saved) : null,
            };
        } finally { verifying.delete(key); }
    }

    /**
     * An attempt ended: the engine decides what happens next (server/domain/attempts.js) and this carries the
     * decision out — a follow-up attempt, or the task's outcome in plain words.
     *
     * Calling it twice for one ending changes nothing: the follow-up's follow_up_of is unique, so the second call
     * finds the attempt the first one wrote and starts no second job (the portal's 10-30 bug, where two racing ticks
     * carried one job on twice).
     */
    async function afterEnd(taskId, expectedJobId = null) {
        let row = await db.maybe('SELECT * FROM run_tasks WHERE id = $1', [taskId]);
        if (!row) return null;
        if (!TERMINAL.has(row.state) || (expectedJobId && row.job_id !== expectedJobId)) return row;
        const noSuccessor = acceptedStop(row);
        if (row.outcome === 'stopped' || (!noSuccessor && pendingStop(row))) return row;
        if (noSuccessor && row.outcome) return row;
        // A conductor closes its turn queue only after an accepted Stop. An unconfirmed Stop held that work above.
        if (row.kind === 'conductor') return !noSuccessor && conductorTurns ? conductorTurns.onTurnEnd(row.id, row.job_id) : row;
        const actorRef = asObject(row.actor_ref);
        // A race side is exactly one run: its ending is the comparison's receipt, never a follow-up attempt.
        if (actorRef && actorRef.race) return row;
        if (actorRef && actorRef.bench) {
            const done = row.state === 'succeeded';
            // A benchmark attempt that ran out of money says so, with what it spent: it is not a crash.
            const ended = (await attemptStore.list(row.id)).slice(-1)[0] || null;
            const note = ended && ended.reason === 'budget' && ['usd', 'tokens'].includes(ended.budget_hit)
                ? attemptStore.budgetNote(ended)
                : (done ? 'benchmark attempt finished' : (row.error || 'benchmark attempt failed'));
            const saved = await db.one('UPDATE run_tasks SET outcome = $2, outcome_note = $3, updated_at = $4 WHERE id = $1 RETURNING *',
                [row.id, done ? 'done' : 'unfinished', note, store.now()]);
            await notifyOutcome(saved);
            await recordPlacementOutcome(saved);
            return saved;
        }
        const attempts = await attemptStore.list(row.id);
        const ending = attempts[attempts.length - 1];
        if (!ending || !ENDED.has(ending.state)) return row;
        // AL1: a goal task's "done" is a completion proposal. The check already ran in the task's workspace; an
        // independent verifier now accepts or rejects it, and the task cannot be ready without an acceptance.
        const goal = asObject(row.goal);
        const verify = goal && config.goals && config.goals.enabled && ending.state === 'done';
        if (verify && !noSuccessor) {
            const checked = await verifyGoalEnding(row, ending, goal);
            if (checked.skipped) return row;
            row = checked.row;
            if (checked.verdict.status === 'failed') {
                return await finishGoal(row, { outcome: 'unfinished', note: `waiting: ${checked.verdict.reason}`, end_state: 'waiting' });
            }
            if (checked.blocked) {
                return await finishGoal(row, { outcome: 'unfinished', note: `blocked: the verifier rejected the completion ${checked.no_progress} times without progress: ${checked.verdict.reason}`, end_state: 'blocked' });
            }
            if (checked.budgetHit) {
                return await finishGoal(row, { outcome: 'unfinished', note: `stopped by budget: ${checked.budgetHit}`, end_state: 'stopped_by_budget' });
            }
        }
        // Know K5: what this attempt taught (its Learned: lines, a failure, the command that failed, the commands the
        // repository uses) is stored before the next attempt is planned, so the next run can recall it. The capture is
        // idempotent per (subject, kind, text), so a redelivered ending adds no second row.
        if (knowledge) {
            try {
                await knowledge.captureTask(row);
                await knowledge.captureSummary(row, ending);
            } catch (e) {
                log.warn(`[Codes] task ${row.id}: knowledge could not be captured: ${String((e && e.message) || e).slice(0, 200)}`);
            }
        }
        // The proof this attempt's machine collected: the items are kept, and each one is an event on the stream.
        const collected = await recordProof(row, ending);
        let plan = await attemptStore.decide({ task: row, attempts, ending, result: row.result, fleet: await fleetFor(row.subject) });
        if (noSuccessor) {
            const verdict = goal && (asObject(row.goal_verdict) || asObject(goal.verdict));
            if (verify && (verdict?.status !== 'accepted' || verdict.attempt_id !== ending.id)) {
                plan = { outcome: 'unfinished', note: 'the work ended; Stop kept its independent verification from starting' };
            }
            else if (!plan.outcome) plan = { outcome: 'unfinished', note: 'the work ended; Stop kept the next attempt from starting' };
        }
        if (plan.outcome) {
            // The outcome in plain words: what the engine decided, and what the proof says about it. A goal task also
            // carries its honest end state: ready only with an accepted verdict, stopped by budget when the budget ran out.
            let outcome = taskProof.outcomeOf(collected, { state: plan.outcome, note: plan.note });
            const savedGoal = asObject(row.goal);
            const goalVerdict = goal && savedGoal ? asObject(savedGoal.verdict) : null;
            // An accepted goal is done even when another proof item (a review, a screenshot) failed: the goal's own
            // independent verdict is the outcome, and the failed item is said in the proof below it.
            if (goal && plan.outcome === 'done' && goalVerdict && goalVerdict.status === 'accepted') outcome = { state: 'done', note: 'the task finished' };
            const budgetEnd = ending.reason === 'budget' || /budget/i.test(String(outcome.note || ''));
            const endState = goal
                ? (plan.outcome === 'done' && goalVerdict && goalVerdict.status === 'accepted' ? 'ready'
                    : budgetEnd ? 'stopped_by_budget'
                        : plan.outcome === 'stopped' ? 'dropped'
                            : plan.outcome === 'unfinished' ? 'waiting' : 'failed')
                : null;
            const saved = await db.maybe(`UPDATE run_tasks SET outcome = $2, outcome_note = $3, end_state = $4, updated_at = $5
                WHERE id = $1 AND (NOT $6::boolean OR (outcome IS NULL AND job_id IS NOT DISTINCT FROM $7)) RETURNING *`,
            [row.id, outcome.state, outcome.note, endState, store.now(), noSuccessor, row.job_id]);
            if (!saved) return await db.maybe('SELECT * FROM run_tasks WHERE id = $1', [row.id]);
            await notifyOutcome(saved);
            await recordPlacementOutcome(saved);
            // Agent Streams S3: the finished task's report, from its proof. A report that cannot be written never
            // changes the task: the task is done either way.
            try { await writeSessionReport(saved, collected, ending); } catch (e) {
                log.warn('[Codes] the session report of task ' + row.id + ' failed: ' + String((e && e.message) || e).slice(0, 200));
            }
            // A message sent while the attempt ran carries the task on after all: the engine is done, the person is
            // not. This is the manual continue the owner would press next, with the waiting notes taken into it.
            const waiting = noSuccessor ? [] : await pendingMessages(row.id);
            if (waiting.length) {
                const fresh = await db.maybe('SELECT * FROM run_tasks WHERE id = $1', [row.id]);
                const carried = fresh ? await continueTask(fresh, { automaticAfterJob: row.job_id }) : { error: 'no such task' };
                if (!carried.error && carried.job) {
                    log.info(`[Codes] task ${row.id}: ${waiting.length} waiting message(s) started the next attempt`);
                    return carried.row;
                }
                if (carried.error) log.warn(`[Codes] task ${row.id}: waiting messages could not carry it on: ${carried.error}`);
            }
            return saved;
        }
        if (!plan.kind) return row;
        // A message sent while the attempt ran rides the follow-up the engine planned: the person is answered.
        // Marked delivered only once the job is submitted; a follow-up that never starts leaves the queue for the
        // owner's next press, and a message arriving after this read stays queued for the attempt after that.
        const riding = await pendingMessages(row.id);
        if (riding.length) {
            plan.prompt = `${plan.prompt || ''}${notesSection(riding)}`;
            plan.ownerWords = [...(plan.ownerWords || []), ...riding.map((m) => String(m.text || ''))];
        }
        // The goal's budgets are checked before the next turn starts: a spent budget ends the task here, with its reason.
        if (goal) {
            const hit = goalBudgetHit(attempts, asObject(row.goal) || goal, row);
            if (hit) return await finishGoal(row, { outcome: 'unfinished', note: `stopped by budget: ${hit}`, end_state: 'stopped_by_budget' });
        }
        const done = await startFollowUp(row, plan, ending);
        if (riding.length && done.created && done.job) await db.exec(`UPDATE codes_task_messages SET state = 'delivered' WHERE task_id = $1 AND state = 'queued' AND id = ANY($2)`, [row.id, riding.map((m) => m.id)]);
        return done.row || row;
    }

    /**
     * Agent Streams S3: the session report of a finished task, from its proof.
     *
     * The proof is what the task's own machine collected: the tests that ran, the pages that were shot, the diff and
     * the second model's opinion. The report is that proof in plain words: what was asked, what came out, what it
     * cost and how it ended. The raw transcript is never in it, and Report's house redactor runs over every text field
     * before anything is stored.
     */
    async function writeSessionReport(row, proofItems, ending) {
        const payload = require('../session-report').buildSessionReport({ row, proofItems, ending });
        if (!payload) return null;
        return reportClient.send(payload);
    }

    /**
     * The proof this attempt's machine collected: the items are kept, and each one is an event on the task's stream.
     *
     * The machine collects it in the clone it worked in (harness/job.js), so the tests that ran and the pages that were
     * shot are about that machine's work. A task from before this change has no proof, and says nothing about one.
     *
     * @param {object} row the task
     * @param {object} ending the attempt that ended
     * @returns {Promise<object[]>} the items as they are stored
     */
    async function recordProof(row, ending) {
        const result = asObject(row.result) || {};
        const items = Array.isArray(result.proof && result.proof.items) ? result.proof.items : [];
        if (!items.length) return [];
        const attemptN = ending ? Number(ending.n) : null;
        const recorded = await taskProof.record(row.id, attemptN, items);
        if (recorded.lines.length) await sessionLines.append(row.id, recorded.lines, attemptN);
        return recorded.rows;
    }

    /**
     * The next attempt: a Run job for the task with the engine's plan in it. The attempt is written first and the job
     * second, so the fence (follow_up_of) is in place before anything is started.
     *
     * The attempt gets a run token of its own, carrying what is left of the task's budget: the task's budget minus
     * what the earlier attempts spent, as OpenVibe.AI counted it. When nothing is left, the follow-up does not start
     * and the task ends there, at its budget.
     */
    async function startFollowUp(row, plan, ending) {
        const left = await remainingBudget(row.id);
        if (left.exhausted) {
            const stopped = await db.one(`UPDATE run_tasks SET outcome = 'unfinished', outcome_note = $2,
                end_state = CASE WHEN goal IS NOT NULL THEN 'stopped_by_budget' ELSE end_state END,
                updated_at = $3 WHERE id = $1 RETURNING *`,
                [row.id, budgetLeftNote(left), store.now()]);
            await recordPlacementOutcome(stopped);
            return { attempt: null, created: false, row: stopped, error: 'the task has no budget left' };
        }
        // A job its worker lost reported no spend of its own: only OpenVibe.AI's count says what it spent. When that
        // cannot be read, what is left is a guess, so the automatic restart does not start on it. The budget left was
        // worked out from that one read: a second read that answers would not change the guess the budget holds.
        // Two processes can get the same ending (a redelivery while Codes restarts) and read AI apart: the hold and the
        // restart are decided under the task's lock, so a task is either held or carried on, never told one and doing
        // the other.
        // Stop fences both: once the task moved to another job, was stopped, or a Stop holds its work, no follow-up
        // starts and no hold overwrites what Stop decided.
        const fenced = (current) => !current || current.job_id !== row.job_id || !TERMINAL.has(current.state)
            || current.outcome === 'stopped' || stopHoldsWork(current);
        const restart = !!(ending && ending.state === 'interrupted');
        if (restart && left.capped && (left.spent.unread || []).includes(ending.id)) {
            const held = await store.tx(async () => {
                const current = await db.maybe('SELECT * FROM run_tasks WHERE id = $1 FOR UPDATE', [row.id]);
                if (fenced(current)) return { fenced: current || row };
                if (await db.maybe('SELECT id FROM codes_attempts WHERE follow_up_of = $1', [ending.id])) return null;
                return await db.one(`UPDATE run_tasks SET outcome = 'unfinished', outcome_note = $2, updated_at = $3 WHERE id = $1 RETURNING *`,
                    [row.id, 'its worker restarted, and what the lost job spent could not be read, so it was not carried on: continue it to go on', store.now()]);
            });
            // The other process already carried it on, on a spend it could read.
            if (!held) return { attempt: null, created: false, row };
            if (held.fenced) return { attempt: null, created: false, row: held.fenced };
            await notifyOutcome(held);
            await recordPlacementOutcome(held);
            return { attempt: null, created: false, row: held, error: 'the spend of the lost job could not be read' };
        }
        const { attempt, created } = await store.tx(async () => {
            const current = await db.maybe('SELECT * FROM run_tasks WHERE id = $1 FOR UPDATE', [row.id]);
            if (fenced(current)) return { attempt: null, created: false };
            // A restart held meanwhile by the other process does not start behind the hold.
            if (restart && current.outcome) return { attempt: null, created: false };
            return await attemptStore.create({
                task: current, agent: plan.agent || null, model: plan.model || null, session: plan.session || null,
                why: plan.why || null, kind: plan.kind || 'manual', followUpOf: ending.id, state: 'queued', budget: left.left,
            });
        });
        // Someone else already started the follow-up of this ending: no second job.
        if (!created) return { attempt, created: false, row };
        let args;
        try {
            args = followUpArgs(row, plan);
        } catch (e) {
            await attemptStore.end(attempt.id, { state: 'failed', reason: 'error', finished_at: store.iso() });
            const failed = await db.one(`UPDATE run_tasks SET outcome = 'unfinished', outcome_note = $2, updated_at = $3 WHERE id = $1 RETURNING *`,
                [row.id, `the next attempt could not be prepared: ${e.message}`, store.now()]);
            await notifyOutcome(failed);
            await recordPlacementOutcome(failed);
            return { attempt, created: true, row: failed, error: e.message };
        }
        let job;
        let free = null;
        let submitting = false;
        try {
            // Free minutes on shared nodes (plan new 269): the retry's node and hold, before its job is sent.
            free = await freePlacement({ subject: row.subject, agent: plan.agent || null, pin: row.pin || null, taskId: row.id, key: attempt.id, args });
            // The follow-up runs on a run token of its own, with the budget that is left: a follow-up that spends
            // through AI is capped like any other attempt.
            const funding = await attemptEnv({ subject: row.subject, taskId: row.id, attemptId: attempt.id, agent: plan.agent || null, budget: left.left, pin: row.pin || null });
            await attemptStore.bind(attempt.id, { run_mode: funding.mode });
            submitting = true;
            job = await run.submit({ subject: row.subject, project: row.project_id, args: await withEnv(row.subject, args, funding.env), key: attempt.id, ...(free.node ? { node: free.node } : {}), ...(free.limits ? { limits: free.limits } : {}) });
        } catch (e) {
            const why = e instanceof RunError ? `${e.code}: ${e.message}` : e.message;
            await freeAfterFailedSubmit(free, e, submitting);
            await attemptStore.end(attempt.id, { state: 'failed', reason: 'error', finished_at: store.iso() });
            const failed = await db.one(`UPDATE run_tasks SET outcome = 'unfinished', outcome_note = $2, updated_at = $3 WHERE id = $1 RETURNING *`,
                [row.id, `the next attempt could not start: ${why}`, store.now()]);
            await notifyOutcome(failed);
            await recordPlacementOutcome(failed);
            return { attempt, created: true, row: failed, error: why };
        }
        if (free && free.hold) await freeMinutes.attach(free.hold.id, job.id);
        await attemptStore.bind(attempt.id, { job_id: job.id, state: 'queued' });
        const updated = await db.one(
            `UPDATE run_tasks SET job_id = $2, state = 'queued', outcome = NULL, outcome_note = NULL, error = NULL,
                end_state = NULL, stop_job_id = NULL, conductor_stop_requests = 0, stop_reply_deadline_ms = NULL,
                started_at = NULL, finished_at = NULL, updated_at = $3 WHERE id = $1 RETURNING *`,
            [row.id, job.id, store.now()]);
        await taskOutbox.emitTask(updated, row.state);
        return { attempt, created: true, job, row: updated };
    }

    /**
     * A message to the task while it works. A Run job on the person's own machine cannot be interrupted mid-run
     * (Run has no job-input channel), so a message sent while an attempt is live waits in codes_task_messages — the
     * conductor's turn queue works the same way. The next attempt carries the waiting notes in its prompt: the
     * engine's own follow-up takes them, and when the engine ends the task instead, afterEnd carries it on with
     * them. Nothing the person sent is lost; on a stopped task the queue waits until the owner carries it on.
     */
    const MAX_MESSAGE = 4000;
    function cleanMessage(text) {
        const t = typeof text === 'string' ? text.trim() : '';
        if (!t) return { error: 'a message needs words' };
        if (t.length > MAX_MESSAGE) return { error: `a message is at most ${MAX_MESSAGE} characters` };
        return { text: t };
    }
    /** The messages still waiting for the next attempt, oldest first (also what the task page shows). */
    async function pendingMessages(taskId) {
        if (!taskId) return [];
        return db.many('SELECT * FROM codes_task_messages WHERE task_id = $1 AND state = $2 ORDER BY n ASC', [taskId, 'queued']);
    }
    /** Take the waiting messages inside the attempt's own transaction: taken exactly once, by the attempt that runs. */
    async function takeMessages(taskId) {
        const rows = await db.many('SELECT * FROM codes_task_messages WHERE task_id = $1 AND state = $2 ORDER BY n ASC FOR UPDATE', [taskId, 'queued']);
        if (rows.length) await db.exec('UPDATE codes_task_messages SET state = $2 WHERE task_id = $1 AND state = $3', [taskId, 'delivered', 'queued']);
        return rows;
    }
    function notesSection(rows) {
        return `\n\n---\n## Notes from the owner (sent while the last attempt ran)\n\n${rows.map((m) => String(m.text)).join('\n\n---\n\n')}\n`;
    }
    async function queueMessage(row, text) {
        const n = await db.one('SELECT COALESCE(MAX(n), 0) + 1 AS n FROM codes_task_messages WHERE task_id = $1', [row.id]);
        return db.one(`INSERT INTO codes_task_messages (id, task_id, n, text, state) VALUES ($1, $2, $3, $4, 'queued') RETURNING *`,
            [store.newId('msg'), row.id, Number(n.n), text]);
    }
    /**
     * The owner wrote to the conversation and the write was taken (plan 273): an archived conversation comes back to the
     * list, unless the owner archived it after writing (askedAt, when the write was sent, on the app's clock like the
     * archive's own time). Only the owner's write passes askedAt: a service's write, an automatic carry-on, a refused
     * or a no-op press never reopens it.
     */
    async function reopenFor(taskId, askedAt) {
        if (!askedAt) return;
        await db.exec('UPDATE run_tasks SET archived_at = NULL WHERE id = $1 AND archived_at IS NOT NULL AND archived_at <= $2::timestamptz', [taskId, askedAt]);
    }

    /** A message to the task: it waits while an attempt is live, and carries the task on when nothing runs. */
    async function messageTask(row, { note = null, askedAt = null } = {}) {
        if (!row || !row.id) return { error: 'no such task' };
        const clean = cleanMessage(note);
        if (clean.error) return { error: clean.error };
        const attempts = await attemptStore.list(row.id);
        if (!attempts.length) return { error: 'the task has no attempt to carry on' };
        const live = attempts.slice().reverse().find((a) => !ENDED.has(a.state));
        if (live) {
            const waits = await queueUnlessStopping(row, clean.text);
            if (waits.error) return waits;
            await reopenFor(row.id, askedAt);
            log.info(`[Codes] task ${row.id}: a message waits for the next attempt`);
            return { queued: true, message: waits.message, attempt: live, row: waits.row };
        }
        const carried = await continueTask(row, { note: clean.text, askedAt });
        if (carried.live) {
            // An attempt started between the check and the carry-on: the message waits after all.
            const waits = await queueUnlessStopping(carried.row || row, clean.text);
            if (waits.error) return waits;
            await reopenFor(row.id, askedAt);
            return { queued: true, message: waits.message, attempt: carried.attempt, row: waits.row };
        }
        return carried;
    }

    /**
     * Queue a message for the next attempt, under the task's row lock, unless a Stop holds the task. The attempt stays
     * live while Run is cancelling it (accepted), or while Run has not answered the Stop yet (pending); either way no
     * next attempt follows once Run confirms, so a message taken now would be answered 202 and never run. It is refused
     * (409), as it is once the task is stopped. stopJob claims the same lock before contacting Run, so a message is
     * either queued before the Stop or refused after it.
     */
    async function queueUnlessStopping(row, text) {
        return store.tx(async () => {
            const current = await db.maybe('SELECT * FROM run_tasks WHERE id = $1 FOR UPDATE', [row.id]);
            if (!current) return { error: 'no such task' };
            if (current.outcome === 'stopped') return { error: 'the task was stopped on purpose' };
            if (stopHoldsWork(current)) return { error: 'the task is being stopped on purpose: nothing more runs in it' };
            return { message: await queueMessage(current, text), row: current };
        });
    }

    /**
     * The next attempt now: the owner carries the task on (with a note), or switches to another agent. The task's row
     * is locked while the attempt is written, so two presses start one attempt and not two.
     *
     * One continuation at a time (the portal's liveContinuation, 10-30): while an attempt is still live — the automatic
     * continue after a crash, a wrap-up, another manual press — that attempt is returned, and no second one is started
     * beside it. Two sessions on one worktree would fight over the same files.
     */
    async function continueTask(row, { note = null, agent = null, model = null, effort = null, attachmentIds = [], messageId = null, askedAt = null, automaticAfterJob = null } = {}) {
        if (!row || !row.id) return { error: 'no such task' };
        const attempts = await attemptStore.list(row.id);
        const ending = attempts[attempts.length - 1];
        if (!ending) return { error: 'the task has no attempt to carry on' };
        const live = attempts.slice().reverse().find((a) => !ENDED.has(a.state));
        if (live) return { attempt: live, live: true, row };
        const text = note ? String(note).trim().slice(0, 4000) : '';
        // The last turn's diff (basePatch) is set once the row is locked, below.
        const basePatch = null;
        const soFar = await conversationSoFar(row);
        const plan = agent
            ? {
                kind: 'switch', agent, model: model || null, effort: effort || null, session: null, basePatch,
                prompt: `${row.prompt}${soFar}\n\n---\n## Hand-over (written by openvibe.codes)\n\n${attemptStore.nameOf(agent)} takes over from ${attemptStore.nameOf(ending.agent)}, which ${attemptStore.wordsOf(ending.reason || 'error')}. Keep the work that was done, do not redo it, and finish the task.\n${text ? `\n---\n## A note from the owner\n\n${text}\n` : ''}`,
                why: text ? `carried on by the owner: ${text.slice(0, 200)}` : `${attemptStore.nameOf(agent)} took over at the owner's request`,
            }
            : {
                kind: 'manual', agent: ending.agent, model: model || ending.model, effort: effort || ending.effort || null, session: null, basePatch,
                prompt: `${row.prompt}${soFar}${text ? `\n\n---\n## A note from the owner\n\n${text}\n` : ''}`,
                why: text ? `carried on by the owner: ${text.slice(0, 200)}` : 'carried on by the owner',
            };
        // What the person said for this turn, beside the generated hand-over and transcript (followUpArgs' brief_text).
        plan.ownerWords = text ? [text] : [];
        const claims = await claimFiles(row.subject, attachmentIds);
        const turnId = claims.length ? (messageId || store.newId('msg')) : null;
        if (claims.length) {
            plan.attachments = fileArgs(claims, turnId);
            plan.prompt = withFiles(plan.prompt, claims, turnId);
        }
        let attempt = null;
        const before = await db.maybe('SELECT * FROM run_tasks WHERE id = $1', [row.id]);
        if (!before) return { error: 'no such task' };
        if (automaticAfterJob && (before.job_id !== automaticAfterJob || stopHoldsWork(before))) return { row: before, held: true };
        if (!TERMINAL.has(before.state)) return { error: 'the task is still running' };
        if (before.outcome === 'stopped') return { error: 'the task was stopped on purpose' };
        // The next attempt gets a run token of its own, with what is left of the task's budget. When nothing is left
        // of it, the attempt does not start and the task ends at its budget.
        const left = await remainingBudget(row.id);
        if (left.exhausted) {
            const stopped = await db.one(`UPDATE run_tasks SET outcome = 'unfinished', outcome_note = $2,
                end_state = CASE WHEN goal IS NOT NULL THEN 'stopped_by_budget' ELSE end_state END,
                updated_at = $3 WHERE id = $1 RETURNING *`,
                [row.id, budgetLeftNote(left), store.now()]);
            await recordPlacementOutcome(stopped);
            return { error: 'the task has no budget left', row: stopped };
        }
        // Free minutes on shared nodes (plan new 269): the next turn's node and hold, before its attempt is written or
        // the task moves; with none left today the task stays as it was and the person is told why.
        let free;
        try {
            free = await freePlacement({ subject: row.subject, agent: plan.agent || null, pin: row.pin || null, taskId: row.id, key: store.newId('fmk'), args: null });
        } catch (e) {
            if (e && e.code === 'codes.free_minutes_used') return { error: e.message, code: e.code, status: e.status, row };
            throw e;
        }
        const locked = await store.tx(async () => {
            const current = await db.maybe('SELECT * FROM run_tasks WHERE id = $1 FOR UPDATE', [row.id]);
            if (!current) return { error: 'no such task' };
            if (automaticAfterJob && (current.job_id !== automaticAfterJob || stopHoldsWork(current))) return { row: current, held: true };
            if (!TERMINAL.has(current.state)) return { error: 'the task is still running' };
            if (current.outcome === 'stopped') return { error: 'the task was stopped on purpose' };
            // A benchmark task carried on takes one of the person's three benchmark slots (plan 276): the same lock and
            // count the waiting cells are started under, so a Continue never makes a fourth one live.
            const ref = asObject(current.actor_ref);
            if (ref && ref.bench) {
                await benchSlots.lock(db, current.subject);
                if (await benchSlots.active(db, current.subject) >= benchSlots.limit) {
                    return { error: `at most ${benchSlots.limit} of your benchmark tasks run at once: carry this one on when one of them ends`, code: 'codes.bench_concurrency_limit' };
                }
                // A matrix that has spent its cap (plan 280) carries nothing on, as its waiting cells never start.
                if (await benchSlots.capReached(db, current.subject, ref.bench)) {
                    return { error: `this benchmark run has spent its cap of $${Number(ref.bench.max_usd)}: nothing more of it starts`, code: 'codes.bench_spend_cap' };
                }
            }
            // A message sent while the last attempt ran rides this one: taken here, in the attempt's own
            // transaction, so exactly one attempt carries each message.
            const waiting = await takeMessages(row.id);
            if (waiting.length) {
                plan.prompt += notesSection(waiting);
                plan.ownerWords.push(...waiting.map((m) => String(m.text || '')));
                if (!text) plan.why = `carried on by the owner: ${String(waiting[0].text).slice(0, 200)}`;
            }
            const made = await attemptStore.create({
                task: current, agent: plan.agent, model: plan.model, effort: plan.effort || null, session: null, why: plan.why, kind: plan.kind, state: 'queued', budget: left.left,
            });
            attempt = made.attempt;
            if (claims.length) await filesStore.link(row.subject, claims, { taskId: row.id, attemptN: Number(attempt.n), messageId: turnId });
            // A new attempt starts the clock again: the task's start time belongs to the attempt before it, and
            // the new one must not inherit it (the minutes of the new attempt are its own).
            await db.one(`UPDATE run_tasks SET state = 'queued', outcome = NULL, outcome_note = NULL, error = NULL, end_state = NULL, job_id = NULL,
                stop_job_id = NULL, conductor_stop_requests = 0, stop_reply_deadline_ms = NULL, started_at = NULL, finished_at = NULL, updated_at = $2 WHERE id = $1 RETURNING *`,
                [row.id, store.now()]);
            return { row: current };
        });
        if (locked.error || locked.held) {
            await freeRelease(free);
            return locked.held ? locked : { error: locked.error, ...(locked.code ? { code: locked.code } : {}) };
        }
        // The work so far is read from the row as it was locked, never from the caller's earlier read: an attempt that
        // started and ended in between (another press, a slow upstream above) left newer work, and its receipt, held
        // clone or diff is what this attempt must pick up. The row is queued now, so nothing changes it before the job.
        const latest = locked.row;
        plan.basePatch = wholePatchOf(asObject(latest.result));
        let job;
        let submitting = false;
        try {
            const funding = await attemptEnv({ subject: row.subject, taskId: row.id, attemptId: attempt.id, agent: plan.agent || null, budget: left.left, pin: row.pin || null });
            await attemptStore.bind(attempt.id, { run_mode: funding.mode });
            const args = followUpArgs(latest, plan);
            submitting = true;
            job = await run.submit({ subject: row.subject, project: row.project_id, args: await withEnv(row.subject, args, funding.env), key: attempt.id, ...(free.node ? { node: free.node } : {}), ...(free.limits ? { limits: free.limits } : {}) });
        } catch (e) {
            const why = e instanceof RunError ? `${e.code}: ${e.message}` : e.message;
            await freeAfterFailedSubmit(free, e, submitting);
            await attemptStore.end(attempt.id, { state: 'failed', reason: 'error', finished_at: store.iso() });
            const failed = await db.one(`UPDATE run_tasks SET state = 'failed', error = $2, outcome = 'unfinished', outcome_note = $3, finished_at = $4::timestamptz, updated_at = $5 WHERE id = $1 RETURNING *`,
                [row.id, why, `the next attempt could not start: ${why}`, store.iso(), store.now()]);
            await notifyOutcome(failed);
            await recordPlacementOutcome(failed);
            return { error: why, row: failed, attempt };
        }
        if (free.hold) await freeMinutes.attach(free.hold.id, job.id);
        await attemptStore.bind(attempt.id, { job_id: job.id, state: 'queued' });
        // The next attempt started: the owner's write was taken, so an archived conversation comes back (reopenFor).
        await reopenFor(row.id, askedAt);
        const updated = await db.one('UPDATE run_tasks SET job_id = $2, updated_at = $3 WHERE id = $1 RETURNING *', [row.id, job.id, store.now()]);
        await taskOutbox.emitTask(updated, row.state);
        return { attempt, job, row: updated };
    }

    /** The job's arguments for a follow-up: the task's own repository, the plan's prompt and the session to resume. */
    /**
     * The conversation so far (Codes L31 CH4), for the next turn's brief: each earlier turn's agent and the words it
     * ended with, and what the person said between turns. Compact (each answer cut to 1 200 characters, the whole to
     * about 6 000), so any agent can pick the conversation up without its predecessor's session; the work itself
     * travels as the diff (base_patch).
     */
    async function conversationSoFar(row) {
        const attempts = await attemptStore.list(row.id);
        if (!attempts.length) return '';
        const ends = await db.many(
            `SELECT DISTINCT ON (attempt_n) attempt_n, body FROM codes_session_lines
              WHERE task_id = $1 AND kind IN ('done', 'text') ORDER BY attempt_n, (kind = 'done') DESC, seq DESC`, [row.id],
        ).catch(() => []);
        const said = new Map(ends.map((l) => [Number(l.attempt_n), String((l.body && l.body.text) || '').trim()]));
        const parts = [];
        for (const a of attempts) {
            const note = /^carried on by the owner: /.test(a.why || '') ? String(a.why).replace(/^carried on by the owner: /, '') : null;
            if (note && Number(a.n) > 1) parts.push(`**The owner:** ${note}`);
            const text = said.get(Number(a.n));
            const who = attemptStore.nameOf(a.agent);
            parts.push(`**Turn ${a.n} · ${who}${a.state && a.state !== 'done' ? ` (${attemptStore.wordsOf(a.reason || a.state)})` : ''}:** ${text ? (text.length > 1200 ? `${text.slice(0, 1200)}…` : text) : 'it ended without a word.'}`);
        }
        let out = parts.join('\n\n');
        if (out.length > 6000) out = `…${out.slice(-6000)}`;
        return `\n\n---\n## The conversation so far (written by openvibe.codes)\n\n${out}\n\nThe changes from these turns are already in your working tree.\n`;
    }

    function followUpArgs(row, plan) {
        // A follow-up's prompt is the task's words plus what Codes wrote (the conversation so far, a hand-over, a
        // continuation note, the files' paths); the skills brief is matched only against what the person said.
        const spoken = [personWords(row), ...(plan.ownerWords || [])].map((t) => String(t || '').trim()).filter(Boolean).join('\n\n');
        const recovery = recoveryOf(asObject(row.result));
        // The engine's own follow-ups (a continue after a rejected goal, a wrap-up, a restart, a switch) plan no diff of
        // their own: they carry the last attempt's whole diff, as the owner's Continue does, beside a receipt or a held
        // clone too. Where nothing else carries the work (a finished turn whose whole patch can rebuild it, or recovery
        // off on that machine), that diff is the work; beside a recovery it is for a job runner that knows none, and an
        // attempt that waits for the recovery hands it on in its own result, so it outlives that attempt.
        const basePatch = plan.basePatch !== undefined ? plan.basePatch : wholePatchOf(asObject(row.result));
        const args = parseArgs(JSON.stringify({
            repo: row.repo, ref: row.ref || null, prompt: plan.prompt || row.prompt,
            ...(spoken ? { brief_text: spoken.slice(0, MAX_BRIEF_TEXT) } : {}),
            // The task's own permission (migration 0066): a restart, a switch or a continue never widens or narrows
            // it. A task written before the column keeps the old edit.
            agent: plan.agent || null, permission: PERMISSIONS.has(row.permission) ? row.permission : 'edit',
            ...(plan.model ? { model: plan.model } : {}),
            ...(plan.effort ? { effort: plan.effort } : {}),
            // The work so far. An unfinished attempt that saved a recovery receipt (harness/job.js, W1-R01) is picked
            // up from it whole, binary files and long diffs included; the receipt holds every earlier turn's changes
            // too. One whose receipt could not be written is picked up from the clone held in the same store, or the
            // attempt waits. Beside it, the last turn's diff (against the branch the task started from), as before: a job
            // that knows `recovery` never applies the diff beside it (it would dirty the clone the receipt needs clean),
            // and a job runner from before W1-R01, which knows no `recovery`, still carries the earlier turns on from it.
            // A diff cut to fit the result channel would not apply, so it is not sent.
            ...(recovery ? { recovery } : {}),
            ...(basePatch ? { base_patch: basePatch } : {}),
            ...(row.push ? { push: { pull_request: !!row.pull_request } } : {}),
            ...(plan.session ? { resume: plan.session } : {}),
            ...(plan.attachments && plan.attachments.length ? { attachments: plan.attachments } : {}),
            // AL1: every turn of a goal task runs the same check in the workspace it worked in.
            ...(asObject(row.goal) ? { goal: asObject(row.goal) } : {}),
        }));
        // The task this attempt belongs to, as the first attempt names it: the checkpoint refs carry it, and a receipt
        // is restored only into the task that wrote it.
        return { ...args, task_id: row.id };
    }

    /** Run's reply to a cancel of this job, or null. `failure.status` keeps the HTTP status of a cancel Run refused. */
    async function requestRunCancel(row, failure = null) {
        try {
            const job = await run.cancel(row.job_id, who(row));
            return job && job.id === row.job_id && STATES.has(job.state)
                && (!TERMINAL.has(job.state) || matchingTerminalJob(row, job.state, job)) ? job : null;
        } catch (e) {
            log.warn(`[Codes] cancel ${row.id}: ${e.message}`);
            if (failure) failure.status = (e && e.status) || null;
            return null;
        }
    }

    /** Actor cancels a particular job. A running reply accepts the request but does not prove it took effect. */
    async function cancelTask(row) {
        if (!row.job_id || TERMINAL.has(row.state)) return row;
        const job = await requestRunCancel(row);
        if (job && ['placed', 'running', 'cancelled'].includes(job.state)) {
            const current = await store.tx(async () => {
                const locked = await db.maybe('SELECT * FROM run_tasks WHERE id = $1 FOR UPDATE', [row.id]);
                if (!locked || locked.job_id !== job.id) return locked;
                if (!TERMINAL.has(locked.state)) {
                    // Run confirms a placed/running cancel later through a job event (or a subsequent read).
                    // Bind that future confirmation to this exact job, not a follow-up running under the same task.
                    await db.exec('UPDATE run_tasks SET actor_cancel_job_id = $2 WHERE id = $1', [locked.id, job.id]);
                } else if (locked.state === 'cancelled' && approvals) {
                    // The confirmation event may have beaten the POST reply to this lock.
                    await approvals.stop(locked.id, db);
                }
                return locked;
            });
            if (!current || current.job_id !== job.id || TERMINAL.has(current.state)) return current || row;
            row = current;
        }
        return job && TERMINAL.has(job.state) ? await applyJob(row, job) : await refresh(row, { force: true });
    }

    /** Close the task under its row lock. Its terminal state and result belong to Run. */
    async function finishStop(row) {
        if (row.kind === 'conductor') {
            await conductorTurns.closeTurns(row);
            const attempt = (await attemptStore.list(row.id))[0];
            if (attempt && !ENDED.has(attempt.state)) {
                // One time for the stop: the attempt ends when the task did (Run's time, or when Codes wrote the end).
                await attemptStore.end(attempt.id, { state: 'stopped', reason: 'stopped', finished_at: row.finished_at || store.iso() });
            }
        }
        if (approvals) await approvals.stop(row.id, db);
        // A closed conversation is cancelled, whatever its last turn ended as: that turn's own state and result stay on
        // its message (closeTurns above), and every reader of the task's state (the Dock, the lists, codes.task.*) says
        // stopped, as it did when Stop closed it at once. A standalone task keeps Run's terminal state and result.
        const closed = await db.one(
            `UPDATE run_tasks SET outcome = 'stopped', outcome_note = $2, stop_job_id = NULL, conductor_stop_requests = 0, stop_reply_deadline_ms = NULL,
                end_state = CASE WHEN goal IS NOT NULL THEN 'dropped' ELSE end_state END,
                state = CASE WHEN kind = 'conductor' THEN 'cancelled' ELSE state END,
                finished_at = CASE WHEN kind = 'conductor' THEN COALESCE(finished_at, $4::timestamptz) ELSE finished_at END,
                updated_at = $3 WHERE id = $1 RETURNING *`, [row.id, 'the task was stopped on purpose', store.now(), store.iso()]);
        if (closed.state !== row.state) await taskOutbox.emitTask(closed, row.state);
        return closed;
    }

    async function releaseStopRequest(row, deadline) {
        const released = await db.maybe(
            `UPDATE run_tasks SET conductor_stop_requests = conductor_stop_requests - 1,
                stop_reply_deadline_ms = CASE WHEN conductor_stop_requests = 1 THEN NULL ELSE stop_reply_deadline_ms END
             WHERE id = $1 AND job_id = $2 AND stop_reply_deadline_ms = $3 AND conductor_stop_requests > 0 RETURNING *`,
            [row.id, row.job_id, deadline],
        );
        return released || await db.maybe('SELECT * FROM run_tasks WHERE id = $1', [row.id]);
    }

    /**
     * Stop the running attempt: nothing carries it on. Only Run's confirmation that this job was cancelled closes the
     * task (outcome stopped); a reply that Run will cancel it is pending (202), and anything else leaves it open.
     * `confirmCancel` (a PR wake's halt): a cancel Run did not answer, or answered with an error while it may still run
     * the job, returns { error, retry: true } so the caller tries again; Run no longer having the job (404) is a final
     * stop at once, and the job having ended already (409) needs no retry.
     */
    /** The agent that ran a conductor's turn (its job `jobId`), from the job's own result and the turn's row. */
    async function turnAgentOf(task, jobId, result) {
        const turn = jobId
            ? await db.maybe('SELECT agent FROM codes_conductor_messages WHERE task_id = $1 AND job_id = $2 ORDER BY n DESC LIMIT 1', [task.id, jobId])
            : null;
        return require('./conductor').turnAgent(result, turn, task);
    }

    async function stopTask(row, { confirmCancel = false } = {}) {
        if (!row || !row.id) return { error: 'no such task' };
        // A benchmark task stopped on purpose stops its matrix: the cells still waiting for a slot are withdrawn first,
        // so the slot this stop frees never starts another task of it (plan 276). A stop Run must confirm writes nothing
        // before Run confirms it, so there the cells are withdrawn right after Run's answer instead (stopJob).
        if (!confirmCancel) await withdrawBench(row);
        const benchBefore = confirmCancel ? await benchLive(row) : null;
        const out = await stopJob(row, { confirmCancel, benchBefore });
        // Do not invert the binding -> task lock order: the stop above has committed before the binding is ended.
        if (out && !out.error && out.row && out.row.outcome === 'stopped' && prBindings?.stopWake) await prBindings.stopWake(row.id);
        return out;
    }

    async function stopJob(row, { confirmCancel, benchBefore = null }) {
        if (!row || !row.id) return { error: 'no such task' };
        // Claim the particular live job before contacting Run. Its terminal evidence can land during the
        // POST; it must not dispatch a successor before we know whether Run accepted the Stop.
        const claim = await store.tx(async () => {
            const current = await db.maybe('SELECT * FROM run_tasks WHERE id = $1 FOR UPDATE', [row.id]);
            if (!current) return { error: 'no such task' };
            if (current.job_id !== row.job_id) return { error: 'the task has started another attempt; try again', row: current };
            if (current.outcome === 'stopped') return { error: 'the task has already ended', row: current };
            if (TERMINAL.has(current.state)) {
                if (pendingStop(current)) return { pending: true, row: current };
                return current.kind === 'conductor'
                    ? { row: await finishStop(current) } : { error: 'the task has already ended', row: current };
            }
            if (!current.job_id) {
                // A PR wake Run has not answered for yet is fenced here: its admission refuses a stopped task and a
                // late receipt is cancelled when it is recovered, so this Stop is final at once.
                if (current.kind !== 'conductor' && await db.maybe('SELECT wake_id FROM pr_wake_deliveries WHERE wake_id = $1 LIMIT 1', [current.id])) {
                    return { closed: true, row: await closeLocally(current) };
                }
                return { error: current.kind === 'conductor' ? 'the turn is still starting; try again' : 'Run did not confirm the stop', row: current };
            }
            const now = store.now();
            // Both task kinds can survive a restart or a missing reply. Keep one deadline for the set of requests
            // on this job, so a late refusal cannot release a request that was made after an expired hold.
            const alreadyWaiting = pendingStop(current, now);
            const deadline = alreadyWaiting ? Number(current.stop_reply_deadline_ms) : now + STOP_REPLY_WINDOW_MS;
            await db.exec(
                'UPDATE run_tasks SET conductor_stop_requests = $2, stop_reply_deadline_ms = $3 WHERE id = $1',
                [row.id, alreadyWaiting ? Number(current.conductor_stop_requests) + 1 : 1, deadline],
            );
            return { deadline };
        });
        if (claim.closed) {
            await endLiveAttempt(row.id, claim.row && claim.row.finished_at);
            return { row: claim.row };
        }
        if (!claim.deadline) return claim;
        const failure = {};
        const job = await requestRunCancel(row, failure);
        // A stop Run accepted withdraws the matrix's waiting cells, even past Run's cancelled event, a cell still being
        // handed off included (its worker stops the task it makes); a task of it that started during the cancel is
        // stopped too. A job Run no longer has (404) is closed as stopped below, so its matrix is withdrawn as well. One
        // the caller must retry, or one that stopped nothing (the job had ended: 409 or a finished reply), withdraws nothing.
        if (confirmCancel) {
            const cancelled = !!job && job.state !== 'queued' && (!TERMINAL.has(job.state) || job.state === 'cancelled');
            if (cancelled || failure.status === 404) {
                await withdrawBench(row, { cancelled });
                if (cancelled && benchBefore) {
                    for (const late of (await benchLive(row)).values()) if (!benchBefore.has(late.id) && late.job_id) await stopTask(late);
                }
            }
        }
        if (!job || job.state === 'queued') {
            const current = await releaseStopRequest(row, claim.deadline);
            if (current && current.job_id === row.job_id && current.outcome === 'stopped') return { row: current };
            if (current && !TERMINAL.has(current.state) && current.stop_job_id === row.job_id) return { pending: true, row: current };
            // Run no longer has the job (404): nothing runs there, so a PR wake's halt is final at once.
            if (confirmCancel && failure.status === 404) {
                const gone = await closeGoneJob(row);
                if (gone) return { row: gone };
            }
            // A refusal does not cancel an already-ended job or lose the follow-up the event had to hold.
            if (current && current.job_id === row.job_id && TERMINAL.has(current.state) && (!pendingStop(current) || acceptedStop(current))) {
                try { await afterEnd(current.id, row.job_id); } catch (e) { log.warn('[Codes] task ' + current.id + ' decision failed: ' + e.message); }
            }
            const settled = failure.status === 404 || failure.status === 409;
            return { error: 'Run did not confirm the stop', row: current || row, ...(confirmCancel && !settled ? { retry: true } : {}) };
        }
        if (row.kind !== 'conductor' && TERMINAL.has(job.state) && job.state !== 'cancelled') {
            await releaseStopRequest(row, claim.deadline);
            return { error: 'the task has already ended', row: await applyJob(row, job) };
        }
        const saved = await applyJob(row, job, { stop: true });
        if (saved.job_id !== row.job_id) return { error: 'the task has started another attempt; try again', row: saved };
        if (saved.outcome === 'stopped') return { row: saved };
        if (TERMINAL.has(saved.state)) return { error: 'the task has already ended', row: saved };
        return { pending: true, row: saved };
    }

    /** A stopped job Run no longer has (404) will never send its end: the task is closed as cancelled and stopped. */
    async function closeGoneJob(row) {
        const closed = await store.tx(async () => {
            const locked = await db.maybe('SELECT * FROM run_tasks WHERE id = $1 FOR UPDATE', [row.id]);
            if (!locked || locked.job_id !== row.job_id || locked.outcome === 'stopped' || TERMINAL.has(locked.state)) return null;
            return await closeLocally(locked);
        });
        if (!closed) return null;
        await endLiveAttempt(row.id, closed.finished_at);
        return closed;
    }

    /** Close a task no Run job will report on as cancelled and stopped. Under the caller's row lock. */
    async function closeLocally(locked) {
        const cancelled = await db.one(
            `UPDATE run_tasks SET state = 'cancelled', finished_at = COALESCE(finished_at, $2::timestamptz), updated_at = $3
             WHERE id = $1 RETURNING *`, [locked.id, store.iso(), store.now()]);
        await taskOutbox.emitTask(cancelled, locked.state);
        return await finishStop(cancelled);
    }

    async function endLiveAttempt(taskId, finishedAt = null) {
        const running = (await attemptStore.list(taskId)).slice().reverse().find((a) => !ENDED.has(a.state));
        if (running) await attemptStore.end(running.id, { state: 'stopped', reason: 'stopped', finished_at: finishedAt || store.iso() });
    }

    /**
     * The person stopped or cancelled this benchmark task: the cells of its matrix that have not started are withdrawn
     * (bench-queue slots.withdraw). Nothing for a task that is not a benchmark's, and nothing for one that has already
     * ended: a Stop or Cancel that stops nothing (answered "already ended") leaves the matrix running. `cancelled`: Run
     * confirmed this stop cancelled the live job, so the matrix is withdrawn even when the task has ended since, and so
     * are its cells being handed off right now (the slot this stop freed). → how many were withdrawn.
     */
    async function withdrawBench(row, { cancelled = false } = {}) {
        const ref = asObject(row && row.actor_ref);
        const session = ref && ref.bench && typeof ref.bench === 'object' ? ref.bench.session : null;
        if (!row || !row.subject || session == null || session === '') return 0;
        return store.tx(async () => {
            await benchSlots.lock(db, row.subject);
            const current = await db.maybe('SELECT state FROM run_tasks WHERE id = $1 AND subject = $2', [row.id, row.subject]);
            if (!current || (TERMINAL.has(current.state) && !cancelled)) return 0;
            return benchSlots.withdraw(db, row.subject, session, { inFlight: cancelled, now: store.now() });
        });
    }

    /** The live tasks of this benchmark task's matrix, by id (an empty map for a task that is not a benchmark's). */
    async function benchLive(row) {
        const ref = asObject(row && row.actor_ref);
        const session = ref && ref.bench && typeof ref.bench === 'object' ? ref.bench.session : null;
        if (!row || !row.subject || session == null || session === '') return new Map();
        const rows = await db.many(`SELECT * FROM run_tasks WHERE subject = $1 AND actor_ref->'bench'->>'session' = $2 AND id <> $3`,
            [row.subject, String(session), row.id]);
        return new Map(rows.filter((r) => !TERMINAL.has(r.state)).map((r) => [r.id, r]));
    }

    /**
     * A task whose start stopped after its row was written and before Run had its job (the process stopped, or the
     * start threw): it ends as could not start, as start() ends one Run refused, so nothing counts it as live. Only a
     * row still queued without a job is changed. → the row as it is now.
     */
    async function failUnsent(row, why) {
        const at = store.iso();
        const failed = await store.tx(async () => {
            const updated = await db.maybe(`UPDATE run_tasks SET state = 'failed', error = $2, outcome = 'unfinished', outcome_note = $3, end_state = CASE WHEN goal IS NOT NULL THEN 'failed' ELSE end_state END, finished_at = $4::timestamptz, updated_at = $5
                WHERE id = $1 AND job_id IS NULL AND state = 'queued' RETURNING *`, [row.id, why, `the task could not start: ${why}`, at, store.now()]);
            if (updated) await taskOutbox.emitTask(updated, 'queued');
            return updated;
        });
        if (!failed) return db.maybe('SELECT * FROM run_tasks WHERE id = $1', [row.id]);
        const first = await db.maybe('SELECT id FROM codes_attempts WHERE task_id = $1 AND n = 1', [row.id]);
        if (first) await attemptStore.end(first.id, { state: 'failed', reason: 'error', finished_at: at });
        const ref = asObject(failed.actor_ref);
        if (benchAttemptEnded && ref && ref.bench) {
            await benchAttemptEnded(failed).catch((e) => log.warn(`[Codes] benchmark publish failed for task ${failed.id}: ${String(e && e.message).slice(0, 200)}`));
        }
        return failed;
    }

    async function latestProject(subject) {
        const row = await db.maybe('SELECT project_id FROM run_tasks WHERE subject = $1 ORDER BY created_at DESC LIMIT 1', [subject]);
        return row ? row.project_id : null;
    }

    function present(row) {
        const result = TERMINAL.has(row.state) ? presentResult(asObject(row.result)) : undefined;
        const goal = asObject(row.goal);
        const verdict = asObject(row.goal_verdict) || (goal ? asObject(goal.verdict) : null);
        return drop({
            id: row.id, state: STATES.has(row.state) ? row.state : 'failed', repo: String(row.repo).slice(0, 300), ref: row.ref || null,
            agent: row.agent || null, url: `${config.baseUrl}/run/tasks/${row.id}`, created_at: iso(row.created_at), updated_at: iso(row.updated_at),
            error: row.error ? String(row.error).slice(0, 1000) : null, result,
            ...(row.model_plan ? { model_plan: asObject(row.model_plan) } : {}),
            ...(row.preset ? { preset: row.preset } : {}),
            ...(row.role_runs ? { role_runs: presentRoleRuns(row.role_runs) } : {}),
            ...(goal ? { goal: { ...goal, ...(verdict ? { verdict } : {}) } } : {}),
        });
    }

    /**
     * The environment one conductor turn runs with: the person's own plan login when the harness has one, else a
     * short-lived run token for its provider (the same funding a coding task gets). `mode` is kept on the attempt.
     */
    async function fundTurn({ subject, taskId, attemptId = null, agent = null }) {
        return await attemptEnv({ subject, taskId, attemptId, agent, budget: null });
    }

    return {
        start, agentOf, attachWakeJob, rejectWake, wakeRejected, refresh, applyJob, applyEvent, recordState, afterEnd, continueTask, cancelTask, stopTask, withdrawBench, failUnsent, proof: taskProof,
        latestProject, present, who, attempts: attemptStore, setConductor, attachBindings, attachApprovals, fundTurn, stopHoldsWork,
        freePlacement, freeRelease, freeAfterFailedSubmit, freeAttach, freeAttachKey, freeJobEvent,
        attachRaces(r) { raceSideEnded = r ? (row) => r.onTaskEnded(row) : null; },
        messageTask, pendingMessages,
        setForge(f) { forge = f || null; },
    };
}

module.exports = { matchingTerminalJob, createRunTasks, presentResult, TERMINAL, STATE_LABEL, STATES, RANK, STALE_MS, sessionLogOf, errorOf, asObject, personWords, ATTEMPT_STATE, reasonOf, usageOf };
