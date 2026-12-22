'use strict';
/**
 * The task bridge (plan new 268; OpenVibe_Agent_Systems_Plan_2026-12-13.md "An MCP task bridge the dot pulls from"):
 * durable tasks a person queues for their own worker harness (Hermes, OpenClaw, a dot), owner-scoped end to end.
 *
 *   add(subject, { kind, role, instruction, allowed_paths, idempotency_key })   queue one (a retry answers the first)
 *   list(subject)        the owner's view: every task's state, lease, progress and result; blocked and unverified counted
 *   notices(subject)     only ids and kinds of queued tasks: never a body
 *   claim(subject, { max, request_id })   at most MAX_LEASES live leases; each claim bumps the task's revision
 *   body(subject, id, claim)              role, instruction, allowed paths: only to a live claim
 *   progress(subject, id, { claim, revision, note, request_id })     renews the lease
 *   submit(subject, id, { claim, revision, status, summary, evidence: { model, effort, run_ref }, request_id })
 *
 * A result needs the exact revision claimed and reports completed, unverified or blocked with run evidence. A lease
 * that ran out puts the task back in the queue; its old claim and revision no longer count. Every worker request
 * carries a request_id: a retry answers what the first answered (a claim retry re-issues the same tasks' claims).
 * Only the sha256 of a claim is stored. The body never contains the claim: a worker hands its subagents the body only.
 */
const crypto = require('crypto');

const MAX_LEASES = 6;
const LEASE_MS = 10 * 60_000;
const STATUSES = new Set(['completed', 'unverified', 'blocked']);
const KIND = /^[a-z][a-z0-9-]{0,31}$/;
const REQUEST = /^[A-Za-z0-9._:-]{1,100}$/;
const MAX_OPEN = 200;

const hash = (claim) => crypto.createHash('sha256').update(String(claim || '')).digest('hex');
const bad = (code, message, status = 422) => Object.assign(new Error(message), { status, code });
const short = (v, max) => (typeof v === 'string' && v.trim() && v.trim().length <= max ? v.trim() : null);

function createTaskBridge({ store, now = () => Date.now() }) {
    const db = store.db;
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
        const kind = KIND.test(String(b.kind || '')) ? b.kind : null;
        const role = short(b.role, 80);
        const instruction = short(b.instruction, 8000);
        const paths = Array.isArray(b.allowed_paths) ? b.allowed_paths : [];
        if (!kind || !role || !instruction) throw bad('bridge.invalid', 'kind (a-z, 0-9, -), role (80) and instruction (8000) are needed');
        if (paths.length > 50 || paths.some((p) => !short(p, 300) || /(^|\/)\.\.(\/|$)/.test(p))) throw bad('bridge.invalid', 'allowed_paths: up to 50 relative paths, no ..');
        const key = b.idempotency_key == null ? null : (REQUEST.test(String(b.idempotency_key)) ? String(b.idempotency_key) : undefined);
        if (key === undefined) throw bad('bridge.invalid', 'idempotency_key: 1-100 of A-Z a-z 0-9 . _ : -');
        if (key) {
            const first = await db.maybe('SELECT * FROM codes_bridge_tasks WHERE subject = $1 AND idempotency_key = $2', [subject, key]);
            if (first) return { task: present(first), created: false };
        }
        const open = Number(await db.value("SELECT count(*) FROM codes_bridge_tasks WHERE subject = $1 AND state IN ('queued', 'claimed')", [subject]));
        if (open >= MAX_OPEN) throw bad('bridge.full', `at most ${MAX_OPEN} open tasks`, 409);
        const id = store.newId('brt');
        await db.exec(`INSERT INTO codes_bridge_tasks (id, subject, kind, role, instruction, allowed_paths, idempotency_key, created_at, updated_at)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8) ON CONFLICT DO NOTHING`, [id, subject, kind, role, instruction, JSON.stringify(paths.map((p) => p.trim())), key, now()]);
        const row = await db.maybe('SELECT * FROM codes_bridge_tasks WHERE id = $1', [id])
            || await db.one('SELECT * FROM codes_bridge_tasks WHERE subject = $1 AND idempotency_key = $2', [subject, key]);
        return { task: present(row), created: row.id === id };
    }

    async function list(subject) {
        await expire(subject);
        const rows = await db.many('SELECT * FROM codes_bridge_tasks WHERE subject = $1 ORDER BY created_at DESC LIMIT 200', [subject]);
        const counts = { queued: 0, claimed: 0, completed: 0, unverified: 0, blocked: 0 };
        for (const r of rows) counts[r.state] += 1;
        return { tasks: rows.map(present), counts, max_leases: MAX_LEASES };
    }

    async function notices(subject) {
        await expire(subject);
        const rows = await db.many("SELECT id, kind FROM codes_bridge_tasks WHERE subject = $1 AND state = 'queued' ORDER BY created_at LIMIT 100", [subject]);
        return { notices: rows.map((r) => ({ id: r.id, kind: r.kind })) };
    }

    /**
     * A request_id answers once: the same id again replays (replay(stored)), the same id for another action is refused.
     * What is stored is keep(answer): never a claim.
     */
    async function once(subject, requestId, op, fn, { replay = (stored) => stored, keep = (answer) => answer } = {}) {
        if (!REQUEST.test(String(requestId || ''))) throw bad('bridge.request_id', 'request_id: 1-100 of A-Z a-z 0-9 . _ : -');
        return await store.tx(async () => {
            await db.value('SELECT pg_advisory_xact_lock(hashtext($1))', [`bridge:${subject}`]);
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
    /** A fresh claim for a claimed task at its revision; only its hash is kept. */
    async function lease(l) {
        const claimToken = `brc_${crypto.randomBytes(24).toString('base64url')}`;
        const until = now() + LEASE_MS;
        await db.exec('UPDATE codes_bridge_tasks SET claim_hash = $3, lease_expires_at = $4, updated_at = $5 WHERE id = $1 AND revision = $2', [l.id, l.revision, hash(claimToken), until, now()]);
        return { id: l.id, kind: l.kind, revision: l.revision, claim: claimToken, lease_expires_at: iso(until) };
    }
    const active = async (subject) => Number(await db.value("SELECT count(*) FROM codes_bridge_tasks WHERE subject = $1 AND state = 'claimed'", [subject]));

    async function claim(subject, { max, request_id: requestId } = {}) {
        const want = Math.max(1, Math.min(MAX_LEASES, Number.isInteger(max) ? max : MAX_LEASES));
        const strip = (answer) => ({ leases: answer.leases.map(({ id, kind, revision }) => ({ id, kind, revision })) });
        return await once(subject, requestId, 'claim', async () => {
            await expire(subject);
            const room = Math.max(0, Math.min(want, MAX_LEASES - await active(subject)));
            const rows = await db.many(`UPDATE codes_bridge_tasks SET state = 'claimed', revision = revision + 1, progress = NULL, lease_expires_at = $3, updated_at = $4
                WHERE id IN (SELECT id FROM codes_bridge_tasks WHERE subject = $1 AND state = 'queued' ORDER BY created_at, id LIMIT $2)
                RETURNING id, kind, revision`, [subject, room, now() + LEASE_MS, now()]);
            const leases = [];
            for (const r of rows) leases.push(await lease(r));
            return { leases, active: await active(subject), max_leases: MAX_LEASES, replayed: false };
        }, {
            keep: strip,
            // A retry re-issues the claims of the same tasks it took, while they are still claimed at that revision.
            replay: async (first) => {
                await expire(subject);
                const leases = [];
                for (const l of first.leases) {
                    const still = await db.maybe("SELECT id FROM codes_bridge_tasks WHERE id = $1 AND subject = $2 AND state = 'claimed' AND revision = $3", [l.id, subject, l.revision]);
                    if (still) leases.push(await lease(l));
                }
                return { leases, active: await active(subject), max_leases: MAX_LEASES, replayed: true };
            },
        });
    }

    /** The task, if the claim is its live one. */
    async function held(subject, id, claimToken, revision) {
        await expire(subject);
        const row = await db.maybe('SELECT * FROM codes_bridge_tasks WHERE id = $1 AND subject = $2', [id, subject]);
        if (!row) throw bad('bridge.not_found', 'no such task of yours', 404);
        if (row.state !== 'claimed' || !row.claim_hash || row.claim_hash !== hash(claimToken)) throw bad('bridge.claim_lost', 'that claim is not live on this task: claim it again', 409);
        if (revision !== null && Number(revision) !== row.revision) throw bad('bridge.revision', `revision ${row.revision} is claimed, not ${revision}`, 409);
        return row;
    }

    async function body(subject, id, claimToken) {
        const row = await held(subject, id, claimToken, null);
        return { id: row.id, kind: row.kind, revision: row.revision, role: row.role, instruction: row.instruction, allowed_paths: row.allowed_paths || [] };
    }

    async function progress(subject, id, b = {}) {
        return await once(subject, b.request_id, `progress:${id}`, async () => {
            await held(subject, id, b.claim, b.revision);
            const note = b.note == null ? null : short(b.note, 400);
            const until = now() + LEASE_MS;
            await db.exec('UPDATE codes_bridge_tasks SET lease_expires_at = $2, progress = COALESCE($3, progress), updated_at = $4 WHERE id = $1', [id, until, note, now()]);
            return { id, revision: Number(b.revision), lease_expires_at: iso(until) };
        });
    }

    async function submit(subject, id, b = {}) {
        return await once(subject, b.request_id, `result:${id}`, async () => {
            const row = await held(subject, id, b.claim, b.revision);
            const e = b.evidence || {};
            const evidence = { model: short(e.model, 120), effort: e.effort == null ? null : short(e.effort, 20), run_ref: short(e.run_ref, 300) };
            if (!STATUSES.has(b.status)) throw bad('bridge.invalid', 'status: completed, unverified or blocked');
            if (!evidence.model || !evidence.run_ref || (e.effort != null && !evidence.effort)) throw bad('bridge.invalid', 'evidence needs model and run_ref (effort optional)');
            const result = { status: b.status, summary: short(b.summary, 2000), evidence, revision: row.revision, at: iso(now()) };
            await db.exec('UPDATE codes_bridge_tasks SET state = $2, result = $3, claim_hash = NULL, lease_expires_at = NULL, updated_at = $4 WHERE id = $1', [id, b.status, JSON.stringify(result), now()]);
            return { id, state: b.status, revision: row.revision };
        });
    }

    return { add, list, notices, claim, body, progress, submit, MAX_LEASES, LEASE_MS };
}

module.exports = { createTaskBridge, MAX_LEASES, LEASE_MS };
