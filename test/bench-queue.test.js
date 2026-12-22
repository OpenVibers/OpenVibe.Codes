'use strict';

// Plan 276 (bench-b3-codes-runs.task.md:14): a person runs at most three benchmark tasks at once, counted across every
// cell of a model × harness matrix and across matrices; the rest wait and start, oldest first, as tasks end.
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { parseArgs } = require('../harness/job');

(async () => {
    const jobs = [];
    const t = await boot({
        run: {
            enabled: true,
            async submit(j) {
                if (j.args && j.args.model === 'broken/model') throw new Error('machine unavailable');
                jobs.push(j);
                return { id: `job_01J8Z3Q4R5S6T7V8W9X0Y1Z${String(jobs.length).padStart(3, '0')}`, state: 'queued' };
            },
        },
        benchAttemptEnded: async () => {},
    });
    const queue = t.ctx.benchQueue;
    const db = t.ctx.store.db;
    const project = 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1';
    const cell = (session, model, n) => ({
        args: parseArgs(JSON.stringify({ kind: 'bench', prompt: `Task ${n}: return one short answer.`, agent: 'deepseek', model })),
        actorRef: { bench: { run_id: `brn_${session}_${model}`, task_count: 4, session, model, harness: 'deepseek', task_id: `t${n}` } },
    });
    const sessionOf = (row) => (typeof row.actor_ref === 'string' ? JSON.parse(row.actor_ref) : row.actor_ref).bench.session;
    const activeRows = (subject) => db.many("SELECT * FROM run_tasks WHERE subject = $1 AND actor_ref ? 'bench' AND state IN ('queued','placed','running') ORDER BY created_at, id", [subject]);
    try {
        const person = t.network.addUser('bench-queue-person');
        const other = t.network.addUser('bench-queue-other');

        await check('a matrix of eight tasks over two cells starts three; five wait', async () => {
            const cells = [1, 2, 3, 4].map((n) => cell('s1', 'deepseek/a', n)).concat([1, 2, 3, 4].map((n) => cell('s1', 'deepseek/b', n)));
            const admitted = await queue.admit({ subject: person.subject, project, session: 's1', cells });
            assert.strictEqual(admitted.started.length, 3);
            assert.strictEqual(admitted.waiting, 5);
            assert.strictEqual((await activeRows(person.subject)).length, 3);
            assert.strictEqual(jobs.length, 3);
        });

        await check('a second matrix waits behind the first while three are running', async () => {
            const admitted = await queue.admit({ subject: person.subject, project, session: 's2', cells: [cell('s2', 'deepseek/c', 1), cell('s2', 'deepseek/c', 2)] });
            assert.strictEqual(admitted.started.length, 0);
            assert.strictEqual(admitted.waiting, 7);
            assert.strictEqual((await activeRows(person.subject)).length, 3);
        });

        await check('another person has their own three', async () => {
            const admitted = await queue.admit({ subject: other.subject, project, session: 'o1', cells: [1, 2, 3, 4].map((n) => cell('o1', 'deepseek/a', n)) });
            assert.strictEqual(admitted.started.length, 3);
            assert.strictEqual(admitted.waiting, 1);
        });

        await check('when a task ends, the oldest waiting task takes its slot, never a fourth', async () => {
            const [first] = await activeRows(person.subject);
            await t.ctx.tasks.applyJob(first, { id: first.job_id, state: 'succeeded', result: { output: 'ok' } });
            await queue.drain(person.subject);
            const rows = await activeRows(person.subject);
            assert.strictEqual(rows.length, 3);
            assert.strictEqual(await queue.waiting(person.subject), 6);
            const newest = rows[rows.length - 1];
            assert.strictEqual(sessionOf(newest), 's1');
            assert.ok(/Task 4:/.test(newest.prompt), newest.prompt);
            // A second drain with no slot free starts nothing.
            assert.deepStrictEqual(await queue.drain(person.subject), []);
        });

        await check('a waiting task that cannot start ends at once and does not hold the slot', async () => {
            const third = t.network.addUser('bench-queue-third');
            const admitted = await queue.admit({ subject: third.subject, project, session: 'x1',
                cells: [cell('x1', 'broken/model', 1), cell('x1', 'deepseek/a', 2), cell('x1', 'deepseek/a', 3), cell('x1', 'deepseek/a', 4)] });
            assert.strictEqual(admitted.started.length, 4);
            assert.strictEqual(admitted.started[0].state, 'failed');
            assert.strictEqual((await activeRows(third.subject)).length, 3);
            assert.strictEqual(admitted.waiting, 0);
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
