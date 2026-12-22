'use strict';

/**
 * At most three of a person's benchmark tasks run at once (plan 276; bench-b3-codes-runs.task.md:14), whichever
 * matrix, model or harness they belong to. An admitted matrix starts what fits now; the rest of its cells wait in
 * codes_bench_waiting and start, oldest first, as the person's earlier benchmark tasks end.
 *
 *   admit({ subject, project, via, session, cells: [{ args, actorRef }] }) → { started: [rows], waiting }
 *   drain(subject) → rows started    (also run on every benchmark task's end, and at boot for every waiting person)
 *   waiting(subject) → how many cells are waiting
 *
 * One Codes process starts a person's benchmark tasks one step at a time (a chain per person), so two tasks ending at
 * once never start more than the free slots.
 */
const ACTIVE_LIMIT = 3;
const ACTIVE_STATES = ['queued', 'placed', 'running'];
const object = (v) => (typeof v === 'string' ? JSON.parse(v) : v);

function createBenchQueue({ store, tasks, log = console, limit = ACTIVE_LIMIT }) {
    const db = store.db;
    const chains = new Map();

    /** Run fn after the person's earlier queue steps; a failed step never blocks the next. */
    function serial(subject, fn) {
        const before = chains.get(subject) || Promise.resolve();
        const step = before.catch(() => {}).then(fn);
        const tail = step.catch(() => {});
        chains.set(subject, tail);
        tail.then(() => { if (chains.get(subject) === tail) chains.delete(subject); });
        return step;
    }

    async function active(subject) {
        return Number(await db.value(
            "SELECT COUNT(*)::int AS n FROM run_tasks WHERE subject = $1 AND actor_ref ? 'bench' AND state = ANY($2)",
            [subject, ACTIVE_STATES]));
    }

    async function waiting(subject) {
        return Number(await db.value('SELECT COUNT(*)::int AS n FROM codes_bench_waiting WHERE subject = $1', [subject]));
    }

    async function startOne(subject, cell) {
        return tasks.start({ subject, project: cell.project, args: cell.args, via: cell.via, actorRef: cell.actorRef });
    }

    /** Start waiting cells while the person has a free slot. Caller holds the person's chain. */
    async function fill(subject) {
        const started = [];
        let free = limit - await active(subject);
        while (free > 0) {
            const row = await db.maybe(
                'DELETE FROM codes_bench_waiting WHERE id = (SELECT id FROM codes_bench_waiting WHERE subject = $1 ORDER BY created_at, n LIMIT 1) RETURNING *',
                [subject]);
            if (!row) break;
            let task;
            try {
                task = await startOne(subject, { project: row.project_id, via: row.via, args: object(row.args), actorRef: object(row.actor_ref) });
            } catch (e) {
                // Not started: the cell goes back to the front of the line for the next try.
                await db.exec(`INSERT INTO codes_bench_waiting (id, subject, session, project_id, via, args, actor_ref, n, created_at)
                    VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9)`,
                [row.id, row.subject, row.session, row.project_id, row.via, JSON.stringify(object(row.args)), JSON.stringify(object(row.actor_ref)), row.n, row.created_at]);
                throw e;
            }
            started.push(task);
            // A cell that could not start ended at once: its slot is still free.
            if (ACTIVE_STATES.includes(task.state)) free--;
        }
        return started;
    }

    function admit({ subject, project, via = null, session, cells }) {
        return serial(subject, async () => {
            const at = store.now();
            await store.tx(async () => {
                for (let n = 0; n < cells.length; n++) {
                    await db.exec(`INSERT INTO codes_bench_waiting (id, subject, session, project_id, via, args, actor_ref, n, created_at)
                        VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9)`,
                    [store.newId('bwt'), subject, String(session), project, via, JSON.stringify(cells[n].args), JSON.stringify(cells[n].actorRef), n, at]);
                }
            });
            const started = await fill(subject);
            return { started, waiting: await waiting(subject) };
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

    async function drainAll() {
        const rows = await db.many('SELECT DISTINCT subject FROM codes_bench_waiting');
        for (const r of rows) await drain(r.subject).catch((e) => log.warn(`[Codes] waiting benchmark tasks did not start: ${String(e && e.message).slice(0, 200)}`));
    }

    return { admit, drain, drainAll, onTaskEnded, waiting, active, limit };
}

module.exports = { createBenchQueue, ACTIVE_LIMIT };
