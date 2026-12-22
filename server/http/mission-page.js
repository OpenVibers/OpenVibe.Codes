'use strict';
/**
 * Mission Control (/mission; plan new 189, the owner 2026-12-17): the person's own orchestration status on one page,
 * read-only, for the device they are signed in on. No link with a token in it is ever handed out in a chat: the page
 * is the OpenVibe sign-in's (an HttpOnly session cookie), and it reads only the signed-in person's own rows.
 *
 *   Ready or not   the verdict, with each reason: agents with room, how fresh their reading is, decisions waiting,
 *                  and the orchestrator's state
 *   Work now       running, getting ready, and what finished or did not in the last day
 *   Last 24 hours  runs, attempts, minutes and tokens (the Usage page's numbers, one day of them)
 *
 * It refreshes nothing (no Bot call, no Network call): it shows what Codes already stored, and says how old it is.
 * Off unless CODES_MISSION_CONTROL is on: with it off, /mission is not found.
 */
const { asyncRouter } = require('./router');
const { esc } = require('../render/html');

const DAY_MS = 24 * 60 * 60 * 1000;
const STALE_MS = 30 * 60 * 1000;
const ACTIVE = ['queued', 'placed', 'running'];
const DONE = ['done', 'succeeded'];
const ROOM = ['ok', 'low'];
const SIGN_IN = ['login'];

/** The person's own counts, from run_tasks only: conductors are not tasks and are read on their own. */
async function workOf(db, subject, now) {
    const rows = await db.many(
        `SELECT state, count(*)::int AS n FROM run_tasks
          WHERE subject = $1 AND kind <> 'conductor' AND (state = ANY($2::text[]) OR updated_at > $3)
          GROUP BY state`,
        [subject, ACTIVE, now - DAY_MS],
    );
    const n = (states) => rows.filter((r) => states.includes(r.state)).reduce((a, r) => a + Number(r.n), 0);
    return { running: n(['running', 'placed']), queued: n(['queued']), done: n(DONE), failed: n(['failed', 'expired']) };
}

/** The orchestrator the person would open: the newest one that was not stopped, else the newest. */
function conductorOf(db, subject) {
    return db.maybe(
        `SELECT id, state, outcome, created_at FROM run_tasks WHERE subject = $1 AND kind = 'conductor'
          ORDER BY (outcome IS NOT DISTINCT FROM 'stopped') ASC, created_at DESC LIMIT 1`,
        [subject],
    );
}

/**
 * The verdict a person reads first. Not ready: no agent has room. Needs you: something waits on them (a decision, an
 * agent to sign in, an orchestrator that did not finish). Ready otherwise.
 */
function verdictOf({ agents, waiting, conductor }) {
    const room = agents.filter((a) => ROOM.includes(a.state)).length;
    if (!room) return { word: 'Not ready', tone: 'bad', why: agents.length ? 'No agent has room to take work.' : 'No machine has reported its agents yet.' };
    const signIn = agents.some((a) => SIGN_IN.includes(a.state));
    if (waiting || (conductor && conductor.outcome === 'unfinished') || signIn) return { word: 'Needs you', tone: 'open', why: 'Work can run, and something waits for you below.' };
    return { word: 'Ready', tone: 'ok', why: 'Your agents have room and nothing waits for you.' };
}

function createMissionPage(ctx, { page, wrap, header, pill, viewer, signIn, age, conductorState }) {
    const r = asyncRouter();
    const { store, approvals, fleet, usage, harnesses } = ctx;
    const db = store.db;
    const clock = typeof store.now === 'function' ? store.now : Date.now;
    const ago = (v) => { const a = age(v); return a === '0m ago' ? 'just now' : a; };

    r.get('/mission', async (req, res) => {
        const title = 'Mission Control';
        if (!viewer(req)) return page(req, res, title, wrap(`${header(title)}${signIn(req)}`));
        const subject = req.viewer.subject;
        const now = clock();
        const [agents, latest, waiting, conductor, work, today] = await Promise.all([
            fleet ? fleet.agents(subject, harnesses).catch(() => []) : [],
            fleet ? fleet.latest(subject).catch(() => ({ at: null })) : { at: null },
            approvals.inbox(subject).then((x) => x.length).catch(() => 0),
            conductorOf(db, subject),
            workOf(db, subject, now),
            usage.daily(subject, { days: 1 }).then((x) => x.totals),
        ]);
        const verdict = verdictOf({ agents, waiting, conductor });

        const room = agents.filter((a) => ROOM.includes(a.state)).length;
        const signInNeeded = agents.filter((a) => SIGN_IN.includes(a.state)).length;
        const at = latest && latest.at ? Date.parse(latest.at) : NaN;
        const stale = Number.isFinite(at) && now - at > STALE_MS;
        const row = (ok, label, note, word, tone, href) => `<li class="c4-row mc-row"><span class="c4-row-dot${ok === true ? ' c4-dot-ok' : ok === false ? ' c4-dot-bad' : ''}" aria-hidden="true"></span><span class="c4-row-label">${href ? `<a href="${href}">${esc(label)}</a>` : esc(label)}</span><span class="c4-row-note">${esc(note)}</span>${pill(word, tone)}</li>`;
        const checks = [
            agents.length
                ? row(room > 0, 'Agents', `${room} of ${agents.length} have room${signInNeeded ? ` · ${signInNeeded} to sign in` : ''}`, room ? 'Has room' : 'Full', room ? 'ok' : 'bad', '/agents')
                : row(false, 'Agents', 'No machine has reported its agents yet', 'No reading', 'skip', '/agents'),
            row(Number.isFinite(at) ? !stale : null, 'Last report', Number.isFinite(at) ? `Your machines reported ${ago(at)}` : 'Nothing reported yet', stale ? 'Old' : Number.isFinite(at) ? 'Fresh' : 'None', stale || !Number.isFinite(at) ? 'skip' : 'ok', null),
            row(waiting ? false : true, 'Decisions', waiting ? `${waiting} wait${waiting === 1 ? 's' : ''} for your answer` : 'Nothing waits for you', waiting ? 'Needs you' : 'Clear', waiting ? 'bad' : 'ok', '/approvals'),
            conductor
                ? row(conductor.outcome === 'unfinished' || conductor.outcome === 'stopped' ? false : true, 'Orchestrator', `Started ${ago(conductor.created_at)}`, conductorState(conductor), conductor.outcome === 'stopped' || conductor.outcome === 'unfinished' ? 'bad' : ACTIVE.includes(conductor.state) ? 'open' : 'ok', `/tasks/${encodeURIComponent(conductor.id)}`)
                : row(null, 'Orchestrator', 'Not set up yet', 'None', 'skip', '/conductor'),
        ].join('');

        const stat = (label, value) => `<div class="mc-stat"><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`;
        const content = `${header(title, 'Your orchestration at a glance. Only you see this page, on a device you signed in on.')}
<section class="c4-card mc-verdict mc-${verdict.tone}" role="status" aria-labelledby="mc-verdict-h"><h2 id="mc-verdict-h">${esc(verdict.word)}</h2><p class="c4-sub">${esc(verdict.why)}</p><ul class="c4-rows">${checks}</ul></section>
<div class="c4-grid"><section class="c4-card" aria-labelledby="mc-work-h"><div class="c4-card-head"><h2 id="mc-work-h">Work now</h2><a href="/tasks">All tasks</a></div><dl class="mc-stats">${stat('Running', work.running)}${stat('Getting ready', work.queued)}${stat('Done today', work.done)}${stat("Didn't finish today", work.failed)}</dl></section>
<section class="c4-card" aria-labelledby="mc-day-h"><div class="c4-card-head"><h2 id="mc-day-h">Last 24 hours</h2><a href="/usage">Usage</a></div><dl class="mc-stats">${stat('Runs', today.runs)}${stat('Attempts', today.attempts)}${stat('Minutes', today.minutes)}${stat('Tokens', today.tokens.toLocaleString('en-US'))}</dl></section></div>
<p class="c4-hint">Read only. Nothing here starts, stops or changes anything. Codes shows what it last stored and refreshes nothing.</p>`;
        res.set('Cache-Control', 'no-store');
        return page(req, res, title, wrap(content), { css: ['css/mission.css'] });
    });
    return r;
}

module.exports = { createMissionPage, verdictOf };
