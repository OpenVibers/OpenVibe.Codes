'use strict';

/**
 * Free coding minutes on shared nodes (plan new 269): only running minutes on a shared node count, per person, per UTC
 * day; a task pinned to a shared node is refused once they are used; the API and /setup show the same policy; and it
 * is off unless configured.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { createFreeMinutes } = require('../server/domain/free-minutes');
const configLib = require('../server/config');
const { parseArgs } = require('../harness/job');

const SHARED = 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2SH';
const OWN = 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2W1';
const PROJECT = 'prj_01ARZ3NDEKTSV4RRFFQ69G5FAW';
const NOW = Date.parse('2026-12-22T15:00:00Z');
const at = (iso) => (iso ? new Date(Date.parse(iso)).toISOString() : null);

(async () => {
    const t = await boot({ env: { CODES_FREE_MINUTES_DAILY: '1', CODES_SHARED_NODES: SHARED } });
    const db = t.ctx.store.db;
    const ada = t.network.addUser('ada');
    const bob = t.network.addUser('bob');
    let n = 0;
    async function attempt(subject, machine, started, finished) {
        n += 1;
        const task = `tsk_01ARZ3NDEKTSV4RRFFQ69G5F${String(n).padStart(2, '0')}`;
        await db.exec(`INSERT INTO run_tasks (id, subject, project_id, repo, ref, prompt, agent, state, result, created_at, updated_at)
            VALUES ($1,$2,$3,'https://github.com/OpenVibers/OpenVibe.Codes','main','A task','codex','running','{}'::jsonb,$4,$4)`, [task, subject, PROJECT, NOW - 3 * 86_400_000]);
        await db.exec(`INSERT INTO codes_attempts (id, task_id, n, agent, machine, state, started_at, finished_at)
            VALUES ($1,$2,1,'codex',$3,$4,$5,$6)`, [`att_01ARZ3NDEKTSV4RRFFQ69G5F${String(n).padStart(2, '0')}`, task, machine, finished ? 'done' : 'running', at(started), at(finished)]);
    }
    try {
        await check('only running minutes on a shared node today count, for that person alone', async () => {
            await attempt(ada.subject, SHARED, '2026-12-22T14:00:00Z', '2026-12-22T14:20:00Z');   // 20
            await attempt(ada.subject, OWN, '2026-12-22T13:00:00Z', '2026-12-22T14:00:00Z');      // own machine: 0
            await attempt(ada.subject, SHARED, '2026-12-21T23:50:00Z', '2026-12-22T00:05:00Z');   // across midnight: 5
            await attempt(ada.subject, SHARED, '2026-12-21T10:00:00Z', '2026-12-21T11:00:00Z');   // yesterday: 0
            await attempt(ada.subject, SHARED, '2026-12-22T14:55:00Z', null);                     // still running: 5
            await attempt(ada.subject, SHARED, null, null);                                       // queued: 0
            await attempt(bob.subject, SHARED, '2026-12-22T14:00:00Z', '2026-12-22T14:29:00Z');   // someone else: his own 29
            const fixed = { db, now: () => NOW };
            const fm = createFreeMinutes({ store: fixed, config: { freeMinutes: { daily: 30, nodes: [SHARED] } } });
            assert.deepStrictEqual(await fm.policy(ada.subject), { enforced: true, daily_minutes: 30, used_minutes: 30, left_minutes: 0, resets_at: '2026-12-23T00:00:00.000Z' });
            await assert.rejects(fm.admit(ada.subject, SHARED), (e) => e.status === 429 && e.code === 'codes.free_minutes_used' && /come back at 00:00 UTC/.test(e.message));
            assert.deepStrictEqual(await fm.admit(ada.subject, OWN), { ok: true }, 'her own machine is never refused');
            assert.deepStrictEqual(await fm.admit(bob.subject, SHARED), { ok: true, left_minutes: 1 });
            const more = createFreeMinutes({ store: fixed, config: { freeMinutes: { daily: 31, nodes: [SHARED] } } });
            assert.strictEqual((await more.admit(ada.subject, SHARED)).left_minutes, 1);
        });

        await check('off by default: nothing is enforced and nothing is refused', async () => {
            const fm = createFreeMinutes({ store: { db, now: () => NOW }, config: configLib.load({}) });
            assert.strictEqual(fm.enforced, false);
            assert.strictEqual((await fm.policy(ada.subject)).enforced, false);
            assert.deepStrictEqual(await fm.admit(ada.subject, SHARED), { ok: true });
            const page = await (async () => { const off = await boot({}); try { const p = off.network.addUser('ada'); return (await off.get('/setup', { as: p })).text; } finally { await off.close(); } })();
            assert.doesNotMatch(page, /id="free-minutes"/, 'the setup shows no limit that is not on');
        });

        await check('the API says what the setup page shows', async () => {
            await attempt(ada.subject, SHARED, new Date(Date.now() - 2 * 86_400_000).toISOString(), null);   // running since before today
            const res = await t.get('/api/v1/me/free-minutes', { as: ada });
            assert.strictEqual(res.status, 200, res.text);
            const p = res.json();
            assert.strictEqual(p.enforced, true);
            assert.strictEqual(p.daily_minutes, 1);
            assert.ok(p.used_minutes >= 1, 'the running attempt counts');
            assert.strictEqual(p.left_minutes, 0);
            assert.strictEqual((await t.get('/api/v1/me/free-minutes')).status, 401);
            const page = await t.get('/setup', { as: ada });
            assert.match(page.text, /id="free-minutes"[\s\S]*Free time on shared nodes[\s\S]*of 1 minute used today · resets 00:00 UTC[\s\S]*Used up today/);
        });

        await check('a task pinned to a shared node is refused once the minutes are used', async () => {
            const args = parseArgs(JSON.stringify({ repo: 'https://github.com/Octocat/Hello-World', prompt: 'Fix the typo', permission: 'edit' }));
            const before = await db.value('SELECT count(*)::int FROM run_tasks');
            await assert.rejects(t.ctx.tasks.start({ subject: ada.subject, project: PROJECT, args, pin: SHARED }),
                (e) => e.status === 429 && e.code === 'codes.free_minutes_used');
            assert.strictEqual(await db.value('SELECT count(*)::int FROM run_tasks'), before, 'no task row is left behind');
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
