'use strict';
/**
 * The task bridge over the API (plan new 268; server/domain/task-bridge.js), off unless CODES_TASK_BRIDGE_ENABLED=1
 * (otherwise every route answers 404; switched on without CODES_TASK_BRIDGE_SECRET, 503). Owner-scoped: the person's
 * own session here, or their own Network token as a Bearer (what their worker on their machine holds). A session
 * cookie from another site names nobody. The owner is verified first, and the budgets count that verified owner
 * (req.principal), never the address or an unverified token.
 *
 *   POST /bridge/tasks                 { kind, role, instruction, allowed_paths?, idempotency_key? } → { task } (201, 200 on a retry)
 *   GET  /bridge/tasks?before=         → { pending, history, next, counts: { queued, claimed, completed, unverified, blocked }, max_leases }
 *                                        every open task; finished ones a page at a time (next is the following page's before)
 *   GET  /bridge/notices               → { notices: [{ id, kind }] }        only ids and kinds, never a body
 *   POST /bridge/claim                 { max?, request_id } → { leases: [{ id, kind, revision, claim, lease_expires_at, live }], active, max_leases, replayed }
 *                                        a retry with the same request_id answers the same receipt (replayed: true)
 *   POST /bridge/tasks/:id/body        { claim } → { id, kind, revision, role, instruction, allowed_paths }
 *   POST /bridge/tasks/:id/progress    { claim, revision (integer), note?, request_id } → { id, revision, lease_expires_at }
 *   POST /bridge/tasks/:id/result      { claim, revision (integer), status, summary?, evidence: { model, effort?, run_ref }, request_id }
 *   GET  /bridge/harnesses             → { harnesses, schedule: { owner, instance }, max }   what each connected harness
 *                                        announced (bridge-harnesses.js): features, resume, transport, the schedule's owner
 *   DELETE /bridge/harnesses/:instance → { instance, removed, schedule_released }   the owner takes one off the list
 *
 * A claim travels only in a request body, never in a URL, and is never logged.
 */
const express = require('express');
const { http } = require('openvibe-contracts');
const { asyncRouter } = require('./router');

const USER = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const BRT = /^brt_[0-9A-HJKMNP-TV-Z]{26}$/;

/**
 * The person a Bearer header names: their own Network token (issuer Network, audience openvibe.network or
 * openvibe.codes), else null. A Dock token, a delegated token or a service token names nobody here.
 */
/**
 * The one answer to "is the bridge serving?", asked by the API, the MCP endpoint and discovery alike:
 * 'off' (not switched on: not found), 'unconfigured' (on without a 32+ character secret: 503, never advertised), 'on'.
 */
function bridgeState(config) {
    const tb = (config && config.taskBridge) || {};
    if (tb.enabled !== true) return 'off';
    return typeof tb.secret === 'string' && tb.secret.length >= 32 ? 'on' : 'unconfigured';
}

async function bearerSubject({ config, keys }, header) {
    const h = String(header || '');
    if (!h.startsWith('Bearer ') || !keys) return null;
    try {
        if (!keys.loaded()) await keys.ensure();
        const v = await keys.verifyUser(h.slice(7).trim(), { issuer: config.networkIssuer, audience: [config.oauth.sessionAudience, config.serviceAudience] });
        const subject = v.ok && typeof v.claims.subject_id === 'string' ? v.claims.subject_id : null;
        return USER.test(subject || '') ? subject : null;
    } catch { return null; }
}

function createTaskBridgeApi({ config, keys, bridge, harnesses, actorLimits, log = console }) {
    const r = asyncRouter();
    const json = express.json({ limit: '32kb' });
    // A new task may be as large as its limits allow: 8000 characters of instruction and 50 paths of 300, each character
    // up to 6 bytes as a JSON \u escape (about 140 kB), so the largest valid task is never refused by size.
    const taskJson = express.json({ limit: '160kb' });
    const problem = (req, res, status, code, detail) => http.sendProblem(res, status, code, { detail, ctx: req.ov });
    const pass = (req, res, next) => next();
    const writes = actorLimits ? actorLimits.budget('codes.bridge.write') : pass;
    const reads = actorLimits ? actorLimits('codes.read') : pass;

    r.use('/bridge', (req, res, next) => {
        const state = bridgeState(config);
        if (state === 'off') return problem(req, res, 404, 'not_found', 'no such page');
        if (state === 'unconfigured') return problem(req, res, 503, 'bridge.unconfigured', 'the task bridge is switched on without its secret');
        return next();
    });

    const sameOrigin = (req) => {
        const origin = req.get('origin');
        if (!origin) return true;
        try { return new URL(origin).origin === new URL(config.baseUrl).origin; } catch { return false; }
    };
    async function subjectOf(req) {
        const header = String(req.headers.authorization || '');
        if (header.startsWith('Bearer ') && keys) return await bearerSubject({ config, keys }, header);
        return sameOrigin(req) && req.viewer && req.viewer.kind === 'user' && USER.test(req.viewer.subject || '') ? req.viewer.subject : null;
    }
    /**
     * The verified owner, before any budget or body: the budgets that follow count req.principal (this person), so one
     * person's worker spends only their own budget, whoever shares the address.
     */
    const owner = async (req, res, next) => {
        const subject = await subjectOf(req);
        if (!subject) return problem(req, res, 401, 'auth.required', 'sign in, or send your OpenVibe token as a Bearer');
        if (req.params.id !== undefined && !BRT.test(req.params.id)) return problem(req, res, 404, 'bridge.not_found', 'no such task of yours');
        req.principal = { sub: `user:${subject}`, subject, via: 'user', owner: true };
        return next();
    };
    /** Run fn(subject) for the verified owner; a domain error is its own problem, anything else a plain 500. */
    const as = (fn) => async (req, res) => {
        const subject = req.principal && req.principal.owner ? req.principal.subject : null;
        if (!subject) return problem(req, res, 401, 'auth.required', 'sign in, or send your OpenVibe token as a Bearer');
        res.set('Cache-Control', 'private, no-store');
        try { return await fn(subject, req, res); } catch (e) {
            if (!e || !e.code || !String(e.code).startsWith('bridge.')) { log.warn(`[Codes] bridge: ${String(e && e.message).slice(0, 160)}`); return problem(req, res, 500, 'bridge.failed', 'that did not work'); }
            return problem(req, res, e.status || 422, e.code, String(e.message).slice(0, 300));
        }
    };
    const body = (req) => req.body || {};

    r.post('/bridge/tasks', owner, writes, taskJson, as(async (subject, req, res) => {
        const out = await bridge.add(subject, body(req));
        if (out.created) log.info && log.info(`[Codes] bridge: ${subject} queued ${out.task.id} (${out.task.kind})`);
        return res.status(out.created ? 201 : 200).json(out);
    }));
    r.get('/bridge/tasks', owner, reads, as(async (subject, req, res) => res.json(await bridge.list(subject, { before: typeof req.query.before === 'string' ? req.query.before : undefined }))));
    r.get('/bridge/notices', owner, reads, as(async (subject, req, res) => res.json(await bridge.notices(subject))));
    r.post('/bridge/claim', owner, writes, json, as(async (subject, req, res) => {
        const b = body(req);
        return res.json(await bridge.claim(subject, { max: b.max, request_id: b.request_id }));
    }));
    r.post('/bridge/tasks/:id/body', owner, reads, json, as(async (subject, req, res) => res.json(await bridge.body(subject, req.params.id, body(req).claim))));
    r.post('/bridge/tasks/:id/progress', owner, writes, json, as(async (subject, req, res) => res.json(await bridge.progress(subject, req.params.id, body(req)))));
    r.post('/bridge/tasks/:id/result', owner, writes, json, as(async (subject, req, res) => {
        const out = await bridge.submit(subject, req.params.id, body(req));
        log.info && log.info(`[Codes] bridge: ${req.params.id} ${out.state} at revision ${out.revision}`);
        return res.json(out);
    }));
    if (harnesses) {
        r.get('/bridge/harnesses', owner, reads, as(async (subject, req, res) => res.json(await harnesses.list(subject))));
        r.delete('/bridge/harnesses/:instance', owner, writes, as(async (subject, req, res) => res.json(await harnesses.forget(subject, req.params.instance))));
    }
    return r;
}

module.exports = { createTaskBridgeApi, bearerSubject, bridgeState };
