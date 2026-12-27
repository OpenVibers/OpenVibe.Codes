'use strict';

/**
 * The fleet (Codes C9c): what each of a person's machines says about its coding agents right now — installed, signed
 * in, and every limit window with when it frees.
 *
 * The machine reports it with its heartbeat to OpenVibe.Bot (OpenVibe Link `logins`), and Bot answers it for the
 * machine's owner at GET /api/v1/machines with the person's own token. This module reads that answer, keeps the latest
 * per machine in codes_machine_fleet, and answers the Agents page, the router and the MCP fleet tool from it. It stores
 * no key, no token and no account name: the Link reports labels, numbers and times only.
 *
 *   createFleet({ config, store, fetchImpl, log, now })
 *     refresh(subject, token)   read Bot now and replace the stored rows → { ok, machines, reported } or { ok: false, problem }
 *                               (reported: the ids of the machines whose answer named a fleet this time)
 *     latest(subject)           the stored rows per machine, no provider read → { machines: [{ id, node_id, name, online,
 *                               reported_at, agents: [{ agent, installed, signed_in, windows, credit_expiry, reported_at }] }], at }
 *     byHarness(subject)        per harness id, the best state across the person's machines (the router's input)
 *     agents(subject, harnesses) one row per agent for the Agents page, usable first
 *
 * A Bot that is not configured or does not answer is a problem beside what is stored, never a silent empty fleet: the
 * page keeps the last reading and says when it was taken.
 */

const { roomFor, windowFull, FULL_PCT, MIN_BALANCE_USD } = require('../../engine/router');
const { readBalances } = require('../../engine/balance');
const { serviceAuth } = require('openvibe-contracts');
const { isCreditExpiry, budgetOf, creditExpiryOf } = require('../../engine/credit-expiry');

const USER = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const AGENT = /^[a-z0-9-]{1,40}$/;
const MACHINE = /^[A-Za-z0-9_-]{1,128}$/;
const STATE = { ok: 0, low: 1, unknown: 2, absent: 3, login: 4, limited: 5, empty: 6 };
const LOW_PCT = 80;

const iso = (value) => {
    if (value == null || value === '') return null;
    const numeric = Number(value);
    const ms = Number.isFinite(numeric) && numeric > 0 ? (numeric < 1e12 ? numeric * 1000 : numeric) : Date.parse(String(value));
    // Past what a date can hold (±8.64e15 ms) is no time: toISOString would throw and lose the whole answer with it.
    return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : null;
};
// A number, or null: only a number or a string that spells one counts (false, a blank string or [] is no 0).
const num = (value) => {
    if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
};
const str = (value, max) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null);

/**
 * One reported window, with only what a person may see: a label, two numbers, when it resets and when it was read (the
 * provider's answer, engine/usage.js; null when the machine did not say, and then the reading's age is unknown). A credit
 * grant that expires (engine/credit-expiry.js) is no window: its date is when what is left is lost, not a reset, and kept
 * here it would read to the planner and the page as a plan about to free up.
 */
function windowOf(w) {
    if (!w || typeof w !== 'object' || Array.isArray(w) || isCreditExpiry(w)) return null;
    const used = num(w.used ?? w.used_percent ?? w.percent_used);
    const limit = num(w.limit ?? w.total ?? w.max);
    let pct = num(w.pct);
    if (pct == null && used != null && limit != null && limit > 0) pct = Math.round((used / limit) * 100);
    const name = str(w.name ?? w.label ?? w.id ?? w.window, 40);
    if (name == null && used == null && limit == null && pct == null) return null;
    return { name: name || 'window', used, limit, pct: pct == null ? null : Math.round(pct), resets_at: iso(w.resets_at ?? w.reset_at ?? w.resets), read_at: iso(w.read_at) };
}

/**
 * The windows an agent reported, as stored: its plan windows; or, when it reported no plan window, its credits as the
 * budget they are (what each has used, no reset), so a spent credit still reads as full and never as "no limit".
 */
function windowsOfEntry(list) {
    const items = Array.isArray(list) ? list : [];
    const plan = items.map(windowOf).filter(Boolean);
    return (plan.length ? plan : items.map((w) => windowOf(budgetOf(w))).filter(Boolean)).slice(0, 10);
}

/**
 * One promotional credit grant the machine reported in its own list, `credit_expiry` (plan card 59): a label, what is
 * left, the currency and when it expires. It is not a window: nothing comes back at `expires_at`, so it never becomes
 * one. The list holds only grants, so each item is read as a declared credit by the engine's own reader
 * (engine/credit-expiry.js): a date or a balance that cannot be read for sure is unknown, never a guess, and a reading
 * with no readable expiry is no reading at all. A blank field never hides a filled alias.
 */
const filled = (...values) => values.find((v) => v != null && !(typeof v === 'string' && !v.trim()));
function creditOf(c) {
    if (!c || typeof c !== 'object' || Array.isArray(c)) return null;
    const read = creditExpiryOf({
        name: filled(...[c.name, c.label, c.id].filter((v) => typeof v === 'string')),
        balance: filled(c.balance, c.left, c.remaining, c.amount_usd, c.amount),
        currency: c.currency,
        expires_at: filled(c.expires_at, c.expiresAt, c.expires, c.expiry),
    }, { declared: true });
    if (!read) return null;
    return { name: read.name, balance: read.balance, currency: read.currency || null, expires_at: read.expires_at };
}

/** The credits of one agent across machines: one per grant (name, expiry and currency); the lowest balance read wins, as
 *  a credit only goes down until it expires. One machine's list is its own: two grants it reports with the same name and
 *  expiry are two grants (their balances add up), so each machine's n-th such grant (largest first) is matched with the
 *  others' n-th, and balances in different currencies are never compared. Soonest expiry first. */
function mergeCredits(lists) {
    const by = new Map();
    for (const list of lists) {
        const n = new Map();
        const mine = (list || []).filter((c) => c && c.expires_at)
            .sort((a, b) => (b.balance ?? -Infinity) - (a.balance ?? -Infinity));
        for (const c of mine) {
            const grant = `${c.name}|${c.expires_at}|${c.currency || ''}`;
            const k = n.get(grant) || 0;
            n.set(grant, k + 1);
            const key = `${grant}|${k}`;
            const seen = by.get(key);
            if (!seen || (seen.balance == null && c.balance != null) || (c.balance != null && c.balance < seen.balance)) by.set(key, c);
        }
    }
    return [...by.values()].sort((a, b) => Date.parse(a.expires_at) - Date.parse(b.expires_at));
}

// How old a plan reading may be and still say what is left now (W3-USAGE-04): the spare planner refreshes the fleet every
// 10 minutes (refreshAsService) and the machine's usage cache keeps an answer 10 minutes (engine/usage.js TTL_MS).
const READING_MAX_AGE_MS = 30 * 60_000;
// How far ahead of Codes' clock a machine's reading time may be (clock skew); anything further is not a real time.
const READ_SKEW_MS = 60_000;

/** Whether a window's reading is known and fresh at `now`: it says when it was read, that time is readable, not in the
 *  future and at most READING_MAX_AGE_MS old, and the window has not reset since (a reading past its reset is unknown). */
function freshWindow(w, now) {
    if (!w || typeof w.read_at !== 'string') return false;
    const at = Date.parse(w.read_at);
    if (!Number.isFinite(at) || at - now > READ_SKEW_MS || now - at > READING_MAX_AGE_MS) return false;
    return !(w.resets_at && !(Date.parse(w.resets_at) > now));
}

/** The windows of one agent, merged across machines by name. A known, fresh reading beats one that is not (a stale or
 *  undated reading, however full, never hides a fresh one, nor a stale empty one a fresh full one); among readings
 *  equally fresh the fullest wins (a machine never hides a fuller account), then the newest. */
function mergeWindows(lists, now = Date.now()) {
    const by = new Map();
    const rank = (w) => [freshWindow(w, now) ? 1 : 0, w.pct ?? -1, Date.parse(w.read_at || '') || 0];
    const better = (a, b) => {
        const [x, y] = [rank(a), rank(b)];
        for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] > y[i];
        return false;
    };
    for (const list of lists) {
        for (const w of list || []) {
            if (!w) continue;
            const seen = by.get(w.name);
            if (!seen || better(w, seen)) by.set(w.name, w);
        }
    }
    return [...by.values()];
}

/** The one-line state the page shows. An agent with room on one machine is usable, even when another machine's window is
 *  full: the meter shows the fullest reading, and the row's machines say which one can take a job. A pay-per-token
 *  agent whose balance is nearly gone is out of credit, whatever its windows say. */
function stateOf(row) {
    if (!row) return 'unknown';
    if (!row.installed) return 'absent';
    if (!row.signed_in) return 'login';
    const usd = row.balance_usd == null || row.balance_usd === '' ? NaN : Number(row.balance_usd);
    if (Number.isFinite(usd) && usd < MIN_BALANCE_USD) return 'empty';
    const windows = Array.isArray(row.windows) ? row.windows : [];
    if (row.room !== true && windows.length && windows.every((w) => w.pct != null && w.pct >= FULL_PCT)) return 'limited';
    if (windows.some((w) => w.pct != null && w.pct >= LOW_PCT)) return 'low';
    return 'ok';
}

/**
 * The fleet as openvibe-sdk/agents/roads' coding facts (SDK 0.186.0, plan §AD.28 item 4): one entry per coding agent and
 * machine it is on, in the rows' own order (the one with the most room first). An agent counts on a machine only when
 * that machine is online and the agent has room there (installed, signed in, no window full); the plan is the account
 * the agent signs in to (engine/logins.js: Anthropic, OpenAI …), so an agent with no sign-in of its own is no plan road.
 *   roadFacts(agents(subject, harnesses)) → [{ machine, machine_name, harness, harness_name, plan, online, window_left }]
 */
function roadFacts(rows) {
    const { CLIS } = require('../../engine/logins');
    const out = [];
    for (const r of Array.isArray(rows) ? rows : []) {
        if (!r || !r.agent) continue;
        const login = CLIS.find((c) => c.id === r.agent);
        for (const m of Array.isArray(r.machines) ? r.machines : []) {
            out.push({
                machine: m.machine || null, machine_name: m.name || null, harness: r.agent, harness_name: r.name || r.agent,
                plan: login ? login.provider : null, online: m.online !== false && m.room !== false,
                window_left: r.state === 'limited' || r.state === 'empty' ? 0 : null,
            });
        }
    }
    return out;
}

function createFleet({ config = {}, store, fetchImpl = globalThis.fetch, log = console, now = () => Date.now(), balance = null } = {}) {
    const db = store.db;
    const base = String((config.bot && config.bot.internalUrl) || '').replace(/\/+$/, '');
    // The balances of the pay-per-token accounts (Codes C9c): a plan window says how much of a plan is used, a
    // balance says what is left of the money. Read the way the portal reads it (engine/balance.js), cached for five
    // minutes: the answer moves in cents, and a task's routing may ask for it as often as it likes.
    const BALANCE_TTL_MS = 5 * 60_000;
    let balanceCache = { at: 0, value: null };
    // A test must never read the workstation's real key or call a provider (M4-2): in a test the fleet reads no
    // balance unless the caller injected one — boot({ balance }) / createFleet({ balance }) is the seam a test
    // that needs a balance uses. config.nodeEnv covers boots built from an env object (test/helpers/boot.js,
    // the perf-budget subprocess); process.env covers a fleet built directly in a test process.
    const inTest = process.env.NODE_ENV === 'test' || (config && config.nodeEnv === 'test');
    const readBalancesNow = balance || (inTest ? async () => ({}) : () => readBalances({ fetchImpl }));
    async function balances() {
        if (balanceCache.value && now() - balanceCache.at < BALANCE_TTL_MS) return balanceCache.value;
        let value = {};
        try { value = await readBalancesNow(); } catch (e) {
            log.warn(`[Codes] the balances could not be read: ${String((e && e.message) || e).slice(0, 160)}`);
        }
        balanceCache = { at: now(), value: value || {} };
        return balanceCache.value;
    }

    /** One read of Bot's machines for this person. → { status, doc } */
    async function read(token, forSubject = null) {
        if (!base) throw Object.assign(new Error('OpenVibe.Bot is not configured, so the fleet cannot be read'), { status: 503, code: 'fleet.unavailable' });
        let res;
        try {
            res = await fetchImpl(`${base}/api/v1/machines`, {
                headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(forSubject ? { 'X-OV-Subject': forSubject } : {}) },
                signal: AbortSignal.timeout(8000),
            });
        } catch (e) {
            throw Object.assign(new Error(`OpenVibe.Bot did not answer: ${e.message}`), { status: 503, code: 'fleet.unavailable' });
        }
        if (res.status === 401) throw Object.assign(new Error('the session expired'), { status: 401, code: 'fleet.expired' });
        const doc = await res.json().catch(() => null);
        if (!res.ok || !doc) {
            throw Object.assign(new Error((doc && (doc.detail || doc.title)) || `OpenVibe.Bot answered ${res.status}`), { status: res.status === 403 ? 403 : 503, code: 'fleet.unavailable' });
        }
        return doc;
    }

    /**
     * Read Bot now and replace what Codes holds for each machine whose answer names a fleet. A machine that is gone from
     * the answer is gone here too; a machine that answers no fleet keeps its last reading (the Link may be older).
     */
    async function refresh(subject, token, { asService = false } = {}) {
        if (!USER.test(String(subject || '')) || !token) return { ok: false, problem: { status: 401, detail: 'sign in again to see your machines' } };
        let doc;
        try { doc = await read(token, asService ? subject : null); } catch (e) {
            if (e.status === 401) throw e;
            log.warn(`[Codes] the fleet could not be read: ${String(e && e.message).slice(0, 200)}`);
            return { ok: false, problem: { status: e.status || 503, detail: String(e.message || 'the fleet could not be read').slice(0, 300) } };
        }
        const machines = (Array.isArray(doc.machines) ? doc.machines : []).filter((m) => m && MACHINE.test(String(m.id || '')));
        const at = new Date(now()).toISOString();
        await store.tx(async () => {
            const ids = machines.map((m) => String(m.id));
            await db.exec('DELETE FROM codes_machine_fleet WHERE subject = $1 AND NOT (machine = ANY($2))', [subject, ids]);
            for (const m of machines) {
                if (!Array.isArray(m.fleet)) continue;   // no report from this machine yet: keep what Codes has
                const machine = String(m.id);
                await db.exec('DELETE FROM codes_machine_fleet WHERE subject = $1 AND machine = $2', [subject, machine]);
                for (const entry of m.fleet) {
                    if (!entry || !AGENT.test(String(entry.agent || ''))) continue;
                    const windows = windowsOfEntry(entry.windows);
                    const credits = (Array.isArray(entry.credit_expiry) ? entry.credit_expiry : []).map(creditOf).filter(Boolean).slice(0, 10);
                    await db.exec(
                        `INSERT INTO codes_machine_fleet (subject, machine, node_id, name, agent, installed, signed_in, windows, credit_expiry, online, reported_at, updated_at)
                         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10, $11::timestamptz, now())
                         ON CONFLICT (subject, machine, agent) DO UPDATE SET node_id = EXCLUDED.node_id, name = EXCLUDED.name,
                             installed = EXCLUDED.installed, signed_in = EXCLUDED.signed_in, windows = EXCLUDED.windows,
                             credit_expiry = EXCLUDED.credit_expiry, online = EXCLUDED.online, reported_at = EXCLUDED.reported_at, updated_at = now()`,
                        [subject, machine, str(m.node_id, 128), str(m.name, 120), String(entry.agent), !!entry.installed, !!entry.signed_in,
                            JSON.stringify(windows), JSON.stringify(credits), m.online !== false, iso(m.fleet_at) || at],
                    );
                }
            }
        });
        // Which machines answered a fleet in this read: the rest keep an older reading, which is no evidence of now
        // (machine-choice.js check() pins a task only on a machine in this list).
        const reported = machines.filter((m) => Array.isArray(m.fleet)).map((m) => String(m.id));
        return { ok: true, machines: await latest(subject).then((x) => x.machines), reported, problem: null };
    }

    /** The stored fleet, per machine, newest reading first. */
    async function latest(subject) {
        if (!USER.test(String(subject || ''))) return { ok: false, machines: [], at: null };
        const rows = await db.many(
            'SELECT * FROM codes_machine_fleet WHERE subject = $1 ORDER BY name ASC NULLS LAST, machine ASC, agent ASC',
            [subject],
        );
        const jobs = await db.many(
            'SELECT machine, agent, task_id, job_id, state, finished_at FROM codes_machine_last_jobs WHERE subject = $1',
            [subject],
        );
        const lastBy = new Map(jobs.map((j) => [`${j.machine}\0${j.agent}`, j]));
        const by = new Map();
        for (const row of rows) {
            const key = row.machine;
            const machine = by.get(key) || { id: key, node_id: row.node_id || null, name: row.name || null, online: !!row.online, reported_at: null, agents: [] };
            // The machine's newest report, compared as times: a driver's Date and an ISO string do not compare as text.
            const reported = iso(row.reported_at);
            if (reported && (!machine.reported_at || Date.parse(reported) > Date.parse(machine.reported_at))) machine.reported_at = reported;
            // An attempt names its machine by the Bot device id or by the Network node id (a conductor's pin): either
            // is this machine, and the newer job of the two is its last.
            const job = [lastBy.get(`${row.machine}\0${row.agent}`), row.node_id ? lastBy.get(`${row.node_id}\0${row.agent}`) : null]
                .filter(Boolean).sort((x, y) => Date.parse(iso(y.finished_at)) - Date.parse(iso(x.finished_at)))[0] || null;
            const lastJob = job ? {
                task_id: job.task_id, job_id: job.job_id || null, state: job.state, finished_at: iso(job.finished_at),
            } : null;
            machine.agents.push({
                agent: row.agent, installed: !!row.installed, signed_in: !!row.signed_in,
                windows: Array.isArray(row.windows) ? row.windows : [],
                credit_expiry: Array.isArray(row.credit_expiry) ? row.credit_expiry : [], reported_at: reported,
                last_job: lastJob, last_job_at: lastJob ? lastJob.finished_at : null, last_job_state: lastJob ? lastJob.state : null,
            });
            by.set(key, machine);
        }
        const machines = [...by.values()];
        const times = machines.map((m) => m.reported_at).filter(Boolean).sort();
        return { ok: true, machines, at: times.length ? times[times.length - 1] : null };
    }

    /**
     * Per harness id, the best state across the person's machines — what the router reads. An agent is usable when at
     * least one machine has it installed and signed in with room; its windows are the freshest, then fullest, reading across machines.
     * A pay-per-token agent also carries its balance, when one was read: an agent whose money is nearly gone may not
     * take a job (the router's rule), so the reading belongs with the rest of its state.
     */
    async function byHarness(subject) {
        const { machines } = await latest(subject);
        const money = await balances();
        const out = {};
        for (const machine of machines) {
            for (const a of machine.agents) {
                const cur = out[a.agent] || (out[a.agent] = {
                    installed: false, signed_in: false, windows: [], credit_expiry: [], machines: [], _lists: [], _credits: [], _ready: [], _room: false, _best: null, last_job: null,
                });
                cur.installed = cur.installed || a.installed;
                cur.signed_in = cur.signed_in || a.signed_in;
                cur._lists.push(a.windows);
                cur._credits.push(a.credit_expiry);
                // Only a machine that could take a job for it now says what its plan has left for one.
                if (a.installed && a.signed_in && machine.online) cur._ready.push(a.windows);
                const room = a.installed && a.signed_in && !a.windows.some((w) => windowFull(w, now()));
                cur._room = cur._room || room;
                cur.machines.push({ machine: machine.id, node_id: machine.node_id, name: machine.name, online: machine.online, room, last_job: a.last_job || null, last_job_at: a.last_job_at || null, last_job_state: a.last_job_state || null });
                if (room && !cur._best) cur._best = machine.id;
                if (a.last_job && (!cur.last_job || Date.parse(a.last_job.finished_at) > Date.parse(cur.last_job.finished_at))) cur.last_job = a.last_job;
            }
        }
        for (const [agent, row] of Object.entries(out)) {
            row.windows = mergeWindows(row._lists, now());
            row.signed_in_windows = mergeWindows(row._ready, now());
            row.credit_expiry = mergeCredits(row._credits);
            row.machine = row._best || (row.machines[0] && row.machines[0].machine) || null;
            const account = money[agent];
            row.balance_usd = account ? account.usd : null;
            row.balance_at = account ? account.at : null;
            row.room = row._room || roomFor({ [agent]: row }, agent, now());
            delete row._lists; delete row._ready; delete row._credits; delete row._best;
        }
        return out;
    }

    /** The fleet per runner id (cx, oc, cc, mm), what engine/router.js reads. */
    async function forRouter(subject, harnessOf) {
        const by = await byHarness(subject);
        const out = {};
        for (const [harness, row] of Object.entries(by)) {
            const runner = harnessOf ? harnessOf(harness) : harness;
            if (!runner) continue;
            const best = (row.machines || []).find((m) => m.machine === row.machine) || (row.machines || [])[0] || null;
            out[runner] = {
                signed_in: row.signed_in, installed: row.installed, windows: row.windows,
                machine: row.machine, name: best ? best.name : null, room: row.room, balance_usd: row.balance_usd ?? null,
            };
        }
        return out;
    }

    /** One row per agent, for the Agents page: usable and with the most room first, then sign-in needed, then limited. */
    async function agents(subject, harnesses = null) {
        const by = await byHarness(subject);
        const rows = Object.entries(by).map(([agent, row]) => {
            const offer = harnesses && harnesses.get ? harnesses.get(agent) : null;
            const state = stateOf(row);
            const used = row.windows.reduce((max, w) => Math.max(max, w.pct == null ? 0 : w.pct), 0);
            return {
                agent, name: (offer && offer.name) || agent, state, installed: row.installed, signed_in: row.signed_in,
                windows: row.windows, credit_expiry: row.credit_expiry, machines: row.machines, machine: row.machine, used,
                last_job: row.last_job || null, last_job_at: row.last_job ? row.last_job.finished_at : null,
                // What the spare planner reads: only the windows of its online machines where it is installed and signed
                // in, each with when it was read (a signed-out or offline machine's reading never stands in for them).
                signed_in_windows: row.signed_in_windows,
                balance_usd: row.balance_usd ?? null, balance_at: row.balance_at ?? null,
            };
        });
        return rows.sort((a, b) => (STATE[a.state] ?? 9) - (STATE[b.state] ?? 9) || a.used - b.used || a.name.localeCompare(b.name));
    }

    /**
     * The OpenVibe.Bot device id (`dev_…`) of one of the person's machines, given the id Codes knows it by (`lnk_…`, or
     * the device id itself): what a Run job is pinned to (Codes C9c; Run's `job.node`). null when Bot's list has no such
     * machine; a Bot that does not answer throws (with a status), so a caller never pins to a guess.
     */
    async function deviceFor(token, nodeId) {
        if (!token) throw Object.assign(new Error('sign in again to read your machines'), { status: 401, code: 'fleet.expired' });
        const doc = await read(token);
        const hit = (Array.isArray(doc.machines) ? doc.machines : [])
            .find((m) => m && (m.id === nodeId || m.node_id === nodeId) && MACHINE.test(String(m.id || '')));
        return hit ? { device: String(hit.id), node_id: str(hit.node_id, 128), name: str(hit.name, 120), online: hit.online !== false } : null;
    }

    // Codes' own read of a person's machines (bot.machine.read, Contracts 0.455.0, Bot #537): the spare-usage planner
    // refreshes in the background without the person's token. Off without the client secret or Bot.
    const serviceTokens = base && config.oauth && config.oauth.clientSecret && config.networkInternalUrl ? serviceAuth.createTokenClient({
        tokenUrl: `${String(config.networkInternalUrl).replace(/\/+$/, '')}/oauth/token`,
        clientId: config.oauth.clientId,
        clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.bot',
        scope: 'bot.machine.read',
        fetchImpl,
    }) : null;
    /** Refresh a person's fleet as Codes itself, at most once per `maxAgeMs` of the newest stored reading. */
    async function refreshAsService(subject, { maxAgeMs = 10 * 60_000 } = {}) {
        if (!serviceTokens || !USER.test(String(subject || ''))) return { ok: false, skipped: 'unavailable' };
        const newest = await db.one('SELECT max(updated_at) AS at FROM codes_machine_fleet WHERE subject = $1', [subject]).catch(() => null);
        const at = newest && newest.at ? Date.parse(iso(newest.at)) : 0;
        if (at && now() - at < maxAgeMs) return { ok: true, skipped: 'fresh' };
        let token;
        try { token = await serviceTokens.getToken(); } catch (e) { return { ok: false, skipped: 'no_token' }; }
        try { return await refresh(subject, token, { asService: true }); } catch (e) { return { ok: false, problem: { status: e.status || 503 } }; }
    }

    /**
     * Whether the person has any machine paired at Bot, read now as Codes itself (bot.machine.read): true or false from
     * Bot's own list, which also names a machine whose Link has reported no fleet yet (codes_machine_fleet has no row
     * of it). null when it cannot be told: no client secret or Bot, a Bot that does not answer, or an answer with no list.
     */
    async function hasMachines(subject) {
        if (!serviceTokens || !USER.test(String(subject || ''))) return null;
        try {
            const doc = await read(await serviceTokens.getToken(), subject);
            return Array.isArray(doc.machines) ? doc.machines.some(Boolean) : null;
        } catch (e) {
            log.warn(`[Codes] the machines of ${subject} could not be read: ${String((e && e.message) || e).slice(0, 200)}`);
            return null;
        }
    }

    // Public Bot projection only: no owner token or machine detail requests.
    async function publicNodes() {
        if (!base) return null;
        try {
            const res = await fetchImpl(base + '/api/v1/nodes', { headers: { accept: 'application/json' },
                redirect: 'error', signal: AbortSignal.timeout(1500) });
            if (!res.ok) return null;
            const doc = await res.json();
            return Array.isArray(doc?.nodes) ? doc.nodes : null;
        } catch { return null; }
    }

    return { publicNodes, refresh, refreshAsService, latest, byHarness, forRouter, agents, deviceFor, hasMachines, balances, stateOf, windowOf, mergeWindows, enabled: !!base };
}

module.exports = { createFleet, stateOf, windowOf, windowsOfEntry, creditOf, mergeWindows, mergeCredits, freshWindow, READING_MAX_AGE_MS, READ_SKEW_MS, FULL_PCT, LOW_PCT, MIN_BALANCE_USD, STATE, roadFacts };
