'use strict';

/**
 * Free coding minutes on shared nodes (plan new 269). Every Run job that may run on a shared node — a first try,
 * pinned or placed by the fleet, a retry, the owner's next turn, a conductor's turn — holds a bounded number of minutes
 * before anything of it is written or sent; two starts never both take the last minute; the hold is charged to the UTC
 * day it was granted on and settled with what the job ran; an idle conductor runs nothing. A person's own machine never
 * counts; the API and /setup show the same policy; and it is off unless configured.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { createFreeMinutes } = require('../server/domain/free-minutes');
const configLib = require('../server/config');
const { parseArgs } = require('../harness/job');

const SHARED = 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2SH';
const OWN = 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2W1';
const NODE = 'lnk_01J8Z3Q4R5S6T7V8W9X0Y1Z2SH';
const PROJECT = 'prj_01ARZ3NDEKTSV4RRFFQ69G5FAW';
const MIN = 60_000;
const REPO = 'https://github.com/Octocat/Hello-World';

(async () => {
    const calls = [];
    let counter = 0;
    const run = {
        enabled: true,
        async submit(o) {
            counter++;
            const id = `job_01J8Z3Q4R5S6T7V8W9X0Y1Z2F${String(counter).padStart(2, '0')}`;
            calls.push(o);
            return { id, state: 'queued' };
        },
        async read(jobId) { return { id: jobId, state: 'queued' }; },
        async cancel(jobId) { return { id: jobId, state: 'cancelled' }; },
        async streamUrl() { throw new Error('no stream in this test'); },
    };
    const t = await boot({ run, env: { CODES_FREE_MINUTES_DAILY: '5', CODES_SHARED_NODES: SHARED } });
    const db = t.ctx.store.db;
    const tasks = t.ctx.tasks;
    const holdsOf = (subject) => db.many('SELECT * FROM codes_free_minute_holds WHERE subject = $1 ORDER BY created_at ASC, id ASC', [subject]);
    const rowOf = (id) => db.one('SELECT * FROM run_tasks WHERE id = $1', [id]);
    const count = async (sql, args) => Number((await db.one(sql, args)).n);
    /** The person's machine as the fleet last read it: the router places their codex jobs there. */
    const onMachine = (subject, machine) => db.exec(
        `INSERT INTO codes_machine_fleet (subject, machine, name, agent, installed, signed_in, online, reported_at)
         VALUES ($1, $2, 'box', 'codex', true, true, true, now()), ($1, $2, 'box', 'opencode', true, true, true, now())`, [subject, machine]);
    const args = (agent = 'codex') => parseArgs(JSON.stringify({ repo: REPO, prompt: 'Fix the typo', permission: 'edit', ...(agent ? { agent } : {}) }));
    /** A job's end, as Run's event says it: the state, and when it started and ended. */
    const endJob = async (taskId, { state = 'succeeded', started, finished, result = { ok: true, summary: 'done', files: [] } }) => {
        const row = await rowOf(taskId);
        const updated = await tasks.applyEvent(row, { state, job: { id: row.job_id, state, result }, timings: { started_at: started, finished_at: finished } });
        return (await tasks.afterEnd(updated.id)) || updated;
    };
    const fixed = (clock) => ({ db, now: () => clock.at, iso: () => new Date(clock.at).toISOString(), newId: (p) => t.ctx.store.newId(p), tx: (fn) => t.ctx.store.tx(fn) });

    try {
        await check('placement-admission: a first try, a retry and the next turn each check the shared node they are placed on before anything is written or sent', async () => {
            const cara = t.network.addUser('cara');
            await onMachine(cara.subject, SHARED);
            // Not pinned, no agent named: the router picks the agent and the fleet its shared node, so the job is held
            // for and pinned to it.
            const first = await tasks.start({ subject: cara.subject, project: PROJECT, args: args(null) });
            const sent = calls[calls.length - 1];
            assert.strictEqual(sent.node, SHARED, 'pinned to the shared node it was counted for');
            assert.strictEqual(sent.limits.wall_ms, 5 * MIN, 'its wall clock is capped to the hold');
            let holds = await holdsOf(cara.subject);
            assert.deepStrictEqual(holds.map((h) => [h.state, Number(h.held_ms), h.job_id, h.task_id, h.node]), [['held', 5 * MIN, first.job_id, first.id, SHARED]]);

            // A second start while that hold is out: refused, and nothing of it exists.
            const tasksBefore = await count('SELECT count(*)::int AS n FROM run_tasks WHERE subject = $1', [cara.subject]);
            const sends = calls.length;
            await assert.rejects(tasks.start({ subject: cara.subject, project: PROJECT, args: args() }), (e) => e.status === 429 && e.code === 'codes.free_minutes_used');
            assert.strictEqual(await count('SELECT count(*)::int AS n FROM run_tasks WHERE subject = $1', [cara.subject]), tasksBefore, 'no task row');
            assert.strictEqual(calls.length, sends, 'no job was sent');

            // The first job crashed after all five minutes: the engine's retry checks the node too, and sends nothing.
            const t0 = Date.now() - 6 * MIN;
            const ended = await endJob(first.id, {
                state: 'failed', started: new Date(t0).toISOString(), finished: new Date(t0 + 5 * MIN).toISOString(),
                result: { ok: false, summary: 'I will carry on', files: [], log: [{ t: 'agent', agent: first.agent, session: 'sess-1' }, { t: 'done', ok: false, text: 'I will carry on' }] },
            });
            assert.strictEqual(calls.length, sends, 'the retry sent no job');
            assert.match(String(ended.outcome_note), /free minutes on shared nodes are used/, ended.outcome_note);
            holds = await holdsOf(cara.subject);
            assert.deepStrictEqual(holds.map((h) => [h.state, Number(h.used_ms)]), [['settled', 5 * MIN]], 'the first hold settled at what ran; the retry held nothing');

            // The owner's next turn: a 429 with the reason, no new attempt and no job. The conversation was archived
            // (plan 273): a refused write is not taken, so it stays out of the list.
            const attempts = await count('SELECT count(*)::int AS n FROM codes_attempts WHERE task_id = $1', [first.id]);
            await db.exec('UPDATE run_tasks SET archived_at = $2::timestamptz WHERE id = $1', [first.id, new Date(t0).toISOString()]);
            const res = await t.get(`/api/v1/tasks/${first.id}/continue`, { as: cara, json: { note: 'go on' } });
            assert.strictEqual(res.status, 429, res.text);
            assert.strictEqual(res.json().code, 'codes.free_minutes_used');
            assert.ok((await rowOf(first.id)).archived_at, 'a refused write leaves an archived conversation archived');
            assert.strictEqual(await count('SELECT count(*)::int AS n FROM codes_attempts WHERE task_id = $1', [first.id]), attempts, 'no new attempt');
            assert.strictEqual(calls.length, sends, 'no job');
            assert.strictEqual((await rowOf(first.id)).state, 'failed', 'the task stays as it was');

            // A pinned start on the shared node: the same refusal before anything exists.
            await assert.rejects(tasks.start({ subject: cara.subject, project: PROJECT, args: args(), pin: SHARED }), (e) => e.status === 429);
            assert.strictEqual(await count('SELECT count(*)::int AS n FROM run_tasks WHERE subject = $1', [cara.subject]), tasksBefore);
        });

        await check('placement-admission: the person\'s own machine is never counted or refused, and the job is pinned there', async () => {
            const dan = t.network.addUser('dan');
            await onMachine(dan.subject, OWN);
            for (let i = 0; i < 3; i++) {
                const row = await tasks.start({ subject: dan.subject, project: PROJECT, args: args() });
                const sent = calls[calls.length - 1];
                assert.strictEqual(sent.node, OWN, 'pinned to the own machine, so Run cannot place it on a shared node uncounted');
                assert.strictEqual(sent.limits, undefined, 'no cap on the own machine');
                assert.ok(row.job_id);
            }
            assert.strictEqual((await holdsOf(dan.subject)).length, 0);
        });

        await check('concurrent-hold-and-reset: two starts with one minute left take it once; it is durable, bounded, charged to its UTC day, then settled or released', async () => {
            const ada = t.network.addUser('ada');
            const clock = { at: Date.parse('2026-12-22T23:59:00Z') };
            const cfg = { freeMinutes: { daily: 1, nodes: [SHARED] } };
            const fm = createFreeMinutes({ store: fixed(clock), config: cfg });
            const both = await Promise.allSettled([
                fm.hold({ subject: ada.subject, key: 'k-one', node: SHARED, wallMs: 30 * MIN }),
                fm.hold({ subject: ada.subject, key: 'k-two', node: null, wallMs: 30 * MIN }),
            ]);
            const won = both.filter((r) => r.status === 'fulfilled');
            const lost = both.filter((r) => r.status === 'rejected');
            assert.strictEqual(won.length, 1, 'one start takes the last minute');
            assert.strictEqual(won[0].value.held_ms, MIN, 'bounded: what was left, not the job\'s thirty minutes');
            assert.ok(lost[0].reason.status === 429 && /come back at 00:00 UTC/.test(lost[0].reason.message), lost[0].reason.message);
            const h1 = won[0].value;
            assert.deepStrictEqual(await fm.hold({ subject: ada.subject, key: both[0].status === 'fulfilled' ? 'k-one' : 'k-two', node: SHARED }), h1, 'a retried submit keeps its one hold');

            // Durable: a restarted server reads the same hold.
            const again = createFreeMinutes({ store: fixed(clock), config: cfg });
            assert.deepStrictEqual(await again.policy(ada.subject), { enforced: true, daily_minutes: 1, used_minutes: 0, held_minutes: 1, left_minutes: 0, resets_at: '2026-12-23T00:00:00.000Z' });

            // UTC midnight: the new day has its own minute, while yesterday's hold is still out.
            clock.at = Date.parse('2026-12-23T00:00:30Z');
            assert.strictEqual((await again.policy(ada.subject)).left_minutes, 1);
            const h2 = await again.hold({ subject: ada.subject, key: 'k-three', node: SHARED, wallMs: 30 * MIN });
            assert.strictEqual(h2.held_ms, MIN);

            // Reconcile: yesterday's job ran 40 s, so 40 s is used and 20 s released, on yesterday.
            await again.attach(h1.id, 'job_01J8Z3Q4R5S6T7V8W9X0Y1Z2Y1');
            await again.started('job_01J8Z3Q4R5S6T7V8W9X0Y1Z2Y1', '2026-12-22T23:59:10Z');
            const settled = await again.settle({ jobId: 'job_01J8Z3Q4R5S6T7V8W9X0Y1Z2Y1', state: 'succeeded', finishedAt: '2026-12-22T23:59:50Z' });
            assert.deepStrictEqual([settled.state, Number(settled.used_ms)], ['settled', 40_000]);
            const days = await db.many(`SELECT to_char(day, 'YYYY-MM-DD') AS day, state, used_ms FROM codes_free_minute_holds WHERE subject = $1 ORDER BY day`, [ada.subject]);
            assert.deepStrictEqual(days.map((d) => [d.day, d.state, d.used_ms == null ? null : Number(d.used_ms)]), [['2026-12-22', 'settled', 40_000], ['2026-12-23', 'held', null]]);

            // Release: a job that was never sent gives all of it back.
            await again.release(h2.id);
            assert.strictEqual((await again.policy(ada.subject)).left_minutes, 1);

            // Settling: a job placed on a machine that is not shared used nothing; one that expired before it was placed
            // used nothing; one whose start Run never said is charged its whole hold.
            const cases = [[{ machine: OWN, state: 'succeeded', startedAt: '2026-12-23T00:01:00Z', finishedAt: '2026-12-23T00:01:30Z' }, 0],
                [{ state: 'expired' }, 0], [{ state: 'failed' }, MIN]];
            for (const [i, [end, used]] of cases.entries()) {
                const h = await again.hold({ subject: ada.subject, key: `k-case-${i}`, node: null, wallMs: 30 * MIN });
                await again.attach(h.id, `job_01J8Z3Q4R5S6T7V8W9X0Y1Z2C${i}`);
                assert.strictEqual(Number((await again.settle({ jobId: `job_01J8Z3Q4R5S6T7V8W9X0Y1Z2C${i}`, ...end })).used_ms), used, JSON.stringify(end));
            }
            await assert.rejects(again.hold({ subject: ada.subject, key: 'k-after', node: SHARED }), (e) => e.status === 429);
            assert.strictEqual(await again.hold({ subject: ada.subject, key: 'k-own', node: OWN }), null, 'her own machine is never refused');
        });

        await check('idle-not-runtime: a conductor counts only its turns\' running time, never the idle time between them', async () => {
            const eve = t.network.addUser('eve');
            t.network.addNode(eve.subject, { principal: NODE, node_id: 'node_eve', name: 'shared-1', status: 'active', last_seen_at: new Date().toISOString() });
            t.bot.addMachine({ id: SHARED, node_id: NODE, name: 'shared-1', online: true });
            const made = await t.get('/api/v1/conductor', { as: eve, json: { folder: '/home/eve/work', machine: NODE, safety: 'ask' } });
            assert.strictEqual(made.status, 201, made.text);
            const id = made.json().task.id;
            const turn1 = calls[calls.length - 1];
            assert.strictEqual(turn1.node, SHARED);
            assert.strictEqual(turn1.limits.wall_ms, 5 * MIN, 'the turn is capped to its hold');
            // The first turn ran 20 seconds and ended; the conductor then sat idle, its attempt waiting, for three hours.
            const t0 = Date.now() - 3 * 3_600_000;
            await endJob(id, { state: 'succeeded', started: new Date(t0).toISOString(), finished: new Date(t0 + 20_000).toISOString() });
            await db.exec('UPDATE codes_attempts SET started_at = $2::timestamptz WHERE task_id = $1', [id, new Date(t0).toISOString()]);
            const attempt = await db.one('SELECT * FROM codes_attempts WHERE task_id = $1', [id]);
            assert.strictEqual(attempt.finished_at, null, 'the conductor\'s attempt is still open while it is idle');
            const p = (await t.get('/api/v1/me/free-minutes', { as: eve })).json();
            assert.deepStrictEqual([p.used_minutes, p.held_minutes, p.left_minutes], [1, 0, 4], JSON.stringify(p));
            // The next turn holds what is left, and runs no longer than that.
            const sends = calls.length;
            const msg = await t.get(`/api/v1/conductor/${id}/messages`, { as: eve, json: { text: 'carry on' } });
            assert.strictEqual(msg.status, 201, msg.text);
            assert.strictEqual(calls.length, sends + 1);
            assert.strictEqual(calls[calls.length - 1].limits.wall_ms, 5 * MIN - 20_000);
        });

        await check('every start route: /improve holds like the rest, and a used-up day is a 429 with its reason, never a 500', async () => {
            const hal = t.network.addUser('hal');
            await onMachine(hal.subject, SHARED);
            const improve = { repo: 'https://git.openvibe.codes/OpenVibers/OpenVibe.Codes', prompt: 'Fix the typo', agent: 'codex', permission: 'edit' };
            // The guided run on /improve: it holds the day's minutes and its job runs no longer than the hold.
            let sends = calls.length;
            const first = await t.get('/improve/start', { as: hal, method: 'POST', form: improve });
            assert.strictEqual(first.status, 303, first.text);
            assert.strictEqual(calls.length, sends + 1);
            assert.strictEqual(calls[calls.length - 1].limits && calls[calls.length - 1].limits.wall_ms, 5 * MIN, 'capped to the hold');
            const taskId = String(first.headers.get('location')).split('/').pop();
            assert.deepStrictEqual((await holdsOf(hal.subject)).map((h) => [h.task_id, h.state, Number(h.held_ms)]), [[taskId, 'held', 5 * MIN]]);
            // Nothing is left today: each way in answers 429 and says why, and nothing of the task exists.
            const tasksBefore = await count('SELECT count(*)::int AS n FROM run_tasks WHERE subject = $1', [hal.subject]);
            sends = calls.length;
            const why = /free minutes on shared nodes are used for today/;
            for (const [path, o] of [
                ['/api/v1/tasks', { json: { repo: REPO, prompt: 'Fix it', agent: 'codex' } }],
                ['/api/v1/me/tasks', { json: { repo: REPO, prompt: 'Fix it', agent: 'codex' } }],
            ]) {
                const res = await t.get(path, { as: hal, method: 'POST', ...o });
                assert.strictEqual(res.status, 429, `${path}: ${res.text}`);
                assert.strictEqual(res.json().code, 'codes.free_minutes_used', path);
                assert.match(res.json().detail, why, path);
            }
            for (const [path, form] of [['/chat', { text: 'Fix it', mode: 'code', repo: REPO, who: 'codex|' }], ['/improve/start', improve]]) {
                const res = await t.get(path, { as: hal, method: 'POST', form });
                assert.strictEqual(res.status, 429, `${path}: ${res.status} ${res.text}`);
                assert.match(res.text, why, path);
            }
            assert.strictEqual(await count('SELECT count(*)::int AS n FROM run_tasks WHERE subject = $1', [hal.subject]), tasksBefore, 'no task row');
            assert.strictEqual(calls.length, sends, 'no job was sent');
        });

        await check('several projects: when the day runs out part way, the parts that started are answered, never a 429 over a running task', async () => {
            const text = 'Add a leaderboard to Games and show it on Live';
            const tasksOf = (subject) => db.many('SELECT id, repo FROM run_tasks WHERE subject = $1 ORDER BY created_at ASC', [subject]);
            // The Dock's API: the first part holds the day's 5 minutes and runs; the second cannot start.
            const ida = t.network.addUser('ida');
            await onMachine(ida.subject, SHARED);
            let sends = calls.length;
            const api = await t.get('/api/v1/tasks', { as: ida, method: 'POST', json: { text, mode: 'openvibe' } });
            assert.strictEqual(api.status, 201, `a task was started, so the answer is not a refusal: ${api.status} ${api.text}`);
            let made = await tasksOf(ida.subject);
            assert.strictEqual(made.length, 1, 'one part started');
            assert.strictEqual(calls.length, sends + 1, 'one job was sent');
            assert.strictEqual(api.json().id, made[0].id, 'the answer names the task that runs');
            assert.deepStrictEqual(api.json().not_started.map((x) => x.code), ['codes.free_minutes_used'], 'and says which part did not start, and why');
            assert.match(api.json().not_started[0].repository, /^OpenVibers\/OpenVibe\.(Games|Live)$/);
            assert.notStrictEqual(`https://github.com/${api.json().not_started[0].repository}`, made[0].repo);
            // The site's form: the person lands on the task that runs, told what did not start.
            const jo = t.network.addUser('jo');
            await onMachine(jo.subject, SHARED);
            sends = calls.length;
            const form = await t.get('/chat', { as: jo, method: 'POST', form: { mode: 'openvibe', project: 'auto', text, who: 'codex|' } });
            made = await tasksOf(jo.subject);
            assert.strictEqual(form.status, 303, `${form.status} ${form.text}`);
            assert.strictEqual(made.length, 1);
            assert.strictEqual(calls.length, sends + 1);
            const where = decodeURIComponent(String(form.headers.get('location')));
            assert.ok(where.startsWith(`/tasks/${made[0].id}?error=`), where);
            assert.match(where, /did not start: Your 5 free minutes on shared nodes are used for today/);
        });

        await check('the API says what the setup page shows', async () => {
            const fay = t.network.addUser('fay');
            await onMachine(fay.subject, SHARED);
            await tasks.start({ subject: fay.subject, project: PROJECT, args: args() });
            const res = await t.get('/api/v1/me/free-minutes', { as: fay });
            assert.strictEqual(res.status, 200, res.text);
            const p = res.json();
            assert.deepStrictEqual([p.enforced, p.daily_minutes, p.used_minutes, p.held_minutes, p.left_minutes], [true, 5, 0, 5, 0]);
            assert.strictEqual((await t.get('/api/v1/me/free-minutes')).status, 401);
            const page = await t.get('/setup', { as: fay });
            assert.match(page.text, /id="free-minutes"[\s\S]*Free time on shared nodes[\s\S]*of 5 minutes used today · resets 00:00 UTC[\s\S]*Used up today/);
        });

        await check('off by default: nothing is held, enforced or refused, and the job is placed as before', async () => {
            const fm = createFreeMinutes({ store: fixed({ at: Date.now() }), config: configLib.load({}) });
            assert.strictEqual(fm.enforced, false);
            const gus = t.network.addUser('gus');
            assert.strictEqual((await fm.policy(gus.subject)).enforced, false);
            assert.strictEqual(await fm.hold({ subject: gus.subject, key: 'k', node: SHARED }), null);
            const off = await boot({ run });
            try {
                const p = off.network.addUser('ada');
                await off.ctx.store.db.exec(`INSERT INTO codes_machine_fleet (subject, machine, name, agent, installed, signed_in, online, reported_at)
                    VALUES ($1, $2, 'box', 'codex', true, true, true, now())`, [p.subject, SHARED]);
                for (let i = 0; i < 2; i++) await off.ctx.tasks.start({ subject: p.subject, project: PROJECT, args: args() });
                const sent = calls[calls.length - 1];
                assert.strictEqual(sent.node, undefined, 'not pinned: Run places it, as before');
                assert.strictEqual(sent.limits, undefined, 'not capped');
                assert.strictEqual(Number((await off.ctx.store.db.one('SELECT count(*)::int AS n FROM codes_free_minute_holds')).n), 0);
                assert.doesNotMatch((await off.get('/setup', { as: p })).text, /id="free-minutes"/, 'the setup shows no limit that is not on');
            } finally { await off.close(); }
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
