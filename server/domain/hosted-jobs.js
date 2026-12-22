'use strict';
/**
 * Hosted coding jobs (plan 271): one coding job on OpenVibe's own Run workers, with a budget that is enforced and a
 * bill that is reconciled. Off unless config.hosted.enabled (CODES_HOSTED_JOBS); the owner starts them for now.
 *
 *   createHostedJobs({ config, store, run, runTokens })
 *     start({ subject, project, repo, prompt, agent, budget: { usd, minutes } }) → the row
 *     settle(id) → the row, with the hosted evidence and the reconciliation once the job has ended
 *     list(limit) → the newest rows
 *
 * The budget is enforced in two places, and a job starts only when both hold it:
 *   - money: the run token's budget is registered with OpenVibe.AI under its jti, which refuses the request after it
 *     is spent. Unlike a task on the person's own machine, a hosted job whose token or budget cannot be registered is
 *     never submitted: OpenVibe pays for the worker, so a job without a cap is not started at all.
 *   - time: Run's wall limit and TTL are the job's minutes.
 *
 * "Hosted" is what Run's answer proves, not what was asked: the job's requirements (as Run filled them in) exclude
 * user-owned machines, it was placed on a node, and its process started. Anything less is `hosted: false` with why.
 *
 * The reconciliation reads OpenVibe.AI's counter for the token (what was billed) and Run's metered seconds:
 *   within  both inside the budget
 *   over    either past it (AI lets the request that crosses the cap finish; an operator reviews the difference)
 *   unread  the counter could not be read: never called within; settle again later
 */
const USER = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const PROJECT = /^prj_[0-9A-HJKMNP-TV-Z]{26}$/;
const AGENT = /^[a-z0-9-]{1,40}$/;
const ENDED = new Set(['succeeded', 'failed', 'cancelled', 'expired']);
/** Run's wall clock may pass the limit by the time it takes to stop the process. */
const GRACE_SECONDS = 60;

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

/** What was billed against what was allowed. */
function reconcile({ budgetUsd, budgetMinutes, spend, seconds }) {
    if (!spend) return 'unread';
    const overMoney = Number(spend.spent_usd) > Number(budgetUsd);
    const overTime = Number(seconds) > Number(budgetMinutes) * 60 + GRACE_SECONDS;
    return overMoney || overTime ? 'over' : 'within';
}

function createHostedJobs({ config, store, run, runTokens }) {
    const db = store.db;
    const cfg = config.hosted || {};

    function budgetOf(budget) {
        const b = budget && typeof budget === 'object' ? budget : {};
        const usd = Number(b.usd);
        if (!Number.isFinite(usd) || usd <= 0) throw problem(422, 'codes.hosted_budget', 'A hosted job needs a dollar budget above 0');
        if (usd > Number(cfg.maxUsd)) throw problem(422, 'codes.hosted_budget', `A hosted job's budget is at most $${Number(cfg.maxUsd)}`);
        const minutes = b.minutes == null ? Number(cfg.maxMinutes) : Math.round(Number(b.minutes));
        if (!Number.isFinite(minutes) || minutes < 1 || minutes > Number(cfg.maxMinutes)) {
            throw problem(422, 'codes.hosted_budget', `A hosted job runs 1 to ${Number(cfg.maxMinutes)} minutes`);
        }
        return { usd, minutes };
    }

    async function start({ subject, project, repo, prompt, agent = 'deepseek', budget } = {}) {
        if (!cfg.enabled) throw problem(409, 'codes.hosted_off', 'Hosted jobs are off');
        if (!USER.test(String(subject || ''))) throw problem(400, 'subject.required', 'subject must be a usr_ subject');
        if (!PROJECT.test(String(project || ''))) throw problem(422, 'codes.no_project', 'A hosted job needs a prj_ project');
        if (!/^https:\/\/[^\s]{3,300}$/.test(String(repo || ''))) throw problem(422, 'harness.invalid', 'repo must be an https URL');
        const text = String(prompt || '').trim();
        if (!text || text.length > 20000) throw problem(422, 'harness.invalid', 'prompt is 1 to 20000 characters');
        if (!AGENT.test(String(agent))) throw problem(422, 'harness.invalid', 'agent is not a harness name');
        const b = budgetOf(budget);
        if (!run || !run.enabled || !runTokens) throw problem(503, 'run.unconfigured', 'Codes cannot reach OpenVibe.Run');

        const id = store.newId('hjb');
        await db.exec(`INSERT INTO codes_hosted_jobs (id, subject, project_id, agent, budget_usd, budget_minutes, state, created_at)
            VALUES ($1, $2, $3, $4, $5, $6, 'starting', $7::timestamptz)`, [id, subject, project, agent, b.usd, b.minutes, store.iso()]);
        const fail = async (state, e) => {
            await db.exec('UPDATE codes_hosted_jobs SET state = $2 WHERE id = $1', [id, state]);
            throw problem(e.status && e.status < 500 ? e.status : 503, e.code || 'run.error', e.message);
        };
        let minted;
        try {
            minted = await runTokens.mint({ subject, task: id, harness: agent, budget: { usd: b.usd } });
            if (!minted || !minted.jti) throw problem(503, 'run_token.budget_unavailable', 'The run token has no id, so its budget is not registered');
        } catch (e) { return fail('refused', e); }
        await db.exec('UPDATE codes_hosted_jobs SET jti = $2 WHERE id = $1', [id, minted.jti]);
        const wallMs = b.minutes * 60_000;
        let job;
        try {
            job = await run.submit({
                subject, project, key: id, hosted: true, limits: { wall_ms: wallMs }, ttlMs: wallMs + 15 * 60_000,
                args: { repo: String(repo), prompt: text, agent, permission: 'edit', task_id: id, limits: { usd: b.usd }, env: minted.env },
            });
        } catch (e) { return fail('failed', e); }
        return db.one('UPDATE codes_hosted_jobs SET job_id = $2, state = $3 WHERE id = $1 RETURNING *', [id, job && job.id ? String(job.id) : null, String((job && job.state) || 'queued')]);
    }

    async function settle(id) {
        const row = await db.maybe('SELECT * FROM codes_hosted_jobs WHERE id = $1', [id]);
        if (!row) throw problem(404, 'codes.hosted_unknown', 'No such hosted job');
        if (!row.job_id || (row.settled_at && row.verdict !== 'unread')) return row;
        const who = { subject: row.subject, project: row.project_id };
        const job = await run.read(row.job_id, who);
        const { hosted, evidence } = evidenceOf(job);
        const state = String((job && job.state) || row.state);
        if (!ENDED.has(state)) {
            return db.one('UPDATE codes_hosted_jobs SET state = $2, hosted = $3, evidence = $4::jsonb WHERE id = $1 RETURNING *', [id, state, hosted, JSON.stringify(evidence)]);
        }
        const spend = await runTokens.spend(row.jti);
        const seconds = Number(job && job.usage && job.usage.seconds) || 0;
        const verdict = reconcile({ budgetUsd: row.budget_usd, budgetMinutes: row.budget_minutes, spend, seconds });
        return db.one(`UPDATE codes_hosted_jobs SET state = $2, hosted = $3, evidence = $4::jsonb, spent_usd = $5, spent_tokens = $6,
                run_seconds = $7, verdict = $8, settled_at = $9::timestamptz WHERE id = $1 RETURNING *`,
        [id, state, hosted, JSON.stringify(evidence), spend ? Number(spend.spent_usd) : null, spend ? Math.round(Number(spend.spent_tokens) || 0) : null,
            seconds, verdict, store.iso()]);
    }

    const list = (limit = 50) => db.many('SELECT * FROM codes_hosted_jobs ORDER BY created_at DESC LIMIT $1', [Math.max(1, Math.min(200, Number(limit) || 50))]);

    return { start, settle, list, budgetOf };
}

/** A row as the owner's API answers it: never the jti. */
function view(row) {
    if (!row) return null;
    const { jti, ...rest } = row;
    const at = (v) => (v ? new Date(v).toISOString() : null);
    return { ...rest, budget_usd: Number(rest.budget_usd), spent_usd: rest.spent_usd == null ? null : Number(rest.spent_usd), spent_tokens: rest.spent_tokens == null ? null : Number(rest.spent_tokens), run_seconds: rest.run_seconds == null ? null : Number(rest.run_seconds), created_at: at(rest.created_at), settled_at: at(rest.settled_at) };
}

module.exports = { createHostedJobs, evidenceOf, reconcile, view };
