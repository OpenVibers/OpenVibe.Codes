'use strict';
/**
 * The Workbench's notes, for our staff: kept, listed, commented, closed. Who may call at all is decided before this
 * (server/http/workbench.js, one guard on every route); this file decides what a staff member may do with a note:
 * everybody reads and comments, its writer and the owner change it, close it and delete it.
 *
 * A note comes from the extension as OpenVibe.Extensions' workbench/lib/note.js keeps it. It holds two kinds of text, the
 * writer's (`text`, `want`, `use`, a mark's `words`) and the page's (everything under `page` and a mark's `on`); they are
 * kept apart here as there, and nothing from a page is ever drawn or run as anything but text.
 */
const crypto = require('crypto');
const { createWorkbenchSend } = require('./workbench-send');
const { createWorkbenchLive } = require('./workbench-live');
const { bare } = require('./bare-picture');

const ID = /^nt_[0-9a-z]{8,40}$/, PICTURE = /^pic_[0-9a-zA-Z-]{8,60}$/, LEAVING_MS = 5 * 60000;
const KINDS = new Set(['element', 'box', 'arrow', 'draw', 'pin', 'words']);
const STATUSES = ['open', 'waiting', 'sent', 'working', 'question', 'done'];
const MAX = Object.freeze({ marks: 60, text: 4000, words: 1000, json: 300_000, pictures: 20, comment: 4000, page: 50 });
const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
const line = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, n);
const words = (v, n) => String(v == null ? '' : v).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, n);

/** Something from a page, cut to a plain tree: strings, numbers, short lists. No key of ours can be smuggled in by it. */
function plain(v, depth = 0) {
    if (typeof v === 'string') return line(v, 500);
    if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
    if (typeof v === 'boolean' || v === null) return v;
    if (depth > 5 || typeof v !== 'object') return null;
    if (Array.isArray(v)) return v.slice(0, 700).map((x) => plain(x, depth + 1));
    return Object.fromEntries(Object.entries(v).slice(0, 40).filter(([k]) => /^[A-Za-z][A-Za-z0-9]{0,30}$/.test(k)).map(([k, x]) => [k, plain(x, depth + 1)]));
}

/** The address a note is about: http(s), without a sign-in in it. */
function pageOf(page) {
    let u;
    try { u = new URL(String(page && page.url)); } catch { throw fail(422, 'workbench.page', 'a note needs the address of its page'); }
    if (!/^https?:$/.test(u.protocol) || u.href.length > 2000) throw fail(422, 'workbench.page', 'a note is about a web page');
    u.username = ''; u.password = '';
    return { ...plain(page), url: u.href };
}

/** What a mark is on, as a key other notes can share: the site and the element, and the page too when it is only a tag. */
function placesOf(url, marks) {
    const u = new URL(url), out = new Set();
    for (const m of marks) {
        const s = m.on && m.on.selector;
        if (s) out.add(`${u.hostname} ${/[.#[]/.test(s) ? '' : u.pathname}${s}`.slice(0, 400));
    }
    return [...out].slice(0, MAX.marks);
}

function clean(input) {
    const n = input && typeof input === 'object' ? input : {};
    if (JSON.stringify(n).length > MAX.json) throw fail(413, 'workbench.too_big', 'that note is too big');
    if (!Array.isArray(n.marks) || n.marks.length > MAX.marks) throw fail(422, 'workbench.marks', `a note holds up to ${MAX.marks} marks`);
    const page = pageOf(n.page), seen = new Set();
    const marks = n.marks.map((m) => {
        const id = String((m && m.id) || ''), num = Number(m && m.n);
        if (!/^[a-z0-9]{1,40}$/i.test(id) || seen.has(id) || !KINDS.has(m.kind) || !Number.isInteger(num) || num < 1 || num > 9999) throw fail(422, 'workbench.marks', 'one of the marks is not one');
        seen.add(id);
        return { id, n: num, kind: m.kind, words: words(m.words, MAX.words), on: m.on ? plain(m.on) : null, geo: m.geo ? plain(m.geo) : null, gone: m.gone === true };
    });
    const at = Date.parse(n.at);
    const note = { at: new Date(Number.isFinite(at) && at < Date.now() + 86400000 ? at : Date.now()).toISOString(), text: words(n.text, MAX.text), want: words(n.want, MAX.text), use: words(n.use, MAX.text), page, marks };
    const first = [note.text, ...marks.map((m) => m.words), note.use, note.want].map((t) => t.trim().split('\n')[0]).find(Boolean);
    return { note, title: line(first, 140) || `${marks.length} ${marks.length === 1 ? 'mark' : 'marks'}`, site: new URL(page.url).hostname, places: placesOf(page.url, marks) };
}

function createWorkbench({ store, media, repositoryOf = () => null, files = null, staffOf = async () => null, staffAll = async () => [], now = Date.now, log = console }) {
    const { db } = store;
    const logged = (who, noteId, what, detail) => db.exec('INSERT INTO workbench_log (at, actor, actor_name, note_id, what, detail) VALUES ($1, $2, $3, $4, $5, $6)', [now(), who.subject, who.name, noteId, what, detail ? line(detail, 300) : null]);
    const mayChange = (who, row) => who.owner || row.author === who.subject;
    const summary = (r) => ({ id: r.id, title: r.title, site: r.site, repository: r.repository, likely: likely(r.likely), url: r.url, status: r.status, pull_request: r.pull_request || null, revision: r.revision, author: { subject: r.author, name: r.author_name }, marks: Number(r.marks) || 0, comments: Number(r.comments) || 0, created_at: new Date(Number(r.created_at)).toISOString(), updated_at: new Date(Number(r.updated_at)).toISOString() });
    const COUNTS = 'jsonb_array_length(n.note->\'marks\') AS marks, (SELECT count(*) FROM workbench_comments c WHERE c.note_id = n.id) AS comments';

    async function found(id) {
        const row = ID.test(String(id)) ? await db.maybe('SELECT * FROM workbench_notes WHERE id = $1', [id]) : null;
        if (!row) throw fail(404, 'workbench.not_found', 'there is no such note');
        return row;
    }

    /** Written on somebody's device, kept there first, sent when it could be: the same note twice is one note. */
    async function save(who, id, body) {
        const r = await saved(who, id, body);
        locate(id).catch((e) => log.warn(`[workbench] the files of a note were not looked for: ${String(e && e.message).slice(0, 160)}`));   // after the answer: a search never holds a save up
        return r;
    }
    async function saved(who, id, { note: input, revision } = {}) {
        if (!ID.test(String(id))) throw fail(422, 'workbench.id', 'that is not a note\'s id');
        const c = clean(input), at = now();
        return await store.tx(async () => {
            const old = await db.maybe('SELECT * FROM workbench_notes WHERE id = $1 FOR UPDATE', [id]);
            if (!old) {
                // Its id was a note somebody deleted: a device that sends it late (a queued change, a retry) does not bring it back.
                if (await db.maybe("SELECT 1 AS x FROM workbench_log WHERE note_id = $1 AND what = 'deleted' LIMIT 1", [id])) throw fail(410, 'workbench.deleted', 'this note was deleted');
                const repository = repositoryOf(c.note.page.url);
                await db.exec(`INSERT INTO workbench_notes (id, author, author_name, site, repository, url, title, note, places, created_at, updated_at, found_key)
                    VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $10, $11)`, [id, who.subject, who.name, c.site, repository, c.note.page.url, c.title, JSON.stringify(c.note), c.places, at, keyOf(c.note, repository)]);
                await logged(who, id, 'wrote', c.title);
                return { id, revision: 1, created: true };
            }
            if (!mayChange(who, old)) throw fail(403, 'workbench.not_yours', 'only its writer and the owner change a note; you can comment on it');
            if (revision !== undefined && Number(revision) !== old.revision) throw Object.assign(fail(409, 'workbench.changed', 'the note was changed somewhere else meanwhile'), { revision: old.revision });
            const same = old.title === c.title && JSON.stringify(sorted(old.note)) === JSON.stringify(sorted(c.note));
            if (same) return { id, revision: old.revision, created: false };
            const repository = repositoryOf(c.note.page.url);
            // Its guess at the files is made again only when what it was made from changed (the marks, the site).
            await db.exec(`UPDATE workbench_notes SET note = $2::jsonb, title = $3, places = $4, url = $5, site = $6, repository = $7, revision = revision + 1, updated_at = $8,
                found = CASE WHEN found_key IS NOT DISTINCT FROM $9 THEN found END, found_key = $9 WHERE id = $1`,
                [id, JSON.stringify(c.note), c.title, c.places, c.note.page.url, c.site, repository, at, keyOf(c.note, repository)]);
            await logged(who, id, 'changed');
            await send.changed(who, old, old.revision + 1, { repository, whole: true });
            return { id, revision: old.revision + 1, created: false };
        });
    }

    async function list({ site, author, status, before, limit } = {}) {
        const n = Math.min(MAX.page, Math.max(1, Number(limit) || 30)), where = [], args = [];
        const add = (sql, v) => { args.push(v); where.push(sql.replace('?', `$${args.length}`)); };
        if (site) add('n.site = ?', line(site, 200));
        if (author) add('n.author = ?', line(author, 60));
        if (status === 'unfinished') where.push("n.status <> 'done'");
        else if (status) { if (!STATUSES.includes(status)) throw fail(422, 'workbench.status', `a status is one of ${STATUSES.join(', ')}`); add('n.status = ?', status); }
        const m = /^(\d{10,16})\.(nt_[0-9a-z]{8,40})$/.exec(String(before || ''));
        if (m) { args.push(Number(m[1]), m[2]); where.push(`(n.updated_at, n.id) < ($${args.length - 1}, $${args.length})`); }
        args.push(n + 1);
        const rows = await db.many(`SELECT n.id, n.author, n.author_name, n.site, n.repository, n.url, n.title, n.status, n.pull_request, n.revision, n.created_at, n.updated_at, n.found->'files'->0 AS likely, ${COUNTS}
            FROM workbench_notes n ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY n.updated_at DESC, n.id DESC LIMIT $${args.length}`, args);
        const page = rows.slice(0, n), end = page[page.length - 1];
        return { notes: page.map(summary), next: rows.length > n ? `${end.updated_at}.${end.id}` : null };
    }

    /** The people and sites there are notes of, for the two filters. */
    async function filters() {
        const [sites, people] = [await db.many('SELECT site, count(*) AS n FROM workbench_notes GROUP BY site ORDER BY n DESC, site LIMIT 100'),
            await db.many('SELECT author, max(author_name) AS name, count(*) AS n FROM workbench_notes GROUP BY author ORDER BY n DESC LIMIT 100')];
        return { sites: sites.map((s) => ({ site: s.site, notes: Number(s.n) })), people: people.map((p) => ({ subject: p.author, name: p.name, notes: Number(p.n) })) };
    }

    async function read(who, id) {
        const row = await found(id);
        // The newest 500 comments, and how many there are: what goes to our agents is always among the newest (send.claim),
        // and a note past 500 can still be let go by somebody who read it (`comment_count` is what that page carries back).
        const [pictures, comments, history] = [await db.many('SELECT id, name, mime, bytes, media_id FROM workbench_pictures WHERE note_id = $1 ORDER BY created_at, id', [id]),
            (await db.many('SELECT id, author, author_name, text, created_at, count(*) OVER () AS n FROM workbench_comments WHERE note_id = $1 ORDER BY created_at DESC, id DESC LIMIT 500', [id])).reverse(),
            await db.many('SELECT at, actor_name, what, detail FROM workbench_log WHERE note_id = $1 ORDER BY id DESC LIMIT 50', [id])];
        const count = comments.length ? Number(comments[0].n) : 0;   // counted by the same read that shows them: one written a moment later is not among the read ones
        return { ...summary({ ...row, likely: foundOf(row.found) ? row.found.files[0] : null, marks: row.note.marks.length, comments: count }), comment_count: count, may_change: mayChange(who, row), may_send: mayChange(who, row) && !!row.repository, sends_at_once: await send.direct(who), started: !!row.job, note: withFound(row), found: foundOf(row.found), pictures_version: send.version(pictures),
            pictures: pictures.map((p) => ({ id: p.id, name: p.name, mime: p.mime, bytes: p.bytes })),
            comments: comments.map((c) => ({ id: c.id, author: { subject: c.author, name: c.author_name }, text: c.text, at: new Date(Number(c.created_at)).toISOString() })),
            history: history.reverse().map((h) => ({ at: new Date(Number(h.at)).toISOString(), who: h.actor_name, what: h.what, detail: h.detail })) };
    }

    /** Notes that are not done and mark the same thing. */
    async function same(url, marks, except) {
        let places;
        try { places = placesOf(pageOf({ url }).url, (Array.isArray(marks) ? marks : []).slice(0, MAX.marks).map((s) => ({ on: { selector: line(s, 400) } }))); } catch { return { notes: [] }; }
        if (!places.length) return { notes: [] };
        const rows = await db.many(`SELECT n.id, n.author, n.author_name, n.site, n.repository, n.url, n.title, n.status, n.pull_request, n.revision, n.created_at, n.updated_at, ${COUNTS}
            FROM workbench_notes n WHERE n.status <> 'done' AND n.places && $1::text[] AND n.id <> $2 ORDER BY n.updated_at DESC LIMIT 10`, [places, String(except || '')]);
        return { notes: rows.map(summary) };
    }

    /**
     * The files a note's marks most likely come from, worked out once per marks (files.keyOf) and kept on the note. Only
     * for a page of ours; a guess Git could not finish is tried again by locateDue, at most three times. A guess kept by
     * an earlier finder (GitHub's, which had no key here: "Codes has no GitHub token to search with") is made again.
     */
    const finding = new Map();
    const keyOf = (note, repository) => (files && repository ? files.keyOf(note, repository) : null);
    const ours = (f) => !files.by || (f && f.by === files.by);
    function locate(id) {
        if (!files) return Promise.resolve(null);
        if (!finding.has(id)) finding.set(id, (async () => {
            const row = await db.maybe('SELECT note, repository, found_key, found FROM workbench_notes WHERE id = $1', [id]);
            if (!row || !row.found_key || !row.repository || (row.found && ours(row.found) && !(row.found.retry_at <= now()))) return row ? row.found : null;
            const out = await files.find(row.note, row.repository), mine = !!row.found && ours(row.found), tries = (mine && row.found.tries) || 0;
            // One kept by an earlier release that found files (#947's own Git finder wrote no `by` either) keeps them until the
            // new one is finished: Git not answering, or this minute spent, never turns a good guess into none.
            const before = !mine && foundOf(row.found) && row.found.files.length ? row.found.files : null;
            if (before && (out.problem || out.later)) out.files = before;
            if (out.later) out.retry_at = now() + 60000;   // this minute was spent: not a failure
            else if (out.problem) { out.tries = tries + 1; if (out.tries < 3) out.retry_at = now() + 10 * 60000; }
            delete out.later;
            await db.exec('UPDATE workbench_notes SET found = $2::jsonb WHERE id = $1 AND found_key = $3', [id, JSON.stringify(out), row.found_key]);
            return out;
        })().finally(() => finding.delete(id)));
        return finding.get(id);
    }
    /** Every minute (index.js): guesses not made yet (the service stopped meanwhile) or to be tried again. */
    async function locateDue() {
        if (!files) return;
        const by = files.by ? 'OR found->>\'by\' IS DISTINCT FROM $2' : '';
        for (const r of await db.many(`SELECT id FROM workbench_notes WHERE found_key IS NOT NULL AND status <> 'done' AND (found IS NULL OR (found->>'retry_at')::bigint < $1 ${by}) ORDER BY updated_at DESC LIMIT 3`, files.by ? [now(), files.by] : [now()])) await locate(r.id);
    }

    /** `most`: how many comments a note may have before this one. An answer a job waits for has no such bound (send.ask), or a full note could never go on. */
    async function comment(who, id, text, { most = 400 } = {}) {
        await found(id);
        const t = words(text, MAX.comment).trim();
        if (!t) throw fail(422, 'workbench.comment', 'write something first');
        const c = { id: `cm_${crypto.randomBytes(12).toString('hex')}` };
        await store.tx(async () => {
            // Stamped under the note's lock, after whatever let it go or answered it: a comment that waited for that lock is
            // later than it, so it never counts as read by whoever let the note go.
            const n = await db.maybe('SELECT approved_at, answered_at FROM workbench_notes WHERE id = $1 FOR UPDATE', [id]);
            if (!n) throw fail(404, 'workbench.not_found', 'there is no such note');
            // A page shows a note's first 500 comments; people stop well before, so what is let go was always all on it.
            if (who.subject !== send.AGENTS.subject && Number((await db.one('SELECT count(*) AS n FROM workbench_comments WHERE note_id = $1', [id])).n) >= most) throw fail(422, 'workbench.comments', 'this note has 400 comments: write a new note');
            c.at = Math.max(now(), Number(n.approved_at || 0) + 1, Number(n.answered_at || 0) + 1);
            await db.exec('INSERT INTO workbench_comments (id, note_id, author, author_name, text, created_at) VALUES ($1, $2, $3, $4, $5, $6)', [c.id, id, who.subject, who.name, t, c.at]);
            await db.exec('UPDATE workbench_notes SET updated_at = $2 WHERE id = $1', [id, c.at]);
            await logged(who, id, 'commented');
        });
        return { id: c.id, author: { subject: who.subject, name: who.name }, text: t, at: new Date(c.at).toISOString() };
    }

    /** Closed or opened again by hand. The other statuses belong to the way out to our agents. */
    async function setStatus(who, id, status) {
        if (status !== 'open' && status !== 'done') throw fail(422, 'workbench.status', 'a person closes a note (done) or opens it again (open)');
        const row = await found(id);
        if (!mayChange(who, row)) throw fail(403, 'workbench.not_yours', 'only its writer and the owner close a note; you can comment on it');
        if (row.status === status) return { id, status };
        await store.tx(async () => {
            await db.exec('UPDATE workbench_notes SET status = $2, updated_at = $3, done_at = $4, claim = NULL, claim_until = NULL, asked_by = NULL, approved_by = NULL, approved_rev = NULL, approved_at = NULL WHERE id = $1', [id, status, now(), status === 'done' ? now() : null]);
            await logged(who, id, status === 'done' ? 'closed' : 'opened again');
        });
        return { id, status };
    }

    async function remove(who, id) {
        const row = await found(id);
        if (!mayChange(who, row)) throw fail(403, 'workbench.not_yours', 'only its writer and the owner delete a note');
        // Its pictures leave Media first; a picture Media did not take away keeps the note, so asking again finishes it. The
        // note goes in the same transaction that sees it has no picture left, and a picture kept meanwhile waits for that
        // lock (addPicture), so none is left behind in Media. While Media is asked no agent is handed the note (outOfNote).
        for (let round = 0; ; round++) {
            const gone = await store.tx(async () => {
                if (!await db.maybe('SELECT id FROM workbench_notes WHERE id = $1 FOR UPDATE', [id])) return true;
                if (await db.maybe('SELECT id FROM workbench_pictures WHERE note_id = $1 LIMIT 1', [id])) return false;
                await db.exec('DELETE FROM workbench_notes WHERE id = $1', [id]);
                await logged(who, id, 'deleted', row.title);
                return true;
            });
            if (gone) return { id, deleted: true };
            if (round >= 3) throw fail(503, 'workbench.media', 'the note\'s pictures could not be taken away now; try again in a moment');
            if (await outOfNote(who, id, { why: 'the note was not deleted', deleting: row.title })) return { id, deleted: true };
        }
    }

    const leaving = () => fail(409, 'workbench.picture', 'that picture is being taken away; send it again in a moment');
    async function addPicture(who, id, pictureId, { bytes: sent, mime, name } = {}) {
        const row = await found(id);
        if (!mayChange(who, row)) throw fail(403, 'workbench.not_yours', 'only its writer and the owner add a picture');
        if (!PICTURE.test(String(pictureId))) throw fail(422, 'workbench.picture', 'that is not a picture\'s id');
        // Read from its bytes, and kept without where and when it was taken (a phone's photo says where: bare-picture.js).
        const bytes = bare(sent, mime);
        if (!bytes) throw fail(415, 'workbench.picture', 'a picture is a whole WebP, PNG or JPEG file');
        const old = await db.maybe('SELECT id, note_id, leaving FROM workbench_pictures WHERE id = $1', [pictureId]);
        if (old) { if (old.note_id !== id) throw fail(409, 'workbench.picture', 'that picture belongs to another note'); if (old.leaving != null) throw leaving(); return { id: pictureId, created: false }; }
        const have = await db.one('SELECT count(*) AS n FROM workbench_pictures WHERE note_id = $1', [id]);
        if (Number(have.n) >= MAX.pictures) throw fail(422, 'workbench.pictures', `a note holds up to ${MAX.pictures} pictures`);
        let put;
        try { put = await media.put({ bytes, mime, name: `${pictureId}.${mime.slice(6)}`, kind: 'screenshot', subject: row.author }); } catch (e) { log.warn(`[workbench] picture not kept: ${String(e && e.message).slice(0, 160)}`); throw fail(503, 'workbench.media', 'the picture could not be kept now; it is still on your device'); }
        // Looked at again now that Media has it: the note may be deleted meanwhile, or the same picture kept by a request
        // sent twice (a retry after a timeout). Then this copy leaves Media again and is never a second, unseen one.
        let created;
        try {
            created = await store.tx(async () => {
                if (!await db.maybe('SELECT id FROM workbench_notes WHERE id = $1 FOR UPDATE', [id])) throw fail(404, 'workbench.not_found', 'there is no such note');
                const twin = await db.maybe('SELECT note_id, leaving FROM workbench_pictures WHERE id = $1', [pictureId]);
                if (twin) { if (twin.note_id !== id) throw fail(409, 'workbench.picture', 'that picture belongs to another note'); if (twin.leaving != null) throw leaving(); return false; }
                const have2 = await db.one('SELECT count(*) AS n FROM workbench_pictures WHERE note_id = $1', [id]);
                if (Number(have2.n) >= MAX.pictures) throw fail(422, 'workbench.pictures', `a note holds up to ${MAX.pictures} pictures`);
                // A picture is part of what goes: like a changed word, it goes only when somebody who may send put it there.
                const held = await db.one('SELECT id, status, revision, repository FROM workbench_notes WHERE id = $1', [id]);
                await send.changed(who, held, held.revision);
                const r = await db.maybe('INSERT INTO workbench_pictures (id, note_id, media_id, owner, name, mime, bytes, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (id) DO NOTHING RETURNING id', [pictureId, id, put.id, row.author, line(name, 80) || 'Picture', mime, bytes.length, now()]);
                if (!r) throw fail(409, 'workbench.picture', 'that picture is being kept by another request; send it again');
                return true;
            });
        } catch (e) { await outOfMedia({ media_id: put.id, owner: row.author }, 'a copy nobody keeps').catch(() => {}); throw e; }
        if (!created) await outOfMedia({ media_id: put.id, owner: row.author }, 'a copy nobody keeps').catch(() => {});
        return { id: pictureId, created };
    }
    /** The object leaves Media; a 404 or 410 is gone already, anything else a 503 and the bytes are still there. */
    async function outOfMedia(p, why) {
        try { await media.remove(p.media_id, p.owner); } catch (e) {
            if (!(e && (e.status === 404 || e.status === 410))) {
                log.warn(`[workbench] a picture is still in Media (${why}): ${String(e && e.message).slice(0, 120)}`);
                throw fail(503, 'workbench.media', 'the picture could not be taken away now; try again in a moment');
            }
        }
    }
    /**
     * One picture fewer is another note than the one that was let go, like one more (addPicture). A picture stays part of its
     * note until Media no longer has it, and while Media is asked it is marked leaving: no agent is handed the note then
     * (send.claim), so nobody gets it with a picture on its way out, or without one the owner let go with it. The rows whose
     * files are gone go in one step with what that does to the note's leave (or with the note itself: `deleting`), so a leave
     * given after that is one of the note without them and stays. A picture Media cannot take away now changes nothing: it
     * and the leave stay, and asking again finishes it. `picture`: that one; left out, all of the note's.
     * → true when the note is gone.
     */
    async function outOfNote(who, id, { picture = null, why, deleting = null, left = null }) {
        const mark = crypto.randomBytes(12).toString('hex');
        const rows = await store.tx(async () => {
            if (!await db.maybe('SELECT id FROM workbench_notes WHERE id = $1 FOR UPDATE', [id])) return [];
            // Left by a stopped process (sweep): that very mark on that very file, which this one replaces; another file kept under the id meanwhile stays.
            if (left) return await db.many('UPDATE workbench_pictures SET leaving = $2, leaving_at = $3 WHERE note_id = $1 AND id = $4 AND media_id = $5 AND leaving = $6 RETURNING id, media_id, owner', [id, mark, now(), left.id, left.media_id, left.leaving]);
            // Beside the marks of others who are taking it away at the same moment: each takes back only its own.
            return await db.many(`UPDATE workbench_pictures SET leaving = CASE WHEN leaving IS NULL THEN $2 ELSE leaving || ' ' || $2 END, leaving_at = $3 WHERE note_id = $1${picture ? ' AND id = $4' : ''} RETURNING id, media_id, owner`, picture ? [id, mark, now(), picture] : [id, mark, now()]);
        });
        const out = [];
        let failed = null;
        for (const p of rows) { try { await outOfMedia(p, why); out.push(p); } catch (e) { failed = e; } }
        const gone = await store.tx(async () => {
            const held = await db.maybe('SELECT id, status, revision, repository FROM workbench_notes WHERE id = $1 FOR UPDATE', [id]);
            let fewer = 0;
            // A row is only given up once Media no longer holds the bytes; its own row only, not another file kept under its id.
            for (const p of out) if (await db.maybe('DELETE FROM workbench_pictures WHERE id = $1 AND media_id = $2 RETURNING id', [p.id, p.media_id])) fewer++;
            // Its own mark only: while another attempt still asks Media, the picture stays on its way out for it.
            await db.exec(`UPDATE workbench_pictures SET leaving = NULLIF(btrim(replace(' ' || leaving || ' ', ' ' || $2 || ' ', ' ')), ''), leaving_at = CASE WHEN leaving = $2 THEN NULL ELSE leaving_at END
                WHERE note_id = $1 AND position($2 IN leaving) > 0`, [id, mark]);
            if (!held) return true;
            if (deleting !== null && !failed && !await db.maybe('SELECT id FROM workbench_pictures WHERE note_id = $1 LIMIT 1', [id])) {
                await db.exec('DELETE FROM workbench_notes WHERE id = $1', [id]);
                await logged(who, id, 'deleted', deleting);
                return true;
            }
            if (fewer) await send.changed(who, held, held.revision);
            return false;
        });
        if (failed) throw failed;
        return gone;
    }
    async function removePicture(who, id, pictureId) {
        const row = await found(id);
        if (!mayChange(who, row)) throw fail(403, 'workbench.not_yours', 'only its writer and the owner take a picture away');
        if (PICTURE.test(String(pictureId))) await outOfNote(who, id, { picture: String(pictureId), why: 'it was not taken away' });
        return { id: pictureId, deleted: true };
    }
    /**
     * A picture still marked leaving long after it was (the process stopped while Media was asked) would keep its note from
     * every agent: taken away now, for nobody who may send, so a note let go with it waits again. Every minute (index.js).
     */
    async function sweep() {
        let left = 0;
        for (const p of await db.many('SELECT id, note_id, media_id, leaving FROM workbench_pictures WHERE leaving IS NOT NULL AND leaving_at < $1 ORDER BY leaving_at LIMIT 50', [now() - LEAVING_MS])) {
            try { await outOfNote(send.AGENTS, p.note_id, { left: p, why: 'it was left on its way out' }); } catch { left++; }
        }
        return { left };
    }
    /**
     * The bytes, through Codes: a staff member's page never gets an address that works for somebody else. `file`: the one
     * file in Media that may be answered; another one kept meanwhile under the same id is not it.
     */
    async function picture(id, pictureId, file = null) {
        const p = ID.test(String(id)) && PICTURE.test(String(pictureId)) ? await db.maybe('SELECT * FROM workbench_pictures WHERE id = $1 AND note_id = $2', [pictureId, id]) : null;
        if (!p || (file && p.media_id !== file)) throw fail(404, 'workbench.not_found', 'there is no such picture');
        try { return { mime: p.mime, bytes: await media.bytes(p.media_id, p.owner) }; } catch (e) {
            if (e && (e.status === 404 || e.status === 410)) throw fail(404, 'workbench.not_found', 'that picture is gone');
            log.warn(`[workbench] a picture could not be read from Media: ${String(e && e.message).slice(0, 120)}`);
            throw fail(503, 'workbench.media', 'the picture cannot be shown now; try again in a moment');
        }
    }

    const send = createWorkbenchSend({ store, found, logged, noteOf: withFound, mayChange, words, now, comment, allowedNow: async (subject) => (subject ? await staffOf(subject) : null), staffNow: async () => (await staffAll()).map((s) => ({ subject: s.subject, since: s.since || null })) });
    // The live link (workbench-live.js): a tab an agent joins, beside the note the job runs for.
    const live = createWorkbenchLive({ store, found, logged, mayChange, clean, plain, line, words, holds: send.holds, staffOf, agents: send.AGENTS, now });
    return { save, list, filters, read, same, comment, setStatus, remove, addPicture, removePicture, picture, sweep, locate, locateDue, send, live };
}

/** The guess at the files as it is shown: what was found, or why nothing was. */
function foundOf(f) {
    return f && Array.isArray(f.files) ? { at: f.at, repository: f.repository, files: f.files, ...(f.problem ? { problem: f.problem } : {}) } : null;
}
/** The note with the files it most likely comes from beside it, when any were found, for the prompt (OpenVibe.Extensions' workbench/lib/prompt.js). */
function withFound(row) {
    const f = foundOf(row.found);
    return f && f.files.length ? { ...row.note, found: { at: f.at, repository: f.repository, files: f.files } } : row.note;
}
/** The best guess, for a line of the list. */
function likely(f) {
    return f && typeof f === 'object' && f.file ? { repository: f.repository, file: f.file, line: f.line || null } : null;
}

/** A tree with its keys in order: jsonb gives them back in its own. */
function sorted(v) {
    if (Array.isArray(v)) return v.map(sorted);
    return v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v;
}

module.exports = { createWorkbench, clean, placesOf, withFound, STATUSES, MAX };
