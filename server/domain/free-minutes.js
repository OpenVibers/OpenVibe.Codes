'use strict';

/**
 * Free coding minutes on OpenVibe's shared nodes (plan new 269, §AD.9.4): what each person may use free per day, what
 * they used today, and whether a task may start there now.
 *
 * Only minutes on a shared node count. A person's own machine costs OpenVibe nothing, so it never counts and is never
 * refused here. A minute counts while an attempt was running (started_at to finished_at, or to now while it still
 * runs); time spent queued, and an attempt that never started, count nothing. The day is the UTC day.
 *
 * Off by default: with CODES_FREE_MINUTES_DAILY unset or 0, or no CODES_SHARED_NODES, nothing is enforced and the
 * policy says so. No price, plan or entitlement is read or changed here.
 *
 *   createFreeMinutes({ store, config })
 *     policy(subject)        → { enforced, daily_minutes, used_minutes, left_minutes, resets_at }
 *     admit(subject, node)   → { ok: true } | throws { status: 429, code: 'codes.free_minutes_used' }
 *     isShared(node)         → whether that node id is one of OpenVibe's shared nodes
 */

const DAY_MS = 86_400_000;

function createFreeMinutes({ store, config }) {
    const db = store.db;
    const cfg = (config && config.freeMinutes) || {};
    const daily = Math.max(0, Math.floor(Number(cfg.daily) || 0));
    const nodes = [...new Set((cfg.nodes || []).map((n) => String(n).trim()).filter(Boolean))];
    const enforced = daily > 0 && nodes.length > 0;

    const isShared = (node) => !!node && nodes.includes(String(node));

    /** The minutes the person's attempts ran on a shared node since the start of today (UTC). */
    async function usedToday(subject, now) {
        const dayStart = now - (now % DAY_MS);
        const rows = await db.many(
            `SELECT a.started_at, a.finished_at
               FROM codes_attempts a JOIN run_tasks t ON t.id = a.task_id
              WHERE t.subject = $1 AND a.machine = ANY($2::text[]) AND a.started_at IS NOT NULL
                AND (a.finished_at IS NULL OR a.finished_at > $3::timestamptz)`,
            [subject, nodes, new Date(dayStart).toISOString()],
        );
        let ms = 0;
        for (const r of rows) {
            const from = Math.max(dayStart, new Date(r.started_at).getTime());
            const to = Math.min(now, r.finished_at ? new Date(r.finished_at).getTime() : now);
            if (to > from) ms += to - from;
        }
        return Math.ceil(ms / 60_000);
    }

    async function policy(subject) {
        const now = store.now();
        const resets = new Date(now - (now % DAY_MS) + DAY_MS).toISOString();
        if (!enforced || !subject) return { enforced: false, daily_minutes: enforced ? daily : null, used_minutes: 0, left_minutes: null, resets_at: resets };
        const used = await usedToday(subject, now);
        return { enforced: true, daily_minutes: daily, used_minutes: used, left_minutes: Math.max(0, daily - used), resets_at: resets };
    }

    /** Before a task is placed on `node`: a shared node needs free minutes left today. */
    async function admit(subject, node) {
        if (!enforced || !isShared(node)) return { ok: true };
        const p = await policy(subject);
        if (p.left_minutes > 0) return { ok: true, left_minutes: p.left_minutes };
        throw Object.assign(new Error(`Your ${daily} free minutes on shared nodes are used for today. They come back at ${p.resets_at.slice(11, 16)} UTC, or run it on your own machine.`), {
            status: 429, code: 'codes.free_minutes_used', resets_at: p.resets_at,
        });
    }

    return { policy, admit, isShared, enforced };
}

module.exports = { createFreeMinutes };
