'use strict';

/**
 * The Dock's agent view (Dock plan 2026-10-30, K-D3; Agent Streams S1): the signed-in person's own agent desk stream,
 * for the Dock that Shared draws on every OpenVibe site.
 *
 *   GET  /api/v1/me/agent-view          → { agent }   the live stream, with a view ticket, or the last one as a still
 *   GET  /api/v1/me/agent-view/frame    → the last frame (JPEG or WebP), the picture when nothing is live
 *   POST /api/v1/me/agent-view/pause    → { agent }   { paused } → Live's pause (S5)
 *   POST /api/v1/me/agent-view/curtain  → { agent }   { up } → Live's curtain, raised as the owner's own button
 *   POST /api/v1/me/agent-view/mute     → { agent }   { muted } → Live's voice mute (S5)
 *   POST /api/v1/me/agent-view/end      → { agent }   Live's end
 *   POST /api/v1/me/agent-view/wipe     → { agent, outcome, stream_id, wipe_request_id } on acceptance
 *                                          202 with outcome unknown if Live did not confirm acceptance (S6)
 *
 * The person's own token does all of it, passed through to OpenVibe.Live: Codes mints the view ticket server-side
 * (Agent Streams S1: an iframe on another site has no Live cookie), and Live decides — the stream is theirs, so the
 * owner's rules apply and nobody else's stream is ever in an answer. Codes holds no token of its own here and keeps
 * nothing.
 *
 * These four routes are the only ones in this API that answer another site's page: the Dock loads from whichever
 * OpenVibe site the person is on. So they carry `Access-Control-Allow-Origin: *` — no credentials, no cookie, the
 * person's bearer is the key, and a page that does not hold it reads nothing.
 *
 * The step (S2's `live.agent-stream-step@1`) is not in S1: there is no `step` field here, and the Dock shows none
 * until Live serves them.
 */
const express = require('express');
const { http } = require('openvibe-contracts');
const { asyncRouter } = require('./router');

const AGENT = /^ags_[0-9A-HJKMNP-TV-Z]{26}$/;
const CORS_HEADERS = 'authorization, content-type';
const WIPE_REQUEST = /^wrq_[a-f0-9]{12}$/;
const PRIVATE_WIPE_RECEIPT = /wrp_[a-f0-9]{18}/gi;
const publicWipeId = (value) => typeof value === 'string' && WIPE_REQUEST.test(value) ? value : null;

function wipeInstant(value) {
    if (typeof value !== 'string') return null;
    // Older Live rows can store a UTC SQL timestamp without an explicit offset.
    if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value)) value = value.replace(' ', 'T') + 'Z';
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return null;
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function wipeOf(row) {
    const id = publicWipeId(row?.plays_wipe_request_id);
    const requested = wipeInstant(row?.plays_wipe_requested_at);
    if (id && requested) {
        // Live preserves the last successful stamp while a newer request is pending.
        return { wipe_request_id: id, wipe_requested_at: requested, wiped_at: null };
    }
    const wiped = wipeInstant(row?.plays_wiped_at);
    if (id && row.plays_wipe_requested_at === null && wiped) {
        return { wipe_request_id: id, wipe_requested_at: null, wiped_at: wiped };
    }
    // Older/partial rows and bare timestamps never establish the identity of a reset.
    return { wipe_request_id: null, wipe_requested_at: null, wiped_at: null };
}

function createAgentView({ config, sso, actorLimits, fetchImpl = (...a) => fetch(...a), log = console }) {
    const r = asyncRouter();
    const json = express.json({ limit: '4kb' });
    const problem = (req, res, status, code, detail) => http.sendProblem(res, status, code, { detail, ctx: req.ov });
    const signedIn = (req) => !!(req.viewer && req.viewer.kind === 'user' && req.viewer.subject);
    const bearerOf = (req) => {
        const h = String(req.get('authorization') || '');
        return h.startsWith('Bearer ') ? h.slice(7).trim() : '';
    };
    const liveBase = () => String((config.live && config.live.url) || 'https://openvibe.live').replace(/\/+$/, '');

    /** One call to Live with the person's own token. Its own deadline: the Dock must not hang on a slow Live. */
    async function live(token, path, init = {}) {
        const res = await fetchImpl(`${liveBase()}${path}`, {
            ...init,
            headers: {
                accept: 'application/json',
                authorization: `Bearer ${token}`,
                ...(init.body ? { 'content-type': 'application/json' } : {}),
                ...(init.headers || {}),
            },
            signal: AbortSignal.timeout(8000),
        });
        return res;
    }

    /** The live stream if one is up, else the newest one; null when the person has never published one. */
    async function streamOf(token) {
        let res;
        try {
            res = await live(token, '/api/streams/agent/mine');
        } catch (e) {
            throw Object.assign(new Error(`OpenVibe.Live did not answer: ${e.message}`), { status: 502, code: 'agent_view.unavailable' });
        }
        if (!res.ok) throw Object.assign(new Error(`OpenVibe.Live answered ${res.status}`), { status: res.status === 401 ? 401 : 502, code: 'agent_view.unavailable' });
        const body = await res.json().catch(() => null);
        const rows = body && Array.isArray(body.streams) ? body.streams : [];
        if (!rows.length) return null;
        return rows.find((s) => s && s.state === 'live') || rows[0];
    }

    /** A view ticket while the stream is not ended; the embed needs one for a private or unlisted stream. */
    async function ticketOf(token, row) {
        if (!row || row.state === 'ended') return { ticket: null, expiresAt: null };
        try {
            const res = await live(token, `/api/streams/agent/${encodeURIComponent(row.id)}/view-ticket`, { method: 'POST', body: '{}' });
            if (!res.ok) return { ticket: null, expiresAt: null };
            const body = await res.json().catch(() => null);
            return { ticket: body && typeof body.ticket === 'string' ? body.ticket : null, expiresAt: (body && body.expires_at) || null };
        } catch { return { ticket: null, expiresAt: null }; }
    }

    /**
     * What the Dock reads. The embed's address is built here from the stream's id and the ticket, never from a URL in
     * Live's answer, so a foreign address can never end up in the Dock's frame.
     */
    function present(row, { ticket, expiresAt }, observeWipe = true) {
        if (!row || !AGENT.test(String(row.id || ''))) return null;
        return {
            // S5: the pause and the voice's mute, shown by the Dock's four controls.
            paused: !!row.paused,
            paused_by: row.paused_by || null,
            paused_by_role: row.paused_by_role || null,
            mode: row.mode || 'watch',
            id: row.id,
            state: row.state,
            title: row.title,
            task: row.task && typeof row.task === 'object' ? row.task : null,
            // Live's S2 list already includes the newest step. Older Live deployments omit it.
            current_step: row.current_step && typeof row.current_step.title === 'string'
                ? { title: row.current_step.title.slice(0, 120), status: ['started', 'passed', 'failed', 'skipped'].includes(row.current_step.status) ? row.current_step.status : 'started' }
                : null,
            curtain: { up: !!(row.curtain && row.curtain.up) },
            viewers: Number(row.viewers) || 0,
            worked_seconds: Number(row.worked_seconds) || 0,
            visibility: row.visibility,
            started_at: row.started_at || null,
            ended_at: row.ended_at || null,
            page_url: typeof row.page_url === 'string' && row.page_url.startsWith('https://openvibe.live/') ? row.page_url : `https://openvibe.live/@${encodeURIComponent(row.channel || 'you')}/agents/${row.id}`,
            // The player, with the view ticket Codes just minted. It is in the address and nowhere else in the answer.
            embed_url: ticket ? `https://openvibe.live/embed/agent/${row.id}?vt=${encodeURIComponent(ticket)}` : null,
            // Only the latest public request and its own state; never the desk receipt.
            ...wipeOf(observeWipe ? row : null),
            // The picture when nothing is live: Codes serves it, because an <img> cannot carry the person's token.
            last_frame_url: row.last_frame_url ? `${String(config.baseUrl).replace(/\/+$/, '')}/api/v1/me/agent-view/frame` : null,
        };
    }

    /** Live's voice state: the mute and the mode, for the Dock's Mute control. Null when Live does not answer. */
    async function voiceOf(token, row) {
        try {
            const res = await live(token, `/api/streams/agent/${encodeURIComponent(row.id)}/voice`);
            if (!res.ok) return null;
            const body = await res.json().catch(() => null);
            return body && body.voice ? body.voice : null;
        } catch { return null; }
    }

    async function viewOf(token) {
        const row = await streamOf(token);
        if (!row) return null;
        const [ticket, voice] = await Promise.all([ticketOf(token, row), voiceOf(token, row)]);
        const out = present(row, ticket);
        if (out) {
            out.voice_muted = !!(voice && voice.muted);
            out.mode = (voice && voice.mode) || out.mode;
        }
        return out;
    }

    // ── CORS: this one part of the API answers every site's Dock ──
    r.use('/me/agent-view', (req, res, next) => {
        res.set('Access-Control-Allow-Origin', '*');
        res.set('Cache-Control', 'no-store');
        if (req.method === 'OPTIONS') {
            res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
            res.set('Access-Control-Allow-Headers', CORS_HEADERS);
            res.set('Access-Control-Max-Age', '600');
            return res.status(204).end();
        }
        return next();
    });

    // ── The Dock's read-only token (Companion's one-click sign-in) ──
    // The panel holds a Network token with the private `<network>/dock` issuer, which the SSO middleware rightly
    // refuses as a session. The two GET routes below are the only ones that accept it, and only with `agent.view`;
    // the person it names is the caller, with read rights. Every POST stays the owner's own session.
    const dockReader = async (req, res, next) => {
        if (signedIn(req)) return next();
        const v = await sso.dockViewer(bearerOf(req));
        if (v.viewer) {
            req.viewer = v.viewer;      // the person, for the actor limit and the handlers
            req.dock = true;
        } else if (v.status === 403) {
            req.dockReadDenied = v;     // a verified Dock token without agent.view
        }
        return next();
    };

    // A Dock token on a write is a 403 with the way to do it, never a 401: the panel is signed in, it is just read-only.
    const dockWrite = async (req, res, next) => {
        if (signedIn(req)) return next();
        const v = await sso.dockViewer(bearerOf(req));
        if (v.viewer || v.status === 403) {
            return problem(req, res, 403, 'auth.read_only', 'the side panel shows the agent; its buttons open openvibe.codes');
        }
        return next();
    };

    /** The read routes' answer for a caller who is neither a session nor a Dock reader; true when it answered. */
    const refusedRead = (req, res) => {
        if (req.dockReadDenied) return !!problem(req, res, 403, 'auth.scope', 'this sign-in is not allowed to see your agent');
        if (!signedIn(req)) return !!problem(req, res, 401, 'auth.required', 'sign in to see your agent');
        return false;
    };

    /** The person's token to Live: the session's (refreshed once on a 401), or the Dock token as it is. */
    const withViewer = (req, res, fn) => (req.dock ? fn(req.viewer.token) : sso.asViewer(req, res, fn));

    r.get('/me/agent-view', dockReader, actorLimits.reads('codes.read'), async (req, res) => {
        if (refusedRead(req, res)) return undefined;
        try {
            const agent = await withViewer(req, res, (token) => viewOf(token));
            return res.json({ agent });
        } catch (e) {
            if (e && e.status === 401) return problem(req, res, 401, 'auth.required', 'sign in to see your agent');
            log.warn(`[Codes] agent view: ${String(e && e.message).slice(0, 200)}`);
            return problem(req, res, 502, 'agent_view.unavailable', 'OpenVibe.Live did not answer. Try again in a moment.');
        }
    });

    // The last frame: Live serves it to the owner only, so Codes asks with their token and passes the picture on.
    r.get('/me/agent-view/frame', dockReader, actorLimits.reads('codes.read'), async (req, res) => {
        if (refusedRead(req, res)) return undefined;
        let frame = null;
        try {
            frame = await withViewer(req, res, async (token) => {
                const row = await streamOf(token);
                if (!row || !row.last_frame_url) return null;
                // Built here from the stream's id and our own Live base: Codes never fetches an address Live names.
                const out = await fetchImpl(`${liveBase()}/api/streams/agent/${encodeURIComponent(row.id)}/frame`, {
                    headers: { authorization: `Bearer ${token}`, accept: 'image/jpeg, image/webp' }, signal: AbortSignal.timeout(8000),
                });
                if (!out.ok) return null;
                const type = String(out.headers.get('content-type') || '');
                if (!/^image\/(jpeg|webp)$/.test(type)) return null;
                return { type, bytes: Buffer.from(await out.arrayBuffer()) };
            });
        } catch (e) {
            if (e && e.status === 401) return problem(req, res, 401, 'auth.required', 'sign in to see your agent');
            frame = null;
        }
        if (!frame) return problem(req, res, 404, 'agent_view.no_frame', 'There is no still of your agent yet');
        res.set('Content-Type', frame.type).set('Cache-Control', 'private, max-age=10').send(frame.bytes);
        return undefined;
    });

    // Curtain now (the owner's own button: Live lifts it only from the desk, or from here while it is up) and End.
    const control = (name, run) => async (req, res) => {
        if (!signedIn(req)) return problem(req, res, 401, 'auth.required', `sign in to ${name} your agent stream`);
        try {
            const agent = await sso.asViewer(req, res, (token) => run(token));
            return res.json({ agent });
        } catch (e) {
            if (e && e.status === 401) return problem(req, res, 401, 'auth.required', `sign in to ${name} your agent stream`);
            log.warn(`[Codes] agent view ${name}: ${String(e && e.message).slice(0, 200)}`);
            return problem(req, res, 502, 'agent_view.unavailable', 'OpenVibe.Live did not answer. Try again in a moment.');
        }
    };

    // The answer is the view read again, so the Dock paints the curtain Live now reports and, after End, the still.
    const act = (path, body) => async (token) => {
        const row = await streamOf(token);
        if (!row) return null;
        const res = await live(token, `/api/streams/agent/${encodeURIComponent(row.id)}${path}`, { method: 'POST', body: JSON.stringify(body) });
        if (!res.ok) throw Object.assign(new Error(`OpenVibe.Live answered ${res.status} for ${path}`), { status: 502, code: 'agent_view.unavailable' });
        return viewOf(token);
    };

    // S5: pause/resume and mute/unmute. The Dock says which way, so two quick presses cannot race the state.
    const actControl = (name, bodyOf) => async (req) => {
        const token = req.ov && req.ov.token;
        const row = await streamOf(token);
        if (!row) return null;
        const out = await live(token, `/api/streams/agent/${encodeURIComponent(row.id)}/control`, { method: 'POST', body: JSON.stringify(bodyOf(req)) });
        if (!out.ok) throw Object.assign(new Error(`OpenVibe.Live answered ${out.status} for ${name}`), { status: 502, code: 'agent_view.unavailable' });
        return viewOf(token);
    };
    const controlWithBody = (name, run, reply = (res, agent) => res.json({ agent })) => async (req, res) => {
        if (!signedIn(req)) return problem(req, res, 401, 'auth.required', `sign in to ${name} your agent stream`);
        try {
            const result = await sso.asViewer(req, res, (token) => { req.ov = { ...req.ov, token }; return run(req); });
            return reply(res, result);
        } catch (e) {
            if (e && e.status === 401) return problem(req, res, 401, 'auth.required', `sign in to ${name} your agent stream`);
            if (e && e.code && e.status >= 400 && e.status < 500) return problem(req, res, e.status, e.code, e.message);
            log.warn(`[Codes] agent view ${name}: ${String(e && e.message).slice(0, 200)}`);
            return problem(req, res, 502, 'agent_view.unavailable', 'OpenVibe.Live did not answer. Try again in a moment.');
        }
    };

    r.post('/me/agent-view/pause', dockWrite, actorLimits.budget('codes.agent_view.control'), json, controlWithBody('pause', actControl('pause', (req) => ({ control: 'pause', paused: !!(req.body && req.body.paused) }))));
    r.post('/me/agent-view/curtain', dockWrite, actorLimits.budget('codes.agent_view.control'), json, control('curtain', act('/curtain', { up: true, reason: 'manual' })));
    r.post('/me/agent-view/mute', dockWrite, actorLimits.budget('codes.agent_view.control'), json, controlWithBody('mute', actControl('mute', (req) => ({ control: 'mute', muted: !!(req.body && req.body.muted) }))));
    r.post('/me/agent-view/end', dockWrite, actorLimits.budget('codes.agent_view.control'), json, control('end', act('/end', {})));
    // Wipe (S6): stops the chat-plays run and resets its sandbox. Live's control route owns the rules
    // (owner/moderator, logged); the Dock only shows it for a chatplays stream. The request names the
    // stream the person saw (stream_id): a changed, ended or non-chatplays target is refused here,
    // without dispatch — reselecting whatever stream is current could wipe another run.
    r.post('/me/agent-view/wipe', dockWrite, actorLimits.budget('codes.agent_view.control'), json, controlWithBody('wipe', async (req) => {
        const token = req.ov && req.ov.token;
        // The displayed stream id is validated BEFORE any lookup: a wipe that does not name a
        // well-formed target targets nothing, and a vanished stream is refused, never answered 200.
        const want = req.body && typeof req.body.stream_id === 'string' ? req.body.stream_id.trim() : '';
        if (!want) {
            throw Object.assign(new Error('wipe names the stream on screen (stream_id is required)'), { status: 400, code: 'agent_view.stream_required' });
        }
        if (!AGENT.test(want)) {
            throw Object.assign(new Error(`stream_id ${JSON.stringify(want)} is not a stream id`), { status: 400, code: 'agent_view.stream_invalid' });
        }
        const row = await streamOf(token);
        if (!row) {
            throw Object.assign(new Error(`the stream on screen (${want}) no longer exists`), { status: 404, code: 'agent_view.stream_gone' });
        }
        if (want !== row.id) {
            throw Object.assign(new Error(`the stream on screen (${want}) is no longer your current stream (${row.id})`), { status: 409, code: 'agent_view.stream_changed' });
        }
        if (row.state !== 'live' || row.mode !== 'chatplays') {
            throw Object.assign(new Error(`wipe needs a live chatplays stream (this one is ${row.state}/${row.mode || 'watch'})`), { status: 409, code: 'agent_view.not_wipeable' });
        }
        const unknown = () => ({
            outcome: 'unknown', stream_id: want, code: 'agent_view.wipe_unknown',
            error: 'Wipe acceptance is unknown. Check the agent view; do not retry blindly.',
        });
        let res;
        try {
            res = await live(token, `/api/streams/agent/${encodeURIComponent(row.id)}/control`, {
                method: 'POST', body: JSON.stringify({ control: 'wipe' }), redirect: 'manual',
            });
        } catch { return unknown(); }
        if (!res.ok) {
            // A dropped or failed upstream call may already have accepted the reset.
            // Only a definite 4xx response is a refusal; timeouts are ambiguous.
            if (res.status < 400 || res.status >= 500 || res.status === 408) return unknown();
            let detail = `OpenVibe.Live answered ${res.status} for /control`;
            let code = 'agent_view.wipe_refused';
            try {
                const b = await res.json();
                if (b && typeof b.code === 'string' && b.code) code = b.code.replace(PRIVATE_WIPE_RECEIPT, 'redacted');
                const said = b && (typeof b.detail === 'string' && b.detail ? b.detail : typeof b.error === 'string' ? b.error : null);
                if (said) detail = said.replace(PRIVATE_WIPE_RECEIPT, '[private receipt]');
            } catch { /* keep the status-line detail */ }
            throw Object.assign(new Error(detail), { status: res.status, code });
        }
        const accepted = await res.json().catch(() => null);
        const control = accepted?.control;
        if (res.status !== 200 || control?.control !== 'wipe' || control.stream !== want || !wipeInstant(control.at)) return unknown();
        const id = publicWipeId(accepted.wipe_request_id);
        if (Object.hasOwn(accepted, 'wipe_request_id') && !id) return unknown();

        // Live's same-stream acknowledgement is authoritative. Do not delay it on a view,
        // ticket or voice reread: that request can fail, move to another stream, see a newer
        // wipe, or outlive Network's relay deadline. The Dock polls for the current state.
        return {
            outcome: 'accepted', stream_id: want, wipe_request_id: id,
            agent: present(row, { ticket: null, expiresAt: null }, false),
        };
    }, (res, result) => res.status(result.outcome === 'unknown' ? 202 : 200).json(result)));

    return r;
}

module.exports = { createAgentView };
