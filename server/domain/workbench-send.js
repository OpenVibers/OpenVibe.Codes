'use strict';
/**
 * A Workbench note on its way to our agents and back.
 *
 *   open ──ask──▶ waiting ──the owner lets it go──▶ sent ──the helper takes it──▶ working ──▶ question │ done
 *     └──ask, by the owner or somebody the owner lets send──▶ sent                   ▲          │ an answer, or "not right"
 *                                                                                    └── sent ◀─┘ (or waiting first)
 *
 * What holds here, whatever a client says:
 *   - Only the owner lets a note go, or somebody the owner put on the list `workbench_direct`. What is let go is one
 *     revision: a note its writer changes afterwards waits again, unless that writer may send.
 *   - A comment is not a task: of what was said under a note, only the words of its writer and of whoever let it go go along,
 *     and only those that stood there when it was let go.
 *   - Only a note about a site of ours (it has a repository) is sent. Another website is a reference for a note, never a job.
 *   - The helper that starts the jobs runs on the owner's computer and asks here; nothing here reaches into it. It takes one
 *     note at a time under a claim, and every later word of it needs that claim, so a note taken twice is one job.
 *   - When a note is taken, whoever let it go is looked up again: a role that is gone lets nothing go. "Sends without asking"
 *     is for the role the owner saw (Network's role_since): a role taken away and given back, however fast, asks first again.
 *   - What the agents answer is kept as a comment, as text. Merging and deploying stay where they are: a job made from a
 *     note may do no more than any other.
 */
const crypto = require('crypto');

const AGENTS = Object.freeze({ subject: 'agents', name: 'Our agents' });
const CLAIM_MS = 15 * 60000, WORK_MS = 24 * 3600000;
const JOB = /^[a-z]{2,5}:[A-Za-z0-9._-]{1,120}$/, PR = /^https:\/\/github\.com\/OpenVibers\/[A-Za-z0-9._-]{1,80}\/pull\/\d{1,7}$/;
const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

function createWorkbenchSend({ store, found, logged, mayChange, words, now = Date.now, comment, allowedNow, staffNow = async () => [], noteOf = (row) => row.note }) {
    const { db } = store;
    // The switch holds while Network says the person has the role they had when the owner switched it on. When Network does
    // not say since when (no role_since), nobody but the owner sends at once.
    const direct = async (who) => who.owner || (!!who.since && !!await db.maybe('SELECT 1 AS x FROM workbench_direct WHERE subject = $1 AND role_since = $2', [who.subject, who.since]));
    // Under the note's lock; a note deleted while this waited for that lock is not there any more (404), never an error of ours.
    const lockedOrNull = (id) => db.maybe('SELECT * FROM workbench_notes WHERE id = $1 FOR UPDATE', [id]);
    const locked = async (id) => {
        const n = await lockedOrNull(id);
        if (!n) throw fail(404, 'workbench.not_found', 'there is no such note');
        return n;
    };

    /**
     * The pictures a note holds, as one value the reader's page carries back: another picture, one fewer, or another file kept
     * under the same picture's id is another value. A count would not tell a picture swapped for another.
     */
    const version = (rows) => crypto.createHash('sha256').update(rows.map((r) => `${r.id} ${r.media_id}`).sort().join('\n')).digest('hex').slice(0, 32);
    const filesOf = (id) => db.many('SELECT id, media_id, name, mime FROM workbench_pictures WHERE note_id = $1 ORDER BY created_at, id', [id]);
    /** Under the note's lock: the words, comments and pictures somebody read are the ones that go. `pictures` left out: none seen. */
    async function asRead(n, { revision, comments, pictures } = {}) {
        const c = await db.one('SELECT count(*) AS n, max(created_at) AS last FROM workbench_comments WHERE note_id = $1', [n.id]);
        const seen = pictures === undefined || pictures === null || pictures === '' ? version([]) : String(pictures);
        if (Number(revision) !== n.revision || Number(comments) !== Number(c.n) || seen !== version(await filesOf(n.id))) throw Object.assign(fail(409, 'workbench.changed', 'the note was changed since you opened it: read it again'), { revision: n.revision });
        return Number(c.last) || 0;
    }

    /**
     * "Send to our agents", and an answer to what they asked or did: the same road, so the same rule. `read` is what the
     * sender had before them ({ revision, comments, pictures } of the note's page): who sends somebody else's note at once lets
     * that person's words and pictures go, so it must be given; for one's own note it is checked when it is given.
     */
    async function ask(who, id, { text, read } = {}) {
        const row = await found(id);
        if (!mayChange(who, row)) throw fail(403, 'workbench.not_yours', 'only its writer and the owner send a note');
        if (!row.repository) throw fail(422, 'workbench.reference', 'this website is not ours: it can stand beside a note as a reference, but there is nothing our agents could change there');
        const goes = await direct(who), said = words(text, 4000).trim();
        return await store.tx(async () => {
            const n = await locked(id);
            if (!n.repository) throw fail(422, 'workbench.reference', 'this website is not ours: there is nothing our agents could change there');
            if (n.status === 'waiting' || n.status === 'sent' || n.status === 'working') {
                if (said) throw fail(409, 'workbench.on_its_way', 'this note is already on its way: take it back first, or write a comment');
                return { id, status: n.status };
            }
            const answers = !!(n.job || n.status === 'question');
            if (answers && !said) throw fail(422, 'workbench.answer', n.status === 'question' ? 'write your answer first' : 'write what is not right first');
            if (goes && (n.author !== who.subject || read)) await asRead(n, read || {});
            // The answer goes with it: let go no earlier than it was written. An answer a job waits for is never refused for
            // how many comments there are, or that job could never go on (a page shows the newest comments and counts them
            // all, read()); words that go with a note nobody asked about yet are a comment like any other.
            const answer = said ? Date.parse((await comment(who, id, said, answers ? { most: Infinity } : {})).at) : 0, at = Math.max(now(), answer);
            const status = goes ? 'sent' : 'waiting';
            await db.exec(`UPDATE workbench_notes SET status = $2, asked_by = $3, asked_at = $4, approved_by = $5, approved_rev = $6, approved_at = $7, claim = NULL, claim_until = NULL, done_at = NULL, updated_at = $4 WHERE id = $1`,
                [id, status, who.subject, at, goes ? who.subject : null, goes ? n.revision : null, goes ? at : null]);
            await logged(who, id, goes ? 'sent' : 'asked to send');
            return { id, status };
        });
    }


    /** `pictures` is the `pictures_version` of the note the owner read; left out, the owner saw no picture. */
    async function approve(who, id, revision, comments, pictures) {
        if (!who.owner) throw fail(403, 'workbench.owner_only', 'only the owner lets a note go');
        await found(id);
        return await store.tx(async () => {
            const n = await locked(id);
            if (n.status !== 'waiting') return { id, status: n.status };
            if (!n.repository) throw fail(422, 'workbench.reference', 'this website is not ours: there is nothing our agents could change there');
            // Every comment read was written by then, and one written later is stamped after it (comment(), under this lock).
            const at = Math.max(now(), await asRead(n, { revision, comments, pictures }));
            await db.exec(`UPDATE workbench_notes SET status = 'sent', approved_by = $2, approved_rev = $3, approved_at = $4, updated_at = $4 WHERE id = $1`, [id, who.subject, n.revision, at]);
            await logged(who, id, 'approved');
            return { id, status: 'sent' };
        });
    }

    /** Back to its writer while no agent works on it yet: taken back, or not let go. */
    async function takeBack(who, id) {
        const row = await found(id);
        if (!mayChange(who, row)) throw fail(403, 'workbench.not_yours', 'only its writer and the owner take a note back');
        return await store.tx(async () => {
            const n = await locked(id);
            if (n.status === 'working') throw fail(409, 'workbench.working', 'our agents are already working on it');
            if (n.status !== 'waiting' && n.status !== 'sent') return { id, status: n.status };
            await db.exec(`UPDATE workbench_notes SET status = 'open', approved_by = NULL, approved_rev = NULL, approved_at = NULL, claim = NULL, claim_until = NULL, updated_at = $2 WHERE id = $1`, [id, now()]);
            await logged(who, id, who.subject === n.asked_by ? 'took back' : 'not sent');
            return { id, status: 'open' };
        });
    }

    /**
     * Inside save()'s or addPicture()'s transaction, after a change: words nobody let go do not go, nor a note about
     * another website. `whole`: the change was the note itself, so who made it had all of its words before them; a picture
     * put there by somebody who may send says nothing about words changed by somebody else.
     */
    async function changed(who, old, revision, { repository = old.repository, whole = false } = {}) {
        // While an agent works on it the job keeps the words it was given; the note only loses its leave, so a claim that
        // runs out never hands out the new ones.
        if (old.status === 'working') {
            let may = await direct(who);
            if (may && !whole) return;
            // Whoever saved the note had its words before them, not a picture somebody put there meanwhile: leave that was lost
            // over a picture the claim did not have comes back only when the owner lets the note go again.
            const n = await db.one('SELECT approved_rev, claim_pictures FROM workbench_notes WHERE id = $1', [old.id]);
            if (may && n.approved_rev !== old.revision && (await filesOf(old.id)).some((p) => (n.claim_pictures || {})[p.id] !== p.media_id)) may = false;
            await db.exec('UPDATE workbench_notes SET approved_by = COALESCE($2, approved_by), approved_rev = $3 WHERE id = $1', [old.id, may ? who.subject : null, may ? revision : null]);
            return;
        }
        if (old.status !== 'sent' && old.status !== 'waiting') return;
        if (!repository) {
            await db.exec(`UPDATE workbench_notes SET status = 'open', approved_by = NULL, approved_rev = NULL, approved_at = NULL WHERE id = $1`, [old.id]);
            await logged(AGENTS, old.id, 'not sent', 'this website is not ours');
            return;
        }
        if (old.status !== 'sent') return;
        if (await direct(who)) await db.exec('UPDATE workbench_notes SET approved_by = $2, approved_rev = $3 WHERE id = $1', [old.id, who.subject, revision]);
        else await db.exec(`UPDATE workbench_notes SET status = 'waiting', approved_by = NULL, approved_rev = NULL, approved_at = NULL WHERE id = $1`, [old.id]);
    }

    async function people(staffList) {
        const rows = await db.many('SELECT subject, role_since FROM workbench_direct', []), on = new Map(rows.map((r) => [r.subject, Number(r.role_since)]));
        return staffList.map((s) => ({ subject: s.subject, name: s.name, owner: s.owner, direct: s.owner || (!!s.since && on.get(s.subject) === s.since) }));
    }
    async function setDirect(who, person, on) {
        if (!who.owner) throw fail(403, 'workbench.owner_only', 'only the owner decides who sends without asking');
        if (!person) throw fail(404, 'workbench.not_found', 'that person is not on our staff');
        if (on && !person.owner && !person.since) throw fail(503, 'workbench.role_since', 'OpenVibe.Network does not say since when this person has their role, so for now they ask first');
        await store.tx(async () => {
            // Switched on again after their role changed: the role they have now.
            if (on) await db.exec('INSERT INTO workbench_direct (subject, set_by, set_at, role_since) VALUES ($1, $2, $3, $4) ON CONFLICT (subject) DO UPDATE SET set_by = EXCLUDED.set_by, set_at = EXCLUDED.set_at, role_since = EXCLUDED.role_since', [person.subject, who.subject, now(), person.since || 0]);
            else await db.exec('DELETE FROM workbench_direct WHERE subject = $1', [person.subject]);
            await logged(who, null, on ? 'may send without asking' : 'asks before sending', person.name);
        });
        return { subject: person.subject, direct: person.owner || !!on };
    }

    // ── The helper on the owner's computer ──────────────────────────────────────────────────────────
    let pruned = 0;
    /**
     * Who is not on staff any more, or holds another role than the one switched on, loses the switch too: somebody who comes
     * back asks first. Also every minute by itself (index.js), helper or not; direct() needs no sweep to hold.
     */
    async function prune() {
        const list = await staffNow();
        if (!list.length) return;
        await db.exec(`DELETE FROM workbench_direct d WHERE NOT EXISTS (SELECT 1 FROM unnest($1::text[], $2::bigint[]) AS s(subject, since) WHERE s.subject = d.subject AND s.since = d.role_since)`,
            [list.map((p) => p.subject), list.map((p) => p.since || null)]);
        pruned = now();
    }
    // A picture being taken away (workbench.js removePicture): whether what was let go had it is decided once Media answered,
    // so until then no agent is handed the note, with the picture or without it.
    const LEAVING = 'EXISTS (SELECT 1 FROM workbench_pictures p WHERE p.note_id = n.id AND p.leaving IS NOT NULL)';
    /** The next note to work on, or null. A claim nobody made a job of within CLAIM_MS is free again. */
    async function claim() {
        if (now() - pruned >= 60000) await prune();
        for (let i = 0; i < 20; i++) {
            const n = await db.maybe(`SELECT id, approved_by FROM workbench_notes n WHERE ((status = 'sent' AND approved_rev = revision)
                OR (status = 'working' AND claim_until < $1)) AND NOT ${LEAVING} ORDER BY asked_at LIMIT 1`, [now()]);
            if (!n) return null;
            const by = await allowedNow(n.approved_by);   // throws when Network cannot say: then nothing goes
            if (!by && n.approved_by) await db.exec('DELETE FROM workbench_direct WHERE subject = $1', [n.approved_by]);   // the switch ends with the role
            const token = crypto.randomBytes(18).toString('hex');
            const took = await store.tx(async () => {
                const x = await lockedOrNull(n.id);
                if (!x) return null;   // deleted while Network was asked: the next note
                const lapsed = x.status === 'working' && Number(x.claim_until) < now(), free = (x.status === 'sent' && x.approved_rev === x.revision) || lapsed;
                if (!free || x.approved_by !== n.approved_by || await db.maybe(`SELECT 1 AS x FROM workbench_notes n WHERE n.id = $1 AND ${LEAVING}`, [x.id])) return null;
                const ok = !!by && await direct(by);   // under the lock: the switch as it stands when the note goes
                if (!x.repository) {
                    await db.exec(`UPDATE workbench_notes SET status = 'open', approved_by = NULL, approved_rev = NULL, approved_at = NULL, claim = NULL, claim_until = NULL, updated_at = $2 WHERE id = $1`, [x.id, now()]);
                    await logged(AGENTS, x.id, 'not sent', 'this website is not ours');
                    return null;
                }
                if (!ok || (lapsed && x.approved_rev !== x.revision)) {
                    await db.exec(`UPDATE workbench_notes SET status = 'waiting', approved_by = NULL, approved_rev = NULL, approved_at = NULL, claim = NULL, claim_until = NULL, updated_at = $2 WHERE id = $1`, [x.id, now()]);
                    await logged(AGENTS, x.id, 'waits again', ok ? 'it was changed while an agent had it' : 'who let it go may not any more');
                    return null;
                }
                const files = await filesOf(x.id);
                await db.exec(`UPDATE workbench_notes SET status = 'working', claim = $2, claim_until = $3, runs = runs + 1, updated_at = $4, claim_pictures = $5::jsonb WHERE id = $1`,
                    [x.id, token, now() + CLAIM_MS, now(), JSON.stringify(Object.fromEntries(files.map((p) => [p.id, p.media_id])))]);
                await logged(AGENTS, x.id, 'took it');
                return { ...x, claim: token, runs: x.runs + 1, files };
            });
            if (!took) continue;
            // The newest fifty: a later correction is never the one left out.
            const said = (await db.many('SELECT author_name, text FROM workbench_comments WHERE note_id = $1 AND author IN ($2, $3) AND created_at > $4 AND created_at <= $5 ORDER BY created_at DESC, id DESC LIMIT 50',
                [took.id, took.author, took.approved_by, Number(took.answered_at) || 0, Number(took.approved_at) || 0])).reverse();
            return { id: took.id, claim: token, run: took.runs, title: took.title, site: took.site, repository: took.repository, url: took.url, note: noteOf(took), author: took.author_name,
                job: took.job, pull_request: took.pull_request, comments: said.map((c) => ({ name: c.author_name, text: c.text })), pictures: took.files.map((p) => ({ id: p.id, name: p.name, mime: p.mime })) };
        }
        return null;
    }

    const digest = (v) => crypto.createHash('sha256').update(v).digest();
    const holds = (n, token) => typeof token === 'string' && token.length === 36 && !!n.claim && crypto.timingSafeEqual(digest(n.claim), digest(token));
    /** { claim, state: 'working' | 'question' | 'done' | 'failed', job?, pull_request?, text? } */
    async function report(id, b = {}) {
        await found(id);
        if (!['working', 'question', 'done', 'failed'].includes(b.state)) throw fail(422, 'workbench.state', 'a job is working, has a question, is done or failed');
        const job = JOB.test(String(b.job || '')) ? String(b.job) : null, pr = PR.test(String(b.pull_request || '')) ? String(b.pull_request) : null, said = words(b.text, 4000).trim();
        return await store.tx(async () => {
            const n = await locked(id);
            if (n.status !== 'working' || !holds(n, b.claim)) throw fail(409, 'workbench.claim', 'this note is not yours to answer any more');
            if (b.state === 'working') {
                await db.exec('UPDATE workbench_notes SET job = COALESCE($2, job), pull_request = COALESCE($3, pull_request), claim_until = $4 WHERE id = $1', [id, job, pr, now() + WORK_MS]);
                return { id, status: 'working' };
            }
            if (said) await comment(AGENTS, id, said);
            // A job that failed asks what to do; it is never quietly done.
            const status = b.state === 'done' ? 'done' : 'question', at = now();
            await db.exec(`UPDATE workbench_notes SET status = $2, job = COALESCE($3, job), pull_request = COALESCE($4, pull_request), claim = NULL, claim_until = NULL, asked_by = NULL, approved_by = NULL, approved_rev = NULL, approved_at = NULL, answered_at = $5, updated_at = $5, done_at = $6 WHERE id = $1`,
                [id, status, job, pr, at, status === 'done' ? at : null]);
            await logged(AGENTS, id, b.state === 'done' ? 'finished' : b.state === 'failed' ? 'could not finish' : 'asked', pr);
            return { id, status };
        });
    }
    /** The file in Media that went with this claim under `pictureId`; never another one kept meanwhile under the same id. */
    async function claimed(id, token, pictureId) {
        const n = await found(id);
        if (n.status !== 'working' || !holds(n, token)) throw fail(409, 'workbench.claim', 'this note is not yours to read any more');
        const p = await db.maybe('SELECT media_id FROM workbench_pictures WHERE id = $1 AND note_id = $2', [String(pictureId), id]);
        if (!p || (n.claim_pictures || {})[String(pictureId)] !== p.media_id) throw fail(404, 'workbench.not_found', 'that picture did not go with this note');
        return p.media_id;
    }

    return { ask, approve, takeBack, changed, people, setDirect, claim, report, claimed, direct, version, prune, holds, AGENTS };
}

module.exports = { createWorkbenchSend, AGENTS, CLAIM_MS, WORK_MS };
