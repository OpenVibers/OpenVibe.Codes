'use strict';
/**
 * Mission Control (/mission; plan new 189, the owner 2026-12-17): the person's own orchestration status on one page,
 * read-only, for the device they are signed in on. No link with a token in it is ever handed out in a chat: the page
 * is the OpenVibe sign-in's (an HttpOnly session cookie), and it reads only the signed-in person's own rows.
 *
 *   Ready or not   the verdict, with each reason: agents with room, how fresh their reading is, decisions waiting,
 *                  and the orchestrator's state
 *   Work now       running, getting ready, and what finished or did not in the last day
 *   Last 24 hours  runs, attempts, minutes and tokens (the Usage page's numbers, one day of them)
 *
 * It refreshes nothing (no Bot call, no Network call, no balance or other provider read): it shows what Codes already
 * stored for this person, and says how old it is. An agent counts as having room only on a fresh reading from an online
 * machine, and evidence that could not be read is never Ready.
 * Off unless CODES_MISSION_CONTROL is on: with it off, /mission is not found, the rail has no link to it, and
 * GET /api/v1/me/mission is not found either.
 *
 *   GET /api/v1/me/mission   → the same status as JSON (createMissionApi below), for the SDK and openvibe.my: the
 *                             person's own Network token as a Bearer, or this site's session
 */
const { http } = require('openvibe-contracts');
const { asyncRouter } = require('./router');
const { esc } = require('../render/html');
const { windowFull } = require('../../engine/router');
const { corsOpenVibe } = require('./openvibe-origins');

const USER = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;

const DAY_MS = 24 * 60 * 60 * 1000;
const STALE_MS = 30 * 60 * 1000;

/**
 * The person's own work, from run_tasks only (conductors are not tasks and are read on their own), by the task's real
 * state: `placed` is sent to the machine and not yet running, so it is getting ready. What finished counts by when it
 * finished (finished_at), never by updated_at: a rename or any other edit of an old task does not make it today's.
 */
async function workOf(db, subject, now) {
    const row = await db.one(
        `SELECT count(*) FILTER (WHERE state = 'running')::int AS running,
                count(*) FILTER (WHERE state IN ('queued', 'placed'))::int AS queued,
                count(*) FILTER (WHERE state = 'succeeded' AND finished_at > $2::timestamptz)::int AS done,
                count(*) FILTER (WHERE state IN ('failed', 'expired') AND finished_at > $2::timestamptz)::int AS failed
           FROM run_tasks WHERE subject = $1 AND kind <> 'conductor'`,
        [subject, new Date(now - DAY_MS).toISOString()],
    );
    return { running: Number(row.running), queued: Number(row.queued), done: Number(row.done), failed: Number(row.failed) };
}

/** The orchestrator the person would open: the newest one that was not stopped, else the newest. */
function conductorOf(db, subject) {
    return db.maybe(
        `SELECT id, state, outcome, created_at FROM run_tasks WHERE subject = $1 AND kind = 'conductor'
          ORDER BY (outcome IS NOT DISTINCT FROM 'stopped') ASC, created_at DESC LIMIT 1`,
        [subject],
    );
}

/**
 * What the person's machines last reported, from Codes' own stored rows for this person only (fleet.latest): no Bot
 * read, no balance read, no provider call. An agent has room only on verified, fresh evidence: a machine that is online,
 * whose report is under 30 minutes old, with the agent installed, signed in and no window full now. A stale or offline
 * machine's reading is shown but never counted as room. → { ok, agents, room, signIn, unverified, machines, fresh, newest, oldest }
 */
async function fleetOf(fleet, subject, now) {
    let latest;
    try { latest = fleet ? await fleet.latest(subject) : null; } catch { latest = null; }
    if (!latest || latest.ok === false || !Array.isArray(latest.machines)) return { ok: false };
    const freshAt = (v) => { const t = v ? Date.parse(v) : NaN; return Number.isFinite(t) && now - t <= STALE_MS; };
    const by = new Map();
    let fresh = 0; let newest = NaN; let oldest = NaN;
    for (const m of latest.machines) {
        const t = m.reported_at ? Date.parse(m.reported_at) : NaN;
        if (Number.isFinite(t)) { newest = Number.isFinite(newest) ? Math.max(newest, t) : t; oldest = Number.isFinite(oldest) ? Math.min(oldest, t) : t; }
        const live = m.online === true && freshAt(m.reported_at);
        if (live) fresh += 1;
        for (const a of m.agents || []) {
            if (!a || !a.installed) continue;
            const cur = by.get(a.agent) || { room: false, signedIn: false, freshInstall: false, staleRoom: false };
            const current = live && freshAt(a.reported_at || m.reported_at);
            const free = a.signed_in && !(a.windows || []).some((w) => windowFull(w, now));
            if (current) { cur.freshInstall = true; if (a.signed_in) cur.signedIn = true; if (free) cur.room = true; }
            else if (free) cur.staleRoom = true;
            by.set(a.agent, cur);
        }
    }
    const agents = [...by.values()];
    return {
        ok: true, agents: agents.length, machines: latest.machines.length, fresh, newest, oldest,
        room: agents.filter((a) => a.room).length,
        signIn: agents.filter((a) => a.freshInstall && !a.signedIn).length,
        unverified: agents.filter((a) => !a.room && a.staleRoom).length,
    };
}

/**
 * The verdict a person reads first. Unknown evidence is never Ready. Not ready: the machines or the decisions could not
 * be read, or no agent has room on a fresh reading. Needs you: something waits on them (a decision, an agent to sign
 * in, an orchestrator that did not finish). Ready otherwise.
 */
function verdictOf({ fleet, waiting, conductor }) {
    if (!fleet || !fleet.ok) return { word: 'Not ready', tone: 'bad', why: 'Codes could not read what your machines reported, so it cannot say work can run.' };
    if (!fleet.room) {
        const why = !fleet.agents ? 'No machine has reported its agents yet.'
            : fleet.unverified ? 'No agent has room on a fresh reading: a machine that is offline or has not reported in 30 minutes is not counted.'
                : 'No agent has room to take work.';
        return { word: 'Not ready', tone: 'bad', why };
    }
    if (waiting == null) return { word: 'Not ready', tone: 'bad', why: 'Codes could not read your decisions, so it cannot say nothing waits for you.' };
    if (waiting > 0 || (conductor && conductor.outcome === 'unfinished') || fleet.signIn) return { word: 'Needs you', tone: 'open', why: 'Work can run, and something waits for you below.' };
    return { word: 'Ready', tone: 'ok', why: 'Your agents have room and nothing waits for you.' };
}

/** Everything the page and the API show, read once for one person, from what Codes stored: never a refresh. */
async function missionOf({ store, approvals, fleet, usage }, subject, now) {
    const [evidence, waiting, conductor, work, today] = await Promise.all([
        fleetOf(fleet, subject, now),
        approvals.waiting(subject).catch(() => null),
        conductorOf(store.db, subject),
        workOf(store.db, subject, now),
        usage.daily(subject, { days: 1 }).then((x) => x.totals),
    ]);
    return { evidence, waiting, conductor, work, today, verdict: verdictOf({ fleet: evidence, waiting, conductor }) };
}

const VERDICT_STATE = { ok: 'ready', open: 'needs_you', bad: 'not_ready' };
/** A stored time (epoch milliseconds, possibly as a string, or a timestamp) as ISO 8601, or null. */
const isoOf = (v) => {
    const ms = typeof v === 'number' ? v : /^\d{10,}$/.test(String(v)) ? Number(v) : v instanceof Date ? v.getTime() : Date.parse(String(v || ''));
    return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
};

/**
 * The same reading as JSON. What could not be read is `read: false` (never zero), so a caller cannot mistake unknown
 * for ready. No machine name, node id, repository or prompt: counts, states and times only.
 */
function missionJson(m, { base, now }) {
    const e = m.evidence;
    const c = m.conductor;
    return {
        verdict: { state: VERDICT_STATE[m.verdict.tone] || 'not_ready', word: m.verdict.word, why: m.verdict.why },
        agents: e.ok ? { read: true, total: e.agents, room: e.room, sign_in: e.signIn, unverified: e.unverified } : { read: false },
        machines: e.ok
            ? { read: true, total: e.machines, fresh: e.fresh, newest_report_at: isoOf(e.newest), oldest_report_at: isoOf(e.oldest), fresh_within_minutes: STALE_MS / 60000 }
            : { read: false },
        decisions: m.waiting == null ? { read: false } : { read: true, waiting: m.waiting },
        orchestrator: c ? { id: c.id, state: c.state, outcome: c.outcome || null, created_at: isoOf(c.created_at), url: `${base}/tasks/${encodeURIComponent(c.id)}` } : null,
        work: m.work,
        last_24h: { runs: m.today.runs, attempts: m.today.attempts, minutes: m.today.minutes, tokens: m.today.tokens },
        read_at: new Date(now).toISOString(),
        url: `${base}/mission`,
    };
}

/**
 * GET /api/v1/me/mission (mounted only when CODES_MISSION_CONTROL is on). Only the person themselves: this site's
 * session, or their own Network access token as a Bearer (openvibe.my, the SDK). A service, app, mod or node token is
 * refused, with or without X-OV-Subject: nobody reads a person's status for them. CORS only for OpenVibe origins,
 * never with credentials.
 */
function createMissionApi(ctx) {
    const r = asyncRouter();
    const { config, keys, store, actorLimits } = ctx;
    const clock = typeof store.now === 'function' ? store.now : Date.now;
    const problem = (req, res, status, code, detail) => http.sendProblem(res, status, code, { detail, ctx: req.ov });
    const reads = actorLimits ? actorLimits.reads('codes.read') : (req, res, next) => next();
    r.use(corsOpenVibe({ methods: 'GET, OPTIONS', paths: ['/me/mission'] }));

    async function personOf(req) {
        if (req.viewer && req.viewer.kind === 'user' && USER.test(String(req.viewer.subject || ''))) return req.viewer.subject;
        const header = String(req.headers.authorization || '');
        if (!header.startsWith('Bearer ') || !keys) return null;
        if (!keys.loaded()) await keys.ensure();
        const v = await keys.verifyUser(header.slice(7).trim(), { issuer: config.networkIssuer, audience: [config.oauth.sessionAudience, config.serviceAudience] });
        if (!v.ok) return null;
        const claims = v.claims || {};
        if (claims.actor_type !== undefined || /^(svc|app|mod|node):/.test(String(claims.sub || ''))) return null;
        return USER.test(String(claims.subject_id || '')) ? claims.subject_id : null;
    }

    r.get('/me/mission', reads, async (req, res) => {
        res.set('Cache-Control', 'private, no-store');
        const subject = await personOf(req);
        if (!subject) return problem(req, res, 401, 'auth.required', 'sign in, or send your own OpenVibe token, to read your Mission Control');
        const now = clock();
        const base = String(config.baseUrl || '').replace(/\/+$/, '');
        return res.json(missionJson(await missionOf(ctx, subject, now), { base, now }));
    });
    return r;
}

function createMissionPage(ctx, { page, wrap, header, pill, viewer, signIn, age, conductorState }) {
    const r = asyncRouter();
    const { store } = ctx;
    const clock = typeof store.now === 'function' ? store.now : Date.now;
    const ago = (v) => { const a = age(v); return a === '0m ago' ? 'just now' : a; };

    r.get('/mission', async (req, res) => {
        const title = 'Mission Control';
        if (!viewer(req)) return page(req, res, title, wrap(`${header(title)}${signIn(req)}`));
        const subject = req.viewer.subject;
        const now = clock();
        const { evidence, waiting, conductor, work, today, verdict } = await missionOf(ctx, subject, now);

        const row = (ok, label, note, word, tone, href) => `<li class="c4-row mc-row"><span class="c4-row-dot${ok === true ? ' c4-dot-ok' : ok === false ? ' c4-dot-bad' : ''}" aria-hidden="true"></span><span class="c4-row-label">${href ? `<a href="${href}">${esc(label)}</a>` : esc(label)}</span><span class="c4-row-note">${esc(note)}</span>${pill(word, tone)}</li>`;
        const agentsRow = () => {
            if (!evidence.ok) return row(false, 'Agents', 'Codes could not read what your machines reported', 'Unknown', 'bad', '/agents');
            if (!evidence.agents) return row(false, 'Agents', 'No machine has reported its agents yet', 'No reading', 'skip', '/agents');
            const extra = `${evidence.signIn ? ` · ${evidence.signIn} to sign in` : ''}${evidence.unverified ? ` · ${evidence.unverified} only on an old or offline reading` : ''}`;
            return row(evidence.room > 0, 'Agents', `${evidence.room} of ${evidence.agents} have room${extra}`, evidence.room ? 'Has room' : 'Full', evidence.room ? 'ok' : 'bad', '/agents');
        };
        const reportRow = () => {
            if (!evidence.ok) return row(null, 'Last report', 'Codes could not read it', 'Unknown', 'skip', null);
            if (!evidence.machines || !Number.isFinite(evidence.newest)) return row(null, 'Last report', 'Nothing reported yet', 'None', 'skip', null);
            if (evidence.fresh === evidence.machines) return row(true, 'Last report', `Your machines reported ${ago(evidence.newest)}`, 'Fresh', 'ok', null);
            return row(false, 'Last report', `${evidence.fresh} of ${evidence.machines} machines online and reported in the last 30 minutes · the oldest report ${ago(evidence.oldest)}`, 'Old', 'skip', null);
        };
        const decisionsRow = () => {
            if (waiting == null) return row(null, 'Decisions', 'Codes could not read your decisions', 'Unknown', 'skip', '/approvals');
            return row(!waiting, 'Decisions', waiting ? `${waiting} wait${waiting === 1 ? 's' : ''} for your answer` : 'Nothing waits for you', waiting ? 'Needs you' : 'Clear', waiting ? 'bad' : 'ok', '/approvals');
        };
        const checks = [
            agentsRow(),
            reportRow(),
            decisionsRow(),
            conductor
                ? row(conductor.outcome === 'unfinished' || conductor.outcome === 'stopped' ? false : true, 'Orchestrator', `Started ${ago(conductor.created_at)}`, conductorState(conductor), conductor.outcome === 'stopped' || conductor.outcome === 'unfinished' ? 'bad' : ['queued', 'placed', 'running'].includes(conductor.state) ? 'open' : 'ok', `/tasks/${encodeURIComponent(conductor.id)}`)
                : row(null, 'Orchestrator', 'Not set up yet', 'None', 'skip', '/conductor'),
        ].join('');

        const stat = (label, value) => `<div class="mc-stat"><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`;
        const content = `${header(title, 'Your orchestration at a glance. Only you see this page, on a device you signed in on.')}
<section class="c4-card mc-verdict mc-${verdict.tone}" role="status" aria-labelledby="mc-verdict-h"><h2 id="mc-verdict-h">${esc(verdict.word)}</h2><p class="c4-sub">${esc(verdict.why)}</p><ul class="c4-rows">${checks}</ul></section>
<div class="c4-grid"><section class="c4-card" aria-labelledby="mc-work-h"><div class="c4-card-head"><h2 id="mc-work-h">Work now</h2><a href="/tasks">All tasks</a></div><dl class="mc-stats">${stat('Running', work.running)}${stat('Getting ready', work.queued)}${stat('Done in the last day', work.done)}${stat("Didn't finish in the last day", work.failed)}</dl></section>
<section class="c4-card" aria-labelledby="mc-day-h"><div class="c4-card-head"><h2 id="mc-day-h">Last 24 hours</h2><a href="/usage">Usage</a></div><dl class="mc-stats">${stat('Runs', today.runs)}${stat('Attempts', today.attempts)}${stat('Minutes', today.minutes)}${stat('Tokens', today.tokens.toLocaleString('en-US'))}</dl></section></div>
<p class="c4-hint">Read only. Nothing here starts, stops or changes anything. Codes shows what it last stored and refreshes nothing.</p>`;
        res.set('Cache-Control', 'no-store');
        return page(req, res, title, wrap(content), { css: ['css/mission.css'] });
    });
    return r;
}

module.exports = { createMissionPage, createMissionApi, missionOf, missionJson, verdictOf, fleetOf, workOf, STALE_MS };
