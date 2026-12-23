'use strict';
/**
 * A task picture Media was too busy to sign, end to end (plan new 117): the real app and its signer, a fake Media
 * that answers the first /download with 429 and Retry-After, the finished task's page, and public/js/run.js reading
 * session.json back through the same server once Media's wait has passed. Nothing here supplies the busy marker: the
 * signer has to keep it, or no wait is set and the reader never sees the picture.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');
const { loadRunPage } = require('./helpers/run-page');

const TASK = 'tsk_01J8Z3Q4R5S6T7V8W9X0Y1Z2T6';
const SHOT = { t: 'tool_result', id: 'tool-1', ok: true, output: '', attachments: [{ media: 'obj_1', name: 'shot.png', mime: 'image/png', kind: 'image', role: 'output' }] };

(async () => {
    // The app's signer reads Date.now; the test moves it on instead of sleeping through Media's wait.
    const realNow = Date.now;
    let skew = 0;
    Date.now = () => realNow() + skew;

    const downloads = [];
    let answer = () => ({ status: 200 });
    const mediaServer = http.createServer((req, res) => {
        const m = /^\/api\/v2\/codes\/objects\/([^/]+)\/download$/.exec(req.url.split('?')[0]);
        if (req.method !== 'GET' || !m) { res.writeHead(404); return res.end(); }
        downloads.push({ id: m[1], subject: req.headers['x-ov-subject'] });
        const a = answer(downloads.length);
        if (a.status !== 200) {
            res.writeHead(a.status, { 'content-type': 'application/problem+json', ...(a.retryAfter ? { 'retry-after': String(a.retryAfter) } : {}) });
            return res.end(JSON.stringify({ status: a.status }));
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ url: `https://openvibe.media/o/${m[1]}?sig=s${downloads.length}`, expires_at: new Date(Date.now() + 600000).toISOString(), public: false }));
    });
    await new Promise((ok) => mediaServer.listen(0, '127.0.0.1', ok));

    const t = await boot({ env: { CODES_MEDIA_URL: `http://127.0.0.1:${mediaServer.address().port}` } });
    const db = t.ctx.store.db;
    const ada = t.network.addUser('ada');
    await db.exec(`INSERT INTO run_tasks (id, subject, project_id, job_id, repo, prompt, state, outcome, created_at, updated_at)
        VALUES ($1, $2, 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1', 'job_01J8Z3Q4R5S6T7V8W9X0Y1Z2J66', 'https://github.com/a/b', 'look at the picture', 'succeeded', 'done', 1, 2)`,
    [TASK, ada.subject]);
    await db.exec(`INSERT INTO codes_session_lines (task_id, seq, at, kind, body) VALUES
        ($1, 1, now(), 'text', $2::jsonb), ($1, 2, now(), 'tool_result', $3::jsonb)`,
    [TASK, JSON.stringify({ t: 'text', text: 'looked at the page' }), JSON.stringify(SHOT)]);

    /** The page's own lines, as run.js reads them from data-session-log. */
    const pageLines = async () => {
        const res = await t.get(`/run/tasks/${TASK}`, { as: ada });
        assert.strictEqual(res.status, 200);
        const m = /<script type="application\/json" data-session-log>([\s\S]*?)<\/script>/.exec(res.text);
        assert.ok(m, 'the page carries its session');
        return JSON.parse(m[1]);
    };
    // run.js's session.json reads go through the real server, as the signed-in owner.
    const serve = (url) => (url.startsWith(`/run/tasks/${TASK}/session.json`)
        ? fetch(t.base + url, { headers: { cookie: t.signIn(ada) } })
        : undefined);
    const pictures = (view) => view.lines.flatMap((l) => (l && l.attachments) || []).filter((a) => a.url).map((a) => a.url);

    await check('Media busy on the page, then signing: the reader sees the picture after Media\'s wait, without a reload', async () => {
        downloads.length = 0;
        answer = (n) => (n === 1 ? { status: 429, retryAfter: 7 } : { status: 200 });
        const lines = await pageLines();
        const att = lines[1].attachments && lines[1].attachments[0];
        assert.ok(att, 'a busy picture is not dropped from its line');
        assert.strictEqual(att.busy, true, 'it is marked busy');
        assert.strictEqual(att.url, '', 'with no URL yet');
        assert.strictEqual(att.retry_after, 7, 'and Media\'s own wait');

        const p = loadRunPage({ task: TASK, lines, serve });
        await p.flush();
        assert.deepStrictEqual(pictures(p.mounts[0]), [], 'the first view has no picture');
        assert.strictEqual(p.timers.length, 1, 'a wait is set');
        assert.strictEqual(p.timers[0].ms, 7000, 'of Media\'s Retry-After');
        skew += 7000;
        await p.tick();
        assert.strictEqual(downloads.length, 2, 'Media is asked again once, after its wait');
        assert.strictEqual(p.mounts.length, 2, 'the session is drawn again');
        assert.ok(p.mounts[0].destroyed, 'in place of the first view');
        assert.deepStrictEqual(pictures(p.mounts[1]), ['https://openvibe.media/o/obj_1?sig=s2'], 'now with the signed picture');
        assert.strictEqual(p.mounts[1].lines.length, 2, 'and every line');
        assert.strictEqual(p.timers.length, 0, 'and nothing more is read');
    });

    await check('Media down (503) is busy too, and the picture comes back once Media does', async () => {
        downloads.length = 0;
        skew += 600000;   // past the kept URL's half life
        answer = (n) => (n === 1 ? { status: 503, retryAfter: 3 } : { status: 200 });
        const lines = await pageLines();
        assert.strictEqual(lines[1].attachments[0].busy, true);
        const p = loadRunPage({ task: TASK, lines, serve });
        await p.flush();
        assert.strictEqual(p.timers[0].ms, 3000);
        skew += 3000;
        await p.tick();
        assert.deepStrictEqual(pictures(p.mounts[1]), ['https://openvibe.media/o/obj_1?sig=s2']);
    });

    await check('a refused picture (403) is left out, never marked busy and never asked for again', async () => {
        downloads.length = 0;
        skew += 600000;
        answer = () => ({ status: 403, retryAfter: 7 });
        const lines = await pageLines();
        assert.ok(!lines[1].attachments || lines[1].attachments.length === 0, 'Media said no: the picture is not shown');
        const p = loadRunPage({ task: TASK, lines, serve });
        await p.flush();
        assert.strictEqual(p.timers.length, 0, 'no wait, no retry of a denial');
        assert.strictEqual(downloads.length, 1);
    });

    await check('the session\'s lines deleted while the page waits (retention): the page keeps what it drew', async () => {
        downloads.length = 0;
        skew += 600000;
        answer = (n) => (n === 1 ? { status: 429, retryAfter: 4 } : { status: 200 });
        const lines = await pageLines();
        assert.strictEqual(lines[1].attachments[0].busy, true);
        const p = loadRunPage({ task: TASK, lines, serve });
        await p.flush();
        assert.strictEqual(p.timers[0].ms, 4000);
        const kept = await db.many('SELECT task_id, seq, kind, body FROM codes_session_lines WHERE task_id = $1 ORDER BY seq', [TASK]);
        // The task finished long ago: the real retention pass deletes its lines while the page waits.
        assert.ok(await t.ctx.sessions.retention.runOnce() >= 2, 'retention deleted the session\'s lines');
        try {
            skew += 4000;
            await p.tick();
            assert.ok(p.fetched.some((u) => u.includes('/session.json')), 'session.json was read again');
            assert.strictEqual(p.mounts.length, 1, 'the empty session is not drawn');
            assert.ok(!p.mounts[0].destroyed, 'the page\'s own view stays');
            assert.strictEqual(p.mounts[0].lines.length, 2);
        } finally {
            for (const k of kept) await db.exec('INSERT INTO codes_session_lines (task_id, seq, at, kind, body) VALUES ($1, $2, now(), $3, $4::jsonb)', [k.task_id, k.seq, k.kind, JSON.stringify(k.body)]);
        }
    });

    Date.now = realNow;
    await t.close();
    await new Promise((r) => mediaServer.close(r));
    done();
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
