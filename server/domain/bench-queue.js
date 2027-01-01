'use strict';

/**
 * At most three of a person's benchmark tasks run at once (plan 276; bench-b3-codes-runs.task.md:14), whichever
 * matrix, model or harness they belong to. An admitted matrix starts what fits now; the rest of its cells wait in
 * codes_bench_waiting and start, oldest first, as the person's earlier benchmark tasks end.
 *
 *   admit({ subject, project, via, session, cells: [{ args, actorRef }], key, dailyCap })
 *       → { session, replay, started: [rows], counts }   (a known key answers its first matrix, admitting nothing)
 *       with repeatOf: { request, since } as well, so does, without a key, the same request admitted since then (recent)
 *   recent({ subject, via, request, since }) → the session of that request admitted since then, or null
 *   counts(subject, session) → { total, running, ended, waiting } of one matrix
 *   drain(subject) → rows started    (also run on every benchmark task's end, and from a sweep for every waiting person)
 *   waiting(subject) → how many cells are waiting
 *   slots.withdraw(db, subject, session, { inFlight }) → a stopped or cancelled task's matrix lets go of its cells not yet started
 *   owns({ subject, session, via }) → whether the caller has that matrix
 *   slots.capReached(db, subject, bench) → whether a task's matrix has spent its cap (Continue is refused then)
 *   slots.capAtStart(db, subject, key, bench, now) → whether the cell whose task start() is writing is capped (then none is)
 *   cancelSession({ subject, session, via }) → { cancelled, stopped, started } or null (no such session of the caller)
 *
 * The slots are one durable reservation shared by every Codes process and every path that makes a benchmark task live:
 * the person's lock (a transaction-scoped advisory lock, slots.lock) is held while the live benchmark tasks and the
 * cells being handed off are counted (slots.active) and the next one is claimed, and run-tasks' continueTask takes the
 * same lock and count before it carries a benchmark task on. A cell is never deleted to start it: it is claimed, its
 * task is started with the idempotency key bench:<cell id>, and then the cell records the task. A claim left by an
 * interrupted process is taken over after CLAIM_MS, and the key finds the task it may already have started, so a cell
 * starts exactly once. A cell erased (the person's account) while it was handed off stops the task it started.
 *
 * A matrix may carry a spending cap (actor_ref.bench.max_usd, plan 280): once what its tasks report spending reaches it,
 * its cells not yet started are cancelled as capped (capped_at) under the person's lock before anything else starts and
 * again as each cell's task is written (a cell handed off while the spend came in writes no task), and a Continue of one
 * of its tasks is refused. Its live tasks, and a task written before the cap was reached, run on to their own per-task
 * limits.
 *
 * A whole matrix can be cancelled (cancelSession): its cells still waiting are marked cancelled and never start, its
 * live tasks stop, and the slots they held go to the person's other waiting cells. A cancelled cell counts as ended.
 */
const ACTIVE_LIMIT = 3;
const ACTIVE_STATES = ['queued', 'placed', 'running'];
const TERMINAL_STATES = ['succeeded', 'failed', 'cancelled', 'expired'];
/** A hand-off not finished in this long was interrupted (a start takes seconds): another worker takes the cell over. */
const CLAIM_MS = 10 * 60_000;
/** A started cell's row is kept this long, without its prompt: its request key answers a retried request. */
const KEEP_MS = 24 * 60 * 60_000;
const DAY_MS = 86_400_000;
const object = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
const cellKey = (id) => `bench:${id}`;

/** The person's benchmark lock, for the rest of the caller's transaction. */
async function lock(db, subject) {
    await db.exec("SELECT pg_advisory_xact_lock(hashtext('codes.bench'), hashtext($1))", [String(subject)]);
}

/**
 * The person's slots in use: their live benchmark tasks, and the cells being handed off whose task does not exist yet.
 * Read under lock() so the count and what the caller then makes live are one step.
 */
async function active(db, subject) {
    return Number(await db.value(
        `SELECT ((SELECT COUNT(*) FROM run_tasks WHERE subject = $1 AND actor_ref ? 'bench' AND state = ANY($2))
            + (SELECT COUNT(*) FROM codes_bench_waiting w WHERE w.subject = $1 AND w.task_id IS NULL AND w.claim IS NOT NULL
                AND NOT EXISTS (SELECT 1 FROM run_tasks r WHERE r.subject = w.subject AND r.idempotency_key = 'bench:' || w.id)))::int AS n`,
        [subject, ACTIVE_STATES]));
}

/** Cells not yet started: waiting, or claimed by a hand-off that has not made the task yet (never a cancelled one). */
const NOT_STARTED = `w.cancelled_at IS NULL AND w.task_id IS NULL AND NOT EXISTS (SELECT 1 FROM run_tasks r WHERE r.subject = w.subject AND r.idempotency_key = 'bench:' || w.id)`;

/**
 * What a matrix has spent so far (plan 280), per task the larger of the cost_usd its result reports (the figure the
 * publisher sends Bench) and what its attempts recorded: a task carried on keeps only its last attempt's result, and a
 * live attempt's spend is recorded as AI counts it. `subject` and `session` are SQL expressions.
 */
const SPENT = (subject, session) => `(SELECT COALESCE(SUM(GREATEST(
        CASE WHEN jsonb_typeof(s.result->'cost_usd') = 'number' THEN (s.result->>'cost_usd')::numeric ELSE 0 END,
        (SELECT COALESCE(SUM(a.cost_usd), 0) FROM codes_attempts a WHERE a.task_id = s.id), 0)), 0)
    FROM run_tasks s WHERE s.subject = ${subject} AND s.actor_ref ? 'bench' AND s.actor_ref->'bench'->>'session' = ${session})`;

/**
 * Under the person's lock, before anything of theirs starts: the cells not yet started of every matrix whose spend has
 * reached its cap (actor_ref.bench.max_usd, set when the start arrived) are cancelled and marked capped, so none of them
 * ever starts. A cell without a cap (every matrix admitted before plan 280) is never touched. A cap that is not a number
 * fails the cast, and then nothing starts. A hand-off in flight whose task does not exist yet is capped too, and its
 * start writes no task (capAtStart). → the sessions capped now.
 */
async function capSpent(db, subject, now) {
    const rows = await db.many(`UPDATE codes_bench_waiting w SET cancelled_at = $2, capped_at = $2, args = '{}'::jsonb, actor_ref = '{}'::jsonb
        WHERE w.subject = $1 AND w.actor_ref->'bench'->>'max_usd' IS NOT NULL AND ${NOT_STARTED}
          AND ${SPENT('w.subject', 'w.session')} >= (w.actor_ref->'bench'->>'max_usd')::numeric
        RETURNING w.session`, [subject, now]);
    return [...new Set(rows.map((r) => r.session))];
}

/**
 * As a cell's task is written (run-tasks start, in the transaction that inserts it, before anything goes to Run): under
 * the person's lock the matrices that have spent their cap are capped again (capSpent), the cell being handed off
 * included, since its task does not exist yet. Spend a task reported while the hand-off was on its way (in this process
 * that task's drain waits behind the hand-off) so stops the cell before it starts. A capped matrix's task writes what it
 * spent under this same lock (run-tasks recordState, after its own row lock), so the spend read here cannot change
 * before the task is written: spend that lands after the read waits until this cell's task exists. Only a task started for a cell
 * (key bench:<cell id>) of a matrix with a cap is looked at. → whether that cell is capped: then no task is written.
 */
async function capAtStart(db, subject, key, bench, now) {
    if (!bench || bench.max_usd == null || typeof key !== 'string' || !key.startsWith('bench:')) return false;
    await lock(db, subject);
    await capSpent(db, subject, now);
    return !!await db.maybe('SELECT 1 AS capped FROM codes_bench_waiting WHERE id = $1 AND subject = $2 AND capped_at IS NOT NULL', [key.slice('bench:'.length), subject]);
}

/** Whether a benchmark task's matrix has spent its cap: a Continue of it is refused, as a waiting cell of it never starts. */
async function capReached(db, subject, bench) {
    if (!bench || bench.max_usd == null || !bench.session) return false;
    const cap = Number(bench.max_usd);
    if (!Number.isFinite(cap)) return true;
    return Number(await db.value(`SELECT ${SPENT('$1', '$2')}::float8 AS n`, [subject, String(bench.session)])) >= cap;
}

/**
 * The person stopped or cancelled a task of this matrix: its cells that have not started are withdrawn, under the
 * person's lock, so none of them takes the slot the stopped task frees. A withdrawn cell is cancelled as cancelSession
 * cancels one: it keeps its row without its prompt (so it counts as ended and its request key still answers a retried
 * request) and never starts. A hand-off in flight whose task does not exist yet is cancelled too, and its worker stops
 * the task it then makes. `inFlight`: every hand-off still in flight is cancelled, also one whose task exists already
 * (a stop Run confirmed after its cancelled event freed the slot). → how many cells were withdrawn.
 */
async function withdraw(db, subject, session, { inFlight = false, now = Date.now() } = {}) {
    await lock(db, subject);
    const which = inFlight ? 'w.task_id IS NULL AND w.cancelled_at IS NULL' : NOT_STARTED;
    return Number(await db.value(`WITH gone AS (UPDATE codes_bench_waiting w SET cancelled_at = $3, args = '{}'::jsonb, actor_ref = '{}'::jsonb
            WHERE w.subject = $1 AND w.session = $2 AND ${which} RETURNING 1)
        SELECT COUNT(*)::int AS n FROM gone`, [subject, String(session), now]));
}

function createBenchQueue({ store, tasks, log = console, limit = ACTIVE_LIMIT, claimMs = CLAIM_MS }) {
    const db = store.db;
    const chains = new Map();

    /** Run fn after this process's earlier steps for the person (fewer lock waits); a failed step never blocks the next. */
    function serial(subject, fn) {
        const before = chains.get(subject) || Promise.resolve();
        const step = before.catch(() => {}).then(fn);
        const tail = step.catch(() => {});
        chains.set(subject, tail);
        tail.then(() => { if (chains.get(subject) === tail) chains.delete(subject); });
        return step;
    }

    async function waiting(subject) {
        return Number(await db.value(`SELECT COUNT(*)::int AS n FROM codes_bench_waiting w WHERE w.subject = $1 AND ${NOT_STARTED}`, [subject]));
    }

    /**
     * One matrix's cells: how many there are, live, ended and not yet started. running + ended + waiting = total; a
     * cell cancelled before it started counts as ended.
     */
    async function counts(subject, session) {
        const row = await db.one(`SELECT
                (SELECT COUNT(*)::int FROM codes_bench_waiting w WHERE w.subject = $1 AND w.session = $2) AS cells,
                (SELECT COUNT(*)::int FROM codes_bench_waiting w WHERE w.subject = $1 AND w.session = $2 AND ${NOT_STARTED}) AS waiting,
                (SELECT COUNT(*)::int FROM codes_bench_waiting w WHERE w.subject = $1 AND w.session = $2 AND w.cancelled_at IS NOT NULL AND w.task_id IS NULL
                    AND NOT EXISTS (SELECT 1 FROM run_tasks r WHERE r.subject = w.subject AND r.idempotency_key = 'bench:' || w.id)) AS cancelled,
                (SELECT COUNT(*)::int FROM run_tasks WHERE subject = $1 AND actor_ref->'bench'->>'session' = $2 AND state = ANY($3)) AS running,
                (SELECT COUNT(*)::int FROM run_tasks WHERE subject = $1 AND actor_ref->'bench'->>'session' = $2 AND state = ANY($4)) AS ended`,
        [subject, String(session), ACTIVE_STATES, TERMINAL_STATES]);
        const running = Number(row.running);
        const ended = Number(row.ended) + Number(row.cancelled);
        const left = Number(row.waiting);
        return { total: Math.max(Number(row.cells), running + ended + left), running, ended, waiting: left, ...await spend(subject, session) };
    }

    /**
     * A matrix's spending cap, as the start set it, and what it has spent: { max_usd, spent_usd, capped } (capped: cells
     * of it will never start because the cap was reached). Empty for a matrix without a cap.
     */
    async function spend(subject, session) {
        const row = await db.one(`SELECT
                COALESCE((SELECT r.actor_ref->'bench'->>'max_usd' FROM run_tasks r WHERE r.subject = $1 AND r.actor_ref ? 'bench'
                        AND r.actor_ref->'bench'->>'session' = $2 AND r.actor_ref->'bench' ? 'max_usd' LIMIT 1),
                    (SELECT w.actor_ref->'bench'->>'max_usd' FROM codes_bench_waiting w WHERE w.subject = $1 AND w.session = $2
                        AND w.actor_ref->'bench' ? 'max_usd' LIMIT 1)) AS cap,
                ${SPENT('$1', '$2')}::float8 AS spent,
                EXISTS (SELECT 1 FROM codes_bench_waiting w WHERE w.subject = $1 AND w.session = $2 AND w.capped_at IS NOT NULL) AS capped`,
        [subject, String(session)]);
        if (row.cap == null) return {};
        return { max_usd: Number(row.cap), spent_usd: Math.round(Number(row.spent) * 1e6) / 1e6, capped: row.capped === true || row.capped === 't' };
    }

    /** The task a cell started, if it got that far (by its key; only a benchmark task of the person). */
    function taskOf(subject, id) {
        return db.maybe("SELECT * FROM run_tasks WHERE subject = $1 AND idempotency_key = $2 AND actor_ref ? 'bench' ORDER BY created_at, id LIMIT 1", [subject, cellKey(id)]);
    }

    /**
     * Under the person's lock: take over a cell whose hand-off was interrupted (its slot is already counted), or claim
     * the oldest waiting cell when a slot is free. Null when there is nothing to start now.
     */
    function claimNext(subject, token) {
        return store.tx(async () => {
            await lock(db, subject);
            const now = store.now();
            // A matrix that has spent its cap starts nothing more (plan 280), whatever slot is free.
            const capped = await capSpent(db, subject, now);
            if (capped.length) log.info(`[Codes] ${capped.length} benchmark session(s) reached their spending cap: their waiting tasks will not start`);
            // A cancelled cell whose hand-off was interrupted holds its slot no longer: nobody takes it over.
            await db.exec(`UPDATE codes_bench_waiting SET claim = NULL, claimed_at = NULL WHERE subject = $1 AND cancelled_at IS NOT NULL
                AND task_id IS NULL AND claim IS NOT NULL AND claimed_at < $2`, [subject, now - claimMs]);
            const stale = await db.maybe(`SELECT id FROM codes_bench_waiting WHERE subject = $1 AND task_id IS NULL AND cancelled_at IS NULL AND claim IS NOT NULL AND claimed_at < $2
                ORDER BY created_at, n, id LIMIT 1`, [subject, now - claimMs]);
            let id = stale && stale.id;
            if (!id) {
                if (await active(db, subject) >= limit) return null;
                const next = await db.maybe(`SELECT id FROM codes_bench_waiting w WHERE w.subject = $1 AND w.claim IS NULL AND ${NOT_STARTED}
                    ORDER BY w.created_at, w.n, w.id LIMIT 1`, [subject]);
                id = next && next.id;
            }
            if (!id) return null;
            return db.one('UPDATE codes_bench_waiting SET claim = $2, claimed_at = $3 WHERE id = $1 RETURNING *', [id, token, now]);
        });
    }

    /**
     * A task an interrupted hand-off made but never gave to Run (still queued, no job) would hold a slot forever and
     * never run: it ends as could not start, as a cell Run refused does. Only called once its hand-off is over (the
     * claim was stale, far past Run's answer time, or this worker's own start threw).
     */
    async function settle(task) {
        if (!task || task.job_id || task.state !== 'queued') return task;
        return (await tasks.failUnsent(task, 'its start was interrupted before Run had the job')) || task;
    }

    /** Start the claimed cell's task, or find the one an interrupted hand-off already started. */
    async function handOff(subject, cell) {
        const seen = await taskOf(subject, cell.id);
        if (seen) return settle(seen);
        try {
            return await tasks.start({ subject, project: cell.project_id, args: object(cell.args), via: cell.via, key: cellKey(cell.id), actorRef: object(cell.actor_ref) });
        } catch (e) {
            // Another worker took the cell over and started it first: the key let one task in, and this is it.
            const raced = e && e.code === '23505' ? await taskOf(subject, cell.id) : null;
            if (raced) return raced;
            throw e;
        }
    }

    /** Start waiting cells while the person has a free slot. Never throws: a cell that could not start waits on. */
    async function fill(subject) {
        const started = [];
        for (;;) {
            const token = store.newId('bcl');
            const cell = await claimNext(subject, token);
            if (!cell) break;
            let task;
            try {
                task = await handOff(subject, cell);
            } catch (e) {
                if (e && e.code === 'codes.bench_spend_cap') {
                    // Its matrix spent its cap while the cell was handed off: start wrote no task and the cell is capped.
                    // It lets go of its slot, and the person's other waiting cells may still start.
                    await db.exec('UPDATE codes_bench_waiting SET claim = NULL, claimed_at = NULL WHERE id = $1 AND claim = $2', [cell.id, token]);
                    log.info(`[Codes] a benchmark session reached its spending cap while a task was handed off: it did not start`);
                    continue;
                }
                // The start threw after it made the task: that task is the cell's (settled if Run never had it).
                // A lookup that fails throws on with the claim held, and the claim is taken over once stale.
                const made = await taskOf(subject, cell.id);
                if (made) task = await settle(made);
                log.warn(`[Codes] a waiting benchmark task did not start: ${String(e && e.message).slice(0, 200)}`);
                if (!task) {
                    // Not started: the cell keeps its place at the front of the line for the next end or sweep.
                    await db.exec('UPDATE codes_bench_waiting SET claim = NULL, claimed_at = NULL WHERE id = $1 AND claim = $2 AND task_id IS NULL', [cell.id, token]);
                    break;
                }
            }
            // The cell records its task and lets go of its prompt; the row stays a day for a retried request.
            const kept = await db.maybe(`UPDATE codes_bench_waiting SET task_id = $2, claim = NULL, claimed_at = NULL, args = '{}'::jsonb, actor_ref = '{}'::jsonb
                WHERE id = $1 AND cancelled_at IS NULL RETURNING id`, [cell.id, task.id]);
            if (!kept) {
                // The account was erased, or the matrix cancelled, while the cell was handed off: its task stops.
                if (!TERMINAL_STATES.includes(task.state)) await tasks.stopTask(task).catch(() => {});
                log.warn(`[Codes] a benchmark cell was erased or cancelled while it started: task ${task.id} stopped`);
                continue;
            }
            started.push(task);
        }
        return started;
    }

    /** The answer a known Idempotency-Key gets: its first matrix, or null. */
    async function replay(subject, key) {
        if (!key) return null;
        const row = await db.maybe('SELECT session FROM codes_bench_waiting WHERE subject = $1 AND request_key = $2 ORDER BY created_at, n LIMIT 1', [subject, key]);
        return row ? row.session : null;
    }

    /**
     * A request without an Idempotency-Key (Bench sends none) sent again: the matrix the same caller admitted for the
     * same request (actor_ref.bench.request, a hash of the benchmark, models, harnesses and repeat) since `since`, read
     * from its cells and the tasks they started. Only the latest one counts, and only while none of it was stopped: a
     * matrix the person stopped or cancelled is ended on purpose, so the same request starts a new one. A matrix that
     * reached its spending cap was not stopped by the person: the same request answers it, and spends nothing more
     * (also when the cap stopped the task a hand-off in flight made: its cell is marked capped). Null otherwise.
     */
    async function recent({ subject, via = null, request, since }) {
        if (!request) return null;
        const row = await db.maybe(`SELECT w.session FROM codes_bench_waiting w
                LEFT JOIN run_tasks r ON r.subject = w.subject AND r.idempotency_key = 'bench:' || w.id
                WHERE w.subject = $1 AND w.via IS NOT DISTINCT FROM $2::text AND w.created_at >= $3
                  AND COALESCE(r.actor_ref, w.actor_ref)->'bench'->>'request' = $4
                ORDER BY w.created_at DESC, w.n LIMIT 1`, [subject, via, since, String(request)]);
        if (!row) return null;
        const stopped = await db.maybe(`SELECT 1 AS stopped WHERE
                EXISTS (SELECT 1 FROM codes_bench_waiting WHERE subject = $1 AND session = $2 AND cancelled_at IS NOT NULL AND capped_at IS NULL)
                OR EXISTS (SELECT 1 FROM run_tasks r WHERE r.subject = $1 AND r.actor_ref ? 'bench' AND r.actor_ref->'bench'->>'session' = $2 AND r.state = 'cancelled'
                    AND NOT EXISTS (SELECT 1 FROM codes_bench_waiting c WHERE c.subject = r.subject AND r.idempotency_key = 'bench:' || c.id AND c.capped_at IS NOT NULL))`,
        [subject, row.session]);
        return stopped ? null : row.session;
    }

    /**
     * Benchmark tasks the person started today plus the cells still waiting: what the daily cap counts. One statement,
     * so one snapshot: another process's hand-off makes a cell's task outside the person's lock, and two reads would
     * miss a cell that started between them (neither waiting by the first nor started by the second).
     */
    async function usedToday(subject, now) {
        const today = now - (now % DAY_MS);
        return Number(await db.value(`SELECT ((SELECT COUNT(*) FROM run_tasks WHERE subject = $1 AND actor_ref ? 'bench' AND created_at >= $2)
            + (SELECT COUNT(*) FROM codes_bench_waiting w WHERE w.subject = $1 AND ${NOT_STARTED}))::int AS n`, [subject, today]));
    }

    /**
     * Admit a matrix: under the person's lock, a known key answers its first matrix; otherwise the daily cap is checked
     * against what is already started or waiting and every cell is written, in one transaction. Then what fits starts.
     */
    function admit({ subject, project, via = null, session, cells, key = null, dailyCap = null, repeatOf = null }) {
        return serial(subject, async () => {
            const at = store.now();
            const admitted = await store.tx(async () => {
                await lock(db, subject);
                const known = await replay(subject, key);
                if (known) return { session: known, replay: true };
                const repeated = repeatOf ? await recent({ subject, via, ...repeatOf }) : null;
                if (repeated) return { session: repeated, replay: true };
                if (dailyCap != null && await usedToday(subject, at) + cells.length > dailyCap) {
                    throw Object.assign(new Error(`The daily benchmark task cap is ${dailyCap}.`), { code: 'codes.bench_daily_limit', status: 429 });
                }
                for (let n = 0; n < cells.length; n++) {
                    await db.exec(`INSERT INTO codes_bench_waiting (id, subject, session, project_id, via, request_key, args, actor_ref, n, created_at)
                        VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10)`,
                    [store.newId('bwt'), subject, String(session), project, via, key, JSON.stringify(cells[n].args), JSON.stringify(cells[n].actorRef), n, at]);
                }
                return { session: String(session), replay: false };
            });
            // Admitted is durable from here: a start that fails leaves its cell waiting for the next end or sweep.
            let started = [];
            if (!admitted.replay) {
                try { started = await fill(subject); } catch (e) { log.warn(`[Codes] waiting benchmark tasks did not start: ${String(e && e.message).slice(0, 200)}`); }
            }
            return { session: admitted.session, replay: admitted.replay, started, counts: await counts(subject, admitted.session).catch(() => null) };
        });
    }

    function drain(subject) {
        return serial(subject, () => fill(subject));
    }

    /** A benchmark task ended: its slot goes to the person's next waiting cell. Never awaited by the task's end. */
    function onTaskEnded(row) {
        if (!row || !row.subject) return;
        drain(row.subject).catch((e) => log.warn(`[Codes] waiting benchmark tasks did not start: ${String(e && e.message).slice(0, 200)}`));
    }

    /** The sweep: start what waits (also after a restart or an interrupted hand-off) and forget day-old started cells. */
    async function drainAll() {
        await db.exec('DELETE FROM codes_bench_waiting WHERE (task_id IS NOT NULL OR cancelled_at IS NOT NULL) AND created_at < $1', [store.now() - KEEP_MS]);
        const rows = await db.many('SELECT DISTINCT subject FROM codes_bench_waiting WHERE task_id IS NULL AND cancelled_at IS NULL');
        for (const r of rows) await drain(r.subject).catch((e) => log.warn(`[Codes] waiting benchmark tasks did not start: ${String(e && e.message).slice(0, 200)}`));
    }

    /** Whether the caller has this matrix: `via` (a service) only the ones it admitted; null (the person) any of theirs. */
    async function owns({ subject, session, via = null }) {
        const params = [subject, String(session)];
        const own = via ? ` AND via = $${params.push(via)}` : '';
        return !!await db.maybe(`SELECT 1 AS ok WHERE EXISTS (SELECT 1 FROM codes_bench_waiting WHERE subject = $1 AND session = $2${own})
            OR EXISTS (SELECT 1 FROM run_tasks WHERE subject = $1 AND actor_ref ? 'bench' AND actor_ref->'bench'->>'session' = $2${own})`, params);
    }

    /**
     * Cancel a whole matrix: under the person's lock its waiting cells are marked cancelled (and lose their prompts), so
     * none of them starts; then its live tasks are stopped, and the slots they held go to the person's other waiting
     * cells. `via` (a service) reaches only the matrices it admitted; null is the person, who reaches all of theirs.
     * Null when the caller has no such matrix. A second cancel finds nothing left to do.
     */
    function cancelSession({ subject, session, via = null }) {
        return serial(subject, async () => {
            if (!await owns({ subject, session, via })) return null;
            const params = [subject, String(session)];
            const own = via ? ` AND via = $${params.push(via)}` : '';
            const cancelled = await store.tx(async () => {
                await lock(db, subject);
                return db.many(`UPDATE codes_bench_waiting SET cancelled_at = $${params.length + 1}, args = '{}'::jsonb, actor_ref = '{}'::jsonb
                    WHERE subject = $1 AND session = $2${own} AND task_id IS NULL AND cancelled_at IS NULL RETURNING id`, [...params, store.now()]);
            });
            const live = await db.many(`SELECT * FROM run_tasks WHERE subject = $1 AND actor_ref ? 'bench' AND actor_ref->'bench'->>'session' = $2${own}
                AND NOT (state = ANY($${params.length + 1})) ORDER BY created_at, id`, [...params, TERMINAL_STATES]);
            let stopped = 0;
            for (const row of live) {
                const out = await tasks.stopTask(row).catch((e) => ({ error: String(e && e.message) }));
                if (out && !out.error) stopped++;
                else log.warn(`[Codes] benchmark task ${row.id} did not stop: ${String(out && out.error).slice(0, 200)}`);
            }
            // Already inside the person's chain: fill, not drain (which would wait for this very step).
            const started = await fill(subject).catch(() => []);
            return { session: String(session), cancelled: cancelled.length, stopped, started: started.length };
        });
    }

    return { admit, replay, recent, counts, drain, drainAll, onTaskEnded, waiting, owns, cancelSession, active: (subject) => active(db, subject), limit };
}

module.exports = { createBenchQueue, ACTIVE_LIMIT, CLAIM_MS, slots: { lock, active, withdraw, capReached, capAtStart, limit: ACTIVE_LIMIT } };
