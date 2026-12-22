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
        } finally { await off.close(); }
    }

    const t = await boot({ env: { CODES_MISSION_CONTROL: '1' } });
    const ada = t.network.addUser('ada');
    const bo = t.network.addUser('bo');
    const db = t.ctx.store.db;
    try {
        await check('signed out: the sign-in and no status, never indexed, disallowed for crawlers', async () => {
            const r = await t.get('/mission');
            assert.equal(r.status, 200);
            assert.match(r.text, /href="\/auth\/login\?next=%2Fmission"/);
            assert.doesNotMatch(r.text, /Work now|Last 24 hours/);
            assert.match(r.text, /<meta name="robots" content="noindex, nofollow"/);
            assert.match((await t.get('/robots.txt')).text, /Disallow: \/mission\n/);
        });

        await check('signed in with nothing yet: Not ready, and it says why', async () => {
            const r = await t.get('/mission', { as: ada });
            assert.equal(r.status, 200, r.text.slice(0, 300));
            assert.equal(r.headers.get('cache-control'), 'no-store');
            assert.match(r.text, /<h2 id="mc-verdict-h">Not ready<\/h2>/);
            assert.match(r.text, /No machine has reported its agents yet/);
            assert.match(r.text, /Not set up yet/);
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
            assert.match(body, /<dt>Didn(&#39;|')t finish today<\/dt><dd>1<\/dd>/);
            assert.match(body, /<dt>Done today<\/dt><dd>0<\/dd>/, 'a task from last week is not today\'s, and the orchestrator is not a task');
            assert.match(body, /<dt>Runs<\/dt><dd>1<\/dd>/);
            assert.match(body, /<dt>Minutes<\/dt><dd>15<\/dd>/);
            assert.match(body, /<dt>Tokens<\/dt><dd>4,321<\/dd>/);
            assert.doesNotMatch(body, /<form|method="post"|[?&]t=/, 'read-only, and no token in any link');
        });

        await check('the decision answered: Ready', async () => {
            await db.exec('UPDATE codes_approvals SET decision = \'allow\', decided_at = now()');
            await db.exec('DELETE FROM codes_machine_fleet WHERE agent = \'opencode\'');
            const body = main((await t.get('/mission', { as: ada })).text);
            assert.match(body, /<h2 id="mc-verdict-h">Ready<\/h2>/);
            assert.match(body, /Nothing waits for you/);
        });

        await check('another person sees only their own: nothing of ada\'s', async () => {
            const body = main((await t.get('/mission', { as: bo })).text);
            assert.match(body, /<h2 id="mc-verdict-h">Not ready<\/h2>/);
            assert.match(body, /<dt>Running<\/dt><dd>0<\/dd>/);
            assert.doesNotMatch(body, new RegExp(CONDUCTOR));
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
