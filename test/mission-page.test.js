'use strict';
/**
 * Mission Control (/mission, plan new 189; the owner 2026-12-17): the person's own orchestration status on a device
 * they signed in on, read-only, instead of a link with a token pasted in a chat. Off unless CODES_MISSION_CONTROL is on;
 * signed out it shows nothing but the sign-in; signed in it says Ready / Needs you / Not ready with its reasons (agents
 * with room, the reading's age, decisions waiting, the orchestrator) and the work and the last day in numbers — the
 * person's own and nobody else's.
 */
const assert = require('node:assert/strict');
const { boot, check, done } = require('./helpers/boot');

const RUNNING = 'tsk_01ARZ3NDEKTSV4RRFFQ69G5FA1';
const FAILED = 'tsk_01ARZ3NDEKTSV4RRFFQ69G5FA2';
const OLD = 'tsk_01ARZ3NDEKTSV4RRFFQ69G5FA3';
const CONDUCTOR = 'tsk_01ARZ3NDEKTSV4RRFFQ69G5FA4';
const PLACED = 'tsk_01ARZ3NDEKTSV4RRFFQ69G5FB1';
const RENAMED = 'tsk_01ARZ3NDEKTSV4RRFFQ69G5FB2';
const DONE_NOW = 'tsk_01ARZ3NDEKTSV4RRFFQ69G5FB3';
const FAILED_NOW = 'tsk_01ARZ3NDEKTSV4RRFFQ69G5FB4';
const DEE_CONDUCTOR = 'tsk_01ARZ3NDEKTSV4RRFFQ69G5FB5';
const main = (html) => (/<main class="c4-main">([\s\S]*?)<\/main>/.exec(html) || [])[1] || '';

(async () => {
    {
        const off = await boot({});
        const ada = off.network.addUser('ada');
        try {
            await check('off by default: /mission is not found, signed in or not', async () => {
                assert.equal((await off.get('/mission', { as: ada })).status, 404);
                assert.equal((await off.get('/mission')).status, 404);
            });
            await check('off by default: no Mission Control in the rail, and /api/v1/me/mission is not found', async () => {
                const rail = await off.get('/usage', { as: ada });
                assert.equal(rail.status, 200);
                assert.match(rail.text, /href="\/usage"/, 'the rail is on the page');
                assert.doesNotMatch(rail.text, /href="\/mission"|Mission Control/);
                assert.equal((await off.get('/api/v1/me/mission', { bearer: off.network.userToken(ada) })).status, 404);
                assert.equal((await off.get('/api/v1/me/mission', { as: ada })).status, 404);
            });
        } finally { await off.close(); }
    }

    // The balance seam of the fleet (createFleet({ balance })): a read of it is a provider call (engine/balance.js), which
    // the page must never make. Counted from boot, so a cached read cannot hide one.
    let balanceReads = 0;
    const t = await boot({ env: { CODES_MISSION_CONTROL: '1' }, balance: async () => { balanceReads += 1; return { deepseek: { usd: 50, at: new Date().toISOString() } }; } });
    const ada = t.network.addUser('ada');
    const bo = t.network.addUser('bo');
    const cy = t.network.addUser('cy');
    const dee = t.network.addUser('dee');
    const db = t.ctx.store.db;
    const mission = (o) => t.get('/api/v1/me/mission', o);
    const verdict = (body) => (/<h2 id="mc-verdict-h">([^<]*)<\/h2>/.exec(body) || [])[1];
    // Swap a method of a shared domain object for one check, and put it back whatever happens.
    const swapped = async (obj, methods, fn) => {
        const saved = {};
        for (const [k, v] of Object.entries(methods)) { saved[k] = obj[k]; obj[k] = v; }
        try { return await fn(); } finally { Object.assign(obj, saved); }
    };
    try {
        await check('signed out: the sign-in and no status, never indexed, disallowed for crawlers', async () => {
            const r = await t.get('/mission');
            assert.equal(r.status, 200);
            assert.match(r.text, /href="\/auth\/login\?next=%2Fmission"/);
            assert.doesNotMatch(r.text, /Work now|Last 24 hours/);
            assert.match(r.text, /<meta name="robots" content="noindex, nofollow"/);
            assert.match((await t.get('/robots.txt')).text, /Disallow: \/mission\n/);
        });

        await check('the rail: a Mission Control link on every signed-in page, marked on its own page', async () => {
            const rail = await t.get('/usage', { as: ada });
            assert.match(rail.text, /<a[^>]*href="\/mission"[^>]*>[\s\S]{0,600}?Mission Control/);
            const own = await t.get('/mission', { as: ada });
            assert.match(own.text, /<a[^>]*href="\/mission"[^>]*aria-current="page"|<a[^>]*aria-current="page"[^>]*href="\/mission"/);
        });

        await check('api: only the person: a guest, a bad token and a service acting for them are refused', async () => {
            const guest = await mission({});
            assert.equal(guest.status, 401);
            assert.equal(guest.json().code, 'auth.required');
            assert.equal(guest.headers.get('cache-control'), 'private, no-store');
            assert.equal((await mission({ bearer: 'not.a.token' })).status, 401);
            const svc = t.network.mintService('svc:actor', 'openvibe.codes', ['codes.task.read', 'codes.task.start']);
            const r = await mission({ headers: { authorization: `Bearer ${svc}`, 'x-ov-subject': ada.subject } });
            assert.equal(r.status, 401, 'nobody reads a person\'s status for them');
            assert.doesNotMatch(r.text, /verdict/);
        });

        await check('stored-only: a cold load reads only the person\'s stored rows: no balance, no Bot, no provider read', async () => {
            const refreshes = [];
            const deny = (name) => async () => { refreshes.push(name); throw new Error(`${name} must not run on a page load`); };
            await db.exec(
                `INSERT INTO codes_machine_fleet (subject, machine, node_id, name, agent, installed, signed_in, windows, online, reported_at, updated_at)
                 VALUES ($1,'dev_dee_desk','lnk_dee','dee-desk','deepseek',true,true,'[]'::jsonb,true,now(),now())`,
                [dee.subject],
            );
            await swapped(t.ctx.fleet, { refresh: deny('refresh'), refreshAsService: deny('refreshAsService'), deviceFor: deny('deviceFor') }, async () => {
                const body = main((await t.get('/mission', { as: dee })).text);
                assert.match(body, /1 of 1 have room/, 'the stored reading is what the page shows');
            });
            assert.deepEqual(refreshes, [], 'no Bot read');
            assert.equal(balanceReads, 0, 'no balance read: that is a call to the provider with a key that is not the person\'s');
            await db.exec('DELETE FROM codes_machine_fleet WHERE subject = $1', [dee.subject]);
        });

        await check('signed in with nothing yet: Not ready, and it says why', async () => {
            const r = await t.get('/mission', { as: ada });
            assert.equal(r.status, 200, r.text.slice(0, 300));
            assert.equal(r.headers.get('cache-control'), 'no-store');
            assert.match(r.text, /<h2 id="mc-verdict-h">Not ready<\/h2>/);
            assert.match(r.text, /No machine has reported its agents yet/);
            assert.match(r.text, /Not set up yet/);
            const j = (await mission({ as: ada })).json();
            assert.equal(j.verdict.state, 'not_ready');
            assert.deepEqual(j.agents, { read: true, total: 0, room: 0, sign_in: 0, unverified: 0 });
            assert.equal(j.orchestrator, null);
        });

        const now = Date.now();
        await db.exec(
            `INSERT INTO codes_machine_fleet (subject, machine, node_id, name, agent, installed, signed_in, windows, online, reported_at, updated_at)
             VALUES ($1,'dev_ada_laptop','lnk_ada','ada-laptop','codex',true,true,'[]'::jsonb,true,now(),now()),
                    ($1,'dev_ada_laptop','lnk_ada','ada-laptop','opencode',true,false,'[]'::jsonb,true,now(),now())`,
            [ada.subject],
        );
        await db.exec(
            `INSERT INTO run_tasks (id, subject, project_id, repo, ref, prompt, agent, state, result, kind, created_at, updated_at)
             VALUES ($1,$2,'prj_01ARZ3NDEKTSV4RRFFQ69G5FAW','https://github.com/OpenVibers/OpenVibe.Codes','main','A running task','codex','running','{}'::jsonb,'code',$5,$5),
                    ($3,$2,'prj_01ARZ3NDEKTSV4RRFFQ69G5FAW','https://github.com/OpenVibers/OpenVibe.Codes','main','A failed task','codex','failed','{}'::jsonb,'code',$5,$5),
                    ($4,$2,'prj_01ARZ3NDEKTSV4RRFFQ69G5FAW','https://github.com/OpenVibers/OpenVibe.Codes','main','Done last week','codex','succeeded','{}'::jsonb,'code',$6,$6),
                    ($7,$2,'prj_01ARZ3NDEKTSV4RRFFQ69G5FAW','https://github.com/OpenVibers/OpenVibe.Codes','main','The orchestrator','claude-code','succeeded','{}'::jsonb,'conductor',$5,$5)`,
            [RUNNING, ada.subject, FAILED, OLD, now - 60_000, now - 7 * 24 * 3600_000, CONDUCTOR],
        );
        await db.exec('UPDATE run_tasks SET finished_at = $2::timestamptz WHERE id = $1', [FAILED, new Date(now - 60_000).toISOString()]);
        await db.exec('UPDATE run_tasks SET finished_at = $2::timestamptz WHERE id = $1', [OLD, new Date(now - 7 * 24 * 3600_000).toISOString()]);
        await db.exec(`INSERT INTO codes_attempts (id, task_id, n, agent, state, tokens, started_at, finished_at)
            VALUES ('att_01ARZ3NDEKTSV4RRFFQ69G5FA1', $1, 1, 'codex', 'running', 4321, now() - interval '20 minutes', now() - interval '5 minutes')`, [RUNNING]);
        await t.ctx.approvals.create({ task: { id: CONDUCTOR, subject: ada.subject }, tool: 'Bash', summary: 'git push origin a-branch' });

        await check('signed in: Needs you, with each reason, the work now and the orchestrator', async () => {
            const r = await t.get('/mission', { as: ada });
            const body = main(r.text);
            assert.match(body, /<h2 id="mc-verdict-h">Needs you<\/h2>/);
            assert.match(body, /1 of 2 have room · 1 to sign in/);
            assert.match(body, /Your machines reported (just now|1m ago)</);
            assert.match(body, /1 waits for your answer/);
            assert.match(body, new RegExp(`href="/tasks/${CONDUCTOR}">Orchestrator<`));
            assert.match(body, />Waiting for you</, 'the orchestrator is idle, waiting for its next message');
            assert.match(body, /<dt>Running<\/dt><dd>1<\/dd>/);
            assert.match(body, /<dt>Didn(&#39;|')t finish in the last day<\/dt><dd>1<\/dd>/);
            assert.match(body, /<dt>Done in the last day<\/dt><dd>0<\/dd>/, 'a task from last week is not today\'s, and the orchestrator is not a task');
            assert.match(body, /<dt>Runs<\/dt><dd>1<\/dd>/);
            assert.match(body, /<dt>Minutes<\/dt><dd>15<\/dd>/);
            assert.match(body, /<dt>Tokens<\/dt><dd>4,321<\/dd>/);
            assert.doesNotMatch(body, /<form|method="post"|[?&]t=/, 'read-only, and no token in any link');
        });

        await check('api: the same status as JSON, from openvibe.my with the person\'s own token', async () => {
            const r = await mission({ bearer: t.network.userToken(ada), headers: { origin: 'https://openvibe.my' } });
            assert.equal(r.status, 200, r.text.slice(0, 300));
            assert.equal(r.headers.get('access-control-allow-origin'), 'https://openvibe.my');
            assert.equal(r.headers.get('access-control-allow-credentials'), null);
            assert.equal(r.headers.get('cache-control'), 'private, no-store');
            const j = r.json();
            assert.equal(j.verdict.state, 'needs_you');
            assert.equal(j.verdict.word, 'Needs you');
            assert.deepEqual(j.agents, { read: true, total: 2, room: 1, sign_in: 1, unverified: 0 });
            assert.equal(j.machines.total, 1);
            assert.equal(j.machines.fresh, 1);
            assert.ok(Date.now() - Date.parse(j.machines.newest_report_at) < 120_000);
            assert.deepEqual(j.decisions, { read: true, waiting: 1 });
            assert.equal(j.orchestrator.id, CONDUCTOR);
            assert.equal(j.orchestrator.state, 'succeeded');
            assert.match(j.orchestrator.url, new RegExp(`/tasks/${CONDUCTOR}$`));
            assert.equal(Date.parse(j.orchestrator.created_at), now - 60_000);
            assert.deepEqual(j.work, { running: 1, queued: 0, done: 0, failed: 1 });
            assert.deepEqual(j.last_24h, { runs: 1, attempts: 1, minutes: 15, tokens: 4321 });
            assert.match(j.url, /\/mission$/);
            assert.doesNotMatch(r.text, /ada-laptop|lnk_ada|dev_ada|OpenVibe\.Codes|git push/, 'counts and states, no machine, repository or command');
            const pre = await t.get('/api/v1/me/mission', { method: 'OPTIONS', headers: { origin: 'https://openvibe.my' } });
            assert.equal(pre.status, 204);
            assert.match(pre.headers.get('access-control-allow-methods'), /GET/);
            const elsewhere = await mission({ bearer: t.network.userToken(ada), headers: { origin: 'https://evil.example' } });
            assert.equal(elsewhere.headers.get('access-control-allow-origin'), null, 'only OpenVibe origins may read it');
            assert.deepEqual((await mission({ as: ada })).json().work, j.work, 'the session reads the same');
        });

        await check('the decision answered: Ready', async () => {
            await db.exec('UPDATE codes_approvals SET decision = \'allow\', decided_at = now()');
            await db.exec('DELETE FROM codes_machine_fleet WHERE agent = \'opencode\'');
            const body = main((await t.get('/mission', { as: ada })).text);
            assert.match(body, /<h2 id="mc-verdict-h">Ready<\/h2>/);
            assert.match(body, /Nothing waits for you/);
            assert.equal((await mission({ bearer: t.network.userToken(ada) })).json().verdict.state, 'ready');
        });

        await check('fresh-mixed-unknown: only a fresh, online reading counts as room, and unknown evidence is never Ready', async () => {
            // A machine that reported two hours ago and a machine that is offline: each says its agent has room.
            await db.exec(
                `INSERT INTO codes_machine_fleet (subject, machine, node_id, name, agent, installed, signed_in, windows, online, reported_at, updated_at)
                 VALUES ($1,'dev_cy_old','lnk_cy_old','cy-old','codex',true,true,'[]'::jsonb,true,now() - interval '2 hours',now() - interval '2 hours'),
                        ($1,'dev_cy_off','lnk_cy_off','cy-off','opencode',true,true,'[]'::jsonb,false,now(),now())`,
                [cy.subject],
            );
            let body = main((await t.get('/mission', { as: cy })).text);
            assert.equal(verdict(body), 'Not ready', 'a stale or offline reading is no evidence of room');
            assert.match(body, /0 of 2 have room · 2 only on an old or offline reading/);
            assert.match(body, /0 of 2 machines online and reported in the last 30 minutes · the oldest report 2h ago/);

            // Mixed: a fresh machine reports codex full; the stale one still says it has room. The fresh reading wins.
            const resets = new Date(Date.now() + 3 * 3600_000).toISOString();
            await db.exec(
                `INSERT INTO codes_machine_fleet (subject, machine, node_id, name, agent, installed, signed_in, windows, online, reported_at, updated_at)
                 VALUES ($1,'dev_cy_new','lnk_cy_new','cy-new','codex',true,true,$2::jsonb,true,now(),now())`,
                [cy.subject, JSON.stringify([{ name: '5h', used: 100, limit: 100, pct: 100, resets_at: resets }])],
            );
            body = main((await t.get('/mission', { as: cy })).text);
            assert.equal(verdict(body), 'Not ready', 'the only fresh reading is full');
            assert.match(body, /0 of 2 have room/);
            assert.match(body, /1 of 3 machines online and reported/);

            // The fresh machine frees up: Ready, and the old machines are still named as old.
            await db.exec(`UPDATE codes_machine_fleet SET windows = '[]'::jsonb WHERE machine = 'dev_cy_new'`);
            body = main((await t.get('/mission', { as: cy })).text);
            assert.equal(verdict(body), 'Ready');
            assert.match(body, /1 of 2 have room · 1 only on an old or offline reading/);
            assert.match(body, />Old</);

            // The decisions cannot be read: not Ready (it was "Nothing waits for you" before).
            const broken = async () => { throw new Error('the database is gone'); };
            await swapped(t.ctx.approvals, { inbox: broken, waiting: broken }, async () => {
                body = main((await t.get('/mission', { as: cy })).text);
            });
            assert.equal(verdict(body), 'Not ready');
            assert.match(body, /Codes could not read your decisions/);
            assert.doesNotMatch(body, /Nothing waits for you/);
            const noDecisions = await swapped(t.ctx.approvals, { inbox: broken, waiting: broken }, async () => (await mission({ as: cy })).json());
            assert.deepEqual(noDecisions.decisions, { read: false }, 'unknown is not zero');
            assert.equal(noDecisions.verdict.state, 'not_ready');

            // What the machines reported cannot be read: not Ready, and not "nothing reported".
            await swapped(t.ctx.fleet, { latest: broken, agents: broken, byHarness: broken }, async () => {
                body = main((await t.get('/mission', { as: cy })).text);
            });
            assert.equal(verdict(body), 'Not ready');
            assert.match(body, /Codes could not read what your machines reported/);
            const noFleet = await swapped(t.ctx.fleet, { latest: broken, agents: broken, byHarness: broken }, async () => (await mission({ as: cy })).json());
            assert.deepEqual(noFleet.agents, { read: false });
            assert.deepEqual(noFleet.machines, { read: false });
            assert.equal(noFleet.verdict.state, 'not_ready');
        });

        await check('work-and-approval-counts: a placed job is getting ready, a finish counts by when it finished, and every decision counts', async () => {
            const at = Date.now();
            const day = 24 * 3600_000;
            const task = (id, state, prompt, kind, created) => db.exec(
                `INSERT INTO run_tasks (id, subject, project_id, repo, ref, prompt, agent, state, result, kind, created_at, updated_at)
                 VALUES ($1,$2,'prj_01ARZ3NDEKTSV4RRFFQ69G5FAW','https://github.com/OpenVibers/OpenVibe.Codes','main',$3,'codex',$4,'{}'::jsonb,$5,$6,$6)`,
                [id, dee.subject, prompt, state, kind, created],
            );
            await task(PLACED, 'placed', 'Sent to the machine', 'code', at - 30_000);
            await task(RENAMED, 'succeeded', 'Done last week, renamed today', 'code', at - 8 * day);
            await task(DONE_NOW, 'succeeded', 'Done an hour ago', 'code', at - 2 * 3600_000);
            await task(FAILED_NOW, 'failed', 'Failed two hours ago', 'code', at - 3 * 3600_000);
            await task(DEE_CONDUCTOR, 'running', 'The orchestrator', 'conductor', at - 3600_000);
            await db.exec('UPDATE run_tasks SET finished_at = $2::timestamptz WHERE id = $1', [RENAMED, new Date(at - 7 * day).toISOString()]);
            await db.exec('UPDATE run_tasks SET finished_at = $2::timestamptz WHERE id = $1', [DONE_NOW, new Date(at - 3600_000).toISOString()]);
            await db.exec('UPDATE run_tasks SET finished_at = $2::timestamptz WHERE id = $1', [FAILED_NOW, new Date(at - 2 * 3600_000).toISOString()]);
            // The rename: a person's edit moves updated_at, never when the task finished.
            await db.exec('UPDATE run_tasks SET title = $2, updated_at = $3 WHERE id = $1', [RENAMED, 'A better name', at]);
            for (let i = 0; i < 51; i += 1) {
                await t.ctx.approvals.create({ task: { id: DEE_CONDUCTOR, subject: dee.subject }, tool: 'Bash', summary: `step ${i}` });
            }
            const body = main((await t.get('/mission', { as: dee })).text);
            assert.match(body, /<dt>Running<\/dt><dd>0<\/dd>/, 'placed is not running yet');
            assert.match(body, /<dt>Getting ready<\/dt><dd>1<\/dd>/);
            assert.match(body, /<dt>Done in the last day<\/dt><dd>1<\/dd>/, 'the renamed task finished last week');
            assert.match(body, /<dt>Didn(&#39;|')t finish in the last day<\/dt><dd>1<\/dd>/);
            assert.match(body, /51 wait for your answer/, 'the inbox lists 50; the count is all of them');
        });

        await check('another person sees only their own: nothing of ada\'s', async () => {
            const body = main((await t.get('/mission', { as: bo })).text);
            assert.match(body, /<h2 id="mc-verdict-h">Not ready<\/h2>/);
            assert.match(body, /<dt>Running<\/dt><dd>0<\/dd>/);
            assert.doesNotMatch(body, new RegExp(CONDUCTOR));
            const j = (await mission({ bearer: t.network.userToken(bo) })).json();
            assert.equal(j.orchestrator, null);
            assert.deepEqual(j.work, { running: 0, queued: 0, done: 0, failed: 0 });
            assert.doesNotMatch(JSON.stringify(j), new RegExp(CONDUCTOR));
        });

        await check('stored-only, after every load: still no balance read', async () => {
            assert.equal(balanceReads, 0);
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
