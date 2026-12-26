'use strict';
/**
 * The harnesses a person connected to their task bridge (plan new 268): one runtime list per owner, by what each one
 * says it supports. A Hermes or OpenClaw instance calls announce_harness on /mcp/tasks when it connects:
 *
 *   announce(subject, { request_id, instance, harness: { kind, name?, version? },
 *                       features?: { resume?: 'same_run' | 'none', cancel?: boolean, subagents?: boolean },
 *                       scheduler?: 'codes' | 'self' }, { transport, protocol_version })
 *       → { instance, kind, …, features, unsupported, scheduler, owns_schedule, schedule: { owner, instance, yours } }
 *   list(subject)               → { harnesses, schedule: { owner, instance }, max }      the owner's view
 *   forget(subject, instance)   the owner takes one off the list (and the schedule back, if it had it)
 *
 * - Nothing is assumed: a feature it does not name is unsupported, and resume is 'unsupported' unless it says
 *   'same_run'. A known feature with a wrong value is refused, not read as "no". Unknown ones are listed as ignored.
 * - The transport and the MCP version are the ones its request actually used, never what it says about itself.
 * - One scheduler per owner: 'codes' (the default) means it works the bridge's queue and runs no schedule of its own;
 *   'self' asks to run the owner's schedule. The first to ask holds it until it announces 'codes' again or the owner
 *   forgets it; it never passes on by time or by another harness asking. A unique index backs that up.
 * - What a harness announces is a record, not a grant: it changes no claim, lease or permission.
 * - Each call carries a request_id (the bridge's ledger): a retry answers the row as it is now, so a late retry never
 *   takes the schedule back after a release and never brings back a harness the owner forgot.
 */
const KINDS = new Set(['hermes', 'openclaw', 'other']);
const INSTANCE = /^[A-Za-z0-9._-]{1,64}$/;
const FEATURE_KEY = /^[A-Za-z0-9_-]{1,40}$/;
const MAX_HARNESSES = 20;

const bad = (code, message, status = 422) => Object.assign(new Error(message), { status, code });
const short = (v, max) => (v == null ? null : (typeof v === 'string' && v.trim() && v.trim().length <= max ? v.trim() : undefined));
const flag = (v, name) => {
    if (v === undefined) return false;
    if (typeof v !== 'boolean') throw bad('bridge.invalid', `features.${name}: true or false`);
    return v;
};

function createBridgeHarnesses({ store, bridge, now = () => Date.now() }) {
    const db = store.db;
    const iso = (ms) => new Date(Number(ms)).toISOString();
    const present = (r) => ({
        instance: r.instance, kind: r.kind, name: r.name, version: r.version,
        transport: r.transport, protocol_version: r.protocol_version,
        features: { resume: r.resume, cancel: r.cancel, subagents: r.subagents },
        unsupported: [r.resume === 'unsupported' && 'resume', !r.cancel && 'cancel', !r.subagents && 'subagents'].filter(Boolean),
        scheduler: r.scheduler, owns_schedule: r.owns_schedule,
        first_seen_at: iso(r.first_seen_at), last_seen_at: iso(r.last_seen_at),
    });
    const holder = async (subject) => {
        const h = await db.maybe('SELECT instance FROM codes_bridge_harnesses WHERE subject = $1 AND owns_schedule', [subject]);
        return h ? h.instance : null;
    };
    const schedule = (owner, instance) => ({ owner: owner ? 'harness' : 'codes', instance: owner, yours: owner !== null && owner === instance });
    /** The row as it is now, with who holds the schedule: what every answer, first or replayed, reports. */
    const current = async (subject, instance, extra) => {
        const row = await db.maybe('SELECT * FROM codes_bridge_harnesses WHERE subject = $1 AND instance = $2', [subject, instance]);
        const owner = await holder(subject);
        if (!row) return { instance, removed: true, schedule: schedule(owner, instance), ...extra };
        return { ...present(row), schedule: schedule(owner, instance), ...extra };
    };

    async function announce(subject, b = {}, via = {}) {
        const instance = INSTANCE.test(String(b.instance || '')) ? String(b.instance) : null;
        if (!instance) throw bad('bridge.invalid', 'instance: your own id for this harness, 1-64 of A-Z a-z 0-9 . _ -');
        const h = b.harness && typeof b.harness === 'object' && !Array.isArray(b.harness) ? b.harness : {};
        if (!KINDS.has(h.kind)) throw bad('bridge.invalid', 'harness.kind: hermes, openclaw or other');
        const name = short(h.name, 80);
        const version = short(h.version, 40);
        if (name === undefined || version === undefined) throw bad('bridge.invalid', 'harness.name (80) and harness.version (40) are short text');
        if (b.features != null && (typeof b.features !== 'object' || Array.isArray(b.features))) throw bad('bridge.invalid', 'features: an object');
        const f = b.features || {};
        if (f.resume !== undefined && f.resume !== 'same_run' && f.resume !== 'none') throw bad('bridge.invalid', 'features.resume: same_run or none');
        const resume = f.resume === 'same_run' ? 'same_run' : 'unsupported';
        const cancel = flag(f.cancel, 'cancel');
        const subagents = flag(f.subagents, 'subagents');
        const ignored = Object.keys(f).filter((k) => !['resume', 'cancel', 'subagents'].includes(k) && FEATURE_KEY.test(k)).slice(0, 20);
        const scheduler = b.scheduler === undefined ? 'codes' : b.scheduler;
        if (scheduler !== 'codes' && scheduler !== 'self') throw bad('bridge.invalid', 'scheduler: codes or self');
        const transport = String(via.transport || 'streamable-http');
        const protocol = typeof via.protocol_version === 'string' ? via.protocol_version : null;

        // Under the owner's lock (the bridge's ledger): two harnesses asking for the schedule at once are taken in turn.
        return await bridge.once(subject, b.request_id, `announce:${instance}`, async () => {
            const known = await db.maybe('SELECT 1 FROM codes_bridge_harnesses WHERE subject = $1 AND instance = $2', [subject, instance]);
            if (!known && Number(await db.value('SELECT count(*) FROM codes_bridge_harnesses WHERE subject = $1', [subject])) >= MAX_HARNESSES) {
                throw bad('bridge.full', `at most ${MAX_HARNESSES} harnesses: forget one first`, 409);
            }
            const owner = await holder(subject);
            const owns = scheduler === 'self' && (owner === null || owner === instance);
            await db.exec(`INSERT INTO codes_bridge_harnesses (subject, instance, kind, name, version, transport, protocol_version, resume, cancel, subagents, scheduler, owns_schedule, first_seen_at, last_seen_at)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13)
                ON CONFLICT (subject, instance) DO UPDATE SET kind = $3, name = $4, version = $5, transport = $6, protocol_version = $7, resume = $8,
                    cancel = $9, subagents = $10, scheduler = $11, owns_schedule = $12, last_seen_at = $13`,
            [subject, instance, h.kind, name, version, transport, protocol, resume, cancel, subagents, scheduler, owns, now()]);
            return await current(subject, instance, { ignored, replayed: false });
        }, {
            keep: (answer) => ({ instance: answer.instance }),
            replay: async () => await current(subject, instance, { ignored: [], replayed: true }),
        });
    }

    async function list(subject) {
        const rows = await db.many('SELECT * FROM codes_bridge_harnesses WHERE subject = $1 ORDER BY first_seen_at, instance', [subject]);
        const owner = rows.find((r) => r.owns_schedule);
        return { harnesses: rows.map(present), schedule: { owner: owner ? 'harness' : 'codes', instance: owner ? owner.instance : null }, max: MAX_HARNESSES };
    }

    async function forget(subject, instance) {
        if (!INSTANCE.test(String(instance || ''))) throw bad('bridge.not_found', 'no such harness of yours', 404);
        return await store.tx(async () => {
            await bridge.lock(subject);
            const gone = await db.maybe('DELETE FROM codes_bridge_harnesses WHERE subject = $1 AND instance = $2 RETURNING owns_schedule', [subject, instance]);
            if (!gone) throw bad('bridge.not_found', 'no such harness of yours', 404);
            return { instance, removed: true, schedule_released: gone.owns_schedule };
        });
    }

    return { announce, list, forget, MAX_HARNESSES };
}

module.exports = { createBridgeHarnesses, MAX_HARNESSES };
