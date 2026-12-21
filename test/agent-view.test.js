'use strict';
/**
 * The Dock's agent view (Dock plan 2026-10-30 K-D3; Agent Streams S1): Codes mints the person's view ticket server-side
 * and hands the Dock the embed, with the person's own token passed through to OpenVibe.Live — never a service token,
 * never another person's stream. Curtain now and End are Live's own routes, reached the same way; the still comes back
 * through Codes because an <img> cannot carry a bearer.
 *
 * Live is a stand-in on a local port (CODES_LIVE_URL): the api/streams/agent list, the view ticket, the curtain, the
 * end and the frame.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');

const LIVE_ID = 'ags_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const SECOND_STREAM_ID = 'ags_01JAB2C3D4E5F6G7H8J9K0MNAA';
const WIPE_A = 'wrq_111111111111';
const WIPE_B = 'wrq_222222222222';
const RECEIPT = 'wrp_abcdefabcdefabcdef'; // inert fixture; intentionally must never leave the presenter
const REQUESTED = '2026-12-20T10:00:00.000Z';
const WIPED = '2026-12-20T10:00:01.000Z';

const acceptance = (stream = LIVE_ID, extra = {}) => ({
    control: { control: 'wipe', by: { handle: 'ada', role: 'owner' }, at: REQUESTED, stream, paused_by: null },
    paused: false, paused_by: null, curtain: { up: false }, muted: false, state: 'live',
    wipe_request_id: WIPE_A, ...extra,
});
const deferred = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
};
const FRAME = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);

const STREAM = (o = {}) => ({
    id: LIVE_ID, owner: 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ', channel: 'ada', title: 'Fix the flaky upload test',
    task: { source: 'codes', ref: 'tsk_1', title: 'Fix the flaky upload test', url: 'https://openvibe.codes/run/tasks/tsk_1' },
    visibility: 'private', mode: 'watch', state: 'live', curtain: { up: false }, viewers: 2,
    started_at: '2026-11-06T10:00:00.000Z', ended_at: null, worked_seconds: 720, last_frame_url: null, vod_id: null,
    page_url: `https://openvibe.live/@ada/agents/${LIVE_ID}`, label: 'AI agent', ...o,
});

(async () => {
    // ── OpenVibe.Live's stand-in ────────────────────────────────
    const calls = [];
    const live = { streams: [], ticket: 'wvt_the_view_ticket', fail: false, authorizations: [] };
    const server = await new Promise((ok) => {
        const srv = http.createServer((req, res) => {
            const url = new URL(req.url, 'http://x');
            const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
            live.authorizations.push(String(req.headers.authorization || ''));
            let body = '';
            req.on('data', (c) => { body += c; });
            req.on('end', () => {
                calls.push({ method: req.method, path: url.pathname, body: body ? JSON.parse(body) : null });
                if (live.fail) return json(500, { error: 'Live is unwell', code: 'boom' });
                if (url.pathname === '/api/streams/agent/mine' && req.method === 'GET') {
                    if (live.failRereadAfterWipe && live.wipeDispatched) return json(500, { error: 'reread exploded' });
                    const onlyLive = url.searchParams.get('live') === '1';
                    const streams = live.streams.filter((s) => !onlyLive || s.state === 'live');
                    if (live.pollGate && live.wipeDispatched) {
                        const gate = live.pollGate;
                        live.pollGate = null;
                        gate.entered.resolve();
                        return gate.release.promise.then(() => json(200, { streams }));
                    }
                    return json(200, { streams });
                }
                const m = /^\/api\/streams\/agent\/(ags_[0-9A-Z]+)\/(view-ticket|curtain|end|control)$/.exec(url.pathname);
                if (m) {
                    if (m[2] === 'view-ticket') return json(200, { ticket: live.ticket, expires_at: new Date(Date.now() + 600_000).toISOString() });
                    if (m[2] === 'curtain') { live.streams = live.streams.map((s) => ({ ...s, curtain: { up: true } })); return json(200, { stream: STREAM({ curtain: { up: true } }) }); }
                    if (m[2] === 'end') { live.streams = live.streams.map((s) => ({ ...s, state: 'ended', last_frame_url: 'https://openvibe.live/api/streams/agent/' + LIVE_ID + '/frame' })); return json(200, { stream: STREAM({ state: 'ended' }) }); }
                    if (m[2] === 'control') {
                        const b = body ? JSON.parse(body) : {};
                        if (b.control === 'wipe') {
                            live.wipeDispatched = true;
                            if (live.wipeReply) return live.wipeReply({ stream: m[1], json, res });
                            if (live.refuseWipe) return json(409, { error: 'Wipe needs a live chatplays stream', code: 'wipe_not_chatplays' });
                            return json(200, acceptance(m[1]));
                        }
                        return json(200, { control: { control: b.control || null }, stream: STREAM() });
                    }
                }
                if (url.pathname === `/api/streams/agent/${LIVE_ID}/frame`) {
                    res.writeHead(200, { 'content-type': 'image/jpeg' });
                    return res.end(FRAME);
                }
                return json(404, { error: 'not found' });
            });
        });
        srv.listen(0, '127.0.0.1', () => ok(srv));
    });

    const t = await boot({ actorLimits: true, env: { CODES_LIVE_URL: `http://127.0.0.1:${server.address().port}` } });
    const ada = t.network.addUser('ada');
    const bo = t.network.addUser('bo');

    try {
        await check('signed out, there is nothing to show', async () => {
            const res = await t.get('/api/v1/me/agent-view');
            assert.strictEqual(res.status, 401, res.text);
            assert.strictEqual(res.json().code, 'auth.required');
        });

        await check('a person with no stream gets { agent: null }', async () => {
            const res = await t.get('/api/v1/me/agent-view', { bearer: t.network.userToken(ada) });
            assert.strictEqual(res.status, 200, res.text);
            assert.deepStrictEqual(res.json(), { agent: null });
        });

        await check('the live stream comes with the embed, its ticket minted here, and the person\'s own token to Live', async () => {
            live.streams = [STREAM({ state: 'ended', last_frame_url: 'https://openvibe.live/x' }), STREAM({ current_step: { title: 'Run the checkout tests', status: 'started' } })];
            live.authorizations.length = 0;   // this check's calls only (a token's iat is the second it was minted)
            const token = t.network.userToken(ada);
            const res = await t.get('/api/v1/me/agent-view', { bearer: token });
            assert.strictEqual(res.status, 200, res.text);
            const a = res.json().agent;
            assert.strictEqual(a.id, LIVE_ID);
            assert.strictEqual(a.state, 'live');
            assert.strictEqual(a.title, 'Fix the flaky upload test');
            assert.deepStrictEqual(a.task, STREAM().task);
            assert.deepStrictEqual(a.current_step, { title: 'Run the checkout tests', status: 'started' });
            assert.deepStrictEqual([a.viewers, a.worked_seconds], [2, 720]);
            assert.strictEqual(a.embed_url, `https://openvibe.live/embed/agent/${LIVE_ID}?vt=wvt_the_view_ticket`);
            assert.strictEqual(a.page_url, `https://openvibe.live/@ada/agents/${LIVE_ID}`);
            assert.ok(!JSON.stringify(a).includes('wpt_'), 'no publish ticket anywhere');
            assert.ok(calls.some((c) => c.method === 'POST' && c.path === `/api/streams/agent/${LIVE_ID}/view-ticket`), 'the ticket was minted server-side');
            // Every call to Live carried the person's own token: Codes holds no token of its own here.
            for (const auth of live.authorizations) {
                assert.strictEqual(auth, `Bearer ${token}`, 'the person\'s own bearer, not a service token');
            }
            assert.notStrictEqual(ada.subject, bo.subject);
        });

        await check('the Dock may read it from any site, and the preflight says so', async () => {
            const get = await t.get('/api/v1/me/agent-view', { bearer: t.network.userToken(ada) });
            assert.strictEqual(get.headers.get('access-control-allow-origin'), '*');
            assert.match(String(get.headers.get('cache-control')), /no-store/);
            const pre = await fetch(`${t.base}/api/v1/me/agent-view?x=1`, {
                method: 'OPTIONS', headers: { origin: 'https://openvibe.live', 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization' },
            });
            assert.strictEqual(pre.status, 204);
            assert.strictEqual(pre.headers.get('access-control-allow-origin'), '*');
            assert.match(String(pre.headers.get('access-control-allow-headers')), /authorization/);
            assert.match(String(pre.headers.get('access-control-allow-methods')), /POST/);
        });

        await check('an ended stream is the still, with no embed and no ticket', async () => {
            live.streams = [STREAM({ state: 'ended', last_frame_url: 'https://openvibe.live/api/streams/agent/' + LIVE_ID + '/frame' })];
            const before = calls.filter((c) => c.path.endsWith('/view-ticket')).length;
            const res = await t.get('/api/v1/me/agent-view', { bearer: t.network.userToken(ada) });
            const a = res.json().agent;
            assert.strictEqual(a.state, 'ended');
            assert.strictEqual(a.embed_url, null);
            assert.strictEqual(a.last_frame_url, 'https://openvibe.codes/api/v1/me/agent-view/frame');
            assert.strictEqual(calls.filter((c) => c.path.endsWith('/view-ticket')).length, before, 'no ticket for an ended stream');
        });

        await check('the still comes back through Codes, from Live\'s own frame', async () => {
            const res = await t.get('/api/v1/me/agent-view/frame', { bearer: t.network.userToken(ada) });
            assert.strictEqual(res.status, 200, res.text);
            assert.strictEqual(res.headers.get('content-type'), 'image/jpeg');
            assert.deepStrictEqual([...res.buffer], [...FRAME]);
            assert.match(String(res.headers.get('cache-control')), /private/);
            const anon = await t.get('/api/v1/me/agent-view/frame');
            assert.strictEqual(anon.status, 401);
        });

        await check('Curtain now and End are Live\'s routes, and the answer is the view read again', async () => {
            live.streams = [STREAM()];
            const curtain = await t.get('/api/v1/me/agent-view/curtain', { bearer: t.network.userToken(ada), method: 'POST', json: {} });
            assert.strictEqual(curtain.status, 200, curtain.text);
            const sent = calls.filter((c) => c.path === `/api/streams/agent/${LIVE_ID}/curtain`).pop();
            assert.deepStrictEqual(sent.body, { up: true, reason: 'manual' });
            assert.strictEqual(curtain.json().agent.curtain.up, true, 'the Dock paints the curtain Live now reports');

            const end = await t.get('/api/v1/me/agent-view/end', { bearer: t.network.userToken(ada), method: 'POST', json: {} });
            assert.strictEqual(end.status, 200, end.text);
            assert.ok(calls.some((c) => c.path === `/api/streams/agent/${LIVE_ID}/end`), 'End reached Live');
            assert.strictEqual(end.json().agent.state, 'ended');

            const anon = await t.get('/api/v1/me/agent-view/end', { method: 'POST', json: {} });
            assert.strictEqual(anon.status, 401);
        });

        await check('Wipe is relayed to Live\'s control route as the person\'s own token, and signed out it is refused', async () => {
            live.streams = [STREAM({ mode: 'chatplays' })];
            const wipe = await t.get('/api/v1/me/agent-view/wipe', { bearer: t.network.userToken(ada), method: 'POST', json: { stream_id: LIVE_ID } });
            assert.strictEqual(wipe.status, 200, wipe.text);
            const sent = calls.filter((c) => c.path === `/api/streams/agent/${LIVE_ID}/control`).pop();
            assert.ok(sent, 'Wipe reached Live\'s control route');
            assert.deepStrictEqual(sent.body, { control: 'wipe' });
            assert.strictEqual(wipe.json().agent.mode, 'chatplays');
            assert.strictEqual(wipe.json().stream_id, LIVE_ID);
            assert.strictEqual(wipe.json().outcome, 'accepted');
            assert.strictEqual(wipe.json().wipe_request_id, WIPE_A);
            const beforeAnon = calls.length;
            const anon = await t.get('/api/v1/me/agent-view/wipe', { method: 'POST', json: { stream_id: LIVE_ID } });
            assert.strictEqual(anon.status, 401);
            assert.strictEqual(calls.length, beforeAnon, 'a signed-out caller does not contact Live');
            live.streams = [STREAM()];
        });

        await check('Wipe refuses a changed, ended or non-chatplays target without dispatching, and the view carries the wipe stamp', async () => {
            const wipeCalls = () => calls.filter((c) => c.path === `/api/streams/agent/${LIVE_ID}/control` && c.body && c.body.control === 'wipe').length;
            // Changed target: the stream on screen is not the current one.
            live.streams = [STREAM({ mode: 'chatplays' })];
            const before = wipeCalls();
            const changed = await t.get('/api/v1/me/agent-view/wipe', { bearer: t.network.userToken(ada), method: 'POST', json: { stream_id: 'ags_01JAB2C3D4E5F6G7H8J9K0MNAA' } });
            assert.strictEqual(changed.status, 409, changed.text);
            assert.strictEqual(changed.json().code, 'agent_view.stream_changed');
            assert.strictEqual(wipeCalls(), before, 'a changed target is never dispatched to Live');
            // Ended target.
            live.streams = [STREAM({ mode: 'chatplays', state: 'ended' })];
            const ended = await t.get('/api/v1/me/agent-view/wipe', { bearer: t.network.userToken(ada), method: 'POST', json: { stream_id: LIVE_ID } });
            assert.strictEqual(ended.status, 409, ended.text);
            assert.strictEqual(wipeCalls(), before, 'an ended target is never dispatched');
            // Non-chatplays target.
            live.streams = [STREAM({ mode: 'watch' })];
            const watch = await t.get('/api/v1/me/agent-view/wipe', { bearer: t.network.userToken(ada), method: 'POST', json: { stream_id: LIVE_ID } });
            assert.strictEqual(watch.status, 409, watch.text);
            assert.strictEqual(wipeCalls(), before, 'a watch-mode target is never dispatched');
            // Missing or malformed stream_id: refuse, dispatch nothing.
            const missing = await t.get('/api/v1/me/agent-view/wipe', { bearer: t.network.userToken(ada), method: 'POST', json: {} });
            assert.strictEqual(missing.status, 400, missing.text);
            assert.strictEqual(missing.json().code, 'agent_view.stream_required');
            const malformed = await t.get('/api/v1/me/agent-view/wipe', { bearer: t.network.userToken(ada), method: 'POST', json: { stream_id: 42 } });
            assert.strictEqual(malformed.status, 400, malformed.text);
            assert.strictEqual(wipeCalls(), before, 'an unnamed target is never dispatched');
            // The named, live chatplays target still wipes.
            live.streams = [STREAM({ mode: 'chatplays', plays_wipe_request_id: WIPE_A, plays_wipe_requested_at: null, plays_wiped_at: WIPED })];
            const ok = await t.get('/api/v1/me/agent-view/wipe', { bearer: t.network.userToken(ada), method: 'POST', json: { stream_id: LIVE_ID } });
            assert.strictEqual(ok.status, 200, ok.text);
            assert.strictEqual(wipeCalls(), before + 1, 'the named live chatplays stream is wiped');
            assert.strictEqual(ok.json().agent.wiped_at, null, 'the action acknowledgement is not a completion');
            const poll = await t.get('/api/v1/me/agent-view', { bearer: t.network.userToken(ada) });
            assert.strictEqual(poll.json().agent.wipe_request_id, WIPE_A);
            assert.strictEqual(poll.json().agent.wipe_requested_at, null);
            assert.strictEqual(poll.json().agent.wiped_at, WIPED, 'a current correlated view carries the confirmed stamp');
            live.streams = [STREAM()];
        });

        await check('a Live refusal of the wipe is preserved (status and code), not flattened to 502', async () => {
            live.streams = [STREAM({ mode: 'chatplays' })];
            live.refuseWipe = true;
            const r = await t.get('/api/v1/me/agent-view/wipe', { bearer: t.network.userToken(ada), method: 'POST', json: { stream_id: LIVE_ID } });
            assert.strictEqual(r.status, 409, r.text);
            assert.strictEqual(r.json().code, 'wipe_not_chatplays', 'Live\'s own refusal code survives the relay');
            assert.ok(JSON.stringify(r.json()).includes('Wipe needs a live chatplays stream'), 'Live\'s refusal detail is preserved, not dropped');
            live.refuseWipe = false;
            live.streams = [STREAM()];
        });

        await check('wipe validates the displayed ID before lookup and refuses a vanished stream', async () => {
            live.streams = [STREAM({ mode: 'chatplays' })];
            const before = calls.filter((c) => c.path.endsWith('/control')).length;
            const malformed = await t.get('/api/v1/me/agent-view/wipe', { bearer: t.network.userToken(ada), method: 'POST', json: { stream_id: 'bogus' } });
            assert.strictEqual(malformed.status, 400, malformed.text);
            assert.strictEqual(malformed.json().code, 'agent_view.stream_invalid');
            assert.strictEqual(calls.filter((c) => c.path.endsWith('/control')).length, before, 'a malformed ID dispatches nothing');
            live.streams = [];
            const gone = await t.get('/api/v1/me/agent-view/wipe', { bearer: t.network.userToken(ada), method: 'POST', json: { stream_id: LIVE_ID } });
            assert.strictEqual(gone.status, 404, gone.text);
            assert.strictEqual(gone.json().code, 'agent_view.stream_gone', 'a vanished stream is refused, not answered 200');
            assert.strictEqual(calls.filter((c) => c.path.endsWith('/control')).length, before, 'a vanished stream dispatches nothing');
            live.streams = [STREAM()];
        });

        await check('a failed reread after Live accepts the wipe still answers the agent, never a 502', async () => {
            live.streams = [STREAM({ mode: 'chatplays' })];
            live.wipeDispatched = false;
            live.failRereadAfterWipe = true;
            const before = calls.length;
            const r = await t.get('/api/v1/me/agent-view/wipe', { bearer: t.network.userToken(ada), method: 'POST', json: { stream_id: LIVE_ID } });
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.json().agent.id, LIVE_ID, 'the accepted wipe answers from the row in hand');
            assert.strictEqual(r.json().wipe_request_id, WIPE_A);
            assert.deepStrictEqual(calls.slice(before).map((c) => c.path),
                ['/api/streams/agent/mine', '/api/streams/agent/' + LIVE_ID + '/control'], 'no post-acceptance view, ticket or voice request can delay acceptance');
            const failedPoll = await t.get('/api/v1/me/agent-view', { bearer: t.network.userToken(ada) });
            assert.strictEqual(failedPoll.status, 502, failedPoll.text);
            live.failRereadAfterWipe = false;
            live.wipeDispatched = false;
            live.streams = [STREAM()];
        });

        const postWipe = () => t.get('/api/v1/me/agent-view/wipe', { bearer: t.network.userToken(bo), method: 'POST', json: { stream_id: LIVE_ID } });
        const pollWipe = () => t.get('/api/v1/me/agent-view', { bearer: t.network.userToken(bo) });
        const tracked = (agent) => [agent.wipe_request_id, agent.wipe_requested_at, agent.wiped_at];
        const checkPrivate = (res) => assert.ok(!/wipe_receipt|wrp_/i.test(res.text), 'no private receipt field or token leaves Codes');
        const makeChatplays = (extra = {}) => STREAM({ owner: bo.subject, channel: 'bo', mode: 'chatplays', ...extra });

        await check('POST keeps its accepted ID across same-stream supersession, another stream, disappearance and delayed polls', async () => {
            const newer = { plays_wipe_request_id: WIPE_B, plays_wipe_requested_at: REQUESTED, plays_wiped_at: WIPED };
            const moved = [
                [makeChatplays(newer)],
                [makeChatplays({ id: SECOND_STREAM_ID, ...newer })],
                [],
            ];
            for (const rows of moved) {
                live.streams = [makeChatplays()];
                live.wipeDispatched = false;
                live.wipeReply = ({ stream, json }) => {
                    live.streams = rows;
                    const receipt = acceptance(stream);
                    return json(200, { ...receipt, wipe_receipt: RECEIPT, control: { ...receipt.control, wipe_receipt: RECEIPT } });
                };
                const before = calls.length;
                const r = await postWipe();
                assert.strictEqual(r.status, 200, r.text);
                assert.deepStrictEqual([r.json().outcome, r.json().stream_id, r.json().wipe_request_id],
                    ['accepted', LIVE_ID, WIPE_A]);
                assert.strictEqual(r.json().agent.id, LIVE_ID, 'never replace the accepted stream with a reread target');
                assert.deepStrictEqual(tracked(r.json().agent), [null, null, null], 'an acknowledgement does not claim completion');
                assert.strictEqual(calls.length, before + 2, 'the acceptance does not wait for any reread');
                checkPrivate(r);
                const current = await pollWipe();
                if (rows.length) {
                    assert.strictEqual(current.json().agent.id, rows[0].id);
                    assert.deepStrictEqual(tracked(current.json().agent), [WIPE_B, REQUESTED, null]);
                } else {
                    assert.deepStrictEqual(current.json(), { agent: null });
                }
                checkPrivate(current);
            }

            live.streams = [makeChatplays()];
            live.wipeDispatched = false;
            const gate = { entered: deferred(), release: deferred() };
            live.pollGate = gate;
            live.wipeReply = ({ stream, json }) => {
                live.streams = [makeChatplays({
                    plays_wipe_request_id: WIPE_A, plays_wipe_requested_at: null, plays_wiped_at: WIPED,
                    wipe_receipt: RECEIPT, plays_wipe_receipt: RECEIPT, plays: { wipe_receipt: RECEIPT },
                })];
                return json(200, acceptance(stream));
            };
            try {
                const ack = await postWipe();
                assert.strictEqual(ack.json().wipe_request_id, WIPE_A);
                const waiting = pollWipe();
                await gate.entered.promise;
                gate.release.resolve();
                const completed = await waiting;
                assert.deepStrictEqual(tracked(completed.json().agent), [WIPE_A, null, WIPED]);
                checkPrivate(completed);

                // If two polls complete out of order, each identifies its own snapshot;
                // the older pending response must not borrow the newer confirmed stamp.
                live.streams = [makeChatplays({ plays_wipe_request_id: WIPE_A, plays_wipe_requested_at: REQUESTED, plays_wiped_at: WIPED })];
                const secondGate = { entered: deferred(), release: deferred() };
                live.pollGate = secondGate;
                const older = pollWipe();
                try {
                    await secondGate.entered.promise;
                    live.streams = [makeChatplays({ plays_wipe_request_id: WIPE_A, plays_wipe_requested_at: null, plays_wiped_at: WIPED })];
                    const newer = await pollWipe();
                    assert.deepStrictEqual(tracked(newer.json().agent), [WIPE_A, null, WIPED]);
                } finally { secondGate.release.resolve(); }
                assert.deepStrictEqual(tracked((await older).json().agent), [WIPE_A, REQUESTED, null]);
            } finally {
                gate.release.resolve();
                live.pollGate = null;
                live.wipeReply = null;
                live.wipeDispatched = false;
            }
        });

        await check('GET never treats historical, invalid or incomplete wipe fields as a current confirmation', async () => {
            const cases = [
                [{ plays_wipe_request_id: WIPE_B, plays_wipe_requested_at: REQUESTED, plays_wiped_at: WIPED }, [WIPE_B, REQUESTED, null]],
                [{ plays_wipe_request_id: WIPE_A, plays_wipe_requested_at: null, plays_wiped_at: '2026-12-20 10:00:01' }, [WIPE_A, null, WIPED]],
                [{ plays_wiped_at: WIPED }, [null, null, null]],
                [{ plays_wipe_requested_at: REQUESTED, plays_wiped_at: WIPED }, [null, null, null]],
                [{ plays_wipe_request_id: RECEIPT, plays_wipe_requested_at: null, plays_wiped_at: WIPED }, [null, null, null]],
                [{ plays_wipe_request_id: WIPE_A, plays_wiped_at: WIPED }, [null, null, null]],
                [{ plays_wipe_request_id: WIPE_A, plays_wipe_requested_at: 'not a timestamp', plays_wiped_at: WIPED }, [null, null, null]],
                [{ plays_wipe_request_id: WIPE_A, plays_wipe_requested_at: null, plays_wiped_at: 'not a timestamp' }, [null, null, null]],
            ];
            for (const [row, expected] of cases) {
                live.streams = [makeChatplays({ ...row, plays_wipe_receipt: RECEIPT })];
                const r = await pollWipe();
                assert.strictEqual(r.status, 200, r.text);
                assert.deepStrictEqual(tracked(r.json().agent), expected);
                checkPrivate(r);
            }
        });

        await check('ordinary legacy acceptance has no tracking ID; transport, malformed ack and wrong-stream ack stay unknown', async () => {
            live.streams = [makeChatplays({ plays_wiped_at: WIPED })];
            live.wipeReply = ({ stream, json }) => json(200, acceptance(stream, { wipe_request_id: undefined }));
            const legacy = await postWipe();
            assert.strictEqual(legacy.status, 200, legacy.text);
            assert.deepStrictEqual([legacy.json().outcome, legacy.json().stream_id, legacy.json().wipe_request_id],
                ['accepted', LIVE_ID, null]);
            assert.deepStrictEqual(tracked(legacy.json().agent), [null, null, null]);

            const scenarios = [
                ({ json }) => json(500, { code: 'unavailable', error: 'temporary failure' }),
                ({ json }) => json(408, { code: 'timeout', error: 'request timed out' }),
                ({ json }) => json(202, { outcome: 'unknown' }),
                ({ res }) => { res.writeHead(302, { Location: '/fixture-unexpected-redirect' }); res.end(); },
                ({ json }) => json(200, { ok: true, wipe_request_id: WIPE_A }),
                ({ json }) => json(200, acceptance(SECOND_STREAM_ID)),
                ({ json, stream }) => json(200, acceptance(stream, { wipe_request_id: RECEIPT })),
                ({ json, stream }) => json(200, acceptance(stream, { wipe_request_id: null })),
                ({ res }) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('ordinary malformed reply'); },
                ({ res }) => res.destroy(),
                () => {}, // Hold the loopback socket: Codes' real Live deadline expires.
            ];
            try {
                for (const scenario of scenarios) {
                    live.wipeReply = scenario;
                    const before = calls.filter((c) => c.path.endsWith('/control')).length;
                    const r = await postWipe();
                    assert.strictEqual(r.status, 202, r.text);
                    assert.deepStrictEqual([r.json().outcome, r.json().stream_id, r.json().code],
                        ['unknown', LIVE_ID, 'agent_view.wipe_unknown']);
                    assert.ok(!Object.hasOwn(r.json(), 'wipe_request_id'));
                    assert.strictEqual(calls.filter((c) => c.path.endsWith('/control')).length, before + 1, 'never retry an ambiguous reset');
                    checkPrivate(r);
                }
            } finally { live.wipeReply = null; live.wipeDispatched = false; }
        });

        await check('explicit Live refusal preserves status, safe code and detail, not a receipt', async () => {
            live.streams = [makeChatplays()];
            try {
                for (const status of [403, 404, 409, 429]) {
                    live.wipeReply = ({ json }) => json(status, { code: 'wipe_refused_fixture', error: 'Live refused: ' + RECEIPT, wipe_receipt: RECEIPT });
                    const r = await postWipe();
                    assert.strictEqual(r.status, status, r.text);
                    assert.strictEqual(r.json().code, 'wipe_refused_fixture');
                    assert.match(r.json().detail, /Live refused/);
                    assert.ok(!Object.hasOwn(r.json(), 'wipe_request_id'));
                    checkPrivate(r);
                }
            } finally { live.wipeReply = null; live.wipeDispatched = false; }
        });

        await check('a Live that does not answer is a 502 problem the Dock can ignore', async () => {
            live.fail = true;
            const res = await t.get('/api/v1/me/agent-view', { bearer: t.network.userToken(ada) });
            assert.strictEqual(res.status, 502, res.text);
            assert.strictEqual(res.json().code, 'agent_view.unavailable');
            live.fail = false;
        });

        // ── The Dock token (Companion's one-click sign-in) ─────────
        // Network's Dock issuer and keys, the `agent.view` scope, the person it names: the two read routes
        // accept it. Every write stays the owner's own session.

        await check('a Dock token with agent.view reads the view and the still, as that person', async () => {
            live.streams = [STREAM({ last_frame_url: 'https://openvibe.live/api/streams/agent/' + LIVE_ID + '/frame' })];
            live.authorizations.length = 0;
            const token = t.network.dockToken(ada);
            const res = await t.get('/api/v1/me/agent-view', { bearer: token });
            assert.strictEqual(res.status, 200, res.text);
            const a = res.json().agent;
            assert.strictEqual(a.id, LIVE_ID);
            assert.strictEqual(a.state, 'live');
            assert.strictEqual(a.embed_url, `https://openvibe.live/embed/agent/${LIVE_ID}?vt=wvt_the_view_ticket`);
            for (const auth of live.authorizations) assert.strictEqual(auth, `Bearer ${token}`, 'the Dock token is the person\'s own bearer to Live');

            const frame = await t.get('/api/v1/me/agent-view/frame', { bearer: token });
            assert.strictEqual(frame.status, 200, frame.text);
            assert.deepStrictEqual([...frame.buffer], [...FRAME]);
        });

        await check('a Dock token without agent.view is refused the read', async () => {
            const res = await t.get('/api/v1/me/agent-view', { bearer: t.network.dockToken(ada, { scope: 'dock activity chat.read' }) });
            assert.strictEqual(res.status, 403, res.text);
            assert.strictEqual(res.json().code, 'auth.scope');
            const frame = await t.get('/api/v1/me/agent-view/frame', { bearer: t.network.dockToken(ada, { scope: 'dock' }) });
            assert.strictEqual(frame.status, 403, frame.text);
        });

        await check('a forged or expired Dock token is a 401', async () => {
            const good = t.network.dockToken(ada);
            const [h, p] = good.split('.');
            const forged = `${h}.${p}.${'A'.repeat(342)}`;
            assert.strictEqual((await t.get('/api/v1/me/agent-view', { bearer: forged })).status, 401);
            assert.strictEqual((await t.get('/api/v1/me/agent-view', { bearer: t.network.dockToken(ada, { ttl: -120 }) })).status, 401);
            const notDock = t.network.userToken(ada);
            assert.strictEqual((await t.get('/api/v1/me/agent-view', { bearer: notDock })).status, 200, 'a normal session still reads');
        });

        await check('every write route refuses a Dock token with a plain reason', async () => {
            const before = calls.length;
            for (const what of ['pause', 'curtain', 'mute', 'end', 'wipe']) {
                const res = await t.get(`/api/v1/me/agent-view/${what}`, { bearer: t.network.dockToken(ada), method: 'POST', json: {} });
                assert.strictEqual(res.status, 403, `${what}: ${res.text}`);
                assert.strictEqual(res.json().code, 'auth.read_only', what);
                assert.match(res.json().detail, /openvibe\.codes/, what);
            }
            assert.strictEqual(calls.length, before, 'no control reached Live');
        });
    } finally {
        await t.close();
        server.close();
    }
    done();
})().catch((e) => { process.stdout.write(`${e && e.stack || e}\n`); process.exit(1); });
