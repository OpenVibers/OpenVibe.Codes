'use strict';

/**
 * A person's workspace choices (Codes C4b): the default agent, the default machine, their notifications, the safety
 * level and the limits on every task (Codes C9a: steps and minutes, null meaning no limit). One row per person in
 * codes_user_settings (migrations 0013 and 0014); a person without a row reads the defaults, so the Settings screen is
 * complete before anything is saved.
 *
 *   createUserSettings({ store })
 *     get(subject)                 → { default_agent, default_machine, notify_done, notify_needs, safety,
 *                                     steps, minutes, no_cloud, only_free, conductor_agent, conductor_model,
 *                                     conductor_fallbacks, conductor_switch_pct, code_mode }
 *     save(subject, patch[, { harnessFields }]) → the saved row, in the same shape (one locked read-modify-write)
 *
 * "Who leads your tasks" (owner 2026-11-07, migration 0030): the agent and model a conductor starts on. NULL means
 * today's choice, Claude Code on Opus. The failover (migration 0023) is the agents and models it falls back to, in
 * order, and the percentage of a usage window at which it switches (server/domain/conductor-failover.js).
 *
 * Only a usr_ subject is accepted: a service token has no preferences of its own to keep.
 */
const failover = require('./conductor-failover');
const harnessPrefs = require('./harness-prefs');

const USER = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const SAFETY = ['ask', 'project', 'full'];
const AGENT = /^[a-z0-9-]{1,40}$/;
const MACHINE = /^(?:lnk_)?[0-9A-HJKMNP-TV-Z]{26}$/;
/** The most a person may set (the portal's own cap): a number of steps or minutes, or none at all. */
const LIMIT_MAX = 100000;

const DEFAULTS = Object.freeze({
    default_agent: null, default_machine: null, notify_done: true, notify_needs: true, safety: 'ask',
    steps: null, minutes: null,
    // Placement A1: the person's rules, both off until they choose them.
    no_cloud: false, only_free: false,
    // Who leads your tasks: today's choice until the person picks another agent and model.
    conductor_agent: 'claude-code', conductor_model: 'opus',
    // The conductor's failover: no fallback until the person picks one; it switches at 90% of a window.
    conductor_fallbacks: [], conductor_switch_pct: failover.DEFAULT_SWITCH_PCT,
    // Code mode (2026-11-18, migration 0049): Claude Code works in scripts through Codes' ov_code server. Off by default.
    code_mode: false,
    // Each coding agent's own settings (2026-11-18, migration 0050, ./harness-prefs.js): none until set.
    harness_prefs: {},
});

/** A nullable limit from a form or an API: '' / 'off' / 0 / null mean no limit; a negative or silly number is refused. */
function limit(v, field) {
    if (v === undefined) return undefined;
    if (v === null || v === '' || v === 0 || v === '0' || String(v).toLowerCase() === 'off') return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0 || n > LIMIT_MAX) {
        throw Object.assign(new Error(`${field} is a positive number, or empty for No limit`), { status: 422, code: 'settings.limit_invalid' });
    }
    return Math.round(n);
}

function present(row) {
    if (!row) return { ...DEFAULTS, conductor_fallbacks: [] };
    return {
        default_agent: row.default_agent || null,
        default_machine: row.default_machine || null,
        notify_done: row.notify_done !== false,
        notify_needs: row.notify_needs !== false,
        safety: SAFETY.includes(row.safety) ? row.safety : 'ask',
        steps: row.steps == null ? null : Number(row.steps),
        minutes: row.minutes == null ? null : Number(row.minutes),
        no_cloud: row.no_cloud === true,
        only_free: row.only_free === true,
        // A row with no agent is today's choice. A row that names another agent with no model uses that agent's own
        // default (NULL), which is not Opus: only the Claude Code default is Opus.
        conductor_agent: row.conductor_agent || DEFAULTS.conductor_agent,
        conductor_model: row.conductor_model != null ? row.conductor_model : (row.conductor_agent && row.conductor_agent !== 'claude-code' ? null : DEFAULTS.conductor_model),
        conductor_fallbacks: failover.storedFallbacks(row.conductor_fallbacks),
        conductor_switch_pct: row.conductor_switch_pct == null ? failover.DEFAULT_SWITCH_PCT : Number(row.conductor_switch_pct),
        code_mode: row.code_mode === true,
        harness_prefs: harnessPrefs.present(row.harness_prefs),
    };
}

function createUserSettings({ store, harnesses = null }) {
    const knownAgent = (id) => !harnesses || (harnesses.list ? harnesses.list().some((a) => a.id === id) : true);
    const db = store.db;

    async function get(subject) {
        if (!USER.test(String(subject || ''))) return { ...DEFAULTS };
        return present(await db.maybe('SELECT * FROM codes_user_settings WHERE subject = $1', [subject]));
    }

    /**
     * Save the choices a form sent. A value that is not one Codes knows is refused with a 422 rather than stored, and a
     * field the form did not send keeps what it had: a partly filled form never wipes the rest.
     *
     * opts.harnessFields is a field-level harness_prefs patch (harnessPrefs.patchFields): only what a form changed.
     *
     * The read and the write are one transaction on the person's locked row, so two saves at once (two tabs, a form
     * and the API) apply one after the other: each merges into what the other stored, and neither loses the other's
     * choice. A person with no row yet gets one inserted first, so there is always a row to lock.
     */
    async function save(subject, patch = {}, opts = {}) {
        if (!USER.test(String(subject || ''))) {
            throw Object.assign(new Error('subject must be a usr_ subject'), { status: 400, code: 'subject.required' });
        }
        const inTx = (fn) => (store.tx ? store.tx(fn) : db.tx(() => fn()));
        return await inTx(async () => {
            await db.exec('INSERT INTO codes_user_settings (subject) VALUES ($1) ON CONFLICT (subject) DO NOTHING', [subject]);
            const row = await db.maybe('SELECT * FROM codes_user_settings WHERE subject = $1 FOR UPDATE', [subject]);
            return await write(subject, present(row), patch || {}, opts || {});
        });
    }

    async function write(subject, now, patch, { harnessFields } = {}) {
        const next = { ...now };
        if (patch.default_agent !== undefined) {
            const v = patch.default_agent === '' || patch.default_agent == null ? null : String(patch.default_agent);
            if (v !== null && !AGENT.test(v)) throw Object.assign(new Error('the default agent is a harness id, or empty for Auto'), { status: 422, code: 'settings.agent_unknown' });
            next.default_agent = v;
        }
        if (patch.default_machine !== undefined) {
            const v = patch.default_machine === '' || patch.default_machine == null ? null : String(patch.default_machine);
            if (v !== null && !MACHINE.test(v)) throw Object.assign(new Error('the default machine is one of your machines, or empty for Auto'), { status: 422, code: 'settings.machine_unknown' });
            next.default_machine = v;
        }
        // Who leads your tasks: an agent id and its model; empty means today's choice for the agent, or Claude Opus.
        if (patch.conductor_agent !== undefined) {
            const v = patch.conductor_agent === '' || patch.conductor_agent == null ? null : String(patch.conductor_agent);
            if (v !== null && (!AGENT.test(v) || !knownAgent(v))) throw Object.assign(new Error('the agent that leads your tasks is a harness id Codes offers, or empty for Claude Code'), { status: 422, code: 'settings.conductor_agent_unknown' });
            next.conductor_agent = v;
            // Changing only the agent keeps its own default model unless one was sent; never Opus under Codex.
            if (patch.conductor_model === undefined) next.conductor_model = v === 'claude-code' || v === null ? 'opus' : null;
        }
        if (patch.conductor_model !== undefined) {
            const v = patch.conductor_model === '' || patch.conductor_model == null ? null : String(patch.conductor_model).trim();
            if (v !== null && !/^[A-Za-z0-9._:/-]{1,100}$/.test(v)) throw Object.assign(new Error('the model that leads your tasks is a model name, or empty for its default'), { status: 422, code: 'settings.conductor_model_invalid' });
            next.conductor_model = v;
        }
        if (patch.notify_done !== undefined) next.notify_done = patch.notify_done !== false && patch.notify_done !== '0';
        if (patch.notify_needs !== undefined) next.notify_needs = patch.notify_needs !== false && patch.notify_needs !== '0';
        // Placement A1's rules: a checkbox sends '1' when set, nothing when not.
        if (patch.no_cloud !== undefined) next.no_cloud = patch.no_cloud === true || patch.no_cloud === '1';
        if (patch.only_free !== undefined) next.only_free = patch.only_free === true || patch.only_free === '1';
        if (patch.code_mode !== undefined) next.code_mode = patch.code_mode === true || patch.code_mode === '1';
        // Each named agent's entry is replaced; the others stay (PUT /api/v1/me/settings).
        if (patch.harness_prefs !== undefined) next.harness_prefs = harnessPrefs.merge(next.harness_prefs, patch.harness_prefs, knownAgent);
        // Only the fields a tab changed, of only the agents it changed (/settings/agents).
        if (harnessFields !== undefined) next.harness_prefs = harnessPrefs.patchFields(next.harness_prefs, harnessFields, knownAgent);
        if (patch.safety !== undefined) {
            const v = String(patch.safety);
            if (!SAFETY.includes(v)) throw Object.assign(new Error(`the safety level is one of ${SAFETY.join(', ')}`), { status: 422, code: 'settings.safety_unknown' });
            next.safety = v;
        }
        // Settings → Limits: steps and minutes per task, for every harness at once. No value means no limit.
        const steps = limit(patch.steps, 'steps per task');
        if (steps !== undefined) next.steps = steps;
        const minutes = limit(patch.minutes, 'minutes per task');
        if (minutes !== undefined) next.minutes = minutes;
        // Settings → Conductor: the fallbacks in order (each an agent a conductor can run on, with an optional model)
        // and the switch point. A form that did not send them keeps what was saved.
        const fallbacks = failover.cleanFallbacks(patch.conductor_fallbacks);
        if (fallbacks !== undefined) next.conductor_fallbacks = fallbacks;
        const switchPct = failover.cleanSwitchPct(patch.conductor_switch_pct);
        if (switchPct !== undefined) next.conductor_switch_pct = switchPct == null ? failover.DEFAULT_SWITCH_PCT : switchPct;
        await db.exec(
            `INSERT INTO codes_user_settings (subject, default_agent, default_machine, notify_done, notify_needs, safety,
                 steps, minutes, no_cloud, only_free, conductor_agent, conductor_model, conductor_fallbacks, conductor_switch_pct, code_mode, harness_prefs, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14, $15, $16::jsonb, now())
             ON CONFLICT (subject) DO UPDATE SET default_agent = EXCLUDED.default_agent, default_machine = EXCLUDED.default_machine,
                 notify_done = EXCLUDED.notify_done, notify_needs = EXCLUDED.notify_needs, safety = EXCLUDED.safety,
                 steps = EXCLUDED.steps, minutes = EXCLUDED.minutes, no_cloud = EXCLUDED.no_cloud,
                 only_free = EXCLUDED.only_free, conductor_agent = EXCLUDED.conductor_agent,
                 conductor_model = EXCLUDED.conductor_model, conductor_fallbacks = EXCLUDED.conductor_fallbacks,
                 conductor_switch_pct = EXCLUDED.conductor_switch_pct, code_mode = EXCLUDED.code_mode,
                 harness_prefs = EXCLUDED.harness_prefs, updated_at = now()`,
            [subject, next.default_agent, next.default_machine, next.notify_done, next.notify_needs, next.safety, next.steps, next.minutes, next.no_cloud, next.only_free,
                next.conductor_agent || null, next.conductor_model || null, JSON.stringify(next.conductor_fallbacks || []), next.conductor_switch_pct, next.code_mode === true,
                JSON.stringify(next.harness_prefs || {})],
        );
        return next;
    }

    return { get, save, DEFAULTS, SAFETY, LIMIT_MAX };
}

module.exports = { createUserSettings, present, DEFAULTS, SAFETY, LIMIT_MAX };
