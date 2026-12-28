'use strict';
/**
 * Hosted coding jobs (plan 271): one coding job on OpenVibe's own Run workers, with a budget that is enforced and a
 * bill that is reconciled. New jobs start only while config.hosted.enabled (CODES_HOSTED_JOBS); the owner starts them
 * for now. Turning the switch off stops new jobs, never the stop or the settlement of the jobs already started.
 *
 *   createHostedJobs({ config, store, run, runTokens, now })
 *     start({ subject, key, project, repo, prompt, agent, budget: { usd, minutes } }) → { row, created }
 *     stop(id, subject) → the row, with the stop recorded (and sent to Run when the job is known)
 *     settle(id, subject) → the row, with the hosted evidence and the versioned receipt
 *     list(subject, limit) → the person's newest rows
 *
 * Admission: the money is enforced where it is spent, and only where that is proven.
 *   - Only a harness whose every model request goes to OpenVibe.AI with the run token is admitted (HOSTED_AGENTS):
 *     a path through another meter (the Exchange, a CLI's own endpoint) is unverified, and is refused before minting.
 *   - The run token's budget is registered with AI asking for `reserve` admission: AI reserves each request's most it
 *     can cost from what is left of the budget, atomically, before the provider call. AI's answer must confirm it (the
 *     same jti, the same budget, admission 'reserve'); a budget AI only checks after the fact lets simultaneous
 *     requests near the cap pass together, so such a job is refused (`codes.hosted_unmetered`) and Run never sees it.
 *   - Time: Run's wall limit and TTL are the job's minutes; the token lives as long as the job may.
 *
 * The same intent is the same job. The caller's idempotency key is stored with a hash of what was asked, before
 * anything is minted: a retry with the key answers the same row (and another intent under it is 409). Run gets the
 * row's id as its Idempotency-Key. When Run's answer is lost (a timeout, a 5xx) the job may exist: the same body is
 * sent once more at once, and if that fails too the row is `submit_unknown`, never `failed`. A stop asked for before the
 * first send (while the budget is registered) keeps the job from Run: the row is read right before the send leaves, and
 * a stopped (or erased) row is `cancelled` without being sent; a read that fails sends nothing either. A retry of the start
 * finds the job again: a new token (admitted as above) is sent under the same key; Run either creates the job from it
 * (the first body never arrived) or answers that the key was first used by job_… with another body. That job is
 * adopted only after Run's authorized read of it (Codes' own, for this person and project) names the same id and task.
 *
 * "Hosted" is what Run's answer proves, not what was asked: the job's requirements (as Run filled them in) exclude
 * user-owned machines, it was placed on a node, and its process started. Anything less is `hosted: false` with why.
 *
 * The receipt reads OpenVibe.AI's counter of every token that could be the job's, and Run's metered seconds:
 *   unread   no counter was ever read (an unknown, never called within)
 *   pending  read, inside the budget so far, but not final: a request may still be adding to it
 *   within   final and inside the budget
 *   over     past the money or the minutes (final once the counters are)
 * It only moves forward: the money and the seconds are the highest ever read (an older or lower answer, or a counter
 * that is gone after the token expired, never lowers them), an ended state never goes back to running, every change
 * bumps receipt_version (written only over the version it was computed from), and a final receipt never changes.
 * It is final when the job has ended and the counters were read FINAL_GRACE_SECONDS after the last token expired: no
 * request can be admitted after the expiry, and one admitted before it has finished by then.
 */
const crypto = require('crypto');

const USER = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const PROJECT = /^prj_[0-9A-HJKMNP-TV-Z]{26}$/;
const AGENT = /^[a-z0-9-]{1,40}$/;
const KEY = /^[A-Za-z0-9_.:-]{8,100}$/;
const JOB = /\bjob_[0-9A-HJKMNP-TV-Z]{26}\b/;
const ENDED = new Set(['succeeded', 'failed', 'cancelled', 'expired']);
/** The harnesses whose model requests all go to OpenVibe.AI with the run token, where its budget is metered. */
const HOSTED_AGENTS = new Set(['openvibe-ai']);
/** The admission AI must confirm for a hosted job's budget. */
const ADMISSION = 'reserve';
/** Run's wall clock may pass the limit by the time it takes to stop the process. */
const GRACE_SECONDS = 60;
/** How long after a token's expiry its counter is final (a request admitted just before it has finished). */
const FINAL_GRACE_SECONDS = 15 * 60;
/** How long Run keeps a job waiting for a worker, past its wall time. */
const QUEUE_MS = 15 * 60_000;
/**
 * A start takes at most about 95 s (the token, its budget, two sends to Run and a read, each with its timeout). A row
 * still `starting` this long after it was made was left by a start that died (a restart, a failed write) after Run may
 * have taken the job: it is `submit_unknown`, so a retry finds the job again and its tokens are read.
 */
const STALE_START_MS = 10 * 60_000;

const problem = (status, code, message) => Object.assign(new Error(message), { status, code });

/** What Run's answer proves about where the job ran. */
function evidenceOf(job) {
    const j = job && typeof job === 'object' ? job : {};
    const trust = Array.isArray(j.requirements && j.requirements.trust) ? j.requirements.trust.map(String) : [];
    const node = j.placement && typeof j.placement.node === 'string' && j.placement.node ? j.placement.node.slice(0, 128) : null;
    const startedAt = j.timings && j.timings.started_at ? String(j.timings.started_at) : null;
    let why = null;
    if (!trust.length || trust.includes('user-owned')) why = 'not_hosted_trust';
    else if (!node) why = 'not_placed';
    else if (!startedAt) why = 'never_started';
    return { hosted: !why, evidence: { node, trust, provider: (j.placement && j.placement.provider) || null, started_at: startedAt, ...(why ? { why } : {}) } };
}

/** What was billed against what was allowed: null money is unread, and only a final reading is within. */
function reconcile({ budgetUsd, budgetMinutes, spentUsd, seconds, final = false }) {
    const overTime = Number(seconds) > Number(budgetMinutes) * 60 + GRACE_SECONDS;
    if (spentUsd == null) return overTime ? 'over' : 'unread';
    if (Number(spentUsd) > Number(budgetUsd) || overTime) return 'over';
    return final ? 'within' : 'pending';
}

/** The environment a hosted job gets sends every model request to OpenVibe.AI, and never to another meter. */
function meteredEnv(env, aiBase) {
    const e = env && typeof env === 'object' ? env : {};
    if (Object.keys(e).some((k) => /EXCHANGE/.test(k))) return false;
    const urls = Object.values(e).map(String).filter((v) => /^https?:\/\//.test(v));
    return urls.length > 0 && urls.every((u) => u === aiBase || u.startsWith(`${aiBase}/`));
}

/** JSON with its keys in order: jsonb hands an object back with its keys reordered. */
const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((n) => [n, x[n]])) : x));
const hashOf = (intent) => crypto.createHash('sha256').update(JSON.stringify(intent)).digest('hex');

function createHostedJobs({ config, store, run, runTokens, now = null, log = console }) {
    const db = store.db;
    const clock = now || store.now || (() => Date.now());
    const cfg = () => config.hosted || {};
    const aiBase = String((config.ai && config.ai.url) || 'https://ai.openvibe.services').replace(/\/+$/, '');
    const iso = (ms) => new Date(ms).toISOString();
    const ms = (v) => (v ? Date.parse(v instanceof Date ? v.toISOString() : String(v)) : NaN);
    const tokensOf = (row) => (Array.isArray(row && row.tokens) ? row.tokens : (() => { try { return JSON.parse(row.tokens) || []; } catch { return []; } })());
    const who = (row) => ({ subject: row.subject, project: row.project_id });
    const get = (id) => db.maybe('SELECT * FROM codes_hosted_jobs WHERE id = $1', [id]);

    function budgetOf(budget) {
        const b = budget && typeof budget === 'object' ? budget : {};
        const usd = Number(b.usd);
        if (!Number.isFinite(usd) || usd <= 0) throw problem(422, 'codes.hosted_budget', 'A hosted job needs a dollar budget above 0');
        if (usd > Number(cfg().maxUsd)) throw problem(422, 'codes.hosted_budget', `A hosted job's budget is at most $${Number(cfg().maxUsd)}`);
        const minutes = b.minutes == null ? Number(cfg().maxMinutes) : Math.round(Number(b.minutes));
        if (!Number.isFinite(minutes) || minutes < 1 || minutes > Number(cfg().maxMinutes)) {
            throw problem(422, 'codes.hosted_budget', `A hosted job runs 1 to ${Number(cfg().maxMinutes)} minutes`);
        }
        return { usd, minutes };
    }

    /** A row of the caller's own, or 404 (another person's job is not theirs to see, stop or settle). */
    async function own(id, subject) {
        const row = await get(id);
        if (!row || (subject && row.subject !== subject)) throw problem(404, 'codes.hosted_unknown', 'No such hosted job');
        return row;
    }

    /** A run token for this row, admitted by AI with a reserved budget, and an environment metered there. */
    async function admit(row) {
        const minutes = Number(row.budget_minutes);
        const minted = await runTokens.mint({
            subject: row.subject, task: row.id, harness: row.agent, budget: { usd: Number(row.budget_usd) },
            admission: ADMISSION, ttlSeconds: Math.ceil((minutes * 60_000 + QUEUE_MS) / 1000) + GRACE_SECONDS,
        });
        if (!minted || !minted.jti) throw problem(503, 'run_token.budget_unavailable', 'The run token has no id, so its budget is not registered');
        if (minted.admission !== ADMISSION) throw problem(503, 'codes.hosted_unmetered', 'OpenVibe.AI did not confirm that it reserves this job\'s budget before each request');
        if (!meteredEnv(minted.env, aiBase)) throw problem(503, 'codes.hosted_unmetered', 'The job\'s model requests would not all be metered by OpenVibe.AI');
        // The token is a candidate before Run may hold it: whatever happens next, its counter is part of the bill.
        await db.exec(`UPDATE codes_hosted_jobs SET tokens = tokens || $2::jsonb WHERE id = $1`, [row.id, JSON.stringify([{ jti: minted.jti, expires_at: minted.expiresAt }])]);
        return minted;
    }

    /** Run's authorized answer about a job this row may own: the same id, and (when Run says) the same task. */
    async function adopt(row, jobId) {
        let job;
        try { job = await run.read(jobId, who(row)); } catch { return null; }
        if (!job || String(job.id) !== String(jobId)) return null;
        if (job.args && job.args.task_id != null && String(job.args.task_id) !== row.id) return null;
        return job;
    }

    /**
     * Send the job to Run under the row's key; the answer, or why there is none. `fresh`: nothing was ever sent under
     * the key, so the first send reads the row right before it leaves (Run's client runs the check after its own
     * sign-in, the last step before the request; a client without that hook gets it just before the call). A stop asked
     * for meanwhile, or a row erased, keeps the job from Run. Once Run may hold the job the body is what finds it again,
     * so a retry is never held back: the stop follows the answer.
     */
    async function submit(row, minted, { repo, prompt }, { fresh = false } = {}) {
        const wallMs = Number(row.budget_minutes) * 60_000;
        const req = {
            subject: row.subject, project: row.project_id, key: row.id, hosted: true, limits: { wall_ms: wallMs }, ttlMs: wallMs + QUEUE_MS,
            args: { repo: String(repo), prompt, agent: row.agent, permission: 'edit', task_id: row.id, limits: { usd: Number(row.budget_usd) }, env: minted.env },
        };
        let last;
        // Once an answer was lost, Run may hold the job: a refusal of the same body again proves nothing about it.
        let maybeTaken = false;
        let held = null;
        const stillWanted = async () => {
            let now;
            try { now = await get(row.id); } catch (e) {
                held = { refused: problem(503, 'codes.hosted_unchecked', 'The job was not sent: its stop could not be checked') };
                log.warn(`[Codes] a hosted job was not sent, its row could not be read: ${String(e && e.message).slice(0, 200)}`);
                return false;
            }
            if (!now || now.stop_requested_at) { held = { stopped: true }; return false; }
            return true;
        };
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const check = fresh && !maybeTaken;
            const hook = check && run.admitsBeforeSubmit;
            try {
                if (check && !hook && !await stillWanted()) return held;
                return { job: await run.submit(hook ? { ...req, beforeSend: stillWanted } : req) };
            } catch (e) {
                last = e;
                // The check said no: nothing left Codes.
                if (held) return held;
                const status = Number(e && e.status) || 503;
                // The key was first used with another body: that job exists, and Run named it to its own caller.
                if (status === 409 && e.code === 'run.idempotency.conflict') {
                    const m = JOB.exec(String(e.message || ''));
                    const job = m ? await adopt(row, m[0]) : null;
                    return job ? { job } : { unknown: e };
                }
                // Run refused it before taking it (or it never left Codes): nothing was created by this send.
                if ((e && e.unsent) || (status >= 400 && status < 500 && status !== 408)) return maybeTaken ? { unknown: e } : { refused: e };
                // A timeout or a 5xx: Run may have the job. The same body again is answered the same job if it does.
                maybeTaken = true;
            }
        }
        return { unknown: last };
    }

    /** Record what the submission proved; a stop asked for meanwhile is sent at once. */
    async function record(row, out) {
        // Stopped before anything was sent: Run never had it, and its token was never handed out.
        if (out.stopped) {
            const cancelled = await db.maybe(`UPDATE codes_hosted_jobs SET state = 'cancelled' WHERE id = $1 AND job_id IS NULL AND state = 'starting' RETURNING *`, [row.id]);
            const now = cancelled || await get(row.id);
            if (!now) throw problem(404, 'codes.hosted_unknown', 'No such hosted job');
            return now;
        }
        if (out.job && out.job.id) {
            let updated = await db.one(`UPDATE codes_hosted_jobs SET job_id = $2, state = $3 WHERE id = $1 RETURNING *`,
                [row.id, String(out.job.id), String(out.job.state || 'queued')]);
            if (updated.stop_requested_at) updated = await sendStop(updated);
            return updated;
        }
        if (out.refused) {
            await db.exec(`UPDATE codes_hosted_jobs SET state = 'failed' WHERE id = $1 AND job_id IS NULL`, [row.id]);
            const e = out.refused;
            throw problem(Number(e.status) >= 400 && Number(e.status) < 500 ? Number(e.status) : 503, e.code || 'run.error', String(e.message || 'Run refused the job'));
        }
        // Never over a job a simultaneous retry has found meanwhile.
        return (await db.maybe(`UPDATE codes_hosted_jobs SET state = 'submit_unknown' WHERE id = $1 AND job_id IS NULL RETURNING *`, [row.id])) || get(row.id);
    }

    async function start({ subject, key, project, repo, prompt, agent = 'openvibe-ai', budget } = {}) {
        if (!USER.test(String(subject || ''))) throw problem(400, 'subject.required', 'subject must be a usr_ subject');
        if (!KEY.test(String(key || ''))) throw problem(422, 'codes.hosted_key', 'idempotency_key is 8 to 100 letters, digits or _.:- (a retry sends the same one)');
        if (!PROJECT.test(String(project || ''))) throw problem(422, 'codes.no_project', 'A hosted job needs a prj_ project');
        if (!/^https:\/\/[^\s]{3,300}$/.test(String(repo || ''))) throw problem(422, 'harness.invalid', 'repo must be an https URL');
        const text = String(prompt || '').trim();
        if (!text || text.length > 20000) throw problem(422, 'harness.invalid', 'prompt is 1 to 20000 characters');
        if (!AGENT.test(String(agent))) throw problem(422, 'harness.invalid', 'agent is not a harness name');
        const b = budgetOf(budget);
        const hash = hashOf({ project, repo: String(repo), prompt: text, agent, usd: b.usd, minutes: b.minutes });

        // The same key is the same job, whether or not the switch is still on: never a second one.
        const existing = await db.maybe('SELECT * FROM codes_hosted_jobs WHERE subject = $1 AND intent_key = $2', [subject, key]);
        if (existing) return again(existing, hash, { repo, prompt: text });

        if (!cfg().enabled) throw problem(409, 'codes.hosted_off', 'Hosted jobs are off');
        if (!HOSTED_AGENTS.has(agent)) throw problem(422, 'codes.hosted_unmetered', `A hosted job runs ${[...HOSTED_AGENTS].join(', ')}: only its model requests are all metered by OpenVibe.AI`);
        if (!run || !run.enabled || !runTokens) throw problem(503, 'run.unconfigured', 'Codes cannot reach OpenVibe.Run');

        const row = await db.maybe(`INSERT INTO codes_hosted_jobs (id, subject, project_id, intent_key, intent_hash, agent, budget_usd, budget_minutes, state, created_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'starting', $9::timestamptz) ON CONFLICT (subject, intent_key) DO NOTHING RETURNING *`,
        [store.newId('hjb'), subject, project, key, hash, agent, b.usd, b.minutes, iso(clock())]);
        // A simultaneous start with the same key took it first: that one is the job.
        if (!row) return again(await db.one('SELECT * FROM codes_hosted_jobs WHERE subject = $1 AND intent_key = $2', [subject, key]), hash, null);

        let minted;
        try { minted = await admit(row); } catch (e) {
            await db.exec(`UPDATE codes_hosted_jobs SET state = 'refused' WHERE id = $1`, [row.id]);
            throw problem(Number(e.status) >= 400 && Number(e.status) < 500 ? Number(e.status) : 503, e.code || 'run.error', String(e.message || 'the budget was not admitted'));
        }
        return { row: await record(row, await submit(row, minted, { repo, prompt: text }, { fresh: true })), created: true };
    }

    /** A row a dead start left `starting` is `submit_unknown`: Run may hold its job, and a token may be its. */
    async function unstale(row) {
        if (!row || row.state !== 'starting' || row.job_id || !(clock() - ms(row.created_at) > STALE_START_MS)) return row;
        return (await db.maybe(`UPDATE codes_hosted_jobs SET state = 'submit_unknown' WHERE id = $1 AND state = 'starting' AND job_id IS NULL RETURNING *`, [row.id])) || get(row.id);
    }

    /** A retry of a start: the same row; a job whose submission is unknown is found again (only while the switch is on). */
    async function again(found, hash, intent) {
        if (found.intent_hash !== hash) throw problem(409, 'codes.hosted_intent_conflict', 'This idempotency_key was used for another hosted job');
        const row = await unstale(found);
        if (row.state !== 'submit_unknown' || row.job_id || !intent || !cfg().enabled || !run || !run.enabled || !runTokens) return { row, created: false };
        let minted;
        try { minted = await admit(row); } catch (e) {
            throw problem(Number(e.status) >= 400 && Number(e.status) < 500 ? Number(e.status) : 503, e.code || 'run.error', String(e.message || 'the budget was not admitted'));
        }
        const out = await submit(row, minted, intent);
        // Run refusing the new body (not a conflict) proves nothing about the first one: the row stays unknown.
        if (out.refused) return { row: await get(row.id), created: false };
        return { row: await record(row, out), created: false };
    }

    /** Send a stop to Run; a lost answer keeps the stop asked for, and settling sends it again. */
    async function sendStop(row) {
        try {
            const job = await run.cancel(row.job_id, who(row));
            const state = job && String(job.id) === row.job_id && job.state ? String(job.state) : null;
            if (state && !(ENDED.has(row.state) && !ENDED.has(state))) {
                return db.one('UPDATE codes_hosted_jobs SET state = $2 WHERE id = $1 RETURNING *', [row.id, state]);
            }
        } catch (e) {
            log.warn(`[Codes] a hosted job's stop was not confirmed by Run: ${String(e && e.message).slice(0, 200)}`);
        }
        return get(row.id);
    }

    async function stop(id, subject) {
        const row = await own(id, subject);
        if (ENDED.has(row.state) || row.state === 'refused' || row.state === 'failed') return row;
        const asked = await db.one('UPDATE codes_hosted_jobs SET stop_requested_at = COALESCE(stop_requested_at, $2::timestamptz) WHERE id = $1 RETURNING *', [row.id, iso(clock())]);
        // A job Run never named: the stop waits on the row, and is sent the moment a retry finds the job.
        if (!asked.job_id) return asked;
        return sendStop(asked);
    }

    /** One token's counter, or null when it is not a reading of that token's registered budget. */
    async function counter(token, budgetUsd) {
        const s = await runTokens.spend(token.jti);
        if (!s || !s.registered || s.jti !== token.jti) return null;
        if (s.budget_usd == null || Number(s.budget_usd) !== Number(budgetUsd)) return null;
        return s;
    }

    async function settle(id, subject) {
        let row = await unstale(await own(id, subject));
        if (row.final) return row;
        // Refused, failed or stopped before Run took it: no token was ever handed out, nothing was billed.
        if (!row.job_id && ['refused', 'failed', 'starting', 'cancelled'].includes(row.state)) return row;

        let job = null;
        if (row.job_id) {
            job = await adopt(row, row.job_id);
            if (job && row.stop_requested_at && !ENDED.has(String(job.state))) {
                const stopped = await sendStop(row);
                if (stopped && ENDED.has(stopped.state)) job = { ...job, state: stopped.state };
            }
            row = await get(row.id);
        }
        // An older answer never takes an ended job back to running.
        const answered = job && job.state ? String(job.state) : null;
        const state = answered && !(ENDED.has(row.state) && !ENDED.has(answered)) ? answered : row.state;
        const proof = job && state === answered ? evidenceOf(job) : null;
        const seconds = Math.max(Number(row.run_seconds) || 0, Number(job && job.usage && job.usage.seconds) || 0);
        const ended = ENDED.has(state);

        // The counters: read once the job has ended, or whenever Run never named the job (its money is still the
        // tokens'). Every token that could be the job's is summed; any unreadable one leaves the money as it was.
        let spentUsd = row.spent_usd == null ? null : Number(row.spent_usd);
        let spentTokens = row.spent_tokens == null ? null : Number(row.spent_tokens);
        let read = false;
        const tokens = tokensOf(row);
        if ((ended || !row.job_id) && tokens.length) {
            const counters = await Promise.all(tokens.map((t) => counter(t, row.budget_usd)));
            if (counters.every(Boolean)) {
                read = true;
                const usd = counters.reduce((a, c) => a + (Number(c.spent_usd) || 0), 0);
                const toks = counters.reduce((a, c) => a + (Number(c.spent_tokens) || 0), 0);
                spentUsd = Math.max(spentUsd == null ? 0 : spentUsd, usd);
                spentTokens = Math.max(spentTokens == null ? 0 : spentTokens, Math.round(toks));
            }
        }
        const lastExpiry = Math.max(0, ...tokens.map((t) => ms(t.expires_at)).filter(Number.isFinite));
        const final = Boolean(ended && row.job_id && read && lastExpiry > 0 && clock() >= lastExpiry + FINAL_GRACE_SECONDS * 1000);
        const verdict = ended || !row.job_id
            ? reconcile({ budgetUsd: row.budget_usd, budgetMinutes: row.budget_minutes, spentUsd, seconds, final })
            : null;

        const next = {
            state, hosted: proof ? proof.hosted : row.hosted, evidence: proof ? proof.evidence : row.evidence,
            spent_usd: spentUsd, spent_tokens: spentTokens, run_seconds: job || row.run_seconds != null ? seconds : null, verdict, final,
        };
        const same = next.state === row.state && next.hosted === row.hosted && canon(next.evidence) === canon(row.evidence)
            && next.spent_usd === (row.spent_usd == null ? null : Number(row.spent_usd)) && next.spent_tokens === (row.spent_tokens == null ? null : Number(row.spent_tokens))
            && next.run_seconds === (row.run_seconds == null ? null : Number(row.run_seconds)) && next.verdict === row.verdict && next.final === row.final;
        if (same && !read) return row;
        // Written only over the receipt it was computed from: a concurrent settlement's newer receipt is never undone.
        const written = await db.maybe(`UPDATE codes_hosted_jobs SET state = $3, hosted = $4, evidence = $5::jsonb, spent_usd = $6, spent_tokens = $7,
                run_seconds = $8, verdict = $9, final = $10, read_at = COALESCE($11::timestamptz, read_at),
                settled_at = CASE WHEN $10 THEN $12::timestamptz ELSE settled_at END,
                receipt_version = receipt_version + CASE WHEN $13 THEN 0 ELSE 1 END
            WHERE id = $1 AND receipt_version = $2 AND final = false RETURNING *`,
        [row.id, Number(row.receipt_version), next.state, next.hosted, JSON.stringify(next.evidence), next.spent_usd, next.spent_tokens,
            next.run_seconds, next.verdict, next.final, read ? iso(clock()) : null, iso(clock()), same]);
        return written || get(row.id);
    }

    /** The person's own newest rows: another person's jobs never push theirs out of the list. */
    const list = (subject, limit = 50) => db.many('SELECT * FROM codes_hosted_jobs WHERE subject = $1 ORDER BY created_at DESC LIMIT $2',
        [String(subject || ''), Math.max(1, Math.min(200, Number(limit) || 50))]);

    return { start, stop, settle, list, budgetOf };
}

/** A row as the owner's API answers it: never a jti, never the caller's intent hash. */
function view(row) {
    if (!row) return null;
    const { tokens, intent_hash: intentHash, ...rest } = row;
    const at = (v) => (v ? new Date(v).toISOString() : null);
    const num = (v) => (v == null ? null : Number(v));
    return {
        ...rest, budget_usd: Number(rest.budget_usd), spent_usd: num(rest.spent_usd), spent_tokens: num(rest.spent_tokens), run_seconds: num(rest.run_seconds),
        receipt_version: Number(rest.receipt_version) || 0, final: Boolean(rest.final),
        created_at: at(rest.created_at), settled_at: at(rest.settled_at), read_at: at(rest.read_at), stop_requested_at: at(rest.stop_requested_at),
    };
}

module.exports = { createHostedJobs, evidenceOf, reconcile, meteredEnv, view, HOSTED_AGENTS, FINAL_GRACE_SECONDS };
