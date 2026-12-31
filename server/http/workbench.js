'use strict';
/**
 * The Workbench's shared notes, for our staff only: the API the Companion's staff build talks to, and the same list as
 * pages for a phone or a computer without it.
 *
 *   GET    /api/v1/workbench/me                         who is asking: { subject, name, owner }
 *   GET    /api/v1/workbench/notes                      ?site= &author= &status= (or unfinished) &before= &limit=
 *   GET    /api/v1/workbench/filters                    the sites and people there are notes of
 *   POST   /api/v1/workbench/same                       { url, selectors, except } → unfinished notes on the same thing
 *   GET    /api/v1/workbench/notes/:id                  the note, its pictures, comments and history
 *   PUT    /api/v1/workbench/notes/:id                  { note, revision? } → { id, revision, created }
 *   DELETE /api/v1/workbench/notes/:id
 *   POST   /api/v1/workbench/notes/:id/status           { status: 'done' | 'open' }
 *   POST   /api/v1/workbench/notes/:id/comments         { text }
 *   PUT    /api/v1/workbench/notes/:id/pictures/:pic    the file itself; ?name=
 *   GET, DELETE …/pictures/:pic                         the file itself; gone for good
 *   POST   /api/v1/workbench/notes/:id/send             { text? } → on its way, or waiting for the owner; text: the answer to a job
 *   POST   /api/v1/workbench/notes/:id/approve          { revision, comments: the comment_count read, pictures: the pictures_version read }; the owner
 *   POST   /api/v1/workbench/notes/:id/back             taken back, or not let go
 *   GET    /api/v1/workbench/people, PUT …/people/:subject { direct }   who sends without asking; the owner
 *   POST   /api/v1/workbench/helper/claim               the helper on the owner's computer, with its own key: the next note
 *   POST   /api/v1/workbench/helper/notes/:id           { claim, state, job?, pull_request?, text? }
 *   GET    /api/v1/workbench/helper/notes/:id/pictures/:pic   (header x-workbench-claim)
 *   GET, PUT /api/v1/workbench/settings                  { live: 'off' | 'owner' | 'staff' }: who may link a tab to an agent; the owner sets it
 *   POST   /api/v1/workbench/link                       { note, tab } → a live link for that one tab (the extension only, server/domain/workbench-live.js)
 *   PUT    /api/v1/workbench/link/:id                   { tab, page?, marks? } at least every 20 s; DELETE …/link/:id ends it
 *   GET    /api/v1/workbench/link/:id/asks              ?after= (long polling): what the agent asked or pointed at
 *   POST   /api/v1/workbench/link/:id/asks/:ask         { on } | { text } | { declined: true }; PUT …/asks/:ask/picture the covered picture
 *   POST   /api/v1/workbench/helper/notes/:id/live      { claim } → the agent's key of the note's live link, once
 *   GET    /api/v1/workbench/live/:id, …/events?after=, …/picture; POST …/ask { kind }   the agent, with that key only
 *   GET    /workbench, /workbench/:id                          the pages; POST /workbench/:id for a comment or its status
 *   GET    /workbench/new                                      a note from a phone: a link, a picture marked by finger; POST without JavaScript
 *
 * One guard stands before every route. It takes the Companion's token (its own issuer, the scope `workbench`; it carries
 * no role on purpose) or a signed-in session, and asks OpenVibe.Network whether that person holds staff.console.access
 * now (server/domain/staff.js). A session's cookie is sent by the browser on its own, so with it a change must come from
 * one of our own pages. No route sends a cross-origin header: a website can neither read an answer nor send a note.
 */
const crypto = require('crypto');
const express = require('express');
const { http } = require('openvibe-contracts');
const { esc } = require('../render/html');
const { asyncRouter } = require('./router');

const SCOPE = 'workbench', CAPABILITY = 'staff.console.access';
const STATUS = { open: 'Open', waiting: 'Waiting for approval', sent: 'Sent', working: 'Being worked on', question: 'Needs an answer', done: 'Done' };
const PER_MINUTE = 240;

function createWorkbenchRoutes({ config, sso, staff, workbench, shell, now = Date.now, log = console }) {
    const api = asyncRouter(), page = asyncRouter();
    const origin = new URL(config.baseUrl).origin;
    const problem = (req, res, status, code, detail, more) => http.sendProblem(res, status, code, { detail, ctx: req.ov, ...(more || {}) });
    const bearerOf = (req) => { const h = String(req.get('authorization') || ''); return h.startsWith('Bearer ') ? h.slice(7).trim() : ''; };
    const counts = new Map();
    function tooMany(subject) {
        const minute = Math.floor(now() / 60000), c = counts.get(subject);
        if (!c || c.minute !== minute) { if (counts.size > 500) counts.clear(); counts.set(subject, { minute, n: 1 }); return false; }
        return ++c.n > PER_MINUTE;
    }

    /** → the staff member, or { status, code, detail }. */
    async function who(req) {
        const token = bearerOf(req);
        let subject = null;
        if (token) {
            const v = await sso.dockViewer(token, SCOPE);
            if (!v.viewer) return { status: v.status, code: v.code, detail: v.status === 403 ? 'sign in to the Workbench again: this sign-in was not for it' : 'sign in first' };
            subject = v.viewer.subject;
        } else if (req.viewer && req.viewer.kind === 'user' && req.viewer.subject) {
            if (!['GET', 'HEAD'].includes(req.method) && req.get('origin') !== origin) return { status: 403, code: 'cross_site', detail: 'a change comes from one of our own pages' };
            subject = req.viewer.subject;
        } else return { status: 401, code: 'auth.required', detail: 'sign in first' };
        let s;
        try { s = await staff.of(subject); } catch (e) { log.warn(`[workbench] ${String(e && e.message).slice(0, 160)}`); return { status: 503, code: 'staff.unavailable', detail: 'OpenVibe.Network did not say who is staff; try again in a moment' }; }
        if (!s || !s.can(CAPABILITY)) return { status: 403, code: 'workbench.staff_only', detail: 'The Workbench is for our staff' };
        if (tooMany(subject)) return { status: 429, code: 'rate_limited', detail: 'too many requests in this minute' };
        return { staff: s };
    }

    /**
     * The helper has no person's sign-in: a key of its own that opens the three routes below and nothing else, compared
     * by its hash. It never comes from a browser, so a request with an Origin or a cookie is not the helper.
     */
    const helper = asyncRouter(), hash = (v) => crypto.createHash('sha256').update(v).digest();
    helper.use((req, res, next) => {
        res.set('Cache-Control', 'private, no-store');
        const token = bearerOf(req), want = config.workbenchHelperSha256;
        if (!want || !token || req.get('origin') || req.get('cookie') || !crypto.timingSafeEqual(hash(token), Buffer.from(want, 'hex'))) return problem(req, res, 404, 'not_found', 'there is nothing here');
        if (tooMany('helper')) return problem(req, res, 429, 'rate_limited', 'too many requests in this minute');
        return next();
    });
    api.use('/workbench/helper', helper);

    /**
     * The agent in a live link: only the key of that one link, which the helper handed to the job, and like the helper
     * never from a browser. Anything else is the 404 of an address that is not there; the four routes are all there is.
     */
    const agent = asyncRouter();
    agent.use((req, res, next) => {
        res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
        if (req.get('origin') || req.get('cookie') || !bearerOf(req).startsWith('wbl_')) return problem(req, res, 404, 'not_found', 'there is nothing here');
        return next();
    });
    const asAgent = (fn) => run(async (req, res) => { req.link = await workbench.live.agent(req.params.id, bearerOf(req)); return fn(req, res); });
    api.use('/workbench/live', agent);

    api.use('/workbench', async (req, res, next) => {
        res.set({ 'Cache-Control': 'private, no-store', Vary: 'Authorization, Cookie' });
        const w = await who(req);
        if (!w.staff) return problem(req, res, w.status, w.code, w.detail);
        req.staff = w.staff;
        return next();
    });
    /** A refusal the rules made is said as it is; anything else is ours and says nothing. */
    const run = (fn) => async (req, res, next) => {
        try { return await fn(req, res); } catch (e) {
            if (!e || !e.code || !Number.isInteger(e.status)) return next(e);
            return problem(req, res, e.status, e.code, e.message, e.revision ? { extensions: { revision: e.revision } } : null);
        }
    };
    const json = express.json({ limit: '400kb' }), small = express.json({ limit: '40kb' });
    const file = express.raw({ type: ['image/webp', 'image/png', 'image/jpeg'], limit: '10mb' });
    api.get('/workbench/me', run((req, res) => res.json({ subject: req.staff.subject, name: req.staff.name, owner: req.staff.owner })));
    api.get('/workbench/notes', run(async (req, res) => res.json(await workbench.list(req.query))));
    api.get('/workbench/filters', run(async (_req, res) => res.json(await workbench.filters())));
    api.post('/workbench/same', small, run(async (req, res) => res.json(await workbench.same((req.body || {}).url, (req.body || {}).selectors, (req.body || {}).except))));
    api.get('/workbench/notes/:id', run(async (req, res) => res.json(await workbench.read(req.staff, req.params.id))));
    api.put('/workbench/notes/:id', json, run(async (req, res) => { const r = await workbench.save(req.staff, req.params.id, req.body || {}); res.status(r.created ? 201 : 200).json(r); }));
    api.delete('/workbench/notes/:id', run(async (req, res) => res.json(await workbench.remove(req.staff, req.params.id))));
    api.post('/workbench/notes/:id/status', small, run(async (req, res) => res.json(await workbench.setStatus(req.staff, req.params.id, (req.body || {}).status))));
    api.post('/workbench/notes/:id/comments', small, run(async (req, res) => res.status(201).json(await workbench.comment(req.staff, req.params.id, (req.body || {}).text))));
    api.put('/workbench/notes/:id/pictures/:pic', file, run(async (req, res) => {
        const r = await workbench.addPicture(req.staff, req.params.id, req.params.pic, { bytes: Buffer.isBuffer(req.body) ? req.body : null, mime: String(req.get('content-type') || '').split(';')[0].trim(), name: req.query.name });
        res.status(r.created ? 201 : 200).json(r);
    }));
    api.delete('/workbench/notes/:id/pictures/:pic', run(async (req, res) => res.json(await workbench.removePicture(req.staff, req.params.id, req.params.pic))));
    api.get('/workbench/notes/:id/pictures/:pic', run(async (req, res) => {
        const p = await workbench.picture(req.params.id, req.params.pic);
        res.set({ 'Content-Type': p.mime, 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'inline', 'Cross-Origin-Resource-Policy': 'same-origin', 'Content-Security-Policy': "default-src 'none'; sandbox" }).send(p.bytes);
    }));

    /** What the sender had before them, when they say it (the note's revision, its comment_count, its pictures_version). */
    const readOf = (b) => (b && b.revision !== undefined ? { revision: b.revision, comments: b.comments, pictures: b.pictures } : undefined);
    api.post('/workbench/notes/:id/send', small, run(async (req, res) => res.json(await workbench.send.ask(req.staff, req.params.id, { text: (req.body || {}).text, read: readOf(req.body) }))));
    api.post('/workbench/notes/:id/approve', small, run(async (req, res) => res.json(await workbench.send.approve(req.staff, req.params.id, (req.body || {}).revision, (req.body || {}).comments, (req.body || {}).pictures))));
    api.post('/workbench/notes/:id/back', small, run(async (req, res) => res.json(await workbench.send.takeBack(req.staff, req.params.id))));
    const team = async () => (await staff.all()).filter((s) => s.can(CAPABILITY));
    api.get('/workbench/people', run(async (_req, res) => res.json({ people: await workbench.send.people(await team()) })));
    api.put('/workbench/people/:subject', small, run(async (req, res) => {
        if (typeof (req.body || {}).direct !== 'boolean') return problem(req, res, 422, 'workbench.direct', 'direct is true or false');
        return res.json(await workbench.send.setDirect(req.staff, (await team()).find((s) => s.subject === req.params.subject), req.body.direct));
    }));

    // ── The live link ───────────────────────────────────────────────────────────────────────────────────────────────
    api.get('/workbench/settings', run(async (_req, res) => res.json({ live: await workbench.live.setting() })));
    api.put('/workbench/settings', small, run(async (req, res) => res.json(await workbench.live.setSetting(req.staff, (req.body || {}).live))));
    // The person's own extension starts it and answers it, with its Workbench sign-in; never a page of ours with a cookie.
    // A long poll ends when its caller hangs up, so a dropped connection never holds one of the few waiting places.
    const gone = (res) => { const c = new AbortController(); res.on('close', () => c.abort()); return c.signal; };
    const tab = (req, res, next) => (bearerOf(req) ? next() : problem(req, res, 403, 'workbench.live_extension', 'a tab is linked from the Workbench in the extension'));
    const picture = express.raw({ type: ['image/webp', 'image/png', 'image/jpeg'], limit: '2mb' });   // nginx takes 2 MB
    api.post('/workbench/link', tab, small, run(async (req, res) => res.status(201).json(await workbench.live.start(req.staff, req.body || {}))));
    api.put('/workbench/link/:id', tab, json, run(async (req, res) => res.json(await workbench.live.beat(req.staff, req.params.id, req.body || {}))));
    api.delete('/workbench/link/:id', tab, run(async (req, res) => res.json(workbench.live.stop(req.staff, req.params.id))));
    api.get('/workbench/link/:id/asks', tab, run(async (req, res) => res.json(await workbench.live.tabEvents(req.staff, req.params.id, req.query.after, undefined, gone(res)))));
    api.post('/workbench/link/:id/asks/:ask', tab, small, run(async (req, res) => res.json(await workbench.live.answer(req.staff, req.params.id, req.params.ask, req.body || {}))));
    api.put('/workbench/link/:id/asks/:ask/picture', tab, picture, run(async (req, res) => res.json(await workbench.live.answer(req.staff, req.params.id, req.params.ask,
        { bytes: Buffer.isBuffer(req.body) ? req.body : null, mime: String(req.get('content-type') || '').split(';')[0].trim() }))));
    agent.get('/:id', asAgent((req, res) => res.json(workbench.live.state(req.link))));
    agent.get('/:id/events', asAgent(async (req, res) => res.json(await workbench.live.events(req.link, 'agent', req.query.after, undefined, gone(res)))));
    agent.post('/:id/ask', small, asAgent(async (req, res) => res.status(201).json(await workbench.live.ask(req.link, req.body || {}))));
    agent.get('/:id/picture', asAgent(async (req, res) => {
        const p = await workbench.live.picture(req.link);
        res.set({ 'Content-Type': p.mime, 'Content-Disposition': 'inline', 'Content-Security-Policy': "default-src 'none'; sandbox" }).send(p.bytes);
    }));
    agent.use((req, res) => problem(req, res, 404, 'not_found', 'there is nothing here'));

    helper.post('/notes/:id/live', small, run(async (req, res) => res.json(await workbench.live.hand(req.params.id, (req.body || {}).claim))));
    helper.post('/claim', run(async (_req, res) => res.json({ note: await workbench.send.claim() })));
    helper.post('/notes/:id', small, run(async (req, res) => res.json(await workbench.send.report(req.params.id, req.body || {}))));
    helper.get('/notes/:id/pictures/:pic', run(async (req, res) => {
        const file = await workbench.send.claimed(req.params.id, req.get('x-workbench-claim'), req.params.pic);
        const p = await workbench.picture(req.params.id, req.params.pic, file);
        res.set({ 'Content-Type': p.mime, 'X-Content-Type-Options': 'nosniff' }).send(p.bytes);
    }));

    // ── The pages ───────────────────────────────────────────────────────────────────────────────────────────────────
    const when = (t) => `<time datetime="${esc(t)}">${esc(new Date(t).toISOString().slice(0, 16).replace('T', ' '))}</time>`;
    const badge = (s) => `<span class="wb-status is-${esc(s)}">${esc(STATUS[s] || s)}</span>`;
    async function guard(req, res) {
        if (!req.viewer || req.viewer.kind !== 'user') { res.redirect(303, `/auth/login?next=${encodeURIComponent(req.originalUrl)}`); return null; }
        const w = await who(req);
        if (w.staff) return w.staff;
        shell(req, res, { status: w.status, title: 'Workbench', body: `<div class="c4"><main class="c4-main"><h1>Workbench</h1><p>${esc(w.detail)}</p></main></div>`, css: ['css/c4.css'], here: '/workbench' });
        return null;
    }
    /** The way out to our agents, as one plain part of the note's page. */
    function sending(me, n) {
        const form = (inner) => `<form method="post" action="/workbench/${esc(n.id)}" class="wb-write">${inner}</form>`;
        const press = (what, label, quiet) => `<button class="c4-button${quiet ? ' c4-button-light' : ''}" type="submit" name="do" value="${what}">${label}</button>`;
        const pr = n.pull_request ? `<p><a href="${esc(n.pull_request)}" rel="noopener noreferrer">The pull request</a></p>` : '';
        if (!n.repository) return n.may_change ? '<p class="wb-meta">This website is not ours: the note stays here as a reference and is not sent.</p>' : '';
        const read = `<input type="hidden" name="revision" value="${n.revision}"><input type="hidden" name="comments" value="${n.comment_count}"><input type="hidden" name="pictures" value="${esc(n.pictures_version)}">`;
        const say = (label, button) => form(`${read}<label for="answer">${label}</label><textarea id="answer" name="text" rows="3" maxlength="4000" required></textarea>${press('send', button)}`);
        let inner = '';
        if (n.status === 'waiting') inner = me.owner ? form(`${read}${press('approve', 'Let it go to our agents')} ${press('back', 'Do not send it', true)}`) : `<p>It goes to our agents once the owner lets it go.</p>${n.may_change ? form(press('back', 'Take it back', true)) : ''}`;
        else if (n.status === 'sent') inner = `<p>On its way: an agent takes it as soon as one is free.</p>${n.may_change ? form(press('back', 'Take it back', true)) : ''}`;
        else if (n.status === 'working') inner = '<p>An agent is working on it. What it finds or changes comes back here.</p>';
        else if (n.may_send && (n.started || n.status === 'question')) inner = n.status === 'question' ? say('Your answer to the agents', 'Send the answer') : say('Not right? Say what is wrong', 'Send it back');
        else if (n.may_send && n.status === 'open') inner = form(read + press('send', n.sends_at_once ? 'Send to our agents' : 'Ask to send it to our agents'));
        return inner || pr ? `<h2>Our agents</h2>${pr}${inner}` : '';
    }
    /** Where the marks most likely come from: a guess Codes made from the names on the page (server/domain/workbench-files.js). */
    const at = (f) => `${esc(f.repository.split('/')[1])} <code>${esc(f.file)}${f.line ? `:${Number(f.line)}` : ''}</code>`;
    function guess(found) {
        if (!found) return '';
        if (!found.files.length) return found.problem ? `<p class="wb-meta">Which file draws it: ${esc(found.problem)}.</p>` : '';
        return `<h2>Most likely from</h2><p class="wb-meta">A guess from the names on the page, best first.</p><ol class="wb-found">${found.files.map((f) => `<li>${f.url ? `<a href="${esc(f.url)}" rel="noopener noreferrer">${at(f)}</a>` : `<span>${at(f)}</span>`}<small>${esc(f.why)}</small></li>`).join('')}</ol>`;
    }
    const css = ['css/c4.css', 'css/workbench.css'];

    /**
     * A note from a phone (/workbench/new). A phone runs no extension, and a tool inside our pages would be in every
     * page's reach, so on a phone the note is written here, on Codes: a link of the page (pasted, or shared with ?url=,
     * ?text=, ?title=), a picture with marks drawn on it by finger (public/js/workbench-new.js), and the note. It is
     * the same note as the extension's, through the same API. For anybody but our staff it is a page that does not
     * exist: the very 404 of any other address, and a post from another site's page is one too.
     */
    const NOTE_ID = /^nt_[0-9a-z]{8,40}$/, newId = () => `nt_${crypto.randomBytes(10).toString('hex')}`;
    const linkIn = (v) => { const m = /https?:\/\/[^\s<>"'`]+/i.exec(String(v || '')); return m ? m[0].slice(0, 2000) : ''; };
    const TOOLS = [['box', 'Box'], ['arrow', 'Arrow'], ['draw', 'Line'], ['pin', 'Pin'], ['words', 'Words']];
    page.use('/workbench/new', async (req, res, next) => {
        const w = req.viewer && req.viewer.kind === 'user' ? await who(req) : {};
        if (!w.staff) return next('router');
        req.staff = w.staff;
        res.set({ 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex' });
        return next();
    });
    page.get('/workbench/new', (req, res) => {
        // A shared page's title is the page's words: it stays the page's, never the writer's, and the rest of a shared text is not kept.
        const q = req.query, url = linkIn(q.url) || linkIn(q.text), error = String(q.error || '').slice(0, 200);
        const light = 'class="c4-button c4-button-light"';
        shell(req, res, { title: 'Mark a page', css, scripts: ['js/workbench-new.js'], here: '/workbench', body: `<div class="c4"><main class="c4-main wb wb-new">
<p><a href="/workbench">All notes</a></p><h1>Mark a page</h1>
<form method="post" action="/workbench/new" class="wb-write" data-wb-new><input type="hidden" name="id" value="${newId()}"><input type="hidden" name="title" value="${esc(String(q.title || '').slice(0, 300))}">
<label for="wb-url">Link to the page</label><input id="wb-url" name="url" type="url" inputmode="url" autocomplete="off" required maxlength="2000" value="${esc(url)}" placeholder="https://openvibe.live/">
<p class="wb-meta">A link to one of our sites can go to our agents. Any other site is kept as a reference.</p><p class="wb-meta" data-wb-same hidden></p>
<div class="wb-draw" data-wb-draw hidden><div class="wb-tools"><label ${light} for="wb-pic">Add a picture</label><input id="wb-pic" class="c4-sr-only" type="file" accept="image/png,image/jpeg,image/webp"><button type="button" ${light} data-act="none" hidden>No picture</button></div>
<div class="wb-tools" role="toolbar" aria-label="Draw on the picture" data-wb-tools hidden>${TOOLS.map(([k, l], i) => `<button type="button" ${light} data-tool="${k}" aria-pressed="${i === 0}">${l}</button>`).join('')}<button type="button" ${light} data-act="undo" disabled>Undo</button><button type="button" ${light} data-act="redo" disabled>Redo</button></div>
<canvas class="wb-canvas" role="img" aria-label="The picture: draw on it with a finger" hidden></canvas><ol class="wb-marks" data-wb-marks></ol></div>
<label for="wb-text">What is wrong</label><textarea id="wb-text" name="text" rows="4" maxlength="4000"></textarea>
<label for="wb-use">Another site? What should we do with it</label><textarea id="wb-use" name="use" rows="2" maxlength="4000"></textarea>
<p class="notice c4-notice c4-notice-bad" role="alert" data-wb-error${error ? '' : ' hidden'}>${esc(error)}</p><button class="c4-button" type="submit">Save the note</button></form>
</main></div>` });
    });
    /** Without JavaScript: the link and the words, no picture. With it, the page saves through the API above. */
    page.post('/workbench/new', express.urlencoded({ extended: false, limit: '40kb' }), async (req, res) => {
        const b = req.body || {}, id = NOTE_ID.test(String(b.id)) ? b.id : newId();
        const again = (why) => res.redirect(303, `/workbench/new?${new URLSearchParams({ url: linkIn(b.url), title: String(b.title || '').slice(0, 300), error: why })}`);
        if (!String(b.text || '').trim() && !String(b.use || '').trim()) return again('Write what is wrong first');
        try {
            await workbench.save(req.staff, id, { note: { at: new Date(now()).toISOString(), text: b.text, want: '', use: b.use, page: { url: linkIn(b.url), title: String(b.title || '').slice(0, 300) }, marks: [] } });
        } catch (e) { if (!e || !e.code || !Number.isInteger(e.status)) throw e; return again(e.message); }
        res.redirect(303, `/workbench/${id}`);
    });
    page.use('/workbench', (_req, res, next) => { res.set({ 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex' }); next(); });
    page.get('/workbench', async (req, res) => {
        if (!await guard(req, res)) return;
        const q = { site: String(req.query.site || ''), author: String(req.query.author || ''), status: Object.hasOwn(STATUS, String(req.query.status)) || req.query.status === 'all' ? String(req.query.status) : 'unfinished', before: req.query.before };
        const [l, f] = [await workbench.list({ ...q, status: q.status === 'all' ? undefined : q.status }), await workbench.filters()];
        const pick = (name, label, rows, value) => `<label>${label}<select name="${name}">${rows.map(([v, t]) => `<option value="${esc(v)}"${v === value ? ' selected' : ''}>${esc(t)}</option>`).join('')}</select></label>`;
        const more = l.next ? `<p><a class="c4-button" href="/workbench?${esc(new URLSearchParams({ site: q.site, author: q.author, status: q.status, before: l.next }).toString())}">Older notes</a></p>` : '';
        shell(req, res, { title: 'Workbench', css, here: '/workbench', body: `<div class="c4"><main class="c4-main wb">
<h1>Workbench</h1><p>What our staff marked, on every site. <a href="/workbench/new">Mark a page from a phone</a> · <a href="/workbench/people">Who sends without asking</a></p>
<form class="wb-filters" method="get" action="/workbench">${pick('site', 'Site', [['', 'Every site'], ...f.sites.map((s) => [s.site, `${s.site} (${s.notes})`])], q.site)}${pick('author', 'Person', [['', 'Everybody'], ...f.people.map((p) => [p.subject, `${p.name} (${p.notes})`])], q.author)}${pick('status', 'Status', [['unfinished', 'Not done'], ['all', 'All'], ...Object.entries(STATUS)], q.status)}<button class="c4-button" type="submit">Show</button></form>
${l.notes.length ? `<ul class="wb-notes">${l.notes.map((n) => `<li><a href="/workbench/${esc(n.id)}"><b>${esc(n.title)}</b><small>${esc(n.site)} · ${esc(n.author.name)} · ${n.marks} ${n.marks === 1 ? 'mark' : 'marks'}${n.comments ? ` · ${n.comments} ${n.comments === 1 ? 'comment' : 'comments'}` : ''} · ${when(n.updated_at)}</small>${n.likely ? `<small class="wb-likely">Most likely ${at(n.likely)}</small>` : ''}</a>${badge(n.status)}</li>`).join('')}</ul>${more}` : '<p>No notes here yet. Open a page, press Alt+Shift+M and mark something.</p>'}
</main></div>` });
    });
    page.get('/workbench/people', async (req, res) => {
        const me = await guard(req, res);
        if (!me) return;
        const rows = await workbench.send.people(await team()), error = String(req.query.error || '').slice(0, 200);
        shell(req, res, { title: 'Who sends without asking', css, here: '/workbench', body: `<div class="c4"><main class="c4-main wb">
<p><a href="/workbench">All notes</a></p><h1>Who sends without asking</h1>
${error ? `<p class="notice c4-notice c4-notice-bad" role="alert">${esc(error)}</p>` : ''}<p>Everybody on our staff can ask to send a note to our agents. It goes at once for the owner and for the people switched on here; for everybody else the owner lets each note go.</p>
<ul class="wb-notes">${rows.map((p) => `<li><span class="wb-person"><b>${esc(p.name)}</b><small>${p.owner ? 'The owner' : p.direct ? 'Sends at once' : 'Asks first'}</small></span>${me.owner && !p.owner ? `<form method="post" action="/workbench/people"><input type="hidden" name="subject" value="${esc(p.subject)}"><button class="c4-button" type="submit" name="direct" value="${p.direct ? '0' : '1'}">${p.direct ? 'Ask first again' : 'Let them send'}</button></form>` : ''}</li>`).join('')}</ul>
</main></div>` });
    });
    page.post('/workbench/people', express.urlencoded({ extended: false, limit: '4kb' }), async (req, res) => {
        const me = await guard(req, res);
        if (!me) return;
        const b = req.body || {};
        try { await workbench.send.setDirect(me, (await team()).find((s) => s.subject === b.subject), b.direct === '1'); } catch (e) {
            if (!e || !e.code || !Number.isInteger(e.status)) throw e;
            return res.redirect(303, `/workbench/people?error=${encodeURIComponent(e.message)}`);
        }
        res.redirect(303, '/workbench/people');
    });
    page.get('/workbench/:id', async (req, res) => {
        const me = await guard(req, res);
        if (!me) return;
        let n;
        try { n = await workbench.read(me, req.params.id); } catch (e) { if (e.status !== 404) throw e; shell(req, res, { status: 404, title: 'No such note', css, here: '/workbench', body: '<div class="c4"><main class="c4-main"><h1>No such note</h1><p><a href="/workbench">All notes</a></p></main></div>' }); return; }
        const said = (t) => (t && t.trim() ? `<p class="wb-said">${esc(t)}</p>` : ''), error = String(req.query.error || '').slice(0, 200);
        const mark = (m) => `<li><span class="wb-n">${m.n}</span><div>${said(m.words) || ''}<code>${esc((m.on && (m.on.selector || m.on.name)) || 'the page')}</code>${m.on && m.on.text ? `<blockquote title="Copied from the page">${esc(m.on.text)}</blockquote>` : ''}</div></li>`;
        shell(req, res, { title: n.title, css, here: '/workbench', body: `<div class="c4"><main class="c4-main wb">
<p><a href="/workbench">All notes</a></p><h1>${esc(n.title)}</h1>
<p class="wb-meta">${badge(n.status)} ${esc(n.author.name)} · ${when(n.created_at)} · <a href="${esc(n.url)}" rel="noopener noreferrer nofollow">${esc(n.site)}</a>${n.repository ? ` · <a href="https://github.com/${esc(n.repository)}">${esc(n.repository.split('/')[1])}</a>` : ''}</p>
${error ? `<p class="notice c4-notice c4-notice-bad" role="alert">${esc(error)}</p>` : ''}${said(n.note.text)}${n.note.want ? `<h2>What it should be instead</h2>${said(n.note.want)}` : ''}${n.note.use ? `<h2>What to do with it</h2>${said(n.note.use)}` : ''}
${n.pictures.length ? `<div class="wb-pictures">${n.pictures.map((p) => `<a href="/api/v1/workbench/notes/${esc(n.id)}/pictures/${esc(p.id)}"><img src="/api/v1/workbench/notes/${esc(n.id)}/pictures/${esc(p.id)}" alt="${esc(p.name)}" loading="lazy"></a>`).join('')}</div>` : ''}
${n.note.marks.length ? `<h2>Marks</h2><ol class="wb-marks">${n.note.marks.map(mark).join('')}</ol>` : ''}${guess(n.found)}
<h2>Comments</h2>${n.comments.length ? `<ul class="wb-comments">${n.comments.map((c) => `<li><b>${esc(c.author.name)}</b> <small>${when(c.at)}</small>${said(c.text)}</li>`).join('')}</ul>` : '<p>Nobody said anything yet.</p>'}
<form method="post" action="/workbench/${esc(n.id)}" class="wb-write"><label for="text">Your comment</label><textarea id="text" name="text" rows="3" maxlength="4000" required></textarea><button class="c4-button" type="submit" name="do" value="comment">Comment</button></form>
${sending(me, n)}
${n.may_change ? `<form method="post" action="/workbench/${esc(n.id)}"><button class="c4-button" type="submit" name="do" value="${n.status === 'done' ? 'open' : 'done'}">${n.status === 'done' ? 'Open it again' : 'Mark as done'}</button></form>` : ''}
<details class="wb-history"><summary>What happened</summary><ul>${n.history.map((h) => `<li>${when(h.at)} ${esc(h.who)} ${esc(h.what)}</li>`).join('')}</ul></details>
</main></div>` });
    });
    page.post('/workbench/:id', express.urlencoded({ extended: false, limit: '40kb' }), async (req, res) => {
        const me = await guard(req, res);
        if (!me) return;
        const b = req.body || {}, back = `/workbench/${encodeURIComponent(req.params.id)}`;
        try {
            if (b.do === 'comment') await workbench.comment(me, req.params.id, b.text);
            else if (b.do === 'send') await workbench.send.ask(me, req.params.id, { text: b.text, read: readOf(b) });
            else if (b.do === 'approve') await workbench.send.approve(me, req.params.id, b.revision, b.comments, b.pictures);
            else if (b.do === 'back') await workbench.send.takeBack(me, req.params.id);
            else await workbench.setStatus(me, req.params.id, b.do);
            res.redirect(303, back);
        } catch (e) { if (!e || !e.code || !Number.isInteger(e.status)) throw e; res.redirect(303, `${back}?error=${encodeURIComponent(e.message)}`); }
    });
    return { api, page };
}

module.exports = { createWorkbenchRoutes, SCOPE, CAPABILITY };
