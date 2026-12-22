'use strict';

/**
 * A review's findings across revisions: the stable id, the ACTIVE/RESOLVED lifecycle, and the line a person reads.
 *
 * A finding is identified by the repository-relative file and the whitespace-normalised, lowercased text
 * (`engine/finding.js`'s findingId), so re-wrapping the same sentence keeps its id while a genuine rewording becomes
 * a new finding. The first review creates ACTIVE records; a later review is given the prior records and reconciles
 * them: a prior finding that is no longer raised is addressed (RESOLVED), a prior RESOLVED one that comes back has
 * reappeared (ACTIVE), a prior ACTIVE one still raised is still open, and anything new is new. The resolved set is
 * capped, oldest first, because a long review history is not worth its prompt tokens.
 *
 *   parse(text)                 the findings in a review's answer (JSON findings or legacy numbered VERDICT bullets)
 *   merge(prior, current)       { findings, lifecycle, line } — the merged lifecycle
 *   fromReview(text, prior)     parse + merge
 *   priorBrief(records)         the compact block a re-review prompt gets instead of the whole earlier answer
 *   lifecycleLine(lifecycle)    "Findings: 1 addressed, 0 reappeared, 2 still open, 1 new"
 *   STATE, MAX_FINDINGS, RESOLVED_CAP
 *
 * Quiet by default lives in the review prompt (engine/review.js) and in this cap: at most three findings, and no
 * synthetic "no issues" finding — an approval is an empty list, not a comment.
 */

const { findingId } = require('./finding');

const STATE = { ACTIVE: 'ACTIVE', RESOLVED: 'RESOLVED' };
const MAX_FINDINGS = 3;
// The persisted ledger itself is capped (transcript.schema.json findings maxItems): 20 records total,
// ACTIVE first, then RESOLVED oldest-first — a just-addressed finding is the newest, never the eviction pick.
const LEDGER_CAP = 20;
const RESOLVED_CAP = LEDGER_CAP;
const SEVERITIES = ['low', 'medium', 'high', 'critical'];
// The review axis that raised a finding (engine/review.js reviewTwoAxes); 'both' when both axes raised it, so a
// round that skips either one never resolves it by that axis's absence.
const AXES = ['standards', 'spec', 'both'];

/** One finding, from what a reviewer said. A record without a file and words has no identity and is dropped. */
function record(item) {
    if (!item || typeof item !== 'object') return null;
    const file = String(item.file || '').trim().replace(/^\.\//, '');
    const text = String(item.text || item.description || item.summary || '').trim();
    if (!file || !text) return null;
    const line = Number.isInteger(item.line) && item.line > 0 ? item.line : null;
    const severity = SEVERITIES.includes(String(item.severity || '').toLowerCase()) ? String(item.severity).toLowerCase() : null;
    return {
        finding_id: findingId(file, text),
        file,
        line,
        text: text.slice(0, 2000),
        severity,
        ...(AXES.includes(item.axis) ? { axis: item.axis } : {}),
        state: STATE.ACTIVE,
    };
}

/** The JSON object in an answer, when it wrote one (the prompt asks for JSON). */
function jsonOf(text) {
    const raw = String(text || '').trim();
    const start = raw.indexOf('{'), end = raw.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try { return JSON.parse(raw.slice(start, end + 1)); } catch { return null; }
}

/** A file:line at the start of a legacy numbered bullet. */
const BULLET_FILE = /^([\w./-]+\.[A-Za-z0-9]+):(\d+)\s*(.*)$/;
const BULLET_FILE_NO_LINE = /^([\w./-]+\.[A-Za-z0-9]+)\s*(?:[—:-]\s*)?(.*)$/;

/**
 * The findings in a review answer and whether the list was read whole: the JSON `findings` array when the reviewer
 * wrote one, else the numbered bullets of the older `VERDICT: FIX` protocol ("1. server/x.js:31 the cache never
 * expires"). `intact` is false when any entry could not be read as a finding (no file or no words, a bullet without
 * a file) or the list ran past MAX_FINDINGS: an entry that was dropped may be a prior finding raised again, so such
 * a round must not resolve anything.
 *
 * @param {string} text the review
 * @returns {{ records: object[], intact: boolean }} the records (capped at MAX_FINDINGS) and whether none was lost
 */
function read(text) {
    const doc = jsonOf(text);
    if (doc && typeof doc === 'object' && Object.prototype.hasOwnProperty.call(doc, 'findings')) {
        if (!Array.isArray(doc.findings)) return { records: [], intact: false };
        const all = doc.findings.map(record);
        const records = all.filter(Boolean);
        return { records: records.slice(0, MAX_FINDINGS), intact: records.length === all.length && all.length <= MAX_FINDINGS };
    }
    const out = [];
    let bullets = 0;
    const lines = String(text || '').split('\n');
    const start = lines.findIndex((l) => /^\W*VERDICT:\s*(SHIP|FIX)/i.test(l));
    for (const line of lines.slice(start < 0 ? 0 : start + 1)) {
        const m = /^\s*\d+[.)]\s+(.*)$/.exec(line);
        if (!m) continue;
        bullets++;
        const body = m[1].trim();
        const withLine = BULLET_FILE.exec(body), withoutLine = BULLET_FILE_NO_LINE.exec(body);
        const hit = withLine || withoutLine;
        if (!hit) continue;
        const rec = record({ file: hit[1], line: withLine ? +hit[2] : null, text: withLine ? hit[3] : hit[2] });
        if (rec) out.push(rec);
    }
    return { records: out.slice(0, MAX_FINDINGS), intact: out.length === bullets && bullets <= MAX_FINDINGS };
}

/**
 * The findings in a review answer (see read): the records alone, capped at MAX_FINDINGS.
 *
 * @param {string} text the review
 * @returns {object[]} the records
 */
function parse(text) {
    return read(text).records;
}

/** The line a person reads at the top of a re-review, or null when there is nothing to say. */
function lifecycleLine(lifecycle) {
    if (!lifecycle) return null;
    const { addressed = 0, reappeared = 0, still_open = 0, new: fresh = 0 } = lifecycle;
    if (!addressed && !reappeared && !still_open && !fresh) return null;
    return `Findings: ${addressed} addressed, ${reappeared} reappeared, ${still_open} still open, ${fresh} new`;
}

/** The ledger with a legacy duplicate id collapsed: the first record stands, later copies are dropped. */
function dedupe(records) {
    const out = [];
    const seen = new Set();
    for (const r of Array.isArray(records) ? records : []) {
        if (!r || !r.finding_id || seen.has(r.finding_id)) continue;
        seen.add(r.finding_id);
        out.push(r);
    }
    return out;
}

/**
 * A ledger passed on without a review (a reviewer said nothing): the same records, duplicates collapsed and capped
 * like every merged ledger, so a legacy history never persists above the schema limit.
 */
function normalize(records) {
    return capFindings(dedupe(records).map((r) => ({ ...r })));
}

/**
 * Reconcile this review's findings with the prior ledger.
 *
 * @param {object[]} prior the earlier records (ACTIVE and RESOLVED)
 * @param {object[]} current this review's records
 * @param {object} [options]
 * @param {boolean} [options.complete] false = the reply was inconclusive: nothing is resolved
 * @param {function} [options.inScope] which priors this round reviewed (default all). A prior out of scope (its
 *   axis, or one of its two, did not run) is never resolved by its absence; raised again while ACTIVE it keeps its
 *   own axis, so a later round that again skips that axis still leaves it standing.
 * @returns {{ findings: object[], lifecycle: object, line: string|null }} the merged ledger and its line
 */
function merge(prior = [], current = [], { complete = true, inScope = null } = {}) {
    const prev = dedupe(prior);
    const reviewed = (p) => typeof inScope !== 'function' || inScope(p);
    const cur = Array.isArray(current) ? current.filter((c) => c && c.finding_id) : [];
    const byId = new Map(prev.map((p) => [p.finding_id, p]));
    const seen = new Set();
    const lifecycle = { addressed: 0, reappeared: 0, still_open: 0, new: 0 };
    const findings = [];
    for (const c of cur) {
        if (seen.has(c.finding_id)) continue;
        seen.add(c.finding_id);
        const p = byId.get(c.finding_id);
        if (!p) lifecycle.new++;
        else if (p.state === STATE.RESOLVED) lifecycle.reappeared++;
        else lifecycle.still_open++;
        // The author's acknowledgement (see acknowledge) rides with a finding that still stands; a finding
        // that reappears reopens unacknowledged — its old disposition answered the old raising, not this one.
        const active = p && p.state !== STATE.RESOLVED;
        const carried = active && p.disposition ? { disposition: p.disposition } : {};
        const owner = active && !reviewed(p) && p.axis ? { axis: p.axis } : {};
        findings.push({ ...c, state: STATE.ACTIVE, ...owner, ...carried });
    }
    // Already-resolved priors first, then this round's outcomes, both in prior order: the ledger's RESOLVED
    // subsequence is oldest-resolved first, which is the order capFindings evicts in.
    for (const p of prev) {
        if (p.state !== STATE.RESOLVED || seen.has(p.finding_id)) continue;
        findings.push({ ...p });
    }
    for (const p of prev) {
        if (p.state === STATE.RESOLVED || seen.has(p.finding_id)) continue;
        if (!reviewed(p)) {
            // Its axis did not run this round: it rides along untouched and uncounted.
            findings.push({ ...p });
        } else if (!complete) {
            // An inconclusive reply (no verdict to approve, no findings read) resolves nothing: the prior
            // finding stays ACTIVE with its acknowledgement, counted still open, never addressed.
            lifecycle.still_open++;
            findings.push({ ...p });
        } else {
            // A finding addressed this round counts once; one already resolved stays in the ledger (with its
            // acknowledgement) until the cap trims it, so a later return is a reopening, not a new finding.
            lifecycle.addressed++;
            findings.push({ ...p, state: STATE.RESOLVED });
        }
    }
    return { findings: capFindings(findings), lifecycle, line: lifecycleLine(lifecycle) };
}

/**
 * Cap the ledger at LEDGER_CAP records total (the schema's findings limit), evicting the oldest RESOLVED
 * records first (ledger order: just-addressed findings are last, never the pick). Only when no RESOLVED
 * record remains to evict are ACTIVE records themselves trimmed, from the end — unacknowledged ones first,
 * so the author's say-so on a standing finding is the last thing the cap drops.
 */
function capFindings(findings) {
    const list = Array.isArray(findings) ? findings : [];
    if (list.length <= LEDGER_CAP) return list;
    const drop = new Set();
    let excess = list.length - LEDGER_CAP;
    for (let i = 0; i < list.length && excess > 0; i++) {
        if (list[i].state === STATE.RESOLVED) { drop.add(i); excess--; }
    }
    for (let i = list.length - 1; i >= 0 && excess > 0; i--) {
        if (!drop.has(i) && !list[i].disposition) { drop.add(i); excess--; }
    }
    for (let i = list.length - 1; i >= 0 && excess > 0; i--) {
        if (!drop.has(i)) { drop.add(i); excess--; }
    }
    return list.filter((_, i) => !drop.has(i));
}

/** Parse this review and reconcile it with the prior ledger. `complete` false = the reply was inconclusive. */
function fromReview(text, prior = [], { complete = true } = {}) {
    return merge(prior, parse(text), { complete });
}

/** At most `max` characters, counted in code points so a cut never leaves half a surrogate pair. */
const clip = (value, max) => Array.from(String(value || '').trim()).slice(0, max).join('').trim();

/** An RFC 3339 date-time (the schema's `format: date-time`): a full date, a time and a zone. */
const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|[+-](\d{2}):(\d{2}))$/;
/** What the ledger stores: a four-digit-year UTC ISO date-time. toISOString writes an extended year (±YYYYYY) otherwise. */
const LEDGER_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** Whether a DATE_TIME string names a real calendar moment (no 31 February, no hour 24), which Date would roll over. */
function realMoment(text) {
    const m = DATE_TIME.exec(text);
    if (!m) return false;
    const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
    const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1];
    const zone = m[7] === undefined || (+m[7] <= 23 && +m[8] <= 59);
    return !!days && d >= 1 && d <= days && h <= 23 && mi <= 59 && s <= 59 && zone;
}

/**
 * When the acknowledgement happened, as the ledger's ISO date-time; null when `at` was given and is not a moment the
 * schema can hold: not a date-time, not a real calendar moment, or outside years 0000–9999 once in UTC.
 */
function momentOf(at) {
    let when = null;
    if (at === null || at === undefined) when = new Date();
    else if (at instanceof Date) when = at;
    else if (typeof at === 'number' && Number.isFinite(at)) when = new Date(at);
    else if (typeof at === 'string' && realMoment(at.trim())) when = new Date(at.trim());
    if (!when || !Number.isFinite(when.getTime())) return null;
    const iso = when.toISOString();
    return LEDGER_DATE_TIME.test(iso) ? iso : null;
}

/**
 * The author acknowledges a finding directly (item 103): their disposition — who, an optional note, when —
 * is recorded on the ACTIVE record and carried by merge() while the finding stands. It is the one path that
 * sets a disposition: record() ignores any the model writes into its answer. Returns a new ledger, or null
 * when there is nothing to acknowledge (unknown id, already resolved, no usable `by`, or an `at` that is not
 * a date-time the schema can hold — the stored `at` is always a four-digit-year ISO date-time). The prior ledger
 * is never mutated.
 */
function acknowledge(records, findingId, { by = '', note = '' } = {}, at = null) {
    const who = clip(by, 80);
    if (!who) return null;
    const when = momentOf(at);
    if (!when) return null;
    const list = Array.isArray(records) ? records : [];
    const i = list.findIndex((r) => r && r.finding_id === findingId);
    if (i < 0 || list[i].state !== STATE.ACTIVE) return null;
    const disposition = { by: who, note: clip(note, 500), at: when };
    return list.map((r, j) => (j === i ? { ...r, disposition } : r));
}

/** The compact block a re-review prompt gets: the ids and words, so the reviewer can tell addressed from reworded. */
function priorBrief(records, limit = 8000) {
    const list = Array.isArray(records) ? records.filter((r) => r && r.finding_id) : [];
    if (!list.length) return '';
    const lines = list.slice(0, 20).map((r) => `- [${r.state}] ${r.file}${r.line ? ':' + r.line : ''} — ${r.text} (id ${r.finding_id})${r.disposition ? ` · acknowledged by ${r.disposition.by}` : ''}`);
    return lines.join('\n').slice(0, limit);
}

module.exports = {
    STATE, MAX_FINDINGS, RESOLVED_CAP, LEDGER_CAP, AXES,
    record, read, parse, merge, fromReview, capFindings, normalize, acknowledge, priorBrief, lifecycleLine,
};
