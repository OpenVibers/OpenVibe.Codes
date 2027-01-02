'use strict';

/**
 * The service API for coding tasks (Contracts 0.162 codes.task.*, plan T16/T17), under /api/v1: a first-party
 * service (OpenVibe.Actor) starts a coding task for a person, who is named in X-OV-Subject, reads it and cancels it.
 * The task is the same one openvibe.codes/run starts (domain/run-tasks): an OpenVibe.Run job on the person's own
 * machine, in the project of their latest /run task.
 *
 *   POST /tasks              codes.task.start    codes.task-start-request@1 → codes.task-start-result@1 (201, or 200 again)
 *   GET  /tasks              codes.task.read     → { tasks: codes.task@1 … with its outcome } (the person's own; ?state=)
 *   GET  /tasks/:id          codes.task.read     → codes.task@2 (the task as codes.task@1, with its attempts and
 *                                                   its outcome added to it)
 *   POST /tasks/:id/cancel   codes.task.cancel   → codes.task@1
 *   GET  /tasks/:id/events   codes.task.read     → the task's event stream (server-sent events)
 *   POST /tasks/:id/continue codes.task.start    → the next attempt now (a switch when an agent is named)
 *   POST /tasks/:id/stop     codes.task.cancel   → the running attempt stops; nothing carries it on
 *   GET  /benchmarks/sessions/:session         codes.task.read    → one matrix: its tasks, running, ended, waiting
 *   POST /benchmarks/sessions/:session/cancel  codes.task.cancel  → the whole matrix stops; its waiting tasks never start
 *
 * A Network service token for audience openvibe.codes (CODES_AUDIENCE), from a svc: principal holding the route's
 * capability. A service sees only the tasks it started, for that person; anything else is 404. The owner may read
 * and act on their own tasks without a token (the session cookie), or with their own Network access token as a Bearer
 * — the token openvibe.codes signs a person in with, and the one `openvibe-codes task` reads from OPENVIBE_TOKEN.
 * A person sees every task they own, whoever started it. Calls count against the person's own per-actor budget
 * (actor-limits.js), not the service's.
 *
 * Stage C2: a task's timeline is its attempts. GET /tasks/:id answers codes.task@2: the task itself with the same
 * fields it always had, and, added to them, its attempts and its outcome in plain words ("done", "unfinished" with
 * what is left, or "stopped"). GET /tasks/:id/events replays the session's lines in order — resumable with
 * Last-Event-ID, a heartbeat every 15 s — with the attempt each line belongs to.
 */
const crypto = require('crypto');
const express = require('express');
const { serviceAuth, capabilities, http, validate } = require('openvibe-contracts');
const { asyncRouter } = require('./router');
const { parseArgs } = require('../../harness/job');
const { createRunTasks } = require('../domain/run-tasks');
const { createAgentsRunView } = require('../domain/agents-run');
const { createTaskEvents } = require('./task-events');
const { createServiceTokenClient } = require('openvibe-sdk/auth');
const { expandMatrix } = require('../domain/bench');
const { createBenchQueue } = require('../domain/bench-queue');
const childReport = require('../domain/child-report');
const { readMultipart, isMultipart } = require('./upload');
const { corsOpenVibe } = require('./openvibe-origins');
const start = require('./start');
const models = require('../data/models');
const roads = require('openvibe-sdk/agents/roads');
const { roadFacts } = require('../domain/fleet');
const machineChoice = require('../domain/machine-choice');
const { readiness, SETUP } = require('../domain/readiness');

const USER = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const TASK = /^tsk_[0-9A-HJKMNP-TV-Z]{26}$/;
const FIL = /^fil_[0-9A-HJKMNP-TV-Z]{26}$/;
// The Dock's Code tab shape (the home composer's three ways, as JSON): POST /tasks dispatches on it.
const DOCK_MODES = ['create', 'openvibe', 'repo', 'make'];
// A Git address in the words: a URL on a Git host, or git@host:owner/name. A bare owner/name counts only when it is one
// of the person's own recent repositories (prose like "and/or" is not a repository).
const GIT_URL = /(?:https?:\/\/(?:www\.)?(?:github\.com|gitlab\.com|codeberg\.org|bitbucket\.org|git\.openvibe\.codes)\/[\w.-]+\/[\w.-]+|git@[\w.-]+:[\w.-]+\/[\w.-]+)/i;

/** A Run API run id (a task, "codes:" before it or "~N" after it, as the Frame writes it) → the task id, or null. */

/** Words that ask for something to be made, so a Code-mode task with no repository may start a new one. */
const MAKE_WORDS = /\b(build|make|create|start|scaffold|set ?up|write|generate|prototype|design|code|implement|add|new|app|site|page|game|bot|tool|script|api|landing)\b/i;
function asksToMake(text) {
    const t = String(text || '').trim();
    return t.split(/\s+/).length >= 3 && MAKE_WORDS.test(t);
}
function runTaskId(raw) {
    const m = /^(?:codes:)?(tsk_[0-9A-HJKMNP-TV-Z]{26})(?:~[1-9][0-9]*)?$/.exec(String(raw || ''));
    return m ? m[1] : null;
}

const RUN_EFFORTS = ['low', 'medium', 'high', 'max'];
const RUN_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:\/#-]{0,99}$/;

/**
 * agents.message@1's USE as Codes runs it: { harness, model, effort } (a model by its id), null when absent, or
 * { status, code, error } for one that is malformed (422) or names something Codes cannot run (409
 * agents.use_unavailable: a model on the person's machine, an id Codes cannot pass to a harness, another field).
 */
function runUse(raw) {
    if (raw === undefined || raw === null) return null;
    const bad = (error) => ({ status: 422, code: 'runs.bad_use', error });
    const cannot = (error) => ({ status: 409, code: 'agents.use_unavailable', error });
    if (typeof raw !== 'object' || Array.isArray(raw)) return bad('use is { model, harness, effort }');
    const other = Object.keys(raw).filter((k) => !['model', 'harness', 'effort'].includes(k));
    if (other.length) return cannot(`a Codes run cannot change its ${other.join(' or ')}`);
    const out = {};
    if (raw.harness !== undefined) {
        if (typeof raw.harness !== 'string' || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(raw.harness)) return bad('use.harness is a harness id');
        out.harness = raw.harness;
    }
    if (raw.model !== undefined) {
        const m = raw.model;
        if (!m || typeof m !== 'object' || typeof m.id !== 'string' || !m.id) return bad('use.model is { id, … }');
        if (m.source === 'machines') return cannot('a Codes run cannot use a model on your own machine yet: pick one from OpenVibe, your keys or a plan');
        if (!RUN_MODEL.test(m.id)) return cannot(`Codes cannot run the model ${m.id.slice(0, 100)}`);
        out.model = m.id;
        if (RUN_EFFORTS.includes(m.effort)) out.effort = m.effort;
    }
    if (raw.effort !== undefined) {
        if (!RUN_EFFORTS.includes(raw.effort)) return bad('use.effort is low, medium, high or max');
        out.effort = raw.effort;
    }
    return Object.keys(out).length ? out : bad('use names a model, a harness or an effort');
}

function createTasksApi({ config, store, keys, run, harnesses, actorLimits, forge = null, tasks = null, benchQueue = null, modelPlans = null, fleet = null, sharing = null, conductor = null, attachments = null, races = null, machines = null, log = console }) {
    const r = asyncRouter();
    const db = store.db;
    /** The repository the words name: a Git address in them, or one of the person's recent repositories by its name. */
    async function repoFromWords(subject, text) {
        const hit = GIT_URL.exec(text);
        // A sentence's own punctuation is not the address's (12-11, Codex: "… run-hello-1210-qa." cloned a repository
        // with the period in its name and failed). A name may hold dots, never end in one.
        const url = hit ? hit[0].replace(/[.,;:!?]+$/, '') : '';
        if (url && start.normalizeRepo(url)) return url;
        let rows = [];
        try { rows = await db.many(`SELECT DISTINCT repo FROM run_tasks WHERE subject = $1 AND repo IS NOT NULL AND repo <> '' AND (mode IS NULL OR mode <> 'openvibe') ORDER BY repo LIMIT 50`, [subject]); } catch { rows = []; }
        const words = String(text).toLowerCase();
        for (const r of rows) {
            const full = String(r.repo || '').replace(/\.git$/, '');
            const path = full.replace(/^https?:\/\/[^/]+\//, '').toLowerCase();
            const name = path.split('/').pop();
            if (!name || name.length < 3) continue;
            const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            if (new RegExp(`(^|[^\\w-])(${esc(path)}|${esc(name)})([^\\w-]|$)`).test(words)) return full;
        }
        return '';
    }
    const taskStore = tasks || createRunTasks({ store, run, config, log });
    const benchLine = benchQueue || createBenchQueue({ store, tasks: taskStore, log });
    const taskEvents = createTaskEvents({ store, config, log, attempts: taskStore.attempts });
    const problem = (req, res, status, code, detail) => http.sendProblem(res, status, code, { detail, ctx: req.ov });
    const json = express.json({ limit: '32kb' });
    // The Dock's Code tab calls these from another OpenVibe site with the person's bearer token: an allowed origin
    // is reflected so the page may read the answer (server/http/openvibe-origins.js). Only the Dock's own two
    // routes: another router's preflight must fall through to its own answer.
    r.use(corsOpenVibe({ methods: 'GET, POST, OPTIONS', paths: ['/tasks', /^\/tasks\/[^/]+\/stop$/, /^\/me\/agents\/[^/]+\/sheet$/] }));
    const benchTokens = config.oauth.clientSecret ? createServiceTokenClient({
        tokenUrl: `${config.networkInternalUrl}/oauth/token`, clientId: config.oauth.clientId,
        clientSecret: config.oauth.clientSecret, audience: 'openvibe.bench', scope: 'bench.run.publish',
    }) : null;

    const benchStarting = new Set();   // the people a benchmark start is under way for (POST /benchmarks/:id/run)
    const BENCH_REPEAT_MS = 10 * 60_000;
    /** The largest spending cap a benchmark start may name (plan 280); Bench states the price, this only bounds the input. */
    const BENCH_MAX_USD = 1000;

    /** The route's guard: the service token, its capability and the person it acts for → req.principal. */
    const guard = (cap) => async (req, res, next) => {
        const header = String(req.headers.authorization || '');
        if (!header.startsWith('Bearer ')) return problem(req, res, 401, 'token.required', `${cap} needs a Network service token for ${config.serviceAudience}`);
        if (!keys.loaded()) await keys.ensure();
        const publicKey = keys.get();
        if (!publicKey) return problem(req, res, 503, 'identity.unavailable', 'the Network signing key is not loaded yet');
        const v = serviceAuth.verifyServiceToken(header.slice(7).trim(), { publicKey, issuer: config.networkIssuer, audience: config.serviceAudience });
        if (!v.ok) return problem(req, res, 401, v.code || 'token.invalid', v.reason || 'the service token is invalid');
        const sub = String(v.claims.sub || '');
        if (!sub.startsWith('svc:')) return problem(req, res, 403, 'capability.denied', `${cap} is for first-party services`);
        const decision = capabilities.check(v.claims, cap);
        if (!decision.allowed) return problem(req, res, 403, decision.code || 'capability.denied', decision.reason || `${cap} not granted`);
        const subject = String(req.get('X-OV-Subject') || '').trim();
        if (!USER.test(subject)) return problem(req, res, 422, 'subject.required', 'name the person the task is for in X-OV-Subject (usr_…)');
        req.principal = { sub: `user:${subject}`, subject, via: `service:${sub.slice(4)}` };
        return next();
    };

    /** The task this service started for this person, or null. */
    const mine = async (req) => {
        if (!TASK.test(String(req.params.id))) return null;
        if (req.principal.owner) return db.maybe('SELECT * FROM run_tasks WHERE id = $1 AND subject = $2', [req.params.id, req.principal.subject]);
        return db.maybe('SELECT * FROM run_tasks WHERE id = $1 AND subject = $2 AND via = $3', [req.params.id, req.principal.subject, req.principal.via]);
    };
    /**
     * When the owner sent a write, on the app's clock (plan 273): an archived conversation comes back when the write is
     * taken, unless they archived it after sending. A service writing for the person never reopens it (null).
     */
    const ownerAsked = (req) => (req.principal && req.principal.owner ? store.iso() : null);
    const byKey = (p, key) => db.maybe('SELECT * FROM run_tasks WHERE subject = $1 AND via IS NOT DISTINCT FROM $2 AND idempotency_key = $3', [p.subject, p.via, key]);

    /**
     * A read of a task: the caller's own (as before), or one shared with them (design 2026-11-06, canView). A service
     * token stays scoped to the tasks it started for the person; sharing is between people.
     */
    const viewable = async (req) => {
        const own = await mine(req);
        if (own) return own;
        if (!sharing || !req.principal.owner || !TASK.test(String(req.params.id))) return null;
        const any = await db.maybe('SELECT * FROM run_tasks WHERE id = $1', [req.params.id]);
        if (!any) return null;
        const allowed = await sharing.canView({ subject: req.principal.subject }, any.id).catch(() => false);
        return allowed ? any : null;
    };

    /** The owner (signed in, or their own access token as a Bearer), or a service token with the capability acting
     *  for the person in X-OV-Subject. */
    const signedIn = (req) => req.viewer && req.viewer.kind === 'user' && req.viewer.subject;

    /** A service, app, module or node token: its sub says so. Read (not verified) to send it to the service guard,
     *  so a principal token is never tried (and logged) as a person's. */
    const principalToken = (token) => {
        const parts = String(token || '').split('.');
        if (parts.length !== 3) return true;
        try {
            const c = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
            return ['service', 'app', 'mod', 'node'].includes(c.actor_type) || /^(svc|app|mod|node):/.test(String(c.sub || ''));
        } catch { return true; }
    };

    /**
     * The person a Network access token belongs to, or null. A person's token is issued for their session audience
     * (openvibe.network) and, when the Network is asked for the Codes audience, for openvibe.codes: either is accepted
     * here. A person token carries no capability claim: being that person is what authorizes their own tasks.
     */
    /** A person's Network access token → { subject, username } (username is a label, not Git namespace authority), or null. */
    const personInfo = async (token) => {
        if (!keys.loaded()) await keys.ensure();
        const v = await keys.verifyUser(token, { issuer: config.networkIssuer, audience: [config.oauth.sessionAudience, config.serviceAudience] });
        if (!v.ok) return null;
        const subject = typeof v.claims.subject_id === 'string' ? v.claims.subject_id : null;
        if (!USER.test(subject || '')) return null;
        const username = typeof v.claims.username === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(v.claims.username) ? v.claims.username : null;
        return { subject, username };
    };
    const personOf = async (token) => { const who = await personInfo(token); return who ? who.subject : null; };

    const guardAny = (cap) => async (req, res, next) => {
        const header = String(req.headers.authorization || '');
        if (header.startsWith('Bearer ')) {
            const token = header.slice(7).trim();
            if (principalToken(token)) return guard(cap)(req, res, next);
            const who = await personInfo(token);
            if (who) {
                req.principal = { sub: `user:${who.subject}`, subject: who.subject, username: who.username, via: 'user', owner: true };
                return next();
            }
            return problem(req, res, 401, 'token.invalid', 'that token is not a person’s Network access token');
        }
        if (signedIn(req)) {
            req.principal = { sub: `user:${req.viewer.subject}`, subject: req.viewer.subject, username: req.viewer.username || null, via: null, owner: true };
            return next();
        }
        return problem(req, res, 401, 'token.required', `${cap} needs a Network service token for ${config.serviceAudience}, or a signed-in owner`);
    };

    r.get('/model-plans/presets', actorLimits.reads('codes.read'), async (_req, res) => res.json({ presets: modelPlans ? await modelPlans.presets() : {} }));
    r.get('/model-plans', guardAny('codes.task.read'), actorLimits.reads('codes.read'), async (req, res) => {
        if (!modelPlans) return problem(req, res, 503, 'codes.model_plans_unavailable', 'model plans are unavailable');
        try { return res.json(await modelPlans.get(req.principal.subject, req.query.project || null)); }
        catch (e) { return problem(req, res, e.status || 500, e.code || 'codes.model_plans_failed', e.message); }
    });
    r.put('/model-plans', guardAny('codes.task.start'), actorLimits.budget('codes.task.start'), json, async (req, res) => {
        if (!modelPlans) return problem(req, res, 503, 'codes.model_plans_unavailable', 'model plans are unavailable');
        try { return res.json(await modelPlans.put(req.principal.subject, req.body?.plan, req.query.project || null)); }
        catch (e) { return problem(req, res, e.status || 500, e.code || 'codes.model_plans_failed', e.message); }
    });

    /** The task, its attempts and its outcome in plain words. The task's own fields stay at the top level. */
    const timeline = async (row) => {
        const attempts = await taskStore.attempts.list(row.id);
        // A conductor's child hands its parent the shaped report (path, ≤5 bullets, BLOCKED/CONCERNS);
        // anything else has none to give, and says nothing.
        const report = childReport.of(row);
        return {
            ...taskStore.present(row),
            attempts: attempts.map((a) => taskStore.attempts.present(a)),
            outcome: { state: row.end_state || row.outcome || null, note: row.outcome_note || null },
            ...(report ? { report } : {}),
        };
    };

    /**
     * The fleet (Codes C9c): each of the person's machines' agents and limit windows, read from OpenVibe.Bot with the
     * person's own token and kept here. A signed-in visitor or their own access token; never a service acting for
     * someone (a machine's windows are the person's own account).
     */
    r.get('/fleet', actorLimits.reads('codes.read'), async (req, res) => {
        let subject = null;
        let token = null;
        if (signedIn(req)) { subject = req.viewer.subject; token = req.viewer.token || null; }
        else {
            const header = String(req.headers.authorization || '');
            if (header.startsWith('Bearer ') && !principalToken(header.slice(7).trim())) {
                token = header.slice(7).trim();
                subject = await personOf(token);
            }
        }
        if (!subject) return problem(req, res, 401, 'token.required', 'sign in, or send your own Network access token, to read your fleet');
        if (!fleet) return res.json({ ok: false, machines: [], agents: [], problem: { status: 503, detail: 'the fleet is not configured here' } });
        let out;
        try { out = await fleet.refresh(subject, token); } catch (e) {
            if (e.status === 401) return problem(req, res, 401, 'token.invalid', 'the session expired: sign in again');
            out = { ok: false, problem: { status: e.status || 503, detail: String(e.message || 'the fleet could not be read').slice(0, 300) } };
        }
        const agents = await fleet.agents(subject, harnesses);
        const latest = await fleet.latest(subject);
        return res.json({ ok: out.ok !== false, machines: latest.machines, agents, at: latest.at, ...(out.problem ? { problem: out.problem } : {}) });
    });

    /**
     * What would run the person's next coding task (SDK 0.186.0 roads' coding order, plan §AD.28 item 4): their pick
     * (?harness=), a coding agent signed in with their own plan on an online machine, their key, the free AI. The same
     * reading as /fleet; the answer is roads' result and its sentence, for the Frame and the Code chip.
     */
    r.get('/me/road', actorLimits.reads('codes.read'), async (req, res) => {
        let subject = null;
        let token = null;
        if (signedIn(req)) { subject = req.viewer.subject; token = req.viewer.token || null; }
        else {
            const header = String(req.headers.authorization || '');
            if (header.startsWith('Bearer ') && !principalToken(header.slice(7).trim())) { token = header.slice(7).trim(); subject = await personOf(token); }
        }
        if (!subject) return problem(req, res, 401, 'token.required', 'sign in, or send your own Network access token, to read what would run your work');
        let rows = [];
        if (fleet) {
            try { if (token) await fleet.refresh(subject, token); } catch { /* the kept reading answers */ }
            rows = await fleet.agents(subject, harnesses).catch(() => []);
        }
        const asked = String(req.query.harness || '').trim().toLowerCase();
        const choice = /^[a-z][a-z0-9-]{0,63}$/.test(asked) ? { harness: asked } : null;
        const result = roads.pick({ mode: 'code', fleet: roadFacts(rows), choice, keys: [], allowance: null, app: 'codes' });
        return res.json({ ...result, say: roads.say(result) });
    });

    /**
     * Each coding agent as it stands for this person (the owner, 11-21: the panel said Claude Code was Ready while it
     * was neither installed nor signed in on any machine of theirs): read from their machines now (the fleet, refreshed
     * through Bot with their token), with what to do when it is not ready. For the Frame's agent picker and its guided
     * setup sheet.
     *   → { harnesses: [{ id, name, ready, state, badge, line, plan, install, sign_in, sign_in_note, docs, setup_url,
     *       machines: [{ name, online, signed_in }] }], read_at }
     */
    r.get('/me/harnesses', actorLimits.reads('codes.read'), async (req, res) => {
        let subject = null;
        let token = null;
        if (signedIn(req)) { subject = req.viewer.subject; token = req.viewer.token || null; }
        else {
            const header = String(req.headers.authorization || '');
            if (header.startsWith('Bearer ') && !principalToken(header.slice(7).trim())) { token = header.slice(7).trim(); subject = await personOf(token); }
        }
        if (!subject) return problem(req, res, 401, 'token.required', 'sign in, or send your own Network access token, to read your coding agents');
        let rows = [];
        if (fleet) {
            try { if (token) await fleet.refresh(subject, token); } catch { /* the kept reading answers */ }
            rows = await fleet.agents(subject, harnesses).catch(() => []);
        }
        const ready = readiness(rows);
        const base = String(config.baseUrl || '').replace(/\/+$/, '');
        const list = harnesses.list().filter((h) => h && h.id && h.id !== 'openvibe-ai').map((h) => {
            const info = ready.get(h.id) || { state: 'off', badge: 'Set up', desc: 'Not on a machine of yours yet', ready: false };
            const how = SETUP[h.id] || {};
            const row = rows.find((x) => x.agent === h.id) || {};
            return {
                id: h.id, name: how.name || h.name || h.id, ready: !!info.ready, state: info.state, badge: info.ready ? info.badge : (info.badge === 'No reading' ? 'Set up' : info.badge),
                line: info.desc, plan: how.plan || null, install: how.install || null, sign_in: how.signIn || null, sign_in_note: how.signInNote || null,
                docs: how.docs || null, setup_url: `${base}/setup#agent-${h.id}`,
                machines: (row.machines || []).slice(0, 6).map((m) => ({ name: m.name || m.machine || null, online: m.online !== false, signed_in: !!m.signed_in })),
            };
        });
        return res.json({ harnesses: list, read_at: new Date().toISOString() });
    });

    // One read for a coding harness on the person's machines. Attempts, not the task's initial agent, decide
    // attribution: a task may switch harnesses midway. Codes has no per-harness memory or schedule records.
    r.get('/me/agents/:id/sheet', guardAny('codes.task.read'), actorLimits.reads('codes.read'), async (req, res) => {
        if (!req.principal.owner) return problem(req, res, 403, 'codes.agent_owner_required', 'sign in as the owner to read this agent');
        const id = String(req.params.id || '');
        const offer = /^[a-z][a-z0-9-]{0,63}$/.test(id) && harnesses.list().find((item) => item.id === id);
        if (!offer) return problem(req, res, 404, 'codes.agent_not_found', 'no such coding agent');
        const fleetRows = fleet ? await fleet.agents(req.principal.subject, harnesses) : [];
        const availability = fleetRows.find((row) => row.agent === id) || null;
        const rows = await db.many(`SELECT a.id, a.task_id, a.n, a.state, a.why, a.reason, a.cost_usd,
                a.machine, a.started_at, a.finished_at, a.created_at, t.prompt, t.repo, t.outcome, t.outcome_note
            FROM codes_attempts a JOIN run_tasks t ON t.id = a.task_id
            WHERE t.subject = $1 AND a.agent = $2 ORDER BY a.created_at DESC LIMIT 100`, [req.principal.subject, id]);
        const work = rows.map((row) => ({
            id: row.id, task_id: row.task_id, title: String(row.prompt || '').replace(/\s+/g, ' ').slice(0, 240),
            what: row.why || null, result: row.outcome_note || row.reason || null, state: row.state,
            outcome: row.outcome || null, cost_usd: row.cost_usd == null ? null : Number(row.cost_usd),
            machine: row.machine || null, repo: row.repo || null, started_at: row.started_at || row.created_at,
            finished_at: row.finished_at || null, url: `${config.baseUrl}/tasks/${row.task_id}`,
        }));
        const now = work.find((row) => ['queued', 'running'].includes(row.state)) || null;
        const activity = Object.values(work.reduce((days, row) => {
            const day = new Date(row.started_at).toISOString().slice(0, 10);
            (days[day] ||= { day, entries: [] }).entries.push({ task_id: row.task_id, what: row.what || row.title, result: row.result, outcome: row.outcome, cost_usd: row.cost_usd, url: row.url });
            return days;
        }, {}));
        return res.set('Cache-Control', 'private, no-store').json({
            agent: { id, name: offer.name, face: null, state: now ? 'working' : availability && availability.state || 'idle',
                kind: 'coding harness', availability },
            now, work, activity, asks: [], asks_empty: 'Requests to approve coding work will appear here when this agent needs you.',
            computer: null, schedules: [], memory: [], identity: { provider: offer.provider || null, capabilities: offer.capabilities || {} },
        });
    });

    /**
     * The Dock's Code tab start (the home composer's three ways, as JSON): { text, mode, repo?, attachments? }.
     * Only the owner starts one this way (a session, or their own Network token); a service keeps the
     * codes.task-start-request@1 shape below. The checks, limits and quota are the site's own (POST /chat): the
     * words, the repository, the project, and the files — all refused before any task is started.
     */
    /**
     * A repository name from the person's words (Code mode with no repository, plan §AD.28 item 3): their first few
     * plain words, lowercase, joined by dashes, at most 40 characters; "scratch-<date>" when the words give none.
     */
    function scratchName(text, today = new Date()) {
        const STOP = new Set(['a', 'an', 'the', 'me', 'my', 'i', 'we', 'us', 'our', 'for', 'to', 'of', 'and', 'or', 'with', 'that', 'this', 'it', 'is', 'be',
            'please', 'can', 'you', 'make', 'build', 'create', 'write', 'code', 'some', 'new', 'in', 'on', 'from', 'into', 'up', 'just', 'like']);
        const words = String(text || '').toLowerCase().replace(/https?:\/\/\S+/g, ' ').split(/[^a-z0-9]+/)
            .filter((w) => w.length > 1 && w.length < 30 && !STOP.has(w)).slice(0, 5);
        const name = words.join('-').slice(0, 40).replace(/-+$/, '');
        return name.length >= 3 ? name : `scratch-${today.toISOString().slice(0, 10).replace(/-/g, '')}`;
    }

    /**
     * A private repository on OpenVibe Git, in the person's name, for words that name none (the owner, 11-18: Code mode
     * without a repository "Codes should take it"): the name from the words, the next free one when it is taken.
     * → { repo: { full_name, html_url, clone_url, private } } or { problem: { code, detail } } (never throws).
     */
    async function makeScratchRepo(p, text) {
        if (!forge || !forge.enabled) return { problem: { code: 'repo.git_off', detail: 'OpenVibe Git is not open from Codes right now.' } };
        if (!p.username) return { problem: { code: 'repo.no_username', detail: 'Your OpenVibe account has no username yet, so a new repository has no address. Choose one on your account page.' } };
        const base = scratchName(text);
        for (let i = 0; i < 6; i++) {
            const name = i === 0 ? base : `${base.slice(0, 37).replace(/-+$/, '')}-${i + 1}`;
            try {
                const made = await forge.createRepo({ subject: p.subject, username: p.username }, { name, description: String(text || '').replace(/\s+/g, ' ').trim().slice(0, 200), isPrivate: true });
                return { repo: made };
            } catch (e) {
                if (e && e.status === 409 && e.code === 'git.name_taken') continue;   // that name is taken: the next one
                log.warn(`[Codes] scratch repository for ${p.subject} refused: ${String((e && e.message) || e).slice(0, 160)}`);
                return { problem: { code: e && e.code === 'git.unlinked' ? 'repo.no_username' : 'repo.create_failed', detail: String((e && e.message) || 'OpenVibe Git did not make the repository.').slice(0, 200) } };
            }
        }
        return { problem: { code: 'repo.name_taken', detail: `You already have repositories called ${base} and ${base}-2 to -6.` } };
    }

    async function dockCreate(req, res) {
        const p = req.principal;
        if (!p.owner) return problem(req, res, 422, 'codes.task_invalid', 'services start tasks with codes.task-start-request@1 (a prompt and a repo)');
        let b = req.body || {};
        let uploaded = [];
        if (isMultipart(req)) {
            if (!attachments) return problem(req, res, 503, 'codes.attachments_unavailable', 'file uploads are not configured here');
            try {
                const parsed = await readMultipart(req, { maxBytes: attachments.MAX_MESSAGE_BYTES });
                b = parsed.fields || {};
                uploaded = parsed.files || [];
            } catch (e) { return problem(req, res, e.status || 500, e.code || 'codes.task_invalid', String((e && e.message) || 'the form could not be read').slice(0, 300)); }
        }
        const first = (v) => (Array.isArray(v) ? v[0] : v);
        const text = String(first(b.text) || '').trim().slice(0, 16000);
        let mode = String(first(b.mode) || '').trim();
        if (!DOCK_MODES.includes(mode)) return problem(req, res, 422, 'codes.task_invalid', 'mode is make, openvibe, create or repo');
        if (!text) return problem(req, res, 422, 'codes.task_invalid', 'write what you want made or changed first');
        let repoIn = String(first(b.repo) || '').trim().slice(0, 500);
        // Make or change (2026-11-13, the owner: "combine … create and my code … infer that information based on the
        // prompt"): a repository named in the words, or one of yours mentioned by name, means work on it; otherwise it
        // is something new.
        if (mode === 'make') {
            if (!repoIn) repoIn = await repoFromWords(p.subject, text);
            mode = repoIn ? 'repo' : 'create';
        }
        // Code mode with no repository (the Frame sends scratch: plan §AD.28 item 3): Codes takes it on a new private
        // repository of the person's on OpenVibe Git. Without OpenVibe Git or a username, the answer is the handover below
        // and says why. The site's own "Something new" (mode create, no scratch) keeps its handover.
        let madeRepo = null, scratchProblem = null;
        const scratch = first(b.scratch) === true || ['1', 'true', 'yes', 'on'].includes(String(first(b.scratch) ?? '').toLowerCase());
        // A new repository only for words that ask for something to be made (11-21: "Test" in Code mode made goosely/test).
        // Anything else names no repository and asks for nothing new: the answer asks which, or what to build.
        if (mode === 'create' && scratch && !asksToMake(text)) {
            return problem(req, res, 422, 'codes.repo_needed', 'Which repository? Name one of yours, or say what to build ("Build a landing page for my stream") and Codes starts a new one.');
        }
        // The composer's choice, through the Frame's run start (openvibe-shared 4.259.0; the owner, 11-15: "choose your
        // harness … configure your model … choose a node"): a harness from GET /api/v1/harnesses, a model it offers
        // (one it does not offer leaves the harness's own choice), and the person's computer, checked by Link.
        const harnessIn = String(first(b.harness) || '').trim().slice(0, 64);
        const modelIn = String(first(b.model) || '').trim().slice(0, 120);
        let who = null;
        if (harnessIn) {
            const aiCatalog = !!(config.aiCatalog && config.aiCatalog.enabled);
            who = models.parse(`${harnessIn}|${modelIn}`, harnesses, { aiCatalog }) || models.parse(`${harnessIn}|`, harnesses, { aiCatalog });
        }
        // A request that starts a task (not the handover below) is refused here, before a scratch repository is made.
        const startsTask = mode !== 'create' || scratch;
        if (harnessIn && (!who || !who.agent) && startsTask) return problem(req, res, 422, 'codes.agent_unknown', 'harness is one of GET /api/v1/harnesses, or absent for the router to pick');
        const header = String(req.headers.authorization || '');
        const token = req.token || (req.viewer && req.viewer.token) || (header.startsWith('Bearer ') ? header.slice(7).trim() : null);
        // The person's computer: Link checks it is theirs and can run coding tasks, then the task is pinned to it. It is
        // checked before anything is made for the task (a scratch repository below), so a refused machine leaves nothing.
        let pin = null;
        const machineIn = String(first(b.machine) || '').trim();
        if (machineIn && startsTask) {
            if (!machines || typeof machines.pick !== 'function') return problem(req, res, 503, 'codes.machines_unavailable', 'Codes cannot reach Link to check that computer right now');
            const chosen = await machines.pick(token, machineIn).catch(() => null);
            if (!chosen || !chosen.ok || !chosen.choice || !chosen.choice.id) return problem(req, res, 409, 'codes.machine_unavailable', (chosen && chosen.problem && chosen.problem.detail) || 'Link could not check that computer.');
            pin = chosen.choice.id;
            // The site's twin (POST /chat): the agent the task runs must be signed in on that computer now (plan new 49).
            // That is the agent start() will run: a model plan (named here, or the person's own) runs openvibe-ai.
            const wantsPlan = b.plan != null || b.preset != null;
            const agentId = typeof taskStore.agentOf === 'function'
                ? taskStore.agentOf({ agent: who && who.agent ? who.agent : null, ...(wantsPlan ? { plan: true } : {}) })
                : (wantsPlan ? 'openvibe-ai' : (who && who.agent) || null);
            const offer = agentId ? harnesses.list().find((h) => h.id === agentId) : null;
            const ready = await machineChoice.check({ fleet, subject: p.subject, token, pin, agent: agentId, name: (offer && offer.name) || agentId });
            if (!ready.ok) return problem(req, res, 409, 'codes.machine_not_ready', ready.detail);
        }
        if (mode === 'create' && scratch) {
            const out = await makeScratchRepo(p, text);
            if (out.repo) { madeRepo = out.repo; repoIn = out.repo.clone_url; mode = 'repo'; }
            else scratchProblem = out.problem;
        }
        const named = [
            ...(Array.isArray(b.attachments) ? b.attachments : b.attachments ? [b.attachments] : []),
            ...(Array.isArray(b.attachment_ids) ? b.attachment_ids : b.attachment_ids ? [b.attachment_ids] : []),
        ].map(String).filter(Boolean);
        // Something new: OpenVibe AI builds it on openvibe.space, like the site's own handover. No Codes task is
        // started: the answer is where to press Build. Files ride with a task, never with a handover.
        if (mode === 'create') {
            if (repoIn || named.length || uploaded.length || b.plan != null || b.preset != null) {
                return problem(req, res, 422, 'codes.create_invalid', 'Something new starts in OpenVibe AI, where you can add the repository and the files there.');
            }
            return res.json({ id: null, url: start.spaceHref({ text }), ...(scratchProblem ? { scratch: scratchProblem } : {}) });
        }
        // The files this task carries: uploaded before send by their ids, or posted with the form now (no
        // JavaScript). A limit or a program is refused before any task is started; an id from outside Codes names
        // where it resolves (composer.attachment@1, once OpenVibe.Media serves it).
        let ids = [];
        if (named.length || uploaded.length) {
            if (!attachments) return problem(req, res, 503, 'codes.attachments_unavailable', 'file uploads are not configured here');
            const foreign = named.find((id) => !FIL.test(id));
            if (foreign) return problem(req, res, 422, 'codes.attachment_unresolved', `attach ${foreign.slice(0, 40)} on openvibe.codes first: shared library files arrive with composer.attachment@1`);
            try {
                const saved = uploaded.length ? await attachments.saveMany(p.subject, uploaded) : [];
                const pending = await attachments.pending(p.subject, [...saved.map((f) => f.id), ...named]);
                ids = pending.map((f) => f.id);
            } catch (e) { return problem(req, res, e.status || 500, e.code || 'codes.task_invalid', String((e && e.message) || 'the files could not be attached').slice(0, 300)); }
        }
        // Which repository the task works on: one of OpenVibe's own projects, or the person's own address.
        let targets = null;
        let repoUrl = '';
        if (mode === 'openvibe') {
            if (repoIn) {
                const hit = start.PROJECTS.find((x) => x.repository === repoIn || x.url === start.normalizeRepo(repoIn));
                if (!hit) return problem(req, res, 422, 'codes.repo_unknown', 'pick one of OpenVibe\u2019s own projects, or name yours with mode repo');
                repoUrl = hit.url;
            } else {
                const found = start.matchProjects(text);
                if (!found.length) {
                    return problem(req, res, 422, 'codes.project_unknown', 'say which OpenVibe site this is for, in your own words (like Live, Chat or Games, or \u201cthe navbar\u201d), or pick it from the list');
                }
                targets = found;
                repoUrl = found[0].url;
            }
        } else {
            repoUrl = start.normalizeRepo(repoIn);
            if (!repoUrl) {
                return problem(req, res, 422, 'codes.task_invalid', repoIn
                    ? 'That is not a Git address Codes can clone: use https://\u2026, git@host:owner/name or owner/name, with no password in it.'
                    : 'Pick a repository (owner/name or any Git URL), choose an OpenVibe site, or start something new.');
            }
        }
        let args;
        try {
            args = parseArgs(JSON.stringify({ repo: repoUrl, prompt: text, permission: 'edit', ...(who && who.agent ? { agent: who.agent } : {}), ...(who && who.model ? { model: who.model } : {}),
                ...(b.push === false ? {} : { push: { pull_request: b.pull_request !== false } }) }));
        } catch (e) {
            return problem(req, res, 422, 'codes.task_invalid', e.message);
        }
        let project = null;
        try {
            project = await taskStore.latestProject(p.subject)
                || (conductor ? await conductor.projectFor(token, p.subject) : null);
        } catch { project = null; }
        if (!project) return problem(req, res, 409, 'codes.no_project', 'Codes could not find or make a project for you on OpenVibe.Services: sign in again and retry.');
        if (b.plan != null || b.preset != null) {
            if (!modelPlans) return problem(req, res, 503, 'codes.model_plans_unavailable', 'model plans are unavailable');
            try {
                const selected = await modelPlans.select(p.subject, project, { plan: b.plan ?? null, preset: b.preset ?? null });
                args = { ...args, plan: selected.plan, plan_source: selected.source, preset: selected.preset, model_fallbacks: selected.fallbacks };
            } catch (e) { return problem(req, res, e.status || 500, e.code || 'codes.model_plan_invalid', e.message); }
        }
        // A pull request at the end, as the composer promises (12-11: the page's messenger starts tasks here, and Codex's
        // Run test on ov-node-01 made its change and left it uncommitted twice); a caller that says push: false keeps it.
        const jobInput = (repo, prompt, briefText = null) => JSON.stringify({ repo, prompt, ...(briefText ? { brief_text: briefText } : {}), permission: 'edit', ...(who && who.agent ? { agent: who.agent } : {}), ...(who && who.model ? { model: who.model } : {}),
            ...(b.push === false ? {} : { push: { pull_request: b.pull_request !== false } }) });
        let firstRow = null;
        const notStarted = [];
        try {
            if (targets && targets.length > 1) {
                // One request across several projects: a task for each, each told what the others are, like the site.
                const names = targets.map((x) => x.repository.replace(/^OpenVibers\//, ''));
                for (const [i, x] of targets.entries()) {
                    const note = `\n\n(This request spans ${names.join(', ')}. This task is the ${names[i]} part; the others are separate tasks. Change only what this repository needs, and keep the names and behaviour consistent with the other parts.)`;
                    // The span note is Codes' own text: the person's words travel beside it for the skills brief.
                    const each = { ...parseArgs(jobInput(x.url, `${text}${note}`.slice(0, 16000), text)),
                        ...(args.plan ? { plan: args.plan, plan_source: args.plan_source, preset: args.preset, model_fallbacks: args.model_fallbacks } : {}) };
                    let row;
                    try {
                        row = await taskStore.start({ subject: p.subject, project, args: each, attachmentIds: i === 0 ? ids : [], pin, mode: 'openvibe' });
                    } catch (e) {
                        // The day's free minutes on shared nodes ran out part way (plan new 269): the parts that started
                        // run, so the answer names them and lists the rest with why, never a refusal over a running task.
                        if (!firstRow || !e || e.code !== 'codes.free_minutes_used') throw e;
                        notStarted.push(...targets.slice(i).map((y) => ({ repository: y.repository, code: e.code, detail: String(e.message).slice(0, 300) })));
                        break;
                    }
                    if (!firstRow) firstRow = row;
                }
            } else {
                firstRow = await taskStore.start({ subject: p.subject, project, args, attachmentIds: ids, pin, mode: mode === 'openvibe' ? 'openvibe' : 'repo' });
            }
        } catch (e) {
            return problem(req, res, e.status || 502, e.code || 'codes.task_failed', String((e && e.message) || 'the task could not start').slice(0, 300));
        }
        log.info(`[Codes] task ${firstRow.id} started from the Dock for ${p.subject} (${mode}${madeRepo ? `, new repository ${madeRepo.full_name}` : ''})`);
        // The repository made for it, kept with the task (migration 0051) so its summary keeps saying so.
        if (madeRepo && /^https:\/\//.test(String(madeRepo.html_url || ''))) {
            await db.query('UPDATE run_tasks SET made_repo = $2::jsonb WHERE id = $1', [firstRow.id, JSON.stringify({ full_name: String(madeRepo.full_name).slice(0, 164), url: String(madeRepo.html_url).slice(0, 500) })])
                .catch((e) => log.warn(`[Codes] task ${firstRow.id}: the made repository was not kept: ${String((e && e.message) || e).slice(0, 160)}`));
        }
        return res.status(201).json({ id: firstRow.id, url: `${config.baseUrl}/tasks/${firstRow.id}`, ...(madeRepo ? { repository: { full_name: madeRepo.full_name, html_url: madeRepo.html_url, private: madeRepo.private } } : {}),
            ...(notStarted.length ? { not_started: notStarted } : {}) });
    }

    r.post('/tasks', guardAny('codes.task.start'), actorLimits.budget('codes.task.start'), json, async (req, res) => {
        const b = req.body;
        // The Dock's shape takes its own path; services and the site shape keep the contract below.
        if ((b && b.mode != null) || isMultipart(req)) return dockCreate(req, res);
        // Actor back-reference: the contract does not carry these yet, so they are stripped before validation and stored
        // separately. When the contract is amended, pass them through instead.
        const actorRef = {};
        if (typeof b.actor_task_id === 'string') actorRef.task_id = b.actor_task_id;
        if (typeof b.actor_step_id === 'string') actorRef.step_id = b.actor_step_id;
        const bodyForValidate = { ...b };
        delete bodyForValidate.actor_task_id;
        delete bodyForValidate.actor_step_id;
        delete bodyForValidate.goal;
        delete bodyForValidate.effort;
        delete bodyForValidate.plan;
        delete bodyForValidate.preset;
        const check = validate('codes.task-start-request@1', bodyForValidate);
        if (!check.valid) return problem(req, res, 422, 'codes.task_invalid', check.errors.map((e) => `${e.instancePath || 'body'} ${e.message}`).join('; ').slice(0, 500));
        let goal = null;
        if (b.goal != null) {
            if (!config.goals.enabled) return problem(req, res, 409, 'codes.goals_disabled', 'goal tasks are disabled');
            const g = b.goal, limits = g && g.budget || {};
            if (!g || typeof g !== 'object' || Array.isArray(g) || typeof g.goal !== 'string' || !g.goal.trim() || g.goal.length > 4000 || !g.check || !['command', 'url', 'rubric'].includes(g.check.kind) || typeof g.check.value !== 'string' || !g.check.value.trim() || g.check.value.length > 4000) return problem(req, res, 422, 'codes.goal_invalid', 'goal requires a condition and a typed check');
            if (!limits || typeof limits !== 'object' || Array.isArray(limits) || Object.entries(limits).some(([k, v]) => !['tokens', 'turns', 'active_minutes'].includes(k) || !Number.isInteger(v) || v < 1) || (g.no_progress_limit != null && (!Number.isInteger(g.no_progress_limit) || g.no_progress_limit < 1 || g.no_progress_limit > 20))) return problem(req, res, 422, 'codes.goal_invalid', 'goal budgets and no-progress limit must be positive bounded integers');
            goal = { goal: g.goal.trim(), check: { kind: g.check.kind, value: g.check.value.trim() }, budget: limits, no_progress_limit: g.no_progress_limit || 3, proposal: null, evidence: null, verdict: null };
        }
        if (b.agent && !harnesses.list().some((a) => a.id === b.agent)) return problem(req, res, 422, 'codes.agent_unknown', 'agent is one of GET /api/v1/harnesses, or absent for the router to pick');
        // The effort the task asks for (ai.effort@1 plus xhigh; auto is the harness default, resolved by AI's own
        // role and task defaults on the AI path). The contract does not carry it yet, so like the goal above it is
        // stripped before validation; when the contract is amended, pass it through instead.
        const effort = b.effort == null || b.effort === '' ? null : String(b.effort);
        if (effort != null && !['auto', 'low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) return problem(req, res, 422, 'codes.effort_invalid', 'effort is auto, low, medium, high, xhigh or max');
        const p = req.principal;
        const key = b.idempotency_key || null;
        if (key) {
            const seen = await byKey(p, key);
            if (seen) return res.status(200).json({ task: taskStore.present(await taskStore.refresh(seen)), created: false });
        }
        let args;
        try {
            args = parseArgs(JSON.stringify({
                repo: b.repo, ref: b.ref || null, prompt: b.prompt, agent: b.agent || null, permission: b.permission || 'edit', ...(goal ? { goal } : {}),
                ...(effort ? { effort } : {}),
                ...(b.push ? { push: { pull_request: b.pull_request === true } } : {}),
            }));
        } catch (e) {
            return problem(req, res, 422, 'codes.task_invalid', e.message);
        }
        const project = await taskStore.latestProject(p.subject);
        if (!project) {
            return problem(req, res, 409, 'codes.no_project', `this person has not run a task on ${config.baseUrl}/run yet: a service's task runs in the project of their latest one there, on a machine of theirs (openvibe.my/#machines)`);
        }
        if (b.plan != null || b.preset != null) {
            if (!modelPlans) return problem(req, res, 503, 'codes.model_plans_unavailable', 'model plans are unavailable');
            try {
                const selected = await modelPlans.select(p.subject, project, { plan: b.plan || null, preset: b.preset || null });
                args = { ...args, plan: selected.plan, plan_source: selected.source, preset: selected.preset, model_fallbacks: selected.fallbacks };
            } catch (e) { return problem(req, res, e.status || 500, e.code || 'codes.model_plan_invalid', e.message); }
        }
        let row;
        try {
            row = await taskStore.start({ subject: p.subject, project, args, via: p.via, key, actorRef: Object.keys(actorRef).length ? actorRef : null });
        } catch (e) {
            // Two requests with one key at once: the unique index lets one in; the other answers with it.
            const seen = key && e && e.code === '23505' ? await byKey(p, key) : null;
            if (!seen) throw e;
            return res.status(200).json({ task: taskStore.present(seen), created: false });
        }
        log.info(`[Codes] task ${row.id} started by ${p.via} for ${p.subject}: ${row.state}`);
        return res.status(201).json({ task: taskStore.present(row), created: true });
    });

    // Bench is the only caller: it supplies a service token for Codes plus the signed-in user's short-lived
    // Network token in a private server-to-server header. The latter is used only to provision the user's own project.
    r.post('/benchmarks/:id/run', guardAny('codes.task.start'), json, async (req, res) => {
        const p = req.principal;
        if (p.owner) return problem(req, res, 403, 'codes.bench_service_required', 'Bench starts verified benchmark tasks.');
        const userToken = String(req.get('x-ov-user-token') || '').trim();
        const user = await keys.verifyUser(userToken, { issuer: config.networkIssuer, audience: config.oauth.sessionAudience });
        if (!user.ok || user.claims.subject_id !== p.subject) return problem(req, res, 403, 'codes.bench_subject_mismatch', 'The signed-in person must match X-OV-Subject.');
        if (!benchTokens) return problem(req, res, 503, 'codes.bench_unconfigured', 'Codes has no Network client credentials for Bench.');
        const b = req.body || {};
        // A retried request (Bench's answer was lost) names the same Idempotency-Key: it gets its first matrix back,
        // and nothing more is admitted.
        const requestKey = String(req.get('idempotency-key') || (typeof b.idempotency_key === 'string' ? b.idempotency_key : '') || '');
        if (requestKey && !/^[A-Za-z0-9._:~-]{8,200}$/.test(requestKey)) return problem(req, res, 422, 'codes.bench_invalid', 'Idempotency-Key is 8 to 200 letters, digits or ._:~-');
        const known = requestKey ? await benchLine.replay(p.subject, requestKey) : null;
        if (known) return res.status(200).json(await benchAnswer(p.subject, known, { created: false }));
        const models = Array.isArray(b.models) ? b.models.map(String) : [];
        const requestedHarnesses = Array.isArray(b.harnesses) ? b.harnesses.map(String) : [];
        const repeat = Number(b.repeat);
        if (!models.length || !requestedHarnesses.length || !Number.isInteger(repeat) || repeat < 1 || repeat > 10
            || models.some((m) => !m || m.length > 120) || new Set(requestedHarnesses).size !== requestedHarnesses.length) {
            return problem(req, res, 422, 'codes.bench_invalid', 'models and harnesses are required; repeat must be 1–10.');
        }
        const available = new Set(harnesses.list().map((h) => h.id));
        if (requestedHarnesses.some((h) => !available.has(h))) return problem(req, res, 422, 'codes.bench_harness_unknown', 'A harness is not in GET /api/v1/harnesses.');
        // A spending cap for the whole matrix (plan 280), optional: kept with every cell, and once what its tasks report
        // spending reaches it nothing more of it starts (bench-queue.js capSpent). Without one nothing changes.
        const maxUsd = b.max_usd == null ? null : b.max_usd;
        if (maxUsd != null && !(typeof maxUsd === 'number' && Number.isFinite(maxUsd) && maxUsd > 0 && maxUsd <= BENCH_MAX_USD)) {
            return problem(req, res, 422, 'codes.bench_invalid', `max_usd is a dollar amount above 0 and at most ${BENCH_MAX_USD}.`);
        }
        // A start sent twice must not start two matrices: each one costs the person model time. Bench gives up on
        // this answer after 15 seconds and tells the person to try again, and a double click sends it twice at once,
        // and Bench sends no Idempotency-Key. So one start per person is under way in this process at a time (another
        // meanwhile is 429, never 409, which Bench's run form reads as a cost confirmation), and without a key the same
        // request again within ten minutes answers the matrix it admitted instead of admitting another (benchLine.recent,
        // checked again under the person's lock when it is admitted). A matrix the person stopped is never answered again.
        const request = requestKey ? null : crypto.createHash('sha256').update(JSON.stringify([String(req.params.id), models, requestedHarnesses, repeat, ...(maxUsd != null ? [maxUsd] : [])])).digest('hex').slice(0, 32);
        const repeatOf = request ? { request, since: store.now() - BENCH_REPEAT_MS } : null;
        if (benchStarting.has(p.subject)) return problem(req, res, 429, 'codes.bench_start_in_progress', 'This benchmark run is still being started; its tasks appear in your list.');
        benchStarting.add(p.subject);
        try {
            const earlier = repeatOf ? await benchLine.recent({ subject: p.subject, via: p.via, ...repeatOf }) : null;
            if (earlier) return res.status(200).json(await benchAnswer(p.subject, earlier, { created: false }));
            let definition;
            try {
                const response = await fetch(`${config.bench.url}/api/v1/benchmarks/${encodeURIComponent(String(req.params.id))}`, {
                    headers: { ...(await benchTokens.authHeaders()), Accept: 'application/json' }, signal: AbortSignal.timeout(15000),
                });
                const body = await response.json().catch(() => ({}));
                if (!response.ok) return problem(req, res, response.status, body.code || 'codes.bench_definition_failed', body.detail || 'Bench did not return the benchmark definition.');
                definition = body.definition;
            } catch (e) { return problem(req, res, 503, 'codes.bench_unavailable', `Bench did not answer: ${e.message}`); }
            let matrix;
            try { matrix = expandMatrix(definition, models, requestedHarnesses, repeat); }
            catch (e) { return problem(req, res, 422, e.code || 'codes.bench_empty', e.message); }
            if (!matrix.length) return problem(req, res, 422, 'codes.bench_empty', 'The benchmark has no tasks.');
            const total = matrix.length;
            if (total > config.bench.maxMatrixSize) return problem(req, res, 422, 'codes.bench_matrix_too_large', `This matrix has ${total} tasks; the limit is ${config.bench.maxMatrixSize}.`);
            // At most three of the person's benchmark tasks run at once (benchLine): the rest of the matrix waits its
            // turn, and the tasks still waiting count toward the daily cap as if they had started today. This early check
            // spares Network a project call; the cap itself is checked again under the person's lock when it is admitted.
            const today = store.now() - (store.now() % 86400000);
            const daily = Number(await db.value("SELECT COUNT(*)::int AS n FROM run_tasks WHERE subject = $1 AND actor_ref ? 'bench' AND created_at >= $2", [p.subject, today]))
                + await benchLine.waiting(p.subject);
            if (daily + total > config.bench.dailyTasks) return problem(req, res, 429, 'codes.bench_daily_limit', `The daily benchmark task cap is ${config.bench.dailyTasks}.`);

            let project;
            try {
                const headers = { Authorization: `Bearer ${userToken}`, Accept: 'application/json' };
                const projectsResponse = await fetch(`${config.networkInternalUrl}/api/v1/projects`, { headers, signal: AbortSignal.timeout(8000) });
                if (!projectsResponse.ok) throw new Error(`Network answered ${projectsResponse.status}`);
                const projects = (await projectsResponse.json()).projects || [];
                project = projects.find((x) => x.name === 'bench' && !x.archived_at)?.id;
                if (!project) {
                    const created = await fetch(`${config.networkInternalUrl}/api/v1/projects`, {
                        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'bench' }), signal: AbortSignal.timeout(8000),
                    });
                    if (!created.ok) throw new Error(`Network answered ${created.status}`);
                    project = (await created.json()).id;
                }
            } catch (e) { return problem(req, res, 502, 'codes.bench_project_failed', `Could not get or create the person's bench project: ${e.message}`); }

            const session = `${req.params.id}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
            const cells = [];
            const runIds = new Map();
            for (const cell of matrix) {
                const { task, model, harness, repetition } = cell;
                const key = `${model}\u0000${harness}\u0000${repetition}`;
                if (!runIds.has(key)) runIds.set(key, store.newId('brn'));
                const runId = runIds.get(key);
                const harnessOffer = harnesses.list().find((h) => h.id === harness);
                const inputs = Array.isArray(task.files) ? JSON.stringify(task.files).slice(0, 3000) : '';
                const prompt = `Benchmark ${b.benchmark || req.params.id}, task ${task.id}.\n\n${String(task.prompt).slice(0, 10000)}${inputs ? `\n\nInput files:\n${inputs}` : ''}\n\nReturn only the requested artifact content. Respect the per-task limits: ${Number(definition.limits && definition.limits.ms) || 0} ms, ${Number(definition.limits && definition.limits.tokens) || 0} tokens, $${Number(definition.limits && definition.limits.usd) || 0}.`;
                const limits = definition.limits || {};
                const args = parseArgs(JSON.stringify({ kind: 'bench', prompt, agent: harness, model, limits }));
                cells.push({ args,
                    actorRef: { bench: { ...(request ? { request } : {}), ...(maxUsd != null ? { max_usd: maxUsd } : {}), run_id: runId, task_count: matrix.filter((x) => x.model === model && x.harness === harness && x.repetition === repetition).length, benchmark: `${req.params.id}@${Number(definition.version) || 1}`, session, model, provider: (harnessOffer && harnessOffer.provider) || String(model).split('/')[0] || 'unknown', harness, harness_version: (harnessOffer && harnessOffer.version) || 'unknown', repetition, task_id: String(task.id), kind: definition.kind, expected: task.expected, judges: definition.judges || [], scoring: definition.scoring || {}, limits: definition.limits || {} } } });
            }
            let admitted;
            try { admitted = await benchLine.admit({ subject: p.subject, project, via: p.via, session, cells, key: requestKey || null, dailyCap: config.bench.dailyTasks, repeatOf }); }
            catch (e) {
                if (e && e.code === 'codes.bench_daily_limit') return problem(req, res, 429, e.code, e.message);
                // Nothing was admitted (the cells are written in one transaction): a retry starts the matrix afresh.
                return problem(req, res, 502, 'codes.bench_start_failed', `Codes could not admit this matrix: ${e.message}`);
            }
            // Admitted is durable: a cell that could not start yet waits, so the answer is 202 whatever started now.
            return res.status(admitted.replay ? 200 : 202).json(await benchAnswer(p.subject, admitted.session, { created: !admitted.replay }));
        } finally { benchStarting.delete(p.subject); }
    });

    /**
     * One matrix as it stands: its tasks started so far, and its cells counted as running (live now), ended (finished,
     * or could not start) and waiting (for one of the person's slots). running + ended + waiting = total.
     */
    async function benchAnswer(subject, session, { created }) {
        const rows = await db.many("SELECT * FROM run_tasks WHERE subject = $1 AND actor_ref ? 'bench' AND actor_ref->'bench'->>'session' = $2 ORDER BY created_at, id", [subject, session]);
        const tasksOf = rows.map((row) => taskStore.present(row));
        const c = await benchLine.counts(subject, session);
        const cap = c.max_usd != null ? { max_usd: c.max_usd, spent_usd: c.spent_usd, capped: c.capped } : {};
        return { session, created, tasks: tasksOf, task: tasksOf[0] || null, total: c.total, running: c.running, ended: c.ended, waiting: c.waiting, limit: benchLine.limit, ...cap };
    }

    /** A benchmark session id as Codes makes them (`<benchmark>:<ms>:<random>`): printable, short. */
    const SESSION = /^[\x21-\x7e]{1,300}$/;
    /** The matrix the caller may see: a service only the ones it admitted for the person, the person all of theirs. */
    const benchSession = async (req) => {
        const session = String(req.params.session || '');
        if (!SESSION.test(session)) return null;
        const p = req.principal;
        return await benchLine.owns({ subject: p.subject, session, via: p.owner ? null : p.via }) ? session : null;
    };
    /** benchAnswer without `created`: a read or a cancel makes nothing. */
    const benchState = async (subject, session) => {
        const { created, ...answer } = await benchAnswer(subject, session, { created: false });
        return answer;
    };

    // A matrix as it stands, with how many of its tasks still wait for one of the person's three slots (plan 276).
    r.get('/benchmarks/sessions/:session', guardAny('codes.task.read'), actorLimits.reads('codes.read'), async (req, res) => {
        const session = await benchSession(req);
        if (!session) return problem(req, res, 404, 'codes.bench_session_unknown', 'no such benchmark session of yours');
        return res.json(await benchState(req.principal.subject, session));
    });

    // Cancel a whole matrix (plan 276): its waiting tasks never start, its live ones stop, and their slots go to the
    // person's other waiting tasks. Its unfinished runs are not published. Cancelling again changes nothing.
    r.post('/benchmarks/sessions/:session/cancel', guardAny('codes.task.cancel'), actorLimits.budget('codes.task.start'), async (req, res) => {
        const session = await benchSession(req);
        if (!session) return problem(req, res, 404, 'codes.bench_session_unknown', 'no such benchmark session of yours');
        const p = req.principal;
        const out = await benchLine.cancelSession({ subject: p.subject, session, via: p.owner ? null : p.via });
        if (!out) return problem(req, res, 404, 'codes.bench_session_unknown', 'no such benchmark session of yours');
        log.info(`[Codes] benchmark session cancelled by ${p.via || p.subject}: ${out.cancelled} waiting, ${out.stopped} stopped`);
        return res.json({ ...(await benchState(p.subject, session)), cancelled: out.cancelled, stopped: out.stopped });
    });

    /**
     * The caller's tasks, newest first: the person's own (whoever started them), or the ones this service started for
     * the person. ?state=narrows it to the words `openvibe-codes task list` prints: running (queued, placed, running),
     * needs (the engine left it unfinished for the person), done (ended, and not unfinished).
     */
    const LIST_LIMIT = 100;
    r.get('/tasks', guardAny('codes.task.read'), actorLimits.reads('codes.read'), async (req, res) => {
        const p = req.principal;
        const state = String(req.query.state || '').trim();
        if (state && !['running', 'needs', 'done'].includes(state)) return problem(req, res, 422, 'codes.task_invalid', 'state is running, needs or done');
        const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), LIST_LIMIT);
        const where = p.owner ? { sql: 'subject = $1', args: [p.subject] } : { sql: 'subject = $1 AND via = $2', args: [p.subject, p.via] };
        if (state === 'running') where.sql += " AND state IN ('queued', 'placed', 'running')";
        if (state === 'needs') where.sql += " AND outcome = 'unfinished'";
        if (state === 'done') where.sql += " AND state IN ('succeeded', 'failed', 'cancelled', 'expired') AND outcome IS DISTINCT FROM 'unfinished'";
        const rows = await db.many(`SELECT * FROM run_tasks WHERE ${where.sql} ORDER BY created_at DESC LIMIT $${where.args.length + 1}`, [...where.args, limit]);
        return res.json({ tasks: rows.map((row) => ({ ...taskStore.present(row), outcome: { state: row.end_state || row.outcome || null, note: row.outcome_note || null } })) });
    });

    r.get('/tasks/:id', guardAny('codes.task.read'), actorLimits.reads('codes.read'), async (req, res) => {
        const row = await viewable(req);
        if (!row) return problem(req, res, 404, 'codes.task_not_found', 'no such task of this service for this person');
        return res.json(await timeline(await taskStore.refresh(row)));
    });

    /** The task's event stream: the session's lines in order, resumable with Last-Event-ID, plus the attempts. */
    r.get('/tasks/:id/events', guardAny('codes.task.read'), actorLimits.reads('codes.read'), async (req, res) => {
        const row = await viewable(req);
        if (!row) return problem(req, res, 404, 'codes.task_not_found', 'no such task of this service for this person');
        return await taskEvents.stream(req, res, row);
    });

    const agentRuns = require('../agent-ui/codes').createCodesRuns({ store, fallback: require('../agent-ui/titles').createTitleFallback({ config, clean: require('../agent-ui/codes').clean }) });
    const agentsRun = createAgentsRunView({ store, harnesses, config });
    const wantsAgentsRun = (req) => String(req.query.shape || req.query.contract || '') === 'agents.run@1'
        || /application\/vnd\.openvibe\.agents\.run\+json/i.test(String(req.get('accept') || ''));
    r.get('/runs/:id', guardAny('codes.task.read'), actorLimits.reads('codes.read'), async (req, res) => {
        const match = /^(tsk_[0-9A-HJKMNP-TV-Z]{26})(?:~([1-9][0-9]*))?$/.exec(req.params.id);
        const attempt = match && match[2] ? Number(match[2]) : null;
        if (match) req.params.id = match[1];
        const task = await viewable(req);
        const row = task && await agentRuns.resolve(task, attempt);
        if (!row) return problem(req, res, 404, 'codes.task_not_found', 'no such task of this service for this person');
        if (!(config.agentUiSetting ? config.agentUiSetting() : config.agentUi)) return problem(req, res, 404, 'codes.runs_disabled', 'Run streams are disabled.');
        if (wantsAgentsRun(req)) return res.json(await agentsRun(row));
        return res.json(await agentRuns.snapshot(row));
    });
    r.get('/runs/:id/events', guardAny('codes.task.read'), actorLimits.reads('codes.read'), async (req, res) => {
        const match = /^(tsk_[0-9A-HJKMNP-TV-Z]{26})(?:~([1-9][0-9]*))?$/.exec(req.params.id);
        const attempt = match && match[2] ? Number(match[2]) : null;
        if (match) req.params.id = match[1];
        const task = await viewable(req);
        const row = task && await agentRuns.resolve(task, attempt);
        if (!row) return problem(req, res, 404, 'codes.task_not_found', 'no such task of this service for this person');
        if (!(config.agentUiSetting ? config.agentUiSetting() : config.agentUi)) return problem(req, res, 404, 'codes.runs_disabled', 'Run streams are disabled.');
        return agentRuns.stream(req, res, row);
    });

    /**
     * The Run API's message (agents.message@1, Contracts 0.434.0), on the runs the Frame reads above. TEXT carries the
     * task on, or waits for the next attempt while one runs (as /tasks/:id/message). USE swaps what runs from this turn
     * on, in the same task and thread: another harness (a hand-over carrying the conversation so far), another model,
     * another effort. A swap needs the task between attempts (409 agents.run_busy while one runs); a task stopped on
     * purpose is 409 agents.run_closed; a model or harness Codes cannot run is 409 agents.use_unavailable, and nothing
     * changes. The answer is the person's step (agents.step@1): 201 when the task carried on, 202 when it waits. An
     * Idempotency-Key answers a repeat with the first answer for ten minutes.
     */
    const runMessages = new Map();
    r.post('/runs/:id/messages', guardAny('codes.task.start'), actorLimits.budget('codes.task.start'), json, async (req, res) => {
        const askedAt = ownerAsked(req);
        const id = runTaskId(req.params.id);
        if (id) req.params.id = id;
        const row = id && await mine(req);
        if (!row) return problem(req, res, 404, 'codes.task_not_found', 'no such task of this service for this person');
        const b = req.body || {};
        const text = typeof b.text === 'string' ? b.text.trim() : '';
        if (!text) return problem(req, res, 422, 'runs.say_needs_words', 'Say something ({ text })');
        if (Array.isArray(b.attachments) && b.attachments.length) return problem(req, res, 422, 'codes.attachments_unsupported', 'A Codes run takes words here: attach files on the task\'s page');
        const use = runUse(b.use);
        if (use && use.error) return problem(req, res, use.status, use.code, use.error);
        if (use && use.harness && !harnesses.list().some((a) => a.id === use.harness)) return problem(req, res, 409, 'agents.use_unavailable', `Codes has no harness ${use.harness}: see GET /api/v1/harnesses`);
        const key = String(req.get('idempotency-key') || (typeof b.idempotency_key === 'string' ? b.idempotency_key : '') || '');
        if (key && !/^[A-Za-z0-9._:~-]{8,200}$/.test(key)) return problem(req, res, 422, 'runs.bad_key', 'Idempotency-Key is 8 to 200 letters, digits or ._:~-');
        const memo = key ? `${row.id}|${key}` : null;
        if (memo && runMessages.has(memo)) { const seen = runMessages.get(memo); return res.status(seen.status).json(seen.body); }
        const out = use
            ? await taskStore.continueTask(row, { note: text, agent: use.harness || null, model: use.model || null, effort: use.effort || null, askedAt })
            : await taskStore.messageTask(row, { note: text, askedAt });
        if (out.error) {
            if (out.code === 'codes.bench_concurrency_limit') return problem(req, res, 429, out.code, out.error);
            if (out.code === 'codes.bench_spend_cap') return problem(req, res, 409, out.code, out.error);
            if (out.code === 'codes.free_minutes_used') return problem(req, res, 429, out.code, out.error);
            if (out.error === 'no such task') return problem(req, res, 404, 'codes.task_not_found', out.error);
            if (/needs words|at most/.test(out.error)) return problem(req, res, 422, 'codes.message_invalid', out.error);
            if (/stopped on purpose/.test(out.error)) return problem(req, res, 409, 'agents.run_closed', out.error);
            if (/still running/.test(out.error)) return problem(req, res, 409, 'agents.run_busy', out.error);
            return problem(req, res, 409, 'codes.task_conflict', out.error);
        }
        if (use && out.live) return problem(req, res, 409, 'agents.run_busy', 'an attempt is running: stop it or let it end, then swap');
        const last = await store.db.maybe('SELECT MAX(seq) AS seq FROM codes_session_lines WHERE task_id = $1', [row.id]);
        const step = { run_id: row.id, seq: Number((last && last.seq) || 0) + 1, kind: 'message', from: 'person', text: text.slice(0, 4000), started_at: new Date().toISOString() };
        const status = out.queued ? 202 : 201;
        if (memo) {
            runMessages.set(memo, { status, body: step });
            const timer = setTimeout(() => runMessages.delete(memo), 600_000);
            if (timer.unref) timer.unref();
        }
        if (!out.queued) log.info(`[Codes] task ${row.id} carried on by a run message${use ? ` (${Object.keys(use).join(', ')} swapped)` : ''}`);
        return res.status(status).json(step);
    });

    /** The Run API's stop: the running attempt stops, as /tasks/:id/stop; the answer is the run, stopped. */
    r.post('/runs/:id/stop', guardAny('codes.task.cancel'), actorLimits.budget('codes.task.start'), async (req, res) => {
        const id = runTaskId(req.params.id);
        if (id) req.params.id = id;
        const row = id && await mine(req);
        if (!row) return problem(req, res, 404, 'codes.task_not_found', 'no such task of this service for this person');
        const out = await taskStore.stopTask(row);
        if (out.error) return problem(req, res, 409, 'codes.task_conflict', out.error);
        if (out.pending) return res.status(202).json({ id: row.id, ref: `codes:${row.id}`, status: out.row.state });
        log.info(`[Codes] task ${row.id} stopped through the Run API by ${req.principal.via || req.principal.subject}`);
        return res.json({ id: row.id, ref: `codes:${row.id}`, status: 'stopped' });
    });

    /** The next attempt now: the owner carries the task on, or hands it to another agent. */
    r.post('/tasks/:id/continue', guardAny('codes.task.start'), actorLimits.budget('codes.task.start'), json, async (req, res) => {
        const askedAt = ownerAsked(req);
        const row = await mine(req);
        if (!row) return problem(req, res, 404, 'codes.task_not_found', 'no such task of this service for this person');
        const b = req.body || {};
        const note = typeof b.note === 'string' ? b.note.slice(0, 4000) : null;
        const agent = typeof b.agent === 'string' && b.agent ? b.agent : null;
        if (agent && !harnesses.list().some((a) => a.id === agent)) return problem(req, res, 422, 'codes.agent_unknown', 'agent is one of GET /api/v1/harnesses');
        const EFFORTS = ['auto', 'low', 'medium', 'high', 'xhigh', 'max'];
        const model = typeof b.model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:\/#-]{0,99}$/.test(b.model) ? b.model : null;
        const effort = EFFORTS.includes(b.effort) ? b.effort : null;
        const out = await taskStore.continueTask(row, { note: note || (typeof b.text === 'string' ? b.text.slice(0, 4000) : null), agent, model, effort, askedAt });
        // A benchmark task is carried on only into a free one of the person's three benchmark slots (plan 276).
        if (out.code === 'codes.bench_concurrency_limit') return problem(req, res, 429, out.code, out.error);
        if (out.code === 'codes.bench_spend_cap') return problem(req, res, 409, out.code, out.error);
        if (out.error) return problem(req, res, out.code === 'codes.free_minutes_used' ? 429 : 409, out.code === 'codes.free_minutes_used' ? out.code : 'codes.task_conflict', out.error);
        // One continuation at a time: an attempt that is already live answers this press, and no second one starts.
        if (!out.live) log.info(`[Codes] task ${row.id} carried on (${agent ? `with ${agent}` : 'by the owner'})`);
        return res.json(await timeline(out.row));
    });

    /**
     * A message to the task (ask 354): while an attempt is live the message waits for the next attempt (202, nothing
     * lost — a Run job on the person's own machine cannot be interrupted mid-run); when nothing runs it carries the
     * task on at once, like a continue with a note.
     */
    r.post('/tasks/:id/message', guardAny('codes.task.start'), actorLimits.budget('codes.task.start'), json, async (req, res) => {
        const askedAt = ownerAsked(req);
        const row = await mine(req);
        if (!row) return problem(req, res, 404, 'codes.task_not_found', 'no such task of this service for this person');
        const b = req.body || {};
        const text = typeof b.text === 'string' ? b.text : (typeof b.note === 'string' ? b.note : null);
        const out = await taskStore.messageTask(row, { note: text, askedAt });
        if (out.code === 'codes.bench_concurrency_limit') return problem(req, res, 429, out.code, out.error);
        if (out.code === 'codes.bench_spend_cap') return problem(req, res, 409, out.code, out.error);
        if (out.error) {
            if (out.code === 'codes.free_minutes_used') return problem(req, res, 429, out.code, out.error);
            const status = out.error === 'no such task' ? 404 : /needs words|at most/.test(out.error) ? 422 : 409;
            return problem(req, res, status,
                status === 404 ? 'codes.task_not_found' : status === 422 ? 'codes.message_invalid' : 'codes.task_conflict', out.error);
        }
        if (out.queued) {
            return res.status(202).json({ queued: true, message: { id: out.message.id, n: out.message.n, text: out.message.text } });
        }
        log.info(`[Codes] task ${row.id} carried on by a message`);
        return res.json(await timeline(out.row));
    });

    /**
     * "Race this task": the same brief and repository on two harnesses, one budget each (compare-arena-ecosystem.md §5).
     * A person names both, or one, or neither (Codes suggests two). The answer is the race and its two tasks; the
     * tests judgement and the merged-wins judge follow on the race's own page.
     */
    r.post('/tasks/:id/race', guardAny('codes.task.start'), actorLimits.budget('codes.task.start'), json, async (req, res) => {
        if (!races) return problem(req, res, 503, 'codes.race_unavailable', 'Race mode is not configured here.');
        const row = await mine(req);
        if (!row) return problem(req, res, 404, 'codes.task_not_found', 'no such task of this service for this person');
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        const agents = Array.isArray(b.agents) ? b.agents.map(String).filter(Boolean).slice(0, 2) : [];
        if (new Set(agents).size !== agents.length) return problem(req, res, 422, 'codes.race_agents', 'agents must be two different harnesses');
        if (agents.some((a) => !harnesses.list().some((h) => h.id === a))) return problem(req, res, 422, 'codes.agent_unknown', 'agents are harnesses from GET /api/v1/harnesses');
        try {
            const race = await races.startFromTask(row, { agents, via: req.principal.via });
            log.info(`[Codes] race ${race.id} started from task ${row.id} by ${req.principal.via || req.principal.subject}`);
            return res.status(201).json({ race: races.present(race), tasks: (race.sides || []).map((side) => ({ slot: side.slot, task_id: side.task_id, agent: side.agent })) });
        } catch (e) {
            return problem(req, res, e.status || 422, e.code || 'codes.race_failed', String((e && e.message) || 'the race could not start').slice(0, 300));
        }
    });

    /**
     * The running attempt stops: the outcome is "stopped" and nothing carries it on. The owner (the Dock's shape)
     * gets { ok }; a service keeps the timeline its capability was built on. Another person's task is 404, never
     * a refusal that says it exists.
     */
    /**
     * A replay link from the API (plan §AD.6 (6), §AD.8: the session surface shares a coding run from any site): the
     * same one live link a task as /tasks/:id/share, made or read here by the person themself (their own token, not a
     * service acting for them). DELETE stops it; a stopped link never comes back. A conductor is not shared.
     *   POST   /api/v1/tasks/:id/replay  → { url, created_at, created }   (…/share is the uniform share-with-people API)
     *   DELETE /api/v1/tasks/:id/replay  → { stopped }
     */
    const replayUrl = (token) => `${String(config.baseUrl).replace(/\/+$/, '')}/r/${token}`;
    r.post('/tasks/:id/replay', guardAny('codes.task.read'), actorLimits.budget('codes.task.start'), async (req, res) => {
        if (!req.principal.owner) return problem(req, res, 403, 'codes.share_owner_required', 'only the person themself shares a task');
        const row = await mine(req);
        if (!row || row.kind === 'conductor') return problem(req, res, 404, 'codes.task_not_found', 'no such task of yours to share');
        let live = await db.maybe('SELECT token, created_at FROM codes_task_shares WHERE task_id = $1 AND revoked_at IS NULL', [row.id]);
        let created = false;
        if (!live) {
            const token = require('crypto').randomBytes(24).toString('base64url');
            await db.query('INSERT INTO codes_task_shares (token, task_id, subject) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [token, row.id, req.principal.subject]);
            live = await db.maybe('SELECT token, created_at FROM codes_task_shares WHERE task_id = $1 AND revoked_at IS NULL', [row.id]);
            created = true;
        }
        res.set('Cache-Control', 'private, no-store');
        return res.status(created ? 201 : 200).json({ url: replayUrl(live.token), created_at: live.created_at, created });
    });
    r.delete('/tasks/:id/replay', guardAny('codes.task.read'), actorLimits.budget('codes.task.start'), async (req, res) => {
        if (!req.principal.owner) return problem(req, res, 403, 'codes.share_owner_required', 'only the person themself stops sharing a task');
        const row = await mine(req);
        if (!row) return problem(req, res, 404, 'codes.task_not_found', 'no such task of yours');
        const gone = await db.many('UPDATE codes_task_shares SET revoked_at = now() WHERE task_id = $1 AND subject = $2 AND revoked_at IS NULL RETURNING token', [row.id, req.principal.subject]);
        return res.json({ stopped: gone.length > 0 });
    });

    /**
     * Rename (plan §AD.8, the session's ⋯ menu), pin and archive (plan 273): the person's own choices for their task,
     * through the API so other programs make them too, not only the pages. Only the person themself (their own token):
     * a service acting for them never renames, pins or archives. Send any of:
     *   title     a string; empty or null gives it back the brief's first line
     *   pinned    true puts it at the top of the list (and out of the archive); false unpins it
     *   archived  true takes it out of the list (and off the pins); false brings it back. Nothing is deleted.
     *   PATCH /api/v1/tasks/:id { title?, pinned?, archived? } → { task: codes.task@1, kept: { pinned_at, archived_at } }
     * codes.task@1 has no field for pin or archive, so `kept` says them beside it. Neither changes updated_at: pinning
     * an old task does not make it one that just moved.
     */
    r.patch('/tasks/:id', guardAny('codes.task.read'), actorLimits.budget('codes.task.start'), json, async (req, res) => {
        if (!req.principal.owner) return problem(req, res, 403, 'codes.rename_owner_required', 'only the person themself renames, pins or archives a task');
        const row = await mine(req);
        if (!row) return problem(req, res, 404, 'codes.task_not_found', 'no such task of yours');
        const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
        const has = (k) => Object.prototype.hasOwnProperty.call(b, k);
        if (!has('title') && !has('pinned') && !has('archived')) return problem(req, res, 422, 'codes.title_needed', 'send what to change ({ title }, { pinned } or { archived })');
        if (has('title') && b.title !== null && typeof b.title !== 'string') return problem(req, res, 422, 'codes.title_needed', 'send the new name ({ title })');
        for (const k of ['pinned', 'archived']) {
            if (has(k) && typeof b[k] !== 'boolean') return problem(req, res, 422, 'codes.keep_invalid', `${k} is true or false`);
        }
        if (b.pinned === true && b.archived === true) return problem(req, res, 422, 'codes.keep_invalid', 'a task is pinned or archived, not both');
        // Pinning takes it out of the archive and archiving takes off its pin: the latest press wins (the panel's rule).
        const at = store.iso();
        const pinnedAt = b.pinned === true ? at : (b.pinned === false || b.archived === true) ? null : undefined;
        const archivedAt = b.archived === true ? at : (b.archived === false || b.pinned === true) ? null : undefined;
        const sets = [];
        const args = [row.id, req.principal.subject];
        const set = (column, value, cast = '') => { args.push(value); sets.push(`${column} = $${args.length}${cast}`); };
        if (has('title')) {
            set('title', b.title == null ? null : (String(b.title).replace(/\s+/g, ' ').trim().slice(0, 200) || null));
            set('updated_at', store.now());
        }
        if (pinnedAt !== undefined) set('pinned_at', pinnedAt, '::timestamptz');
        if (archivedAt !== undefined) set('archived_at', archivedAt, '::timestamptz');
        const updated = await db.maybe(`UPDATE run_tasks SET ${sets.join(', ')} WHERE id = $1 AND subject = $2 RETURNING *`, args);
        if (!updated) return problem(req, res, 404, 'codes.task_not_found', 'no such task of yours');
        const stamp = (v) => (v ? new Date(v).toISOString() : null);
        return res.json({ task: taskStore.present(updated), kept: { pinned_at: stamp(updated.pinned_at), archived_at: stamp(updated.archived_at) } });
    });

    r.post('/tasks/:id/stop', guardAny('codes.task.cancel'), actorLimits.budget('codes.task.start'), async (req, res) => {
        const row = await mine(req);
        if (!row) return problem(req, res, 404, 'codes.task_not_found', 'no such task of this service for this person');
        const out = await taskStore.stopTask(row);
        if (out.error) return problem(req, res, 409, 'codes.task_conflict', out.error);
        if (out.pending) {
            const task = req.principal.owner ? { id: row.id, state: out.row.state } : await timeline(out.row);
            return res.status(202).json({ ...task, pending: true });
        }
        log.info(`[Codes] task ${row.id} stopped by ${req.principal.via || req.principal.subject}`);
        if (req.principal.owner) return res.json({ ok: true });
        return res.json(await timeline(out.row));
    });

    r.post('/tasks/:id/cancel', guard('codes.task.cancel'), actorLimits.budget('codes.task.start'), async (req, res) => {
        const row = await mine(req);
        if (!row) return problem(req, res, 404, 'codes.task_not_found', 'no such task of this service for this person');
        // A benchmark task cancelled cancels its matrix: the cells still waiting never take its slot (plan 276).
        await taskStore.withdrawBench(row);
        return res.json(taskStore.present(await taskStore.cancelTask(row)));
    });

    return r;
}

module.exports = { createTasksApi };
