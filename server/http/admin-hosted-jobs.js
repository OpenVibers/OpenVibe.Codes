'use strict';

/**
 * Hosted coding jobs, the owner's API (plan 271): jobs on OpenVibe's own Run workers, each with a budget that is
 * enforced and a bill that is reconciled (server/domain/hosted-jobs.js). The owner alone uses it; a job is always the
 * owner's own, in a project of theirs. CODES_HOSTED_JOBS off stops new jobs only: the jobs already started are still
 * listed, stopped and settled.
 *
 *   GET  /api/v1/admin/hosted-jobs              { enabled, max_usd, max_minutes, jobs: [...] }
 *   POST /api/v1/admin/hosted-jobs              { idempotency_key, project, repo, prompt, agent?, budget: { usd, minutes? } }
 *        → 201 the new job · 200 the job this key already started (a retry) · 202 sent, but Run's answer was lost:
 *          the same request again finds the job
 *   POST /api/v1/admin/hosted-jobs/:id/stop     the job, its stop recorded (and sent to Run once Run has named the job)
 *   POST /api/v1/admin/hosted-jobs/:id/settle   the job, with where it ran and its versioned receipt
 */
const express = require('express');
const contracts = require('openvibe-contracts');
const { asyncRouter } = require('./router');
const { view } = require('../domain/hosted-jobs');

const OWNER_ONLY = 'Hosted jobs are the owner\'s. Your OpenVibe account does not have the owner rank.';

function createAdminHostedJobs({ config, hostedJobs }) {
    const api = asyncRouter();
    const json = express.json({ limit: '64kb' });
    const problem = (req, res, status, code, detail) => contracts.http.sendProblem(res, status, code, { detail, ctx: req.ov });
    const signedIn = (req) => req.viewer && req.viewer.kind === 'user' && req.viewer.subject;
    const isOwner = (req) => signedIn(req) && req.viewer.role === 'owner';
    const sameOrigin = (req) => {
        const origin = req.get('origin');
        if (!origin) return true;
        try { return new URL(origin).origin === new URL(config.baseUrl).origin; } catch { return false; }
    };
    const gate = (req, res) => {
        if (!signedIn(req)) { problem(req, res, 401, 'auth.required', 'sign in to see hosted jobs'); return false; }
        if (!isOwner(req)) { problem(req, res, 403, 'codes.hosted_owner_only', OWNER_ONLY); return false; }
        if (req.method !== 'GET' && !sameOrigin(req)) { problem(req, res, 403, 'cross_site', 'cross-site posts are refused'); return false; }
        return true;
    };
    const failed = (req, res, e) => problem(req, res, Number(e && e.status) || 503, (e && e.code) || 'codes.hosted_error', String((e && e.message) || 'the hosted job failed').slice(0, 300));

    api.use('/admin/hosted-jobs', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

    api.get('/admin/hosted-jobs', async (req, res) => {
        if (!gate(req, res)) return;
        const h = config.hosted || {};
        const jobs = (await hostedJobs.list(50)).filter((r) => r.subject === req.viewer.subject).map(view);
        return res.json({ enabled: !!h.enabled, max_usd: Number(h.maxUsd), max_minutes: Number(h.maxMinutes), jobs });
    });

    api.post('/admin/hosted-jobs', json, async (req, res) => {
        if (!gate(req, res)) return;
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        try {
            const { row, created } = await hostedJobs.start({ subject: req.viewer.subject, key: b.idempotency_key, project: b.project, repo: b.repo, prompt: b.prompt, agent: b.agent || undefined, budget: b.budget });
            const status = row.state === 'submit_unknown' ? 202 : created ? 201 : 200;
            return res.status(status).json({ ...view(row), created: Boolean(created) });
        } catch (e) { return failed(req, res, e); }
    });

    // Stop and settle work whether or not the switch is on: off stops new jobs, never the ones already running.
    api.post('/admin/hosted-jobs/:id/stop', async (req, res) => {
        if (!gate(req, res)) return;
        try {
            return res.json(view(await hostedJobs.stop(String(req.params.id).slice(0, 64), req.viewer.subject)));
        } catch (e) { return failed(req, res, e); }
    });

    api.post('/admin/hosted-jobs/:id/settle', async (req, res) => {
        if (!gate(req, res)) return;
        try {
            return res.json(view(await hostedJobs.settle(String(req.params.id).slice(0, 64), req.viewer.subject)));
        } catch (e) { return failed(req, res, e); }
    });

    return { api };
}

module.exports = { createAdminHostedJobs };
