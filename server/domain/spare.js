'use strict';
/**
 * Spare usage: get every ounce of your plans (plan §AD.37; the owner, 2026-11-21: "if the weekly reset's coming up and
 * there's still usage available, you should be able to set a task list if it's not doing something else already, so
 * that you actually get every ounce of your usage across all your code harnesses").
 *
 * A person keeps a list of things worth doing (a prompt, a repository, which agent or any, a priority, whether it comes
 * back after it ran). Every few minutes the planner reads their fleet (engine/usage.js through Link → Bot → fleet.js):
 * an agent whose plan window resets within `reset_within_hours` with at least `min_left_pct` left, that is not working
 * on anything of theirs, and whose shorter windows are not full, takes the next task of the list. Soonest reset first,
 * then most left. It stops at `keep_pct` left, and never runs more than `max_running` of the list at once.
 *
 *   plan({ settings, tasks, agents, busy, running, now })   pure: [{ task, agent, window, why }]
 *   createSpare({ store, fleet, harnesses, tasks: runTasks, log, now })
 *     get(subject) / saveSettings(subject, patch, project) / add / update / remove   the list, the person's own
 *     view(subject)    the list, the settings, and per agent its windows, its credits that expire (never a window), and
 *                      why it would or would not take a task now
 *     tick()           start what may start, settle what ended, and tell the person once per window when a plan is
 *                      about to reset with much left and nothing on the list can use it (a WATCH_TRIGGERED notification:
 *                      the bell on every OpenVibe site); the job runs it every 5 minutes
 *
 * Only a known, fresh reading counts (W3-USAGE-04), and only from a machine that could take the job (online, the agent
 * installed and signed in: fleet.agents()' signed_in_windows). Every window must say when its provider was asked
 * (read_at, engine/usage.js; a heartbeat that sends a cached reading again is no newer reading) and that time must be
 * readable, not in the future and at most READING_MAX_AGE_MS old; it must have a usable percent (null or negative is
 * unknown, never 0) and a reset time, unless it is a window that has not started (a genuine 0 used, no reset yet); and a
 * window past its reset with no new reading is unknown (providers reset late, and a refill is never assumed). Anything
 * else stops the agent, and the planner says which. The tick checks again, at the moment, before each start, with the
 * fleet and what is running read again: a reading can turn stale, a window reset, a machine go offline or the agent turn
 * busy while an earlier start is being accepted; and the person's settings and the task itself are read again too, so a
 * task paused or deleted, or spare usage turned off or limited, meanwhile does not start. A task the list started is an
 * ordinary Codes task (via 'spare'): its level, its approvals and its pull request are the person's as for any other.
 */
const { windowFull } = require('../../engine/router');
const { isCreditExpiry, budgetOf } = require('../../engine/credit-expiry');
const { READING_MAX_AGE_MS, READ_SKEW_MS } = require('./fleet');

const DEFAULTS = { enabled: false, reset_within_hours: 12, min_left_pct: 15, keep_pct: 5, max_running: 1, agents: null };
const LIMITS = { reset_within_hours: [1, 168], min_left_pct: [1, 100], keep_pct: [0, 50], max_running: [1, 4] };
const AGENT = /^[a-z0-9-]{1,40}$/;
const MAX_TASKS = 100;
// Worth telling the person: at least this much of a window left when it is about to reset and nothing will use it.
const NUDGE_LEFT_PCT = 40;
const ENDED = new Set(['succeeded', 'failed', 'cancelled', 'expired']);   // run-tasks TERMINAL
const OK_END = new Set(['succeeded']);
// READING_MAX_AGE_MS and READ_SKEW_MS are fleet.js's: the fleet merges machines' readings by the same rule.

const iso = (v) => (v instanceof Date ? v.toISOString() : v == null ? null : String(v));
const clampInt = (v, [lo, hi]) => (Number.isInteger(Number(v)) ? Math.max(lo, Math.min(hi, Number(v))) : null);

/**
 * An agent's plan windows: a credit that expires is never one (its date is a loss, not a reset). With no plan window,
 * its credits are its budget: what each has used, with no reset, so a spent one still stops it and none is picked.
 */
const planWindows = (a) => {
    const all = ((a && a.windows) || []).filter(Boolean);
    const plan = all.filter((w) => !isCreditExpiry(w));
    return plan.length ? plan : all.map(budgetOf).filter(Boolean);
};

// Only a number or a string that spells one is a number: false, a blank string or [] is unknown, never 0.
const num = (v) => (typeof v === 'number' || (typeof v === 'string' && v.trim()) ? Number(v) : NaN);
const inTime = (ms) => (ms < 3600e3 ? `${Math.max(1, Math.round(ms / 60e3))} min` : `${Math.round(ms / 3600e3)} h`);

/** A window's percent used, or null when it is not known now: no number, a negative one, or past its reset with no new
 *  reading. A genuine 0 stays 0. */
function usedOf(w, now) {
    if (!w) return null;
    if (w.resets_at && !(Date.parse(w.resets_at) > now)) return null;
    const p = Number.isFinite(num(w.pct)) ? num(w.pct) : num(w.limit) > 0 ? (num(w.used) / num(w.limit)) * 100 : NaN;
    return Number.isFinite(p) && p >= 0 ? Math.min(100, p) : null;
}

/** Why an agent's reading is not a known, fresh one, or null when it is: every window is checked on its own. */
function readingProblem(a, now) {
    // Plan windows only: a credit's expiry is no reading of the plan (and a credit-only agent is read as its budget).
    const windows = planWindows(a);
    // Not one window says when it was read: the machine's OpenVibe Link or OpenVibe.Bot does not carry reading times yet
    // (each window's read_at), and a reading of unknown age is never taken for a fresh one.
    if (windows.length && !windows.some((w) => typeof w.read_at === 'string' && w.read_at)) {
        return 'its computers do not send when they read its plan yet (an OpenVibe Link and OpenVibe.Bot update carries it): waiting for a reading known to be fresh';
    }
    for (const w of windows) {
        if (!w) continue;
        const at = typeof w.read_at === 'string' ? Date.parse(w.read_at) : NaN;
        if (!Number.isFinite(at)) return `its computers have not said when they read its ${w.name} window`;
        if (at - now > READ_SKEW_MS) return `its ${w.name} window has a reading time in the future`;
        if (now - at > READING_MAX_AGE_MS) return `its ${w.name} window was read ${inTime(now - at)} ago: waiting for a fresh reading`;
        const resets = w.resets_at ? Date.parse(w.resets_at) : null;
        if (resets != null && !Number.isFinite(resets)) return `its ${w.name} window has no readable reset time`;
        if (resets != null && resets <= now) return `its ${w.name} window was due to reset ${inTime(now - resets)} ago and has no new reading yet`;
        const used = usedOf(w, now);
        if (used == null) return `its ${w.name} window reports no usable number`;
        if (resets == null && used !== 0) return `its ${w.name} window is ${Math.round(used)}% used and reports no reset time`;
    }
    return null;
}

/**
 * Which agents may take a task now, and the task each takes.
 *   agents   fleet.agents() rows: { agent, state, signed_in, windows: [{ name, pct|used/limit, resets_at }] }
 *   busy     Set of agents running anything of the person's (any task, not only the list's)
 *   running  how many of the list's tasks are running now
 * → { picks: [{ task, agent, window, why }], agents: [{ agent, take, why, window }] }
 */
function plan({ settings, tasks, agents, busy = new Set(), running = 0, now = Date.now() }) {
    const s = { ...DEFAULTS, ...(settings || {}) };
    const out = { picks: [], agents: [] };
    const allowed = Array.isArray(s.agents) && s.agents.length ? new Set(s.agents) : null;
    const candidates = [];
    for (const a of agents || []) {
        const say = (why, take = false, window = null) => out.agents.push({ agent: a.agent, take, why, window });
        if (allowed && !allowed.has(a.agent)) { say('not on your list of agents'); continue; }
        if (!a.signed_in) { say('not signed in on any of your computers'); continue; }
        const unknown = readingProblem(a, now);
        if (unknown) { say(unknown); continue; }
        const windows = planWindows(a).filter((w) => w.resets_at);
        if (!windows.length) { say('its plan reports no window with a reset time'); continue; }
        // A shorter window that is full stops it whatever the long one says.
        if (planWindows(a).some((w) => windowFull({ ...w, pct: usedOf(w, now) }, now))) { say('a window of its plan is full right now'); continue; }
        // The window that resets soonest with room left is the one to use up.
        const usable = windows.map((w) => ({ w, hours: (Date.parse(w.resets_at) - now) / 3600e3, left: 100 - (usedOf(w, now) ?? 100) }))
            .filter((x) => x.hours > 0)
            .sort((x, y) => x.hours - y.hours);
        const soon = usable.find((x) => x.hours <= s.reset_within_hours);
        if (!soon) { const next = usable[0]; say(next ? `its next reset is in ${Math.round(next.hours)} h (you said ${s.reset_within_hours} h)` : 'no reset ahead'); continue; }
        if (soon.left < s.min_left_pct) { say(`${Math.round(soon.left)}% of its ${soon.w.name} window is left (you asked for ${s.min_left_pct}%)`); continue; }
        if (soon.left <= s.keep_pct) { say(`it is down to the ${s.keep_pct}% you keep`); continue; }
        if (busy.has(a.agent)) { say('it is working on something of yours'); continue; }
        candidates.push({ agent: a.agent, window: soon.w.name, hours: soon.hours, left: soon.left });
    }
    candidates.sort((x, y) => x.hours - y.hours || y.left - x.left);
    const queue = (tasks || []).filter((t) => t.state === 'queued').sort((x, y) => x.priority - y.priority || String(x.created_at).localeCompare(String(y.created_at)));
    const taken = new Set();
    let slots = Math.max(0, s.max_running - running);
    for (const c of candidates) {
        const task = slots > 0 ? queue.find((t) => !taken.has(t.id) && (t.agent === 'any' || t.agent === c.agent)) : null;
        const why = `${Math.round(c.left)}% of its ${c.window} window left, resetting in ${inTime(c.hours * 3600e3)}`;
        if (task) {
            taken.add(task.id);
            slots--;
            out.picks.push({ task, agent: c.agent, window: c.window, why });
            out.agents.push({ agent: c.agent, take: true, why, window: c.window });
        } else {
            out.agents.push({ agent: c.agent, take: false, why: slots > 0 ? `${why}: nothing on the list for it` : `${why}: ${s.max_running} of the list already running`, window: c.window });
        }
    }
    return out;
}

/** A task as the API shows it. */
function present(t) {
    return {
        id: t.id, title: t.title, prompt: t.prompt, repo: t.repo || null, agent: t.agent, priority: t.priority, repeat: !!t.repeat,
        state: t.state, task_id: t.task_id || null, last_agent: t.last_agent || null, last_window: t.last_window || null,
        note: t.note || null, runs: t.runs || 0, created_at: iso(t.created_at), started_at: iso(t.started_at), ended_at: iso(t.ended_at),
    };
}

/** A new or changed task from a request body → { fields } or { error }. */
function taskFields(b, { partial = false } = {}) {
    const f = {};
    const str = (v, max) => String(v == null ? '' : v).replace(/\r\n/g, '\n').trim().slice(0, max);
    if (!partial || b.prompt !== undefined) {
        f.prompt = str(b.prompt, 8000);
        if (!f.prompt) return { error: 'Say what to do (the prompt).' };
    }
    if (!partial || b.title !== undefined) f.title = str(b.title, 120) || (f.prompt ? f.prompt.split('\n')[0].slice(0, 80) : '');
    if (!partial || b.repo !== undefined) {
        // A Codes task runs in a repository: an https address, or owner/name for its GitHub address.
        let r = str(b.repo, 300).replace(/\.git$/, '');
        if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(r)) r = `https://github.com/${r}`;
        if (!/^https:\/\/[^\s/]+\/[^\s]+$/.test(r)) return { error: 'Name the repository: owner/name or its https address.' };
        f.repo = r;
    }
    if (b.agent !== undefined) {
        const a = str(b.agent, 40) || 'any';
        if (a !== 'any' && !AGENT.test(a)) return { error: 'The agent is "any" or an agent id.' };
        f.agent = a;
    }
    if (b.priority !== undefined) {
        const p = clampInt(b.priority, [1, 5]);
        if (p == null) return { error: 'The priority is 1 (first) to 5.' };
        f.priority = p;
    }
    if (b.repeat !== undefined) f.repeat = b.repeat === true || b.repeat === 'true' || b.repeat === 'on' || b.repeat === '1';
    if (b.state !== undefined) {
        if (!['queued', 'paused'].includes(b.state)) return { error: 'A task can be set to queued or paused.' };
        f.state = b.state;
    }
    return { fields: f };
}

function createSpare({ store, fleet = null, harnesses = null, tasks = null, notify = null, log = console, now = () => Date.now(), config = {} }) {
    const db = store.db;
    const fleetOf = () => (typeof fleet === 'function' ? fleet() : fleet);

    async function settingsOf(subject) {
        const row = await db.maybe('SELECT * FROM codes_spare_settings WHERE subject = $1', [subject]);
        return row ? { enabled: row.enabled, reset_within_hours: row.reset_within_hours, min_left_pct: row.min_left_pct, keep_pct: row.keep_pct, max_running: row.max_running, agents: row.agents || null, project_id: row.project_id || null } : { ...DEFAULTS, project_id: null };
    }
    async function list(subject) {
        return db.many('SELECT * FROM codes_spare_tasks WHERE subject = $1 ORDER BY (state = \'queued\') DESC, priority, created_at LIMIT $2', [subject, MAX_TASKS]);
    }
    async function saveSettings(subject, b, { project = null } = {}) {
        const cur = await settingsOf(subject);
        const next = { ...cur };
        if (b.enabled !== undefined) next.enabled = b.enabled === true || b.enabled === 'true' || b.enabled === 'on' || b.enabled === '1';
        for (const [k, range] of Object.entries(LIMITS)) {
            if (b[k] === undefined || b[k] === '') continue;
            const v = clampInt(b[k], range);
            if (v == null) throw Object.assign(new Error(`${k} is a whole number from ${range[0]} to ${range[1]}`), { status: 422, code: 'spare.invalid' });
            next[k] = v;
        }
        if (b.agents !== undefined) {
            const list = Array.isArray(b.agents) ? b.agents : b.agents ? String(b.agents).split(',') : [];
            const ids = [...new Set(list.map((x) => String(x).trim()).filter((x) => AGENT.test(x)))].slice(0, 20);
            next.agents = ids.length ? ids : null;
        }
        if (next.keep_pct >= next.min_left_pct) next.keep_pct = Math.max(0, next.min_left_pct - 1);
        await db.exec(`INSERT INTO codes_spare_settings (subject, enabled, reset_within_hours, min_left_pct, keep_pct, max_running, agents, project_id, updated_at)
            VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,now())
            ON CONFLICT (subject) DO UPDATE SET enabled = EXCLUDED.enabled, reset_within_hours = EXCLUDED.reset_within_hours, min_left_pct = EXCLUDED.min_left_pct,
                keep_pct = EXCLUDED.keep_pct, max_running = EXCLUDED.max_running, agents = EXCLUDED.agents,
                project_id = COALESCE(EXCLUDED.project_id, codes_spare_settings.project_id), updated_at = now()`,
        [subject, next.enabled, next.reset_within_hours, next.min_left_pct, next.keep_pct, next.max_running, next.agents ? JSON.stringify(next.agents) : null, project]);
        return settingsOf(subject);
    }
    async function add(subject, b) {
        const { fields, error } = taskFields(b || {});
        if (error) throw Object.assign(new Error(error), { status: 422, code: 'spare.invalid' });
        const count = Number(await db.value("SELECT count(*) FROM codes_spare_tasks WHERE subject = $1 AND state <> 'done'", [subject]));
        if (count >= MAX_TASKS) throw Object.assign(new Error(`The list holds ${MAX_TASKS} open tasks at most.`), { status: 409, code: 'spare.full' });
        const id = store.newId('spt');
        await db.exec(`INSERT INTO codes_spare_tasks (id, subject, title, prompt, repo, agent, priority, repeat, state, created_at, updated_at)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'queued',now(),now())`,
        [id, subject, fields.title, fields.prompt, fields.repo || null, fields.agent || 'any', fields.priority || 3, !!fields.repeat]);
        return present(await db.one('SELECT * FROM codes_spare_tasks WHERE id = $1', [id]));
    }
    async function update(subject, id, b) {
        const row = await db.maybe('SELECT * FROM codes_spare_tasks WHERE id = $1 AND subject = $2', [id, subject]);
        if (!row) return null;
        const { fields, error } = taskFields(b || {}, { partial: true });
        if (error) throw Object.assign(new Error(error), { status: 422, code: 'spare.invalid' });
        if (row.state === 'running' && fields.state) delete fields.state;   // a running task finishes first
        const keys = Object.keys(fields);
        if (!keys.length) return present(row);
        const sets = keys.map((k, i) => `${k} = $${i + 3}`).join(', ');
        await db.exec(`UPDATE codes_spare_tasks SET ${sets}, updated_at = now() WHERE id = $1 AND subject = $2`, [id, subject, ...keys.map((k) => fields[k])]);
        return present(await db.one('SELECT * FROM codes_spare_tasks WHERE id = $1', [id]));
    }
    async function remove(subject, id) {
        const out = await db.maybe('DELETE FROM codes_spare_tasks WHERE id = $1 AND subject = $2 RETURNING id', [id, subject]);
        return !!out;
    }
    async function busyOf(subject) {
        // run_tasks keeps its times as epoch milliseconds.
        const rows = await db.many('SELECT agent, state FROM run_tasks WHERE subject = $1 AND updated_at > $2', [subject, now() - 86_400_000]);
        const busy = new Set();
        for (const r of rows) if (r.agent && !ENDED.has(String(r.state))) busy.add(r.agent);
        return busy;
    }
    async function agentsOf(subject) {
        const f = fleetOf();
        if (!f || typeof f.agents !== 'function') return [];
        // The planner runs in the background: bring the person's readings up to date as Codes itself first (Bot #537).
        if (typeof f.refreshAsService === 'function') await f.refreshAsService(subject).catch(() => null);
        let rows;
        try { rows = await f.agents(subject, harnesses); } catch (e) { log.warn(`[Codes] spare: the fleet of ${subject} could not be read: ${String(e && e.message).slice(0, 160)}`); return []; }
        // Only what a machine that could take the job read counts for the plan: no such windows, no plan reading at all. The
        // meters still show every reading the fleet holds (shown_windows), as the Agents page does.
        return (rows || []).map((a) => ({ ...a, windows: Array.isArray(a.signed_in_windows) ? a.signed_in_windows : [], shown_windows: Array.isArray(a.windows) ? a.windows : [] }));
    }
    /** The list, the settings, and per agent what the planner would do now and why. */
    async function view(subject) {
        const [settings, rows, agents, busy] = await Promise.all([settingsOf(subject), list(subject), agentsOf(subject), busyOf(subject)]);
        const running = rows.filter((t) => t.state === 'running').length;
        const p = plan({ settings, tasks: rows, agents, busy, running, now: now() });
        const meters = agents.map((a) => ({
            agent: a.agent, name: a.name, state: a.state,
            windows: planWindows({ windows: a.shown_windows || a.windows }).map((w) => ({ name: w.name, used_pct: usedOf(w, now()) == null ? null : Math.round(usedOf(w, now())), resets_at: w.resets_at || null, read_at: w.read_at || null })),
            // Promotional credit that expires (plan card 59), apart from the windows: it never resets, the planner does not
            // read it, and one already past its expiry is gone, so it is not shown.
            credit_expiry: (a.credit_expiry || []).filter((c) => c && Date.parse(c.expires_at) > now())
                .map((c) => ({ name: c.name, balance: c.balance ?? null, currency: c.currency || null, expires_at: c.expires_at })),
            ...(p.agents.find((x) => x.agent === a.agent) || {}),
        }));
        const { project_id: _p, ...publicSettings } = settings;
        return { settings: publicSettings, tasks: rows.map(present), agents: meters };
    }
    /** Settle what ended; then start what may start. → { started, settled } */
    async function tick() {
        let settled = 0, started = 0;
        const runningRows = await db.many("SELECT s.id, s.subject, s.repeat, t.state AS task_state FROM codes_spare_tasks s LEFT JOIN run_tasks t ON t.id = s.task_id WHERE s.state = 'running'");
        for (const r of runningRows) {
            if (r.task_state && !ENDED.has(String(r.task_state))) continue;
            const ok = OK_END.has(String(r.task_state));
            const next = r.repeat && ok ? 'queued' : ok ? 'done' : 'failed';
            await db.exec('UPDATE codes_spare_tasks SET state = $2, ended_at = now(), note = $3, updated_at = now() WHERE id = $1', [r.id, next, r.task_state ? `ended ${r.task_state}` : 'its task is gone']);
            settled++;
        }
        const nudged = await nudgeAll().catch((e) => { log.warn(`[Codes] spare nudges failed: ${e.message}`); return 0; });
        if (!tasks || typeof tasks.start !== 'function') return { started, settled, nudged };
        const subjects = await db.many("SELECT s.subject FROM codes_spare_settings s WHERE s.enabled AND EXISTS (SELECT 1 FROM codes_spare_tasks t WHERE t.subject = s.subject AND t.state = 'queued')");
        for (const { subject } of subjects) {
            const settings = await settingsOf(subject);
            const rows = await list(subject);
            let agents = await agentsOf(subject);
            let busy = await busyOf(subject);
            const p = plan({ settings, tasks: rows, agents, busy, running: rows.filter((t) => t.state === 'running').length, now: now() });
            let moved = false;   // a start was tried since agents and busy were read
            for (const pick of p.picks) {
                // An earlier start may have taken a while: the agent may have turned busy, its machine gone offline or
                // signed out, its reading stale or a window reset since the plan. Read the fleet and what is running
                // again (reading the fleet may wait on Bot), and ask again at this moment for this one task and agent;
                // what no longer holds does not start.
                if (moved) { agents = await agentsOf(subject); busy = await busyOf(subject); moved = false; }
                // The person's own choices, read again last, after every wait and right before the start: while an
                // earlier start was being accepted or the fleet read they may have turned spare usage off, lowered how many
                // run at once, taken the agent off their list, or paused, changed or deleted this task. What they withdrew
                // never starts on their plan.
                const current = await settingsOf(subject);
                const queued = await db.maybe('SELECT * FROM codes_spare_tasks WHERE id = $1 AND subject = $2', [pick.task.id, subject]);
                if (!current.enabled || !queued || queued.state !== 'queued') continue;
                const running = Number(await db.value("SELECT count(*) FROM codes_spare_tasks WHERE subject = $1 AND state = 'running'", [subject]));
                const project = current.project_id || (typeof tasks.latestProject === 'function' ? await tasks.latestProject(subject).catch(() => null) : null);
                if (!project) { await db.exec("UPDATE codes_spare_tasks SET note = $2, updated_at = now() WHERE id = $1", [pick.task.id, 'waiting: open your spare-usage settings once so Codes knows which project to run in']); continue; }
                const a = agents.find((x) => x.agent === pick.agent);
                const again = a ? plan({ settings: current, tasks: [queued], agents: [a], busy, running, now: now() }) : null;
                if (!again || !again.picks.length) {
                    const why = again && again.agents[0] ? again.agents[0].why : 'its agent is gone from your fleet';
                    await db.exec('UPDATE codes_spare_tasks SET note = $2, updated_at = now() WHERE id = $1', [pick.task.id, `not started: ${String(why).slice(0, 200)}`]);
                    continue;
                }
                const go = again.picks[0];
                moved = true;
                try {
                    const args = require('../../harness/job').parseArgs(JSON.stringify({ repo: go.task.repo || null, prompt: go.task.prompt, agent: go.agent, permission: 'edit' }));
                    const row = await tasks.start({ subject, project, args, via: 'spare' });
                    await db.exec(`UPDATE codes_spare_tasks SET state = 'running', task_id = $2, last_agent = $3, last_window = $4, note = $5, runs = runs + 1, started_at = now(), ended_at = NULL, updated_at = now() WHERE id = $1`,
                        [go.task.id, row.id, go.agent, go.window, go.why]);
                    started++;
                    log.info && log.info(`[Codes] spare: ${subject} ${go.task.id} → ${go.agent} (${go.why})`);
                } catch (e) {
                    await db.exec('UPDATE codes_spare_tasks SET note = $2, updated_at = now() WHERE id = $1', [pick.task.id, `not started: ${String((e && e.message) || e).slice(0, 200)}`]);
                }
            }
        }
        return { started, settled, nudged };
    }
    /**
     * Once per window: a plan about to reset with NUDGE_LEFT_PCT or more left, that the list will not use (off, empty, or
     * nothing for that agent), and an agent that is not busy. Only for people who set spare usage up (a settings row).
     */
    async function nudgeAll() {
        if (!notify || typeof notify.push !== 'function') return 0;
        let sent = 0;
        const rows = await db.many('SELECT subject, nudged FROM codes_spare_settings');
        for (const row of rows) {
            const settings = await settingsOf(row.subject);
            const list = await list_(row.subject);
            const agents = await agentsOf(row.subject);
            const busy = await busyOf(row.subject);
            const p = plan({ settings: { ...settings, max_running: 4 }, tasks: list, agents, busy, running: 0, now: now() });
            const taking = new Set(settings.enabled ? p.picks.map((x) => x.agent) : []);
            const done = Array.isArray(row.nudged) ? row.nudged : [];
            const next = [...done];
            for (const a of agents) {
                if (taking.has(a.agent) || busy.has(a.agent) || !a.signed_in || readingProblem(a, now())) continue;
                for (const w of planWindows(a)) {
                    if (!w || !w.resets_at) continue;
                    const hours = (Date.parse(w.resets_at) - now()) / 3600e3;
                    const left = 100 - (usedOf(w, now()) ?? 100);
                    if (!(hours > 0 && hours <= settings.reset_within_hours && left >= Math.max(NUDGE_LEFT_PCT, settings.min_left_pct))) continue;
                    const key = `${a.agent}:${w.name}:${w.resets_at}`;
                    if (next.includes(key)) continue;
                    const queued = list.filter((t) => t.state === 'queued').length;
                    const why = !settings.enabled ? (queued ? 'Your spare list is off' : 'Turn on spare usage') : queued ? 'Nothing on your spare list is for it' : 'Your spare list is empty';
                    const out = await notify.push({
                        subject: row.subject, type: 'WATCH_TRIGGERED', category: 'codes.spare', icon: '⏳',
                        title: `${a.name || a.agent}: ${Math.round(left)}% of its ${w.name} left`,
                        message: `It resets in ${hours < 1 ? `${Math.round(hours * 60)} min` : `${Math.round(hours)} h`} and what is left is lost. ${why}: give it something to do.`,
                        url: `${String(config.baseUrl || 'https://openvibe.codes').replace(/\/+$/, '')}/settings/spare`,
                    }).catch(() => null);
                    if (out && out.sent) sent++;
                    next.push(key);
                }
            }
            if (next.length !== done.length) await db.exec('UPDATE codes_spare_settings SET nudged = $2::jsonb WHERE subject = $1', [row.subject, JSON.stringify(next.slice(-30))]);
        }
        return sent;
    }
    const list_ = (subject) => list(subject);
    let stopTimer = null;
    return {
        get: settingsOf, list, saveSettings, add, update, remove, view, tick, plan,
        start() {
            if (stopTimer || config.drill) return false;
            stopTimer = require('../utils/jobs').every('codes-spare-usage', 5 * 60_000, () => tick().catch((e) => log.warn(`[Codes] spare tick failed: ${e.message}`)), { initialDelayMs: 90_000, jitterMs: 30_000, log });
            return true;
        },
        stop() { if (stopTimer) stopTimer(); stopTimer = null; },
    };
}

module.exports = { createSpare, plan, present, taskFields, usedOf, readingProblem, DEFAULTS, LIMITS, READING_MAX_AGE_MS, READ_SKEW_MS };
