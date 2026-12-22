'use strict';
/**
 * The task bridge over the API (plan new 268; server/domain/task-bridge.js), off unless CODES_TASK_BRIDGE_ENABLED=1
 * (otherwise every route answers 404). Owner-scoped: the person's own session here, or their own Network token as a
 * Bearer (what their worker on their machine holds). A session cookie from another site names nobody.
 *
 *   POST /bridge/tasks                 { kind, role, instruction, allowed_paths?, idempotency_key? } → { task } (201, 200 on a retry)
 *   GET  /bridge/tasks                 → { tasks, counts: { queued, claimed, completed, unverified, blocked }, max_leases }
 *   GET  /bridge/notices               → { notices: [{ id, kind }] }        only ids and kinds, never a body
 *   POST /bridge/claim                 { max?, request_id } → { leases: [{ id, kind, revision, claim, lease_expires_at }], active, max_leases }
 *   POST /bridge/tasks/:id/body        { claim } → { id, kind, revision, role, instruction, allowed_paths }
 *   POST /bridge/tasks/:id/progress    { claim, revision, note?, request_id } → { id, revision, lease_expires_at }
 *   POST /bridge/tasks/:id/result      { claim, revision, status, summary?, evidence: { model, effort?, run_ref }, request_id }
 *
 * A claim travels only in a request body, never in a URL, and is never logged.
 */
const express = require('express');
const { http } = require('openvibe-contracts');
const { asyncRouter } = require('./router');

const USER = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const BRT = /^brt_[0-9A-HJKMNP-TV-Z]{26}$/;

function createTaskBridgeApi({ config, keys, bridge, actorLimits, log = console }) {
    const r = asyncRouter();
    const json = express.json({ limit: '32kb' });
    const problem = (req, res, status, code, detail) => http.sendProblem(res, status, code, { detail, ctx: req.ov });
    const writes = actorLimits ? actorLimits.budget('codes.bridge.write') : (req, res, next) => next();
    const reads = actorLimits ? actorLimits.reads('codes.read') : (req, res, next) => next();

    r.use('/bridge', (req, res, next) => (config.taskBridge && config.taskBridge.enabled ? next() : problem(req, res, 404, 'not_found', 'no such page')));

    const sameOrigin = (req) => {
        const origin = req.get('origin');
        if (!origin) return true;
        try { return new URL(origin).origin === new URL(config.baseUrl).origin; } catch { return false; }
    };
    async function subjectOf(req) {
        const header = String(req.headers.authorization || '');
        if (header.startsWith('Bearer ') && keys) {
            try {
                if (!keys.loaded()) await keys.ensure();
                const v = await keys.verifyUser(header.slice(7).trim(), { issuer: config.networkIssuer, audience: [config.oauth.sessionAudience, config.serviceAudience] });
                const subject = v.ok && typeof v.claims.subject_id === 'string' ? v.claims.subject_id : null;
                return USER.test(subject || '') ? subject : null;
            } catch { return null; }
        }
        return sameOrigin(req) && req.viewer && req.viewer.kind === 'user' && USER.test(req.viewer.subject || '') ? req.viewer.subject : null;
    }
    /** Run fn(subject) for the signed-in owner; a domain error is its own problem, anything else a plain 500. */
    const as = (fn) => async (req, res) => {
        const subject = await subjectOf(req);
        if (!subject) return problem(req, res, 401, 'auth.required', 'sign in, or send your OpenVibe token as a Bearer');
        if (req.params.id !== undefined && !BRT.test(req.params.id)) return problem(req, res, 404, 'bridge.not_found', 'no such task of yours');
        res.set('Cache-Control', 'private, no-store');
        try { return await fn(subject, req, res); } catch (e) {
            if (!e || !e.code || !String(e.code).startsWith('bridge.')) { log.warn(`[Codes] bridge: ${String(e && e.message).slice(0, 160)}`); return problem(req, res, 500, 'bridge.failed', 'that did not work'); }
            return problem(req, res, e.status || 422, e.code, String(e.message).slice(0, 300));
        }
    };
    const body = (req) => req.body || {};

    r.post('/bridge/tasks', writes, json, as(async (subject, req, res) => {
        const out = await bridge.add(subject, body(req));
        if (out.created) log.info && log.info(`[Codes] bridge: ${subject} queued ${out.task.id} (${out.task.kind})`);
        return res.status(out.created ? 201 : 200).json(out);
    }));
    r.get('/bridge/tasks', reads, as(async (subject, req, res) => res.json(await bridge.list(subject))));
    r.get('/bridge/notices', reads, as(async (subject, req, res) => res.json(await bridge.notices(subject))));
    r.post('/bridge/claim', writes, json, as(async (subject, req, res) => {
        const b = body(req);
        return res.json(await bridge.claim(subject, { max: b.max, request_id: b.request_id }));
    }));
    r.post('/bridge/tasks/:id/body', json, as(async (subject, req, res) => res.json(await bridge.body(subject, req.params.id, body(req).claim))));
    r.post('/bridge/tasks/:id/progress', writes, json, as(async (subject, req, res) => res.json(await bridge.progress(subject, req.params.id, body(req)))));
    r.post('/bridge/tasks/:id/result', writes, json, as(async (subject, req, res) => {
        const out = await bridge.submit(subject, req.params.id, body(req));
        log.info && log.info(`[Codes] bridge: ${req.params.id} ${out.state} at revision ${out.revision}`);
        return res.json(out);
    }));
    return r;
}

module.exports = { createTaskBridgeApi };
