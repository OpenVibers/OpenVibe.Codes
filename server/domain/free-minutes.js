'use strict';

/**
 * Free coding minutes on OpenVibe's shared nodes (plan new 269, §AD.9.4): what each person may use free per day, what
 * they used today, and the hold a job takes before it may run on a shared node.
 *
 * Only minutes on a shared node count. A person's own machine costs OpenVibe nothing, so it never counts and is never
 * refused here. Every Run job that may run on a shared node (a first try, a retry, the owner's next turn, a conductor's
 * turn, a race's check, an agent sign-in, an agent-home set-up) takes a hold before anything of it is written or sent:
 * a bounded number of minutes, granted under a lock on the person so two starts never both take the last minute, and
 * the job's wall clock is capped to it. The hold is charged to the UTC day it was granted on. When the job ends it is
 * settled with the time the job really ran (from Run's start to its end, never more than the hold; an idle conductor
 * between turns runs nothing) and the rest is released; a job that was never sent, never placed, or ran on a machine
 * that is not shared releases all of it.
 *
 * Off by default: with CODES_FREE_MINUTES_DAILY unset or 0, or no CODES_SHARED_NODES, nothing is held, enforced or
 * refused and the policy says so. No price, plan or entitlement is read or changed here.
 *
 *   createFreeMinutes({ store, config })
 *     policy(subject)              → { enforced, daily_minutes, used_minutes, held_minutes, left_minutes, resets_at }
 *     hold({ subject, taskId, key, node, wallMs })
 *                                  → null (off, or `node` is known and not shared) | { id, held_ms, node }
 *                                    | throws { status: 429, code: 'codes.free_minutes_used' }
 *     attach(holdId, jobId)        the Run job the hold is for
 *     release(holdId)              the job was never sent: nothing was used
 *     started(jobId, at, subject?) Run started the job
 *     attachKey(key, jobId)        a receipt recovered later (a PR wake whose reply was lost) names its job
 *     settle({ jobId, subject?, state, startedAt, finishedAt, machine, timed })
 *                                  the job ended: what it ran (never more than its hold) is used, the rest released
 *     isShared(node) · wallOf(args) · enforced
 */

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
/** A hold is never smaller than a minute: less than that is "used up today". */
const MIN_HOLD_MS = MINUTE_MS;
/** Run's own bounds on a job's wall clock (server/domain/run-client.js). */
const MAX_WALL_MS = 90 * MINUTE_MS;
const DEFAULT_WALL_MS = 30 * MINUTE_MS;

const dayStartOf = (ms) => ms - (((ms % DAY_MS) + DAY_MS) % DAY_MS);
const dayOf = (ms) => new Date(dayStartOf(ms)).toISOString().slice(0, 10);
const msOf = (v) => {
    if (v == null || v === '') return null;
    const n = v instanceof Date ? v.getTime() : (typeof v === 'number' ? v : Date.parse(String(v)));
    return Number.isFinite(n) ? n : null;
};

function createFreeMinutes({ store, config }) {
    const db = store.db;
    const cfg = (config && config.freeMinutes) || {};
    const daily = Math.max(0, Math.floor(Number(cfg.daily) || 0));
    const nodes = [...new Set((cfg.nodes || []).map((n) => String(n).trim()).filter(Boolean))];
    const enforced = daily > 0 && nodes.length > 0;
    const dailyMs = daily * MINUTE_MS;

    const isShared = (node) => !!node && nodes.includes(String(node));

    /** The wall clock Run would give a job with these args, before any hold caps it (run-client.js submit). */
    function wallOf(args, limits = null) {
        const asked = Number(limits && limits.wall_ms) || Number(args && args.limits && args.limits.ms) || DEFAULT_WALL_MS;
        return Math.max(1000, Math.min(MAX_WALL_MS, asked));
    }

    /** What the person's holds of that UTC day charge: an open hold all it holds, a settled one what it used. */
    async function chargedOn(subject, day) {
        const row = await db.one(
            `SELECT COALESCE(SUM(CASE WHEN state = 'held' THEN held_ms ELSE 0 END), 0)::bigint AS held,
                    COALESCE(SUM(CASE WHEN state = 'settled' THEN used_ms ELSE 0 END), 0)::bigint AS used
               FROM codes_free_minute_holds WHERE subject = $1 AND day = $2::date`,
            [subject, day],
        );
        return { held: Number(row.held) || 0, used: Number(row.used) || 0 };
    }

    async function policy(subject) {
        const now = store.now();
        const resets = new Date(dayStartOf(now) + DAY_MS).toISOString();
        if (!enforced || !subject) return { enforced: false, daily_minutes: enforced ? daily : null, used_minutes: 0, held_minutes: 0, left_minutes: null, resets_at: resets };
        const c = await chargedOn(subject, dayOf(now));
        const leftMs = Math.max(0, dailyMs - c.used - c.held);
        return {
            enforced: true, daily_minutes: daily,
            used_minutes: Math.ceil(c.used / MINUTE_MS), held_minutes: Math.ceil(c.held / MINUTE_MS),
            left_minutes: leftMs >= MIN_HOLD_MS ? Math.floor(leftMs / MINUTE_MS) : 0, resets_at: resets,
        };
    }

    function usedUp(resets) {
        return Object.assign(new Error(`Your ${daily} free minutes on shared nodes are used for today. They come back at ${resets.slice(11, 16)} UTC, or run it on your own machine.`), {
            status: 429, code: 'codes.free_minutes_used', resets_at: resets,
        });
    }

    /**
     * Before a job is written or sent: a job that may run on a shared node (`node` shared, or null when Run will place
     * it) holds min(what is left today, its wall clock). The same key (a retried submit) keeps its one open hold.
     */
    async function hold({ subject, taskId = null, key, node = null, wallMs = DEFAULT_WALL_MS }) {
        if (!enforced) return null;
        if (node && !isShared(node)) return null;
        if (!subject || !key) throw new Error('a free-minutes hold needs a person and a job key');
        const wall = Math.max(1000, Math.min(MAX_WALL_MS, Number(wallMs) || DEFAULT_WALL_MS));
        return await store.tx(async () => {
            await db.exec('INSERT INTO codes_free_minute_people (subject) VALUES ($1) ON CONFLICT (subject) DO NOTHING', [subject]);
            await db.one('SELECT subject FROM codes_free_minute_people WHERE subject = $1 FOR UPDATE', [subject]);
            const open = await db.maybe("SELECT * FROM codes_free_minute_holds WHERE job_key = $1 AND state = 'held'", [String(key)]);
            if (open) return { id: open.id, held_ms: Number(open.held_ms), node: open.node || null };
            const now = store.now();
            const day = dayOf(now);
            const c = await chargedOn(subject, day);
            const left = dailyMs - c.used - c.held;
            if (left < MIN_HOLD_MS) throw usedUp(new Date(dayStartOf(now) + DAY_MS).toISOString());
            const held = Math.min(left, wall);
            const id = store.newId('fmh');
            await db.exec(
                `INSERT INTO codes_free_minute_holds (id, subject, day, task_id, job_key, node, held_ms, state, created_at)
                 VALUES ($1, $2, $3::date, $4, $5, $6, $7, 'held', $8::timestamptz)`,
                [id, subject, day, taskId, String(key), node || null, held, new Date(now).toISOString()],
            );
            return { id, held_ms: held, node: node || null };
        });
    }

    async function attach(holdId, jobId) {
        if (!holdId || !jobId) return;
        await db.exec("UPDATE codes_free_minute_holds SET job_id = $2 WHERE id = $1 AND state = 'held'", [holdId, String(jobId)]);
    }

    /** The job an open hold without one is for, found by its Run idempotency key (the task, attempt or turn id). */
    async function attachKey(key, jobId) {
        if (!enforced || !key || !jobId) return;
        await db.exec("UPDATE codes_free_minute_holds SET job_id = $2 WHERE job_key = $1 AND state = 'held' AND job_id IS NULL", [String(key), String(jobId)]);
    }

    async function release(holdId) {
        if (!holdId) return;
        await db.exec("UPDATE codes_free_minute_holds SET state = 'settled', used_ms = 0, settled_at = $2::timestamptz WHERE id = $1 AND state = 'held'",
            [holdId, store.iso()]);
    }

    async function started(jobId, at, subject = null) {
        const ms = msOf(at);
        if (!enforced || !jobId || ms == null) return;
        await db.exec(`UPDATE codes_free_minute_holds SET started_at = $2::timestamptz
                        WHERE job_id = $1 AND state = 'held' AND started_at IS NULL AND ($3::text IS NULL OR subject = $3::text)`,
            [String(jobId), new Date(ms).toISOString(), subject || null]);
    }

    /**
     * The job ended. Used: Run's start to its end (to now when the end is not said). A job that ran on a machine that is
     * not shared, or expired before it was placed, used nothing. `timed` says Run's own timings came with the end
     * (run.job-read-result@1 timings, whose started_at is null until the process started): a job they say never
     * started — stopped or failed while it waited — used nothing. Without them the start is unknown, and the job is
     * charged its whole hold: the hold is the bound, and an unknown is not free. Never more than the hold: the job's
     * wall clock was capped to it, so a later end (a late event, a clock that differs) is Run's lag, not minutes the
     * person ran. `subject`, when given, must be the hold's person (an event names whose job it is).
     */
    async function settle({ jobId, subject = null, state = null, startedAt = null, finishedAt = null, machine = null, timed = false }) {
        if (!jobId) return null;
        const h = await db.maybe("SELECT * FROM codes_free_minute_holds WHERE job_id = $1 AND state = 'held'", [String(jobId)]);
        if (!h || (subject && h.subject !== subject)) return null;
        const now = store.now();
        const from = msOf(startedAt) ?? msOf(h.started_at);
        let used;
        if (machine && !isShared(machine)) used = 0;
        else if (from == null) used = timed || state === 'expired' ? 0 : Number(h.held_ms);
        else used = Math.max(0, (msOf(finishedAt) ?? now) - from);
        used = Math.min(used, Number(h.held_ms));
        return await db.maybe(
            `UPDATE codes_free_minute_holds SET state = 'settled', used_ms = $2, settled_at = $3::timestamptz,
                started_at = COALESCE(started_at, $4::timestamptz) WHERE id = $1 AND state = 'held' RETURNING *`,
            [h.id, Math.round(used), new Date(now).toISOString(), from == null ? null : new Date(from).toISOString()],
        );
    }

    return { policy, hold, attach, attachKey, release, started, settle, isShared, wallOf, enforced };
}

module.exports = { createFreeMinutes, DAY_MS, MIN_HOLD_MS };
