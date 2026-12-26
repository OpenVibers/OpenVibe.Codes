'use strict';

/**
 * Where each coding agent can run, for the start form's "Runs on" (plan new 49). A machine Link calls ready is not yet
 * a machine the agent can run on: the agent must be installed AND signed in there with room in its plan window
 * (installing a binary is not a sign-in). The evidence is the machine's own report (the fleet, fleet.js), never a
 * guess, and a reading that could not be taken is never Ready.
 *
 *   SIGNS_IN                              the agents that need the person's own sign-in on the machine: the ones the
 *                                         Link reports (engine/logins.js) and Muse Code, which it does not report yet
 *   readyOn(machine, agent, name, now)    → { ready, reason } for one fleet machine and one agent
 *   ownChoices({ agents, compute, machines, now }) → [{ agent, id, name, ready, reason, price }] per agent and machine
 *   places(compute)                       → [{ place: 'openvibe'|'shared', kind, name, reason, price }], never pickable
 *   check({ fleet, subject, token, pin, agent, name, now }) → { ok } or { ok: false, detail }: right before a start
 *
 * OpenVibe's own machines and shared ones are listed with Link's own status, reason and price; Codes places work only
 * on the person's own machines today (run-client.js: trust user-owned), so none of them can be picked here.
 */

const { windowFull } = require('../../engine/router');
const { CLIS } = require('../../engine/logins');

// The agents whose sign-in the Link reports in its fleet (engine/logins.js reads their login files).
const REPORTED = new Set(CLIS.map((c) => c.id));
// Muse Code needs the person's own Muse sign-in on the machine (harness/adapters/cli.js asks `muse usage`), but the Link
// reports no login for it: with no report it is never Ready, and a start pinned to a machine for it is refused. A
// machine that does report a Muse row is read like the others.
const SIGNS_IN = new Set([...REPORTED, 'muse']);
const OFFICIAL = new Set(['cloud', 'official', 'openvibe']);

/** A price as a person reads it: "Free", "$0.40/hour", or '' when Link gave none. */
function priceWord(price) {
    if (!price || typeof price !== 'object') return '';
    const n = Number(price.amount_usd);
    if (price.amount_usd == null || !Number.isFinite(n)) return '';
    return n === 0 ? 'Free' : `$${n}/${String(price.unit || 'hour').slice(0, 20)}`;
}

/** When a full window frees, in UTC, or '' when the machine did not say. */
function resetWord(w) {
    const t = w && w.resets_at ? Date.parse(String(w.resets_at)) : NaN;
    return Number.isFinite(t) ? ` until ${new Date(t).toISOString().slice(5, 16).replace('T', ' ')} UTC` : '';
}

function readyOn(machine, agent, name, now = Date.now()) {
    if (!machine) return { ready: false, reason: 'This machine has not reported its agents yet' };
    if (machine.online === false) return { ready: false, reason: 'This machine is offline' };
    const a = (machine.agents || []).find((x) => x && x.agent === agent);
    if (!a && !REPORTED.has(agent)) return { ready: false, reason: `This machine does not report whether ${name} is signed in` };
    if (!a || !a.installed) return { ready: false, reason: `${name} is not installed here` };
    if (!a.signed_in) return { ready: false, reason: `${name} is installed but not signed in here` };
    const full = (a.windows || []).find((w) => windowFull(w, now));
    if (full) return { ready: false, reason: `${name}'s plan window is full here${resetWord(full)}` };
    return { ready: true, reason: null };
}

/** The fleet machine Link's candidate is: Link names it by its principal or its device id. */
function fleetMachine(machines, c) {
    const ids = [c && c.id, c && c.principal_id].filter(Boolean).map(String);
    return (machines || []).find((m) => m && (ids.includes(String(m.id)) || (m.node_id && ids.includes(String(m.node_id))))) || null;
}

function ownChoices({ agents = [], compute = null, machines = [], now = Date.now() } = {}) {
    const out = [];
    const candidates = ((compute && compute.candidates) || []).filter((c) => c && c.id && (c.kind == null || c.kind === 'personal'));
    for (const { id: agent, name } of agents) {
        if (!SIGNS_IN.has(agent)) continue;
        for (const c of candidates) {
            const link = c.status === 'ready';
            const own = link ? readyOn(fleetMachine(machines, c), agent, name, now) : { ready: false, reason: c.reason || 'Unavailable' };
            out.push({ agent, id: String(c.id), name: String(c.name || c.id), ready: own.ready, reason: own.reason, price: priceWord(c.price) });
        }
    }
    return out;
}

function places(compute) {
    return ((compute && compute.sources) || []).filter((s) => s && s.kind && s.kind !== 'personal').map((s) => ({
        place: OFFICIAL.has(s.kind) ? 'openvibe' : 'shared', kind: String(s.kind), name: String(s.name || s.kind),
        reason: s.status === 'coming_soon' ? `Coming soon${s.reason ? `: ${s.reason}` : ''}` : (s.reason || (s.status === 'ready' ? 'Codes cannot start work here yet' : 'Unavailable')),
        price: priceWord(s.price),
    }));
}

/**
 * Right before a task is pinned: the agent the task will run is ready on that machine now. The fleet is read again with
 * the person's token; a read that fails refuses the start instead of trusting the page's older reading, and so does a
 * read in which Bot lists the machine without its fleet (Codes' stored row for it is an older reading, not now). `agent`
 * is the one the task starts on (run-tasks.js agentOf: a model plan runs openvibe-ai). An agent that does not sign in on
 * a machine (an API agent, openvibe-ai) and Auto are Link's to vouch for, as before.
 */
async function check({ fleet, subject, token, pin, agent, name, now = Date.now() } = {}) {
    if (!pin || !agent || !SIGNS_IN.has(agent)) return { ok: true };
    const who = name || agent;
    let out = null;
    try { out = fleet && token ? await fleet.refresh(subject, token) : null; } catch { out = null; }
    if (!out || !out.ok) return { ok: false, detail: `Codes could not check ${who} on that machine just now. Try again, or choose Auto.` };
    const machine = (out.machines || []).find((m) => m && (m.id === pin || m.node_id === pin)) || null;
    const current = Array.isArray(out.reported) && machine && out.reported.includes(String(machine.id));
    const r = machine && !current ? { ready: false, reason: 'This machine did not report its agents just now' } : readyOn(machine, agent, who, now);
    return r.ready ? { ok: true } : { ok: false, detail: `${r.reason}. Choose a machine where ${who} is ready, or Auto.` };
}

module.exports = { SIGNS_IN, readyOn, ownChoices, places, check, priceWord };
