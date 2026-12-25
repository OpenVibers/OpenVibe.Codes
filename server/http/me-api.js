'use strict';

/**
 * User JSON API for coding tasks (plan 2026-10-28 §6, decision 8): a signed-in person can list, start, read and cancel
 * their own tasks without a service token. POST /api/v1/me/tasks creates a project first when the person has none they
 * may run jobs in, so a first task can be started from code. Calls count against the person's own per-actor budget.
 *
 *   GET  /me/tasks              → { tasks: [ codes.task@1, … ] }
 *   POST /me/tasks              → { task: codes.task@1 } (201)
 *   GET  /me/tasks/:id          → codes.task@1
 *   POST /me/tasks/:id/cancel   → codes.task@1
 *   GET  /me/repos?q=&limit=    → { sections: [{ id, label, items }], create }: the repository dropdown (ask 348)
 *   POST /repos { name, private } → { url, label }: a repository made on OpenVibe Git in the person's name
 *   GET  /me/settings           → { settings }: the person's choices, including who leads their tasks
 *   POST /me/agents/:agent/sign-in { machine } → { job_id }: the agent's own sign-in, on that machine of yours, in your sandbox
 *   GET  /me/agents/sign-in/:job/events        → text/event-stream: what it prints (its sign-in link) and how it ended
 *   POST /me/agents/sign-in/:job/code { code } → { sent }: the code its sign-in page showed you
 *   PUT  /me/settings           → { settings }: save any of them (a field left out keeps what it had)
 *   GET  /me/free-minutes       → { enforced, daily_minutes, used_minutes, held_minutes, left_minutes, resets_at }: shared-node minutes today
 */
const express = require('express');
const { http, validate } = require('openvibe-contracts');
const { asyncRouter } = require('./router');
const { parseArgs } = require('../../harness/job');
const { createRunTasks, TERMINAL } = require('../domain/run-tasks');
const { coalesced, eligible, projectList, selectDefault } = require('../domain/default-project');
const { summarize } = require('../domain/task-summary');
const { corsOpenVibe } = require('./openvibe-origins');
const start = require('./start');

// The person's latest, running first; the Dock asks with ?limit=8.
const LIST_LIMIT = 50;

const USER = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const TASK = /^tsk_[0-9A-HJKMNP-TV-Z]{26}$/;

function createMeApi({ config, store, sso, keys, run, harnesses, fleet = null, userSettings = null, actorLimits, tasks = null, github = null, approvals = null, repoPicker = null, forge = null, homes = null, actorTasks = null, freeMinutes = null, log = console }) {
    const r = asyncRouter();
    const db = store.db;
    const taskStore = tasks || createRunTasks({ store, run, config, log });
    const problem = (req, res, status, code, detail) => http.sendProblem(res, status, code, { detail, ctx: req.ov });
    const json = express.json({ limit: '32kb' });

    const signedIn = (req) => req.viewer && req.viewer.kind === 'user' && req.viewer.subject;
    /**
     * The person a Network access token belongs to, or null (the token openvibe.codes signs a person in with,
     * and the one `openvibe-codes task` reads from OPENVIBE_TOKEN). A person token carries no capability claim:
     * being that person is what authorizes their own tasks.
     */
    async function personOf(token) {
        if (!keys) return null;
        if (!keys.loaded()) await keys.ensure();
        const v = await keys.verifyUser(token, { issuer: config.networkIssuer, audience: [config.oauth.sessionAudience, config.serviceAudience] });
        if (!v.ok) return null;
        const subject = typeof v.claims.subject_id === 'string' ? v.claims.subject_id : null;
        return USER.test(subject || '') ? subject : null;
    }
    /** The signed-in person, or their own token as a Bearer (what the Dock on another OpenVibe site sends). */
    async function subjectOf(req) {
        if (signedIn(req)) return req.viewer.subject;
        const header = String(req.headers.authorization || '');
        if (header.startsWith('Bearer ')) return personOf(header.slice(7).trim());
        return null;
    }
    const sameOrigin = (req) => {
        const origin = req.get('origin');
        if (!origin) return true;
        try { return new URL(origin).origin === new URL(config.baseUrl).origin; } catch { return false; }
    };

    /** The person's projects as Network lists them, from Network with their own token. */
    async function projectsRaw(req, res) {
        return await sso.asViewer(req, res, async (token) => {
            const out = await fetch(`${config.networkInternalUrl}/api/v1/projects`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
            if (out.status === 401) { const e = new Error('expired'); e.status = 401; throw e; }
            if (!out.ok) throw Object.assign(new Error(`Network answered ${out.status} for the projects`), { status: out.status });
            return projectList(await out.json());
        });
    }

    /** The person's projects they may run jobs in (owner or admin, not archived). */
    async function projectsOf(req, res) {
        return eligible(await projectsRaw(req, res)).map((p) => ({ id: p.id, name: p.name }));
    }

    // Account and Conductor share the same in-flight selection, but not Conductor's legacy fallback.
    async function ensureProject(req, res) {
        const result = await coalesced(req.viewer?.subject, () => selectDefault(
            () => projectsRaw(req, res),
            () => sso.asViewer(req, res, async (token) => {
                const out = await fetch(`${config.networkInternalUrl}/api/v1/projects`, {
                    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
                    body: JSON.stringify({ name: 'My code' }), signal: AbortSignal.timeout(8000),
                });
                if (out.status === 401) { const e = new Error('expired'); e.status = 401; throw e; }
                if (!out.ok) throw new Error(`Network answered ${out.status}`);
                return out.json();
            }),
        ));
        if (result.error) throw result.error;
        return result.id;
    }

    const own = async (req, id) => {
        if (!TASK.test(String(id))) return null;
        const row = await db.maybe('SELECT * FROM run_tasks WHERE id = $1', [id]);
        return row && row.subject === req.viewer.subject ? row : null;
    };

    // The Dock's Code tab reads this from another OpenVibe site with the person's bearer token: an allowed origin
    // is reflected so the page may read the answer (server/http/openvibe-origins.js). Writes below stay same-site.
    // Only this router's own routes: another router's preflight must fall through to its own answer.
    r.use(corsOpenVibe({ methods: 'GET, POST, OPTIONS', paths: ['/me/tasks'] }));
    r.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

    /**
     * The person's latest tasks, running first → { tasks: [codes.task-summary@1] }. ?limit= caps the list
     * (the Dock asks with 8). A session cookie or the person's own Network bearer token; another person's tasks
     * are never in the answer.
     */
    /**
     * The map of OpenVibe (openvibe-contracts' system map): every service, repository and library, and how they fit
     * → { libraries, services, repositories, spine }. ?task= adds the repositories that task likely needs, with why
     * (→ { picks }), and ?format=md answers the brief a coding job reads as .openvibe/OPENVIBE.md. Signed in only.
     */
    r.get('/me/system-map', actorLimits.reads('codes.read'), async (req, res) => {
        const subject = await subjectOf(req);
        if (!subject) return problem(req, res, 401, 'auth.required', 'sign in to read the map');
        let map = null;
        try { map = require('openvibe-contracts/lib/system-map'); } catch { map = null; }
        if (!map) return problem(req, res, 503, 'system_map.unavailable', 'this server\'s openvibe-contracts has no system map yet');
        const task = String(req.query.task || '').slice(0, 4000);
        if (req.query.format === 'md') return res.type('text/markdown; charset=utf-8').send(map.markdown(task));
        if (task) return res.json(map.reposFor(task, { limit: Math.min(Math.max(Number(req.query.limit) || 6, 1), 12) }));
        return res.json(map.systemMap());
    });

    r.get('/me/tasks', actorLimits.reads('codes.read'), async (req, res) => {
        const subject = await subjectOf(req);
        if (!subject) return problem(req, res, 401, 'auth.required', 'sign in to see your tasks');
        const limit = Math.min(Math.max(Number(req.query.limit) || LIST_LIMIT, 1), LIST_LIMIT);
        const rows = await db.many(
            `SELECT * FROM run_tasks WHERE subject = $1
             ORDER BY (state IN ('queued', 'placed', 'running')) DESC, updated_at DESC LIMIT $2`,
            [subject, limit],
        );
        const ids = rows.map((row) => row.id);
        const stepsByTask = {};
        if (ids.length) {
            const [attempts, messages] = await Promise.all([
                db.many('SELECT task_id, COUNT(*)::int AS n FROM codes_attempts WHERE task_id = ANY($1) GROUP BY task_id', [ids]),
                db.many('SELECT task_id, COUNT(*)::int AS n FROM codes_conductor_messages WHERE task_id = ANY($1) GROUP BY task_id', [ids]),
            ]);
            for (const a of attempts) stepsByTask[a.task_id] = a.n;
            for (const m of messages) stepsByTask[m.task_id] = Math.max(stepsByTask[m.task_id] || 0, m.n);
        }
        const waiting = new Set();
        if (approvals && ids.length) {
            try {
                for (const a of await approvals.inbox(subject)) if (ids.includes(a.task_id)) waiting.add(a.task_id);
            } catch { /* approvals down: no task reads as waiting for the person */ }
        }
        return res.json({
            tasks: summarize(rows, {
                stepsByTask, waitingIds: waiting,
                openvibeUrls: new Set(start.PROJECTS.map((p) => p.url)), baseUrl: config.baseUrl,
            }),
        });
    });

    r.post('/me/tasks', actorLimits.budget('codes.task.start'), json, async (req, res) => {
        if (!signedIn(req)) return problem(req, res, 401, 'auth.required', 'sign in to start a task');
        if (!sameOrigin(req)) return problem(req, res, 403, 'cross_site', 'cross-site JSON posts are refused');
        const b = req.body || {};
        // AL1: a goal and its typed check are optional. The goal is validated here (it is not part of the closed start
        // request while the switch is off) and travels to the harness, which runs the check in the task's workspace.
        let goal = null;
        if (b.goal != null) {
            if (!config.goals.enabled) return problem(req, res, 409, 'codes.goals_disabled', 'goal tasks are disabled');
            const g = b.goal, limits = g && typeof g === 'object' && !Array.isArray(g) ? (g.budget || {}) : {};
            if (!g || typeof g !== 'object' || Array.isArray(g) || typeof g.goal !== 'string' || !g.goal.trim() || g.goal.length > 4000 || !g.check || !['command', 'url', 'rubric'].includes(g.check.kind) || typeof g.check.value !== 'string' || !g.check.value.trim() || g.check.value.length > 4000) return problem(req, res, 422, 'codes.goal_invalid', 'goal requires a condition and a typed check');
            if (!limits || typeof limits !== 'object' || Array.isArray(limits) || Object.entries(limits).some(([k, v]) => !['tokens', 'turns', 'active_minutes'].includes(k) || !Number.isInteger(v) || v < 1) || (g.no_progress_limit != null && (!Number.isInteger(g.no_progress_limit) || g.no_progress_limit < 1 || g.no_progress_limit > 20))) return problem(req, res, 422, 'codes.goal_invalid', 'goal budgets and no-progress limit must be positive bounded integers');
            goal = { goal: g.goal.trim(), check: { kind: g.check.kind, value: g.check.value.trim() }, budget: limits, no_progress_limit: g.no_progress_limit || 3, proposal: null, evidence: null, verdict: null };
        }
        const bodyForValidate = { ...b };
        delete bodyForValidate.goal;
        const check = validate('codes.task-start-request@1', bodyForValidate);
        if (!check.valid) return problem(req, res, 422, 'codes.task_invalid', check.errors.map((e) => `${e.instancePath || 'body'} ${e.message}`).join('; ').slice(0, 500));
        if (b.agent && harnesses.isOff && harnesses.isOff(b.agent)) return problem(req, res, 422, 'codes.agent_off', 'That coding agent is turned off on OpenVibe; pick another.');
        if (b.agent && !harnesses.list().some((a) => a.id === b.agent)) return problem(req, res, 422, 'codes.agent_unknown', 'agent is one of GET /api/v1/harnesses, or absent for the router to pick');
        let args;
        try {
            args = parseArgs(JSON.stringify({
                repo: b.repo, ref: b.ref || null, prompt: b.prompt, agent: b.agent || null, permission: b.permission || 'edit', ...(goal ? { goal } : {}),
                ...(b.push ? { push: { pull_request: b.pull_request === true } } : {}),
            }));
        } catch (e) {
            return problem(req, res, 422, 'codes.task_invalid', e.message);
        }
        let project;
        try {
            project = await ensureProject(req, res);
        } catch (e) {
            return problem(req, res, e.status === 401 ? 401 : 502, 'project.unavailable', `Could not get or create a project (${e.message}).`);
        }
        const row = await taskStore.start({ subject: req.viewer.subject, project, args });
        log.info(`[Codes] user ${req.viewer.subject} started task ${row.id} through the user API`);
        return res.status(201).json({ task: taskStore.present(row), created: true });
    });

    /**
     * The person's choices over the API (owner 2026-11-07): the same row the Settings page reads, including the agent
     * and model that lead their tasks (`conductor_agent`, `conductor_model`; empty means Claude Code on Opus). A field
     * that is left out keeps what it had, as the page's form does.
     */
    r.get('/me/settings', actorLimits.reads('codes.read'), async (req, res) => {
        if (!signedIn(req)) return problem(req, res, 401, 'auth.required', 'sign in to read your settings');
        if (!userSettings) return problem(req, res, 503, 'settings.unavailable', 'settings are not available here');
        return res.json({ settings: await userSettings.get(req.viewer.subject) });
    });

    /**
     * The person's free coding minutes on shared nodes today (plan new 269): the same policy a task start checks and
     * /setup shows. `enforced: false` means no daily limit is on here.
     */
    r.get('/me/free-minutes', actorLimits.reads('codes.read'), async (req, res) => {
        const subject = await subjectOf(req);
        if (!subject) return problem(req, res, 401, 'auth.required', 'sign in to read your free minutes');
        if (!freeMinutes) return res.json({ enforced: false, daily_minutes: null, used_minutes: 0, held_minutes: 0, left_minutes: null, resets_at: null });
        return res.json(await freeMinutes.policy(subject));
    });

    r.put('/me/settings', actorLimits.budget('codes.task.start'), json, async (req, res) => {
        if (!signedIn(req)) return problem(req, res, 401, 'auth.required', 'sign in to save your settings');
        if (!sameOrigin(req)) return problem(req, res, 403, 'cross_site', 'cross-site JSON posts are refused');
        if (!userSettings) return problem(req, res, 503, 'settings.unavailable', 'settings are not available here');
        const b = req.body;
        if (!b || typeof b !== 'object' || Array.isArray(b)) return problem(req, res, 422, 'settings.invalid', 'send an object of settings');
        if (b.conductor_agent !== undefined) {
            const v = b.conductor_agent == null ? null : String(b.conductor_agent);
            if (v !== null && !harnesses.list().some((a) => a.id === v)) return problem(req, res, 422, 'settings.conductor_agent_unknown', 'conductor_agent is one of GET /api/v1/harnesses, or empty for Claude Code');
        }
        try {
            return res.json({ settings: await userSettings.save(req.viewer.subject, b) });
        } catch (e) {
            return problem(req, res, e.status || 500, e.code || 'settings.failed', String((e && e.message) || 'the settings could not be saved'));
        }
    });

    /**
     * The Home composer's repository search (Codes C4b): the person's own repositories used here, first, then GitHub's
     * public answer. Codes holds no GitHub account of a person, so the public search is what it can read; a GitHub that
     * does not answer is a `problem` beside the repositories Codes already knows, never an empty list pretending so.
     */
    // The repository field's dropdown (ask 348): the owner's sources, merged in their order. A source that fails or
    // takes too long is simply not there: the person sees the repositories Codes could reach, never an error.
    r.get('/me/repos', actorLimits.budget('codes.repo.search'), async (req, res) => {
        if (!signedIn(req)) return problem(req, res, 401, 'auth.required', 'sign in to search your repositories');
        const q = String(req.query.q || '').trim().slice(0, 100);
        const limit = Math.min(20, Math.max(1, Number.parseInt(req.query.limit, 10) || 8));
        const sections = repoPicker ? await repoPicker.sections({ viewer: req.viewer, q, limit }) : [];
        const create = repoPicker ? repoPicker.create(req.viewer) : { allowed: false, host: 'git.openvibe.codes', owner: req.viewer.username || null };
        return res.json({ q, sections, create });
    });

    // A new repository on OpenVibe Git, under the person signed in (Git resolves their namespace from the subject):
    // ask 348's "Create …" row. The name is validated, the call is same-origin, and it counts as one of their writes.
    r.post('/repos', actorLimits.budget('codes.repo.create'), json, async (req, res) => {
        if (!signedIn(req)) return problem(req, res, 401, 'auth.required', 'sign in to make a repository');
        if (!sameOrigin(req)) return problem(req, res, 403, 'cross_site', 'cross-site posts are refused');
        if (!forge || !forge.enabled) return problem(req, res, 503, 'repo.git_off', 'OpenVibe Git is not open from Codes right now. Try again in a minute.');
        const body = req.body || {};
        const name = String(body.name || '').trim().toLowerCase();
        try {
            const made = await forge.createRepo(
                { subject: req.viewer.subject, username: req.viewer.username || '' },
                { name, isPrivate: body.private === true },
            );
            return res.status(201).json({ url: made.clone_url, label: made.full_name });
        } catch (e) {
            const status = Number(e && e.status) || 502;
            if (status === 422) return problem(req, res, 422, 'repo.name_invalid', String(e.message || 'that repository name cannot be used'));
            if (status === 409 && e.code === 'git.unlinked') return problem(req, res, 409, 'repo.no_username', 'Your OpenVibe account has no username yet, so a repository has no address. Choose one on your account page, then try again.');
            if (status === 409) return problem(req, res, 409, 'repo.name_taken', String(e.message || 'you already have a repository with that name'));
            if (status === 503) return problem(req, res, 503, 'repo.git_off', 'OpenVibe Git did not answer. Try again in a minute.');
            log.warn(`[Codes] repository create refused: ${String((e && e.message) || e).slice(0, 160)}`);
            return problem(req, res, 502, 'repo.create_failed', 'OpenVibe Git did not make the repository. Try again in a minute.');
        }
    });

    r.get('/me/tasks/:id', actorLimits.reads('codes.read'), async (req, res) => {
        if (!signedIn(req)) return problem(req, res, 401, 'auth.required', 'sign in to see your tasks');
        const row = await own(req, req.params.id);
        if (!row) return problem(req, res, 404, 'codes.task_not_found', 'no such task of yours');
        return res.json(taskStore.present(await taskStore.refresh(row)));
    });

    r.post('/me/tasks/:id/cancel', actorLimits.budget('codes.task.start'), async (req, res) => {
        if (!signedIn(req)) return problem(req, res, 401, 'auth.required', 'sign in to cancel your tasks');
        // As starting a task: a cross-site post from a signed-in browser cannot cancel one (REVIEW-0, 11-03).
        if (!sameOrigin(req)) return problem(req, res, 403, 'cross_site', 'cross-site posts are refused');
        let row = await own(req, req.params.id);
        if (!row) return problem(req, res, 404, 'codes.task_not_found', 'no such task of yours');
        // A benchmark task cancelled cancels its matrix: the cells still waiting never take its slot (plan 276).
        await taskStore.withdrawBench(row);
        if (row.job_id && !TERMINAL.has(row.state)) {
            try { await run.cancel(row.job_id, taskStore.who(row)); } catch (e) { log.warn(`[Codes] cancel ${row.id}: ${e.message}`); }
            row = await taskStore.refresh(row, { force: true });
        }
        return res.json(taskStore.present(row));
    });

    // ── Your agents, signed in where they run (2026-11-16) ──────────────────────────────────────────────────────────
    // The owner: the agents' sign-ins done "in the user interface", and installed "when the user goes to use
    // openvibe.computer or openvibe.link … their sandbox". A sign-in is a Codes job of mode 'login' pinned to the machine
    // (runner 0.10.0): it installs the agent in the person's sandbox when it is missing, runs the agent's own sign-in, and
    // takes the code from the page (Run's job_stdin, Link v0.72.0). Only the job's person reaches it.
    const SIGN_IN_AGENTS = new Set(['claude-code', 'codex', 'opencode', 'command-code']);
    const signIns = new Map();   // job id → { subject, project, agent, machine, at }: this process's own sign-ins
    // A sign-in this process does not remember (12-10: a Codes deploy at 15:56 restarted it while a sign-in on ov-th-van-1
    // waited for its code, and the pasted code answered "no such sign-in"): Run answers whose job it is, since it reads
    // a delegated job only for the person this service started it for, in their project. The answer is kept again.
    /** Why a sign-in job ended without signing in, in one word the page says plainly: busy (the machine refused it while
     *  other jobs filled it), offline (no machine of yours took it in time); null for anything else. */
    const signInReason = (job) => {
        const e = (job && job.error) || {};
        const said = `${e.code || ''} ${e.detail || ''}`;
        if (job && job.state === 'failed' && /not_ready|busy|at capacity|no free slot/i.test(said)) return 'busy';
        if (job && job.state === 'expired' && /unplaceable|before a node was placed|before any node/i.test(said)) return 'offline';
        return null;
    };
    const ownSignIn = async (req, res) => {
        const id = String(req.params.job || '');
        const s = signIns.get(id);
        if (s) return signedIn(req) && s.subject === req.viewer.subject ? s : null;
        if (!signedIn(req) || !/^job_[0-9A-HJKMNP-TV-Z]{26}$/.test(id)) return null;
        let project = null;
        try { project = await ensureProject(req, res); } catch { return null; }
        if (!project) return null;
        try {
            const job = await run.read(id, { subject: req.viewer.subject, project });
            if (!job || !job.id) return null;
        } catch { return null; }
        const restored = { subject: req.viewer.subject, project, agent: null, machine: null, at: Date.now() };
        signIns.set(id, restored);
        return restored;
    };
    /**
     * A job of the person's pinned to one of their machines that is no task (an agent sign-in, an agent-home set-up):
     * on a shared node it holds its free minutes before it is sent (plan new 269), runs no longer than the hold, and
     * its end settles it (the run.job.* event, events-consumer.js). Their own machine holds nothing. None left today
     * answers the 429 and sends nothing. → the job, or null when the answer was sent.
     */
    async function submitPinned(req, res, { project, args, node, key, wallMs, ttlMs }) {
        let free = null;
        try {
            free = taskStore.freePlacement ? await taskStore.freePlacement({ subject: req.viewer.subject, agent: null, pin: node, key, wallMs }) : null;
        } catch (e) {
            if (e && e.code === 'codes.free_minutes_used') { problem(req, res, 429, e.code, e.message); return null; }
            throw e;
        }
        const wall = free && free.hold ? Math.min(wallMs, free.hold.held_ms) : wallMs;
        let job;
        try {
            job = await run.submit({ subject: req.viewer.subject, project, args, node, key, limits: { wall_ms: wall }, ttlMs });
        } catch (e) {
            // Run's answer unknown: it may run the job, so its hold stays; a refusal gives it back.
            if (taskStore.freeAfterFailedSubmit) await taskStore.freeAfterFailedSubmit(free, e, true);
            problem(req, res, e.status && e.status < 500 ? e.status : 503, e.code || 'codes.run_unavailable', e.message || 'OpenVibe.Run did not answer');
            return null;
        }
        if (taskStore.freeAttach) await taskStore.freeAttach(free, job.id);
        // The same key within its minute answers Run's first job; when that one already ended, its end settles now.
        if (free && free.hold && TERMINAL.has(job.state) && taskStore.freeJobEvent) {
            await taskStore.freeJobEvent(job.id, { state: job.state, job, subject: req.viewer.subject });
        }
        return job;
    }

    r.post('/me/agents/:agent/sign-in', actorLimits.budget('codes.task.start'), json, async (req, res) => {
        if (!signedIn(req)) return problem(req, res, 401, 'auth.required', 'sign in to sign your agents in');
        if (!sameOrigin(req)) return problem(req, res, 403, 'cross_site', 'cross-site posts are refused');
        const agent = String(req.params.agent || '');
        if (!SIGN_IN_AGENTS.has(agent)) return problem(req, res, 422, 'codes.agent_unknown', `no sign-in here for ${agent.slice(0, 40)}`);
        const machine = String((req.body || {}).machine || '').slice(0, 128);
        if (!machine) return problem(req, res, 422, 'codes.machine_required', 'choose one of your machines');
        // The machine by the id Codes knows it by, to its Bot device: only one of the person's own (fleet.deviceFor).
        const f = typeof fleet === 'function' ? fleet() : fleet;
        let device = null;
        try { device = f ? await sso.asViewer(req, res, (token) => f.deviceFor(token, machine)) : null; } catch (e) {
            return problem(req, res, e.status === 401 ? 401 : 503, e.code || 'codes.machines_unavailable', 'your machines could not be read just now');
        }
        if (!device) return problem(req, res, 404, 'codes.machine_not_found', 'that is not one of your machines');
        let project;
        try { project = await ensureProject(req, res); } catch (e) { return problem(req, res, 503, 'codes.projects_unavailable', 'your projects could not be read: sign in again'); }
        if (!project) return problem(req, res, 409, 'codes.no_project', 'you have no project to run jobs in yet');
        const job = await submitPinned(req, res, { project, args: { mode: 'login', agent }, node: device.device,
            key: `signin:${agent}:${machine}:${Math.floor(Date.now() / 60_000)}`, wallMs: 10 * 60_000, ttlMs: 10 * 60_000 });
        if (!job) return undefined;
        signIns.set(job.id, { subject: req.viewer.subject, project, agent, machine: device.device, at: Date.now() });
        for (const [id, s] of signIns) if (Date.now() - s.at > 60 * 60_000) signIns.delete(id);
        log.info(`[Codes] ${req.viewer.subject} signs ${agent} in on ${device.device} (job ${job.id})`);
        return res.status(201).json({ job_id: job.id, agent, machine: device.device, name: device.name });
    });
    r.get('/me/agents/sign-in/:job/events', actorLimits.reads('codes.read'), async (req, res) => {
        const s = await ownSignIn(req, res);
        if (!s) return res.status(404).end();
        let url;
        try { url = await run.streamUrl(req.params.job, { subject: s.subject, project: s.project }); } catch (e) { return res.status(e.status === 404 ? 404 : 503).end(); }
        const upstream = new AbortController();
        req.on('close', () => upstream.abort());
        let resp;
        try { resp = await fetch(url, { headers: { Accept: 'text/event-stream' }, signal: upstream.signal }); } catch { return res.status(503).end(); }
        if (!resp.ok || !resp.body) return res.status(resp.status === 404 ? 404 : 503).end();
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' });
        try { for await (const chunk of resp.body) res.write(chunk); } catch { /* the page went away */ }
        res.end();
    });
    // How a sign-in ended, for the page's last line (12-10, plan 8.9): a machine busy with other jobs refused it and the
    // page said "the sign-in ended without signing in". Only the state and a reason word; never the job's output.
    r.get('/me/agents/sign-in/:job', actorLimits.reads('codes.read'), async (req, res) => {
        const s = await ownSignIn(req, res);
        if (!s) return problem(req, res, 404, 'codes.sign_in_not_found', 'no such sign-in of yours');
        let job = null;
        try { job = await run.read(req.params.job, { subject: s.subject, project: s.project }); } catch { return problem(req, res, 503, 'codes.run_unavailable', 'OpenVibe Run did not answer. Try again in a minute.'); }
        res.set('Cache-Control', 'no-store');
        res.json({ state: (job && job.state) || 'unknown', ...(signInReason(job) ? { reason: signInReason(job) } : {}) });
    });
    r.post('/me/agents/sign-in/:job/code', actorLimits.budget('codes.task.start'), json, async (req, res) => {
        if (!signedIn(req)) return problem(req, res, 401, 'auth.required', 'sign in first');
        if (!sameOrigin(req)) return problem(req, res, 403, 'cross_site', 'cross-site posts are refused');
        const s = await ownSignIn(req, res);
        if (!s) return problem(req, res, 404, 'codes.sign_in_not_found', 'no such sign-in of yours');
        const code = String((req.body || {}).code || '').trim();
        if (!code || code.length > 2000 || /[\r\n]/.test(code)) return problem(req, res, 422, 'codes.code_invalid', 'paste the code the sign-in page showed you');
        try {
            const out = await run.stdin(req.params.job, { subject: s.subject, project: s.project }, { data: `${code}\n` });
            return res.json({ sent: !!(out && out.sent) });
        } catch (e) {
            return problem(req, res, e.status && e.status < 500 ? e.status : 503, e.code || 'codes.run_unavailable', e.message || 'OpenVibe.Run did not answer');
        }
    });

    // ── Desktop and browser work, handed to the person's Actor (plan §AD.22) ───────────────────────────────────────
    // A conductor (codes_actor_task) or the person asks Actor to look at a page, click through a site or drive a desktop
    // app; Actor runs it on their own machine or an OpenVibe shared node, at their own level, and Codes follows it.
    const { summary: actorSummary } = require('../domain/actor-tasks');
    r.post('/me/actor/tasks', actorLimits.budget('codes.task.start'), json, async (req, res) => {
        if (!signedIn(req)) return problem(req, res, 401, 'auth.required', 'sign in to ask your Actor');
        if (!sameOrigin(req)) return problem(req, res, 403, 'cross_site', 'cross-site posts are refused');
        if (!actorTasks || !actorTasks.enabled) return problem(req, res, 503, 'actor.off', 'Actor is not open from Codes here');
        const b = req.body || {};
        try {
            const t = await actorTasks.start(req.viewer.subject, { task: b.task, mode: b.mode || 'balanced' });
            log.info(`[Codes] ${req.viewer.subject} handed ${t && t.id} to Actor`);
            return res.status(201).json({ task: actorSummary(t) });
        } catch (e) {
            return problem(req, res, e.status || 502, e.code || 'actor.refused', e.message);
        }
    });
    r.get('/me/actor/tasks/:id', actorLimits.reads('codes.read'), async (req, res) => {
        if (!signedIn(req)) return problem(req, res, 401, 'auth.required', 'sign in first');
        if (!actorTasks || !actorTasks.enabled) return problem(req, res, 503, 'actor.off', 'Actor is not open from Codes here');
        try {
            const t = await actorTasks.get(req.viewer.subject, String(req.params.id || ''));
            if (!t) return problem(req, res, 404, 'actor.task_not_found', 'no such task of yours that Codes started');
            return res.json({ task: actorSummary(t) });
        } catch (e) {
            return problem(req, res, e.status || 502, e.code || 'actor.read_failed', e.message);
        }
    });

    // ── Your agent home (plan §AD.22, openvibe.home@1) ────────────────────────────────────────────────────────────────
    // The owner, 2026-11-17: "Instead of sshing into the local OV node yourself you should make it so link can do all
    // this". What the person's agents need on a machine (tools by mise, agent CLIs, git's identity, repositories) is kept
    // here once; "Set up" sends a Codes job of mode 'home' to the machine they choose (runner 0.12.0), which makes it
    // real in their sandbox there and says what it did. Only their own machines, only their own home.
    const homeJobs = new Map();   // job id → { subject, project, machine, at }
    r.get('/me/home', actorLimits.reads('codes.read'), async (req, res) => {
        if (!signedIn(req)) return problem(req, res, 401, 'auth.required', 'sign in to see your agent home');
        if (!homes) return problem(req, res, 503, 'codes.homes_unavailable', 'agent homes are not set up here');
        return res.json(await homes.get(req.viewer.subject));
    });
    r.put('/me/home', actorLimits.budget('codes.task.start'), json, async (req, res) => {
        if (!signedIn(req)) return problem(req, res, 401, 'auth.required', 'sign in to keep your agent home');
        if (!sameOrigin(req)) return problem(req, res, 403, 'cross_site', 'cross-site posts are refused');
        if (!homes) return problem(req, res, 503, 'codes.homes_unavailable', 'agent homes are not set up here');
        try {
            const spec = await homes.save(req.viewer.subject, (req.body || {}).spec);
            return res.json({ spec });
        } catch (e) {
            if (e.status === 422) return problem(req, res, 422, e.code || 'home.invalid', e.message);
            throw e;
        }
    });
    r.post('/me/home/apply', actorLimits.budget('codes.task.start'), json, async (req, res) => {
        if (!signedIn(req)) return problem(req, res, 401, 'auth.required', 'sign in to set a machine up');
        if (!sameOrigin(req)) return problem(req, res, 403, 'cross_site', 'cross-site posts are refused');
        if (!homes) return problem(req, res, 503, 'codes.homes_unavailable', 'agent homes are not set up here');
        const machine = String((req.body || {}).machine || '').slice(0, 128);
        if (!machine) return problem(req, res, 422, 'codes.machine_required', 'choose one of your machines');
        const h = await homes.get(req.viewer.subject);
        if (!h.saved) return problem(req, res, 409, 'codes.home_unsaved', 'save your agent home first');
        const f = typeof fleet === 'function' ? fleet() : fleet;
        let device = null;
        try { device = f ? await sso.asViewer(req, res, (token) => f.deviceFor(token, machine)) : null; } catch (e) {
            return problem(req, res, e.status === 401 ? 401 : 503, e.code || 'codes.machines_unavailable', 'your machines could not be read just now');
        }
        if (!device) return problem(req, res, 404, 'codes.machine_not_found', 'that is not one of your machines');
        let project;
        try { project = await ensureProject(req, res); } catch (e) { return problem(req, res, 503, 'codes.projects_unavailable', 'your projects could not be read: sign in again'); }
        if (!project) return problem(req, res, 409, 'codes.no_project', 'you have no project to run jobs in yet');
        // A repository on OpenVibe Git comes with the person's own clone token (two hours); GitHub's come from the
        // machine's own token (GITHUB_TOKEN), as a coding job's do.
        let env = null;
        const onForge = (h.spec.repos || []).find((x) => forge && forge.host && /^https:/.test(String(x)) && String(x).includes(`//${forge.host}/`));
        if (onForge && forge.jobEnv) env = await forge.jobEnv(req.viewer.subject, onForge).catch(() => null);
        const job = await submitPinned(req, res, { project, args: { mode: 'home', spec: h.spec, ...(env ? { env } : {}) }, node: device.device,
            key: `home:${machine}:${Math.floor(Date.now() / 60_000)}`, wallMs: 60 * 60_000, ttlMs: 30 * 60_000 });
        if (!job) return undefined;
        await homes.applying(req.viewer.subject, device.device, job.id, { machine, name: device.name || null });
        homeJobs.set(job.id, { subject: req.viewer.subject, project, machine: device.device, at: Date.now() });
        for (const [id, s] of homeJobs) if (Date.now() - s.at > 2 * 60 * 60_000) homeJobs.delete(id);
        log.info(`[Codes] ${req.viewer.subject} sets their agent home up on ${device.device} (job ${job.id})`);
        return res.status(201).json({ job_id: job.id, machine: device.device, name: device.name });
    });
    r.get('/me/home/apply/:job/events', actorLimits.reads('codes.read'), async (req, res) => {
        const s = homeJobs.get(String(req.params.job || ''));
        if (!s || !signedIn(req) || s.subject !== req.viewer.subject) return res.status(404).end();
        let url;
        try { url = await run.streamUrl(req.params.job, { subject: s.subject, project: s.project }); } catch (e) { return res.status(e.status === 404 ? 404 : 503).end(); }
        const upstream = new AbortController();
        req.on('close', () => upstream.abort());
        let resp;
        try { resp = await fetch(url, { headers: { Accept: 'text/event-stream' }, signal: upstream.signal }); } catch { return res.status(503).end(); }
        if (!resp.ok || !resp.body) return res.status(resp.status === 404 ? 404 : 503).end();
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' });
        try { for await (const chunk of resp.body) res.write(chunk); } catch { /* the page went away */ }
        res.end();
    });

    return r;
}

module.exports = { createMeApi };
