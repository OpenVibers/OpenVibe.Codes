'use strict';

/**
 * OpenVibe.Events → Codes, and the subscriptions that bring the deliveries (plan 2026-10-28 §6, decision 2).
 *
 *   run.job.queued|started|succeeded|failed|cancelled|expired
 *                         a job that is a Codes task is finalized from its event (state, timings, and on an end state
 *                         the result read once from Run). The event id is claimed in codes_events_inbox in the same
 *                         transaction as the row update, so a redelivery changes nothing.
 *   network.account.export_requested / network.account.deleted
 *                         handed to openvibe-sdk/account-data (server/account-data.js), which keeps its own idempotency.
 *
 * POST /internal/events is a signed v2 delivery endpoint (loopback only; nginx answers 404 for /internal), the shape
 * Help and Today use. startSubscriptions() creates the missing subscriptions at Events at boot, idempotently, with
 * backoff; it is off without EVENTS_URL/CODES_EVENTS_SECRET/the OAuth client secret, under CODES_DRILL, or when
 * CODES_EVENTS_SUBSCRIBE=0.
 *
 *   github.check.completed | github.pr.updated | github.pr.commented
 *                         GitHub webhooks through OpenVibe.Events (AL5): routed to the pr-bindings (server/domain/
 *                         pr-bindings.js), which wake the bound ticket's worker. The inbox dedupes redeliveries.
 *
 *   const consumer = createEventsConsumer({ config, store, tasks, run, accountData, accountSend, bindings, log });
 *   app.use('/internal/events', consumer.router);
 */
const express = require('express');
const { http, serviceAuth } = require('openvibe-contracts');
const { parseDelivery } = require('openvibe-sdk/events');
const accountDataLib = require('openvibe-sdk/account-data');
const { TERMINAL, STATES, matchingTerminalJob } = require('./domain/run-tasks');

const RUN_TOPICS = Object.freeze([
    'run.job.queued', 'run.job.started', 'run.job.succeeded', 'run.job.failed', 'run.job.cancelled', 'run.job.expired',
]);
/** GitHub through OpenVibe.Events (AL5): one envelope per pull request (server/github.js there). */
const GITHUB_TOPICS = Object.freeze(['github.check.completed', 'github.pr.updated', 'github.pr.commented']);
const TOPICS = Object.freeze([...RUN_TOPICS, ...accountDataLib.TOPICS, ...GITHUB_TOPICS]);
const EVENT_ID_RE = /^evt_[0-9A-HJKMNP-TV-Z]{26}$/;
const JOB_RE = /^job_[0-9A-HJKMNP-TV-Z]{26}$/;
const STATE_OF_TOPIC = {
    'run.job.queued': 'queued', 'run.job.started': 'running', 'run.job.succeeded': 'succeeded',
    'run.job.failed': 'failed', 'run.job.cancelled': 'cancelled', 'run.job.expired': 'expired',
};

function errorText(error) {
    if (!error) return null;
    if (typeof error === 'string') return error.slice(0, 1000);
    if (typeof error === 'object') return `${error.code || 'run.error'}${error.detail ? `: ${error.detail}` : ''}`.slice(0, 1000);
    return null;
}

function createEventsConsumer({ config, store, tasks, run, accountData, accountSend = null, bindings = null, races = null, log = console, now = store.now }) {
    const db = store.db;
    const secrets = (config.events && config.events.secrets ? config.events.secrets : []).filter((x) => typeof x === 'string' && x.length >= 32);
    const stats = { received: 0, applied: 0, duplicates: 0, ignored: 0, refused: 0, failed: 0, last_at: null };

    /** Record an event that had no effect; a replay answers duplicate. */
    async function ignore(event, outcome, taskId = null) {
        const inserted = await db.maybe(
            `INSERT INTO codes_events_inbox (event_id, event_type, task_id, outcome, processed_at)
             VALUES ($1, $2, $3, $4, $5::timestamptz) ON CONFLICT (event_id) DO NOTHING RETURNING event_id`,
            [event.event_id, event.event_type, taskId, outcome, store.iso()],
        );
        return { duplicate: !inserted, outcome: inserted ? outcome : null, task_id: taskId || undefined };
    }

    async function handleRun(event) {
        const payload = event.payload && typeof event.payload === 'object' && !Array.isArray(event.payload) ? event.payload : null;
        if (!payload) return await ignore(event, 'ignored:payload');
        const jobId = String(payload.job_id || '');
        if (!JOB_RE.test(jobId)) return await ignore(event, 'ignored:payload');
        let state = STATES.has(payload.state) ? payload.state : STATE_OF_TOPIC[event.event_type];
        if (!state) return await ignore(event, 'ignored:payload');
        const seen = await db.maybe('SELECT task_id FROM codes_events_inbox WHERE event_id = $1', [event.event_id]);
        if (seen) return { duplicate: true, outcome: null, task_id: seen.task_id || undefined };
        let row = await db.maybe('SELECT * FROM run_tasks WHERE job_id = $1', [jobId]);
        let receipt = null;
        if (!row && bindings) {
            receipt = await bindings.recoverRunJob(jobId, payload.requester?.id, payload.project_id, run);
            if (receipt) {
                row = receipt.row;
                // A scoped read can already know more than a queued/started delivery that is catching up.
                if (STATES.has(receipt.job.state)) state = receipt.job.state;
            }
        }
        if (!row) {
            const requesterId = payload.requester && typeof payload.requester === 'object' ? payload.requester.id || null : null;
            const timings = payload.timings && typeof payload.timings === 'object' ? payload.timings : null;
            const placement = payload.placement && typeof payload.placement === 'object' ? payload.placement : null;
            // A job of the person's that is no task and no check (an agent sign-in, an agent-home set-up) may hold free
            // minutes on a shared node (plan new 269): its event says when it started and ends its hold. An event that
            // names another person moves nothing (as for a task); a redelivery changes nothing, a settled hold stays so.
            const notATask = async () => {
                if (tasks.freeJobEvent) await tasks.freeJobEvent(jobId, { state, timings, placement, subject: requesterId });
                return await ignore(event, 'ignored:not_a_codes_task');
            };
            // A race's check job is its own row (codes_race_checks), never a person's task: its run.job.* events
            // land on the race's test_suite judgement instead.
            if (!races) return await notATask();
            const check = await db.maybe('SELECT * FROM codes_race_checks WHERE job_id = $1', [jobId]);
            if (!check) return await notATask();
            const requester = payload.requester && typeof payload.requester === 'object' ? payload.requester.id : null;
            if (requester && requester !== check.subject) return await ignore(event, 'ignored:another_subject', check.id);
            if (payload.project_id && payload.project_id !== check.project_id) return await ignore(event, 'ignored:another_project', check.id);
            let job = null;
            if (TERMINAL.has(state)) job = await run.read(jobId, { subject: check.subject, project: check.project_id });
            const applied = await store.tx(async () => {
                const inserted = await db.maybe(
                    `INSERT INTO codes_events_inbox (event_id, event_type, task_id, outcome, processed_at)
                     VALUES ($1, $2, $3, $4, $5::timestamptz) ON CONFLICT (event_id) DO NOTHING RETURNING event_id`,
                    [event.event_id, event.event_type, check.id, state, store.iso()],
                );
                if (!inserted) return { duplicate: true, outcome: null, task_id: check.id };
                await races.applyCheck(check, { state, job, error: errorText(payload.error), timings, placement });
                await db.exec('UPDATE codes_events_inbox SET outcome = $2 WHERE event_id = $1', [event.event_id, state]);
                return { duplicate: false, outcome: state, task_id: check.id };
            });
            return applied;
        }
        const requester = payload.requester && typeof payload.requester === 'object' ? payload.requester.id : null;
        if (requester && requester !== row.subject) return await ignore(event, 'ignored:another_subject', row.id);
        if (payload.project_id && payload.project_id !== row.project_id) return await ignore(event, 'ignored:another_project', row.id);

        // A terminal event reads the job once for the result (run.job.* carry no result). A failure here is retried by
        // Events; the inbox row is only written in the transaction that applies the event.
        // A recovered PR-wake receipt already carries the job it read; its terminal evidence is held to the same rule.
        let job = receipt?.job || null;
        if (TERMINAL.has(state)) {
            if (!job) job = await run.read(jobId, tasks.who(row));
            if (!matchingTerminalJob(row, state, job)) throw new Error('Run has not supplied matching terminal evidence');
        }

        const applied = await store.tx(async () => {
            const inserted = await db.maybe(
                `INSERT INTO codes_events_inbox (event_id, event_type, task_id, outcome, processed_at)
                 VALUES ($1, $2, $3, $4, $5::timestamptz) ON CONFLICT (event_id) DO NOTHING RETURNING event_id`,
                [event.event_id, event.event_type, row.id, state, store.iso()],
            );
            if (!inserted) return { duplicate: true, outcome: null, task_id: row.id };
            await tasks.applyEvent(row, {
                state, job, error: receipt ? errorText(job.error) : errorText(payload.error),
                timings: receipt ? job.timings : payload.timings && typeof payload.timings === 'object' ? payload.timings : null,
            });
            await db.exec('UPDATE codes_events_inbox SET outcome = $2 WHERE event_id = $1', [event.event_id, state]);
            return { duplicate: false, outcome: state, task_id: row.id };
        });
        // The attempt ended: the engine decides what happens next. It runs outside the transaction, because a
        // follow-up starts a Run job. A failure here is logged, not fatal: the delivery is applied, and the decision
        // is made again by the fallback (the read of Run after 10 quiet minutes).
        if (!applied.duplicate) {
            try { await tasks.afterEnd(applied.task_id, jobId); } catch (err) { log.warn(`[Codes] task ${applied.task_id} decision failed: ${err.message}`); }
        }
        return applied;
    }

    const router = express.Router();
    router.post('/', express.raw({ type: () => true, limit: '256kb' }), async (req, res) => {
        const ctx = http.requestContext(req.headers);
        const problem = (status, code, detail) => http.sendProblem(res, status, code, { detail, ctx });
        if (req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers['cf-connecting-ip']) return problem(403, 'codes.internal_only', 'internal route');
        if (!secrets.length) return problem(503, 'codes.events_disabled', 'CODES_EVENTS_SECRET is not set');
        const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        let delivery = null;
        for (const secret of secrets) { delivery = parseDelivery(raw, req.headers, secret, { requireV2: true, now: now() }); if (delivery) break; }
        if (!delivery) { stats.refused++; return problem(401, 'codes.bad_signature', 'X-OpenVibe-Signature-V2 does not verify or is outside the replay window'); }
        const event = delivery.event;
        if (!event || !EVENT_ID_RE.test(String(event.event_id || '')) || typeof event.event_type !== 'string') {
            stats.refused++;
            return problem(400, 'codes.bad_delivery', 'body must be { event: <envelope>, seq }');
        }
        stats.received++;
        stats.last_at = new Date(now()).toISOString();

        if (accountDataLib.TOPICS.includes(event.event_type)) {
            let outcome;
            try { outcome = await accountData.apply(event, { send: accountSend }); } catch (err) {
                stats.failed++;
                log.error(`[Codes] account event ${event.event_id} failed:`, err.message);
                return problem(503, 'codes.event_failed', 'processing failed; it will be retried');
            }
            if (String(outcome).startsWith('ignored:')) stats.ignored++; else stats.applied++;
            return res.json({ event_id: event.event_id, outcome });
        }

        if (GITHUB_TOPICS.includes(event.event_type)) {
            let claimed = false;
            const claimedAt = store.iso();
            try {
                // Claim the delivery before processing, but don't hold the inbox transaction across the Run
                // request. Stop and Run receipts can commit while a wake is waiting for that response.
                const inserted = await db.maybe(
                    `INSERT INTO codes_events_inbox (event_id, event_type, task_id, outcome, processed_at)
                     VALUES ($1, $2, NULL, 'wake', $3::timestamptz) ON CONFLICT (event_id) DO NOTHING RETURNING event_id`,
                    [event.event_id, event.event_type, claimedAt],
                );
                claimed = !!inserted;
                const retryOnly = !inserted;
                if (retryOnly) {
                    const recovered = await db.maybe(`UPDATE codes_events_inbox SET outcome = 'wake', processed_at = $2::timestamptz
                        WHERE event_id = $1 AND (outcome = 'wake_unknown' OR (outcome = 'wake' AND processed_at <= $3::timestamptz))
                        RETURNING event_id`, [event.event_id, claimedAt, new Date(store.now() - 45_000).toISOString()]);
                    if (!recovered) {
                        const seen = await db.maybe('SELECT outcome FROM codes_events_inbox WHERE event_id = $1', [event.event_id]);
                        if (seen?.outcome === 'wake' || seen?.outcome === 'wake_unknown') return problem(503, 'codes.event_pending', 'the same wake is still being confirmed');
                        stats.duplicates++;
                        return res.json({ event_id: event.event_id, duplicate: true, outcome: null });
                    }
                    claimed = true;
                }
                // A merge is also a race's implicit judgement. Run that separate handler only on the original delivery.
                let raceResult = null;
                if (races && !retryOnly) {
                    try { raceResult = await races.handleGithubEvent(event); }
                    catch (err) { log.warn(`[Codes] race judgement for ${event.event_id} failed: ${String(err && err.message).slice(0, 200)}`); }
                }
                const result = bindings ? await bindings.handleGithubEvent(event)
                    : { outcome: raceResult && String(raceResult.outcome).startsWith('race:') ? raceResult.outcome : 'ignored:no_bindings' };
                const retry = result.retry || result.outcome === 'ignored:fix_unknown';
                await db.exec("UPDATE codes_events_inbox SET outcome = $2 WHERE event_id = $1 AND outcome = 'wake' AND processed_at = $3::timestamptz",
                    [event.event_id, retry ? 'wake_unknown' : result.outcome, claimedAt]);
                if (retry && result.outcome === 'ignored:fix_waiting') return problem(503, 'codes.wake_waiting', 'The earlier wake is still settling; this delivery remains separate and will be retried');
                if (retry) return problem(503, 'codes.wake_unconfirmed', 'Run did not confirm the wake; retrying keeps the same task');
                if (String(result.outcome).startsWith('ignored:')) stats.ignored++; else stats.applied++;
                return res.json({ event_id: event.event_id, duplicate: false, outcome: result.outcome,
                    ...(result.followed_up?.length ? { task_ids: result.followed_up } : {}),
                    ...(raceResult?.race_ids?.length ? { races: raceResult.race_ids } : {}) });
            } catch (err) {
                if (claimed) await db.exec("UPDATE codes_events_inbox SET outcome = 'wake_unknown' WHERE event_id = $1 AND outcome = 'wake' AND processed_at = $2::timestamptz",
                    [event.event_id, claimedAt]).catch(() => {});
                stats.failed++;
                log.error(`[Codes] github event ${event.event_id} (${event.event_type}) failed:`, err.message);
                return problem(503, 'codes.event_failed', 'processing failed; it will be retried');
            }
        }

        if (!RUN_TOPICS.includes(event.event_type)) {
            const result = await ignore(event, 'ignored:type');
            if (result.duplicate) stats.duplicates++; else stats.ignored++;
            return res.json({ event_id: event.event_id, duplicate: result.duplicate, outcome: result.outcome });
        }

        let result;
        try { result = await handleRun(event); } catch (err) {
            stats.failed++;
            log.error(`[Codes] event ${event.event_id} (${event.event_type}) failed:`, err.message);
            return problem(503, 'codes.event_failed', 'processing failed; it will be retried');
        }
        if (result.duplicate) { stats.duplicates++; return res.json({ event_id: event.event_id, duplicate: true, outcome: null }); }
        if (String(result.outcome).startsWith('ignored:')) stats.ignored++; else stats.applied++;
        return res.json({ event_id: event.event_id, duplicate: false, outcome: result.outcome, ...(result.task_id ? { task_id: result.task_id } : {}) });
    });

    return { router, topics: TOPICS, runTopics: RUN_TOPICS, githubTopics: GITHUB_TOPICS, stats: () => ({ ...stats, enabled: secrets.length > 0 }) };
}

/** Create any missing subscription for `topics` at Events (idempotent; retried in the background at boot). */
function startSubscriptions(opts = {}) {
    const config = opts.config || {};
    const events = config.events || {};
    const oauth = config.oauth || {};
    const port = opts.port != null ? opts.port : config.port;
    const secret = opts.secret != null ? opts.secret : (events.secrets && events.secrets[0]) || '';
    const eventsUrl = opts.eventsUrl != null ? opts.eventsUrl : events.url;
    const networkInternalUrl = opts.networkInternalUrl || config.networkInternalUrl;
    const clientId = opts.clientId || oauth.clientId;
    const clientSecret = opts.clientSecret || oauth.clientSecret;
    const drill = opts.drill != null ? opts.drill : config.drill;
    const topics = opts.topics || TOPICS;
    const fetchImpl = opts.fetchImpl || globalThis.fetch;
    const log = opts.log || console;
    if (!eventsUrl || !secret || !clientSecret || drill || process.env.CODES_EVENTS_SUBSCRIBE === '0') return null;
    const base = String(eventsUrl).replace(/\/+$/, '');
    const endpoint = opts.endpoint || events.endpoint || `http://127.0.0.1:${port}/internal/events`;
    const tokens = serviceAuth.createTokenClient({
        tokenUrl: `${networkInternalUrl}/oauth/token`, clientId, clientSecret,
        audience: 'openvibe.events', scope: 'events.subscription.manage', fetchImpl,
    });
    const call = async (method, path, body) => {
        const res = await fetchImpl(`${base}${path}`, {
            method, headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(await tokens.authHeaders()) },
            body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15_000),
        });
        const json = await res.json().catch(() => ({}));
        return { status: res.status, ok: res.ok, body: json };
    };
    const attempt = async () => {
        const listed = await call('GET', '/api/v1/subscriptions');
        if (!listed.ok) throw new Error(`listing subscriptions: ${listed.status}`);
        const mine = (listed.body.subscriptions || []).filter((s) => s.endpoint === endpoint);
        for (const topic of topics) {
            if (mine.some((s) => s.topic_pattern === topic)) continue;
            const r = await call('POST', '/api/v1/subscriptions', { topic_pattern: topic, endpoint, secret });
            if (!r.ok && r.status !== 409) throw new Error(`subscribing to ${topic}: ${r.status} ${r.body.code || ''}`);
            if (r.ok) log.log(`[Events consumer] subscription created: ${r.body.id} (${topic} to ${endpoint})`);
        }
    };
    const delays = [0, 10_000, 60_000, 5 * 60_000, 15 * 60_000];
    let i = 0;
    let timer = null;
    let stopped = false;
    const run = () => {
        timer = null;
        if (stopped) return;
        attempt().catch((err) => {
            if (stopped) return;
            if (++i < delays.length) { timer = setTimeout(run, delays[i]); if (timer.unref) timer.unref(); }
            else log.warn('[Events consumer] subscriptions not created:', err.message);
        });
    };
    timer = setTimeout(run, delays[0]); if (timer.unref) timer.unref();
    return { topics, endpoint, stop() { stopped = true; if (timer) clearTimeout(timer); timer = null; } };
}

module.exports = { createEventsConsumer, startSubscriptions, RUN_TOPICS, GITHUB_TOPICS, TOPICS, EVENT_ID_RE };
