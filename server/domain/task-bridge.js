'use strict';
/**
 * The task bridge (plan new 268; OpenVibe_Agent_Systems_Plan_2026-12-13.md "An MCP task bridge the dot pulls from"):
 * durable tasks a person queues for their own worker harness (Hermes, OpenClaw, a dot), owner-scoped end to end.
 *
 *   add(subject, { kind, role, instruction, allowed_paths, idempotency_key })   queue one (a retry answers the first);
 *                        at most MAX_OPEN open tasks, counted and inserted under the owner's lock
 *   list(subject, { before })   the owner's view: every open task (pending), a page of finished ones (history, newest
 *                        first, next: the cursor for the page after) and the counts of every state over all their tasks
 *   board(subject)       the owner's page: blocked and unverified on their own, then open and completed, with the role
 *   notices(subject)     only ids and kinds of queued tasks: never a body
 *   claim(subject, { max, request_id })   at most MAX_LEASES live leases; each claim bumps the task's revision
 *   body(subject, id, claim)              role, instruction, allowed paths: only to a live claim
 *   progress(subject, id, { claim, revision, note, request_id })     renews the lease
 *   submit(subject, id, { claim, revision, status, summary, evidence: { model, effort, run_ref }, request_id })
 *
 * A result needs the exact revision claimed (an integer) and reports completed, unverified or blocked with run evidence.
 * A lease that ran out puts the task back in the queue; its old claim and revision no longer count. Every worker
 * request carries a request_id: a retry answers what the first answered. A claim is an HMAC under the bridge's secret
 * of (owner, task, revision, request_id), so a retried or late claim response, before or after a restart, carries the
 * same claims, revisions and lease times as the first, and a retry never extends a lease. Only the sha256 of a claim is
 * stored. The body never contains the claim: a worker hands its subagents the body only.
 */
const crypto = require('crypto');

const MAX_LEASES = 6;
const LEASE_MS = 10 * 60_000;
const STATUSES = new Set(['completed', 'unverified', 'blocked']);
const KIND = /^[a-z][a-z0-9-]{0,31}$/;
const REQUEST = /^[A-Za-z0-9._:-]{1,100}$/;
const MAX_OPEN = 200;
const PAGE = 50;
const OPEN = ['queued', 'claimed'];
const DONE = ['completed', 'unverified', 'blocked'];
const CURSOR = /^(\d{1,16})\.(brt_[0-9A-HJKMNP-TV-Z]{26})$/;

const hash = (claim) => crypto.createHash('sha256').update(String(claim || '')).digest('hex');
const bad = (code, message, status = 422) => Object.assign(new Error(message), { status, code });
const short = (v, max) => (typeof v === 'string' && v.trim() && v.trim().length <= max ? v.trim() : null);
/**
 * PostgreSQL stores no NUL in text and no lone surrogate in jsonb, though JSON carries both. The owner's own text with
 * one is refused (they can fix it); a worker's report has them taken out, so its result is kept and never fails forever.
 */
const storable = (v) => typeof v !== 'string' || (!v.includes('\u0000') && v.isWellFormed());
const sanitize = (v) => (typeof v === 'string' ? v.replace(/\u0000/g, '').toWellFormed() : v);
/** A worker's optional text, already sanitized: absent or blank is null; anything else is text of at most max characters or refused, never dropped. */
const optional = (v, max, field) => {
    if (v == null) return null;
    const s = typeof v === 'string' ? v.trim() : null;
    if (s === null || s.length > max) throw bad('bridge.invalid', `${field}: text of up to ${max} characters`);
    return s || null;
};
/**
 * One allowed path, trimmed, or null: relative to the workspace (not /, \\, ~ or a drive like C:), no control
 * character, no lone surrogate (jsonb refuses one, so it would be a 500 on every retry; a path is refused, never
 * rewritten), and no segment (split on / or \\) that is only dots and spaces with two or more dots (.., '.. ', ...).
 */
const relativePath = (p) => {
    if (typeof p !== 'string') return null;
    const s = p.trim();
    if (!s || s.length > 300 || /[\u0000-\u001f\u007f]/.test(s) || !s.isWellFormed()) return null;
    if (/^[/\\~]/.test(s) || /^[A-Za-z]:/.test(s)) return null;
    if (s.split(/[/\\]/).some((seg) => /^[. ]*\.[. ]*\.[. ]*$/.test(seg))) return null;
    return s;
};
/** A revision is the integer a claim was issued at: never a string, a float, null or a boolean. */
const revisionOf = (v) => (Number.isInteger(v) && v >= 1 ? v : null);

function createTaskBridge({ store, now = () => Date.now(), secret = '' }) {
    const db = store.db;
    const configured = () => {
        if (typeof secret !== 'string' || secret.length < 32) throw bad('bridge.unconfigured', 'the task bridge has no secret', 503);
    };
    /** The claim of one issue: the same owner, task, revision and request always give the same claim. */
    const claimFor = (subject, id, revision, requestId) => {
        configured();
        return `brc_${crypto.createHmac('sha256', secret).update(['codes.bridge.claim', subject, id, revision, requestId].join('\n')).digest('base64url')}`;
    };
    /** The owner's lock: admission, claims, progress and results of one person happen one at a time. */
    const lock = (subject) => db.value('SELECT pg_advisory_xact_lock(hashtext($1))', [`bridge:${subject}`]);
    const iso = (ms) => (ms == null ? null : new Date(Number(ms)).toISOString());
    const present = (r) => ({
        id: r.id, kind: r.kind, state: r.state, revision: r.revision,
        lease_expires_at: r.state === 'claimed' ? iso(r.lease_expires_at) : null,
        progress: r.progress || null, result: r.result || null,
        created_at: iso(r.created_at), updated_at: iso(r.updated_at),
    });
    /** Leases that ran out go back to the queue (their claims die with them). */
    const expire = (subject) => db.exec(`UPDATE codes_bridge_tasks SET state = 'queued', claim_hash = NULL, lease_expires_at = NULL, updated_at = $2
        WHERE subject = $1 AND state = 'claimed' AND lease_expires_at <= $2`, [subject, now()]);

    async function add(subject, b = {}) {
        const kind = typeof b.kind === 'string' && KIND.test(b.kind) ? b.kind : null;
        const role = short(b.role, 80);
        const instruction = short(b.instruction, 8000);
        const paths = Array.isArray(b.allowed_paths) ? b.allowed_paths : [];
        if (!kind || !role || !instruction) throw bad('bridge.invalid', 'kind (a-z, 0-9, -), role (80) and instruction (8000) are needed');
        const allowed = paths.map(relativePath);
        if (paths.length > 50 || allowed.some((p) => p === null)) throw bad('bridge.invalid', 'allowed_paths: up to 50 relative paths, no ..');
        if (![b.role, b.instruction].every(storable)) throw bad('bridge.invalid', 'role and instruction: no NUL character or unpaired surrogate');
        const key = b.idempotency_key == null ? null : (REQUEST.test(String(b.idempotency_key)) ? String(b.idempotency_key) : undefined);
        if (key === undefined) throw bad('bridge.invalid', 'idempotency_key: 1-100 of A-Z a-z 0-9 . _ : -');
        // Counted and inserted under the owner's lock: two admissions at MAX_OPEN - 1 never both get in.
        return await store.tx(async () => {
            await lock(subject);
            if (key) {
                const first = await db.maybe('SELECT * FROM codes_bridge_tasks WHERE subject = $1 AND idempotency_key = $2', [subject, key]);
                if (first) return { task: present(first), created: false };
            }
            const open = Number(await db.value('SELECT count(*) FROM codes_bridge_tasks WHERE subject = $1 AND state = ANY($2::text[])', [subject, OPEN]));
            if (open >= MAX_OPEN) throw bad('bridge.full', `at most ${MAX_OPEN} open tasks`, 409);
            const id = store.newId('brt');
            const row = await db.one(`INSERT INTO codes_bridge_tasks (id, subject, kind, role, instruction, allowed_paths, idempotency_key, created_at, updated_at)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8) RETURNING *`, [id, subject, kind, role, instruction, JSON.stringify(allowed), key, now()]);
            return { task: present(row), created: true };
        });
    }

    const countsOf = async (subject) => {
        const counts = { queued: 0, claimed: 0, completed: 0, unverified: 0, blocked: 0 };
        for (const r of await db.many('SELECT state, count(*) AS n FROM codes_bridge_tasks WHERE subject = $1 GROUP BY state', [subject])) counts[r.state] = Number(r.n);
        return counts;
    };

    /**
     * The owner's page (/bridge): blocked and unverified tasks each in a list of their own (newest first, PAGE each), so
     * a finished page of history never hides one; then every open task and the newest completed ones; and the counts.
     * Each row adds the role (the owner's own label) but never the instruction or the paths: the body stays behind a claim.
     */
    async function board(subject) {
        await expire(subject);
        const counts = await countsOf(subject);
        const rows = async (states, order, limit) => (await db.many(`SELECT * FROM codes_bridge_tasks WHERE subject = $1 AND state = ANY($2::text[]) ORDER BY ${order} LIMIT $3`, [subject, states, limit]))
            .map((r) => ({ ...present(r), role: r.role }));
        const newest = 'updated_at DESC, id DESC';
        return {
            counts, max_leases: MAX_LEASES, shown: PAGE,
            blocked: await rows(['blocked'], newest, PAGE),
            unverified: await rows(['unverified'], newest, PAGE),
            pending: await rows(OPEN, 'created_at, id', MAX_OPEN),
            completed: await rows(['completed'], newest, PAGE),
        };
    }

    /**
     * Every open task (bounded by MAX_OPEN), so a queued or claimed one is never hidden behind history; finished ones a
     * page at a time, newest first; and the counts of every state over all the owner's tasks.
     */
    async function list(subject, { before } = {}) {
        let after = null;
        if (before != null) {
            const m = CURSOR.exec(String(before));
            if (!m) throw bad('bridge.invalid', 'before: the next cursor of an earlier page');
            after = [m[1], m[2]];
        }
        await expire(subject);
        const counts = await countsOf(subject);
        const pending = await db.many('SELECT * FROM codes_bridge_tasks WHERE subject = $1 AND state = ANY($2::text[]) ORDER BY created_at, id LIMIT $3', [subject, OPEN, MAX_OPEN]);
        const history = after
            ? await db.many('SELECT * FROM codes_bridge_tasks WHERE subject = $1 AND state = ANY($2::text[]) AND (created_at, id) < ($3::bigint, $4::text) ORDER BY created_at DESC, id DESC LIMIT $5', [subject, DONE, after[0], after[1], PAGE + 1])
            : await db.many('SELECT * FROM codes_bridge_tasks WHERE subject = $1 AND state = ANY($2::text[]) ORDER BY created_at DESC, id DESC LIMIT $3', [subject, DONE, PAGE + 1]);
        const page = history.slice(0, PAGE);
        const last = page[page.length - 1];
        const next = history.length > PAGE ? `${last.created_at}.${last.id}` : null;
        return { pending: pending.map(present), history: page.map(present), next, counts, max_leases: MAX_LEASES };
    }

    async function notices(subject) {
        await expire(subject);
        const rows = await db.many("SELECT id, kind FROM codes_bridge_tasks WHERE subject = $1 AND state = 'queued' ORDER BY created_at, id LIMIT $2", [subject, MAX_OPEN]);
        return { notices: rows.map((r) => ({ id: r.id, kind: r.kind })) };
    }

    /**
     * A request_id answers once: the same id again replays (replay(stored)), the same id for another action is refused.
     * What is stored is keep(answer): never a claim.
     */
    async function once(subject, requestId, op, fn, { replay = (stored) => stored, keep = (answer) => answer } = {}) {
        if (!REQUEST.test(String(requestId || ''))) throw bad('bridge.request_id', 'request_id: 1-100 of A-Z a-z 0-9 . _ : -');
        return await store.tx(async () => {
            await lock(subject);
            const seen = await db.maybe('SELECT op, response FROM codes_bridge_requests WHERE subject = $1 AND request_id = $2', [subject, requestId]);
            if (seen) {
                if (seen.op !== op) throw bad('bridge.request_reused', 'that request_id was used for another action', 409);
                return await replay(seen.response);
            }
            const answer = await fn();
            await db.exec('INSERT INTO codes_bridge_requests (subject, request_id, op, response, created_at) VALUES ($1,$2,$3,$4,$5)', [subject, requestId, op, JSON.stringify(keep(answer)), now()]);
            return answer;
        });
    }
    const active = async (subject) => Number(await db.value("SELECT count(*) FROM codes_bridge_tasks WHERE subject = $1 AND state = 'claimed'", [subject]));

    async function claim(subject, { max, request_id: requestId } = {}) {
        const want = Math.max(1, Math.min(MAX_LEASES, Number.isInteger(max) ? max : MAX_LEASES));
        // What is kept is the receipt without its claims: each claim is derived again from the secret on a retry.
        const strip = (answer) => ({ leases: answer.leases.map(({ id, kind, revision, lease_expires_at }) => ({ id, kind, revision, lease_expires_at })), active: answer.active });
        return await once(subject, requestId, 'claim', async () => {
            configured();
            await expire(subject);
            const room = Math.max(0, Math.min(want, MAX_LEASES - await active(subject)));
            const until = now() + LEASE_MS;
            const rows = await db.many(`UPDATE codes_bridge_tasks SET state = 'claimed', revision = revision + 1, progress = NULL, lease_expires_at = $3, updated_at = $4
                WHERE id IN (SELECT id FROM codes_bridge_tasks WHERE subject = $1 AND state = 'queued' ORDER BY created_at, id LIMIT $2)
                RETURNING id, kind, revision, created_at`, [subject, room, until, now()]);
            // In queue order, so the receipt kept for a retry lists them as the first answer did.
            rows.sort((a, b) => (Number(a.created_at) - Number(b.created_at)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
            const leases = [];
            for (const r of rows) {
                const c = claimFor(subject, r.id, r.revision, requestId);
                await db.exec('UPDATE codes_bridge_tasks SET claim_hash = $3 WHERE id = $1 AND revision = $2', [r.id, r.revision, hash(c)]);
                leases.push({ id: r.id, kind: r.kind, revision: r.revision, claim: c, lease_expires_at: iso(until), live: true });
            }
            return { leases, active: await active(subject), max_leases: MAX_LEASES, replayed: false };
        }, {
            keep: strip,
            // A retry (or a worker back from a restart) gets the same receipt: the same claims, revisions and lease
            // times. Nothing is written: a retry never extends a lease. live says whether each claim still holds.
            replay: async (first) => {
                await expire(subject);
                const leases = [];
                for (const l of first.leases) {
                    const c = claimFor(subject, l.id, l.revision, requestId);
                    const still = await db.maybe("SELECT id FROM codes_bridge_tasks WHERE id = $1 AND subject = $2 AND state = 'claimed' AND revision = $3 AND claim_hash = $4", [l.id, subject, l.revision, hash(c)]);
                    leases.push({ id: l.id, kind: l.kind, revision: l.revision, claim: c, lease_expires_at: l.lease_expires_at, live: Boolean(still) });
                }
                return { leases, active: first.active, max_leases: MAX_LEASES, replayed: true };
            },
        });
    }

    const ANY_REVISION = Symbol('any revision');
    /** The task, if the claim is its live one (and, unless ANY_REVISION, at that integer revision). */
    async function held(subject, id, claimToken, revision) {
        const want = revision === ANY_REVISION ? null : revisionOf(revision);
        if (revision !== ANY_REVISION && want === null) throw bad('bridge.invalid', 'revision: the integer revision the claim was issued at');
        await expire(subject);
        const row = await db.maybe('SELECT * FROM codes_bridge_tasks WHERE id = $1 AND subject = $2', [id, subject]);
        if (!row) throw bad('bridge.not_found', 'no such task of yours', 404);
        if (typeof claimToken !== 'string' || row.state !== 'claimed' || !row.claim_hash || row.claim_hash !== hash(claimToken)) throw bad('bridge.claim_lost', 'that claim is not live on this task: claim it again', 409);
        if (want !== null && want !== row.revision) throw bad('bridge.revision', `revision ${row.revision} is claimed, not ${want}`, 409);
        return row;
    }
    /** Change a task only while it is still the claimed revision this claim holds (the row is read and written under the owner's lock). */
    async function onHeld(row, sql, params) {
        const done = await db.maybe(`UPDATE codes_bridge_tasks SET ${sql} WHERE id = $1 AND subject = $2 AND state = 'claimed' AND revision = $3 AND claim_hash = $4 RETURNING id`, [row.id, row.subject, row.revision, row.claim_hash, ...params]);
        if (!done) throw bad('bridge.claim_lost', 'that claim is not live on this task: claim it again', 409);
    }

    async function body(subject, id, claimToken) {
        const row = await held(subject, id, claimToken, ANY_REVISION);
        return { id: row.id, kind: row.kind, revision: row.revision, role: row.role, instruction: row.instruction, allowed_paths: row.allowed_paths || [] };
    }

    async function progress(subject, id, b = {}) {
        return await once(subject, b.request_id, `progress:${id}`, async () => {
            const row = await held(subject, id, b.claim, b.revision);
            const note = optional(sanitize(b.note), 400, 'note');
            const until = now() + LEASE_MS;
            await onHeld(row, 'lease_expires_at = $5, progress = COALESCE($6, progress), updated_at = $7', [until, note, now()]);
            return { id, revision: row.revision, lease_expires_at: iso(until) };
        });
    }

    async function submit(subject, id, b = {}) {
        return await once(subject, b.request_id, `result:${id}`, async () => {
            const row = await held(subject, id, b.claim, b.revision);
            const e = b.evidence || {};
            const evidence = { model: short(sanitize(e.model), 120), effort: e.effort == null ? null : short(sanitize(e.effort), 20), run_ref: short(sanitize(e.run_ref), 300) };
            if (!STATUSES.has(b.status)) throw bad('bridge.invalid', 'status: completed, unverified or blocked');
            if (!evidence.model || !evidence.run_ref || (e.effort != null && !evidence.effort)) throw bad('bridge.invalid', 'evidence needs model and run_ref (effort optional)');
            const result = { status: b.status, summary: optional(sanitize(b.summary), 2000, 'summary'), evidence, revision: row.revision, at: iso(now()) };
            await onHeld(row, 'state = $5, result = $6, claim_hash = NULL, lease_expires_at = NULL, updated_at = $7', [b.status, JSON.stringify(result), now()]);
            return { id, state: b.status, revision: row.revision };
        });
    }

    // once and lock are shared with the harness list (bridge-harnesses.js): one ledger and one lock per owner.
    return { add, list, board, notices, claim, body, progress, submit, once, lock, MAX_LEASES, LEASE_MS, MAX_OPEN };
}

module.exports = { createTaskBridge, MAX_LEASES, LEASE_MS, MAX_OPEN, PAGE };
