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
        ...(item.axis === 'standards' || item.axis === 'spec' ? { axis: item.axis } : {}),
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
 * The findings in a review answer: the JSON `findings` array when the reviewer wrote one, else the numbered bullets
 * of the older `VERDICT: FIX` protocol ("1. server/x.js:31 the cache never expires").
 *
 * @param {string} text the review
 * @returns {object[]} the records, capped at MAX_FINDINGS
 */
function parse(text) {
    const doc = jsonOf(text);
    if (doc && Array.isArray(doc.findings)) {
        return doc.findings.map(record).filter(Boolean).slice(0, MAX_FINDINGS);
    }
    const out = [];
    const lines = String(text || '').split('\n');
    const start = lines.findIndex((l) => /^\W*VERDICT:\s*(SHIP|FIX)/i.test(l));
    for (const line of lines.slice(start < 0 ? 0 : start + 1)) {
        const m = /^\s*\d+[.)]\s+(.*)$/.exec(line);
        if (!m) continue;
        const body = m[1].trim();
        const withLine = BULLET_FILE.exec(body), withoutLine = BULLET_FILE_NO_LINE.exec(body);
        const hit = withLine || withoutLine;
        if (!hit) continue;
        const rec = record({ file: hit[1], line: withLine ? +hit[2] : null, text: withLine ? hit[3] : hit[2] });
        if (rec) out.push(rec);
        if (out.length >= MAX_FINDINGS) break;
    }
    return out;
}

/** The line a person reads at the top of a re-review, or null when there is nothing to say. */
function lifecycleLine(lifecycle) {
    if (!lifecycle) return null;
    const { addressed = 0, reappeared = 0, still_open = 0, new: fresh = 0 } = lifecycle;
    if (!addressed && !reappeared && !still_open && !fresh) return null;
    return `Findings: ${addressed} addressed, ${reappeared} reappeared, ${still_open} still open, ${fresh} new`;
}

/**
 * Reconcile this review's findings with the prior ledger.
 *
 * @param {object[]} prior the earlier records (ACTIVE and RESOLVED)
 * @param {object[]} current this review's records
 * @returns {{ findings: object[], lifecycle: object, line: string|null }} the merged ledger and its line
 */
function merge(prior = [], current = [], { complete = true } = {}) {
    // A legacy ledger may hold an id twice; the first record stands, later copies never reach the output.
    const prevAll = Array.isArray(prior) ? prior.filter((p) => p && p.finding_id) : [];
    const prev = [];
    const prevSeen = new Set();
    for (const p of prevAll) {
        if (prevSeen.has(p.finding_id)) continue;
        prevSeen.add(p.finding_id);
        prev.push(p);
    }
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
        const carried = p && p.state !== STATE.RESOLVED && p.disposition ? { disposition: p.disposition } : {};
        findings.push({ ...c, state: STATE.ACTIVE, ...carried });
    }
    // Already-resolved priors first, then this round's outcomes, both in prior order: the ledger's RESOLVED
    // subsequence is oldest-resolved first, which is the order capFindings evicts in.
    for (const p of prev) {
        if (p.state !== STATE.RESOLVED || seen.has(p.finding_id)) continue;
        findings.push({ ...p });
    }
    for (const p of prev) {
        if (p.state === STATE.RESOLVED || seen.has(p.finding_id)) continue;
        if (!complete) {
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
 * record remains to evict are ACTIVE records themselves trimmed, from the end.
 */
function capFindings(findings) {
    const list = Array.isArray(findings) ? findings : [];
    if (list.length <= LEDGER_CAP) return list;
    const drop = new Set();
    let excess = list.length - LEDGER_CAP;
    for (let i = 0; i < list.length && excess > 0; i++) {
        if (list[i].state === STATE.RESOLVED) { drop.add(i); excess--; }
    }
    let out = list.filter((_, i) => !drop.has(i));
    if (out.length > LEDGER_CAP) out = out.slice(0, LEDGER_CAP);
    return out;
}

/** Parse this review and reconcile it with the prior ledger. `complete` false = the reply was inconclusive. */
function fromReview(text, prior = [], { complete = true } = {}) {
    return merge(prior, parse(text), { complete });
}

/**
 * The author acknowledges a finding directly (item 103): their disposition — who, an optional note, when —
 * is recorded on the ACTIVE record and carried by merge() while the finding stands. It is the one path that
 * sets a disposition: record() ignores any the model writes into its answer. Returns a new ledger, or null
 * when there is nothing to acknowledge (unknown id, already resolved, or no usable `by`). The prior ledger
 * is never mutated.
 */
function acknowledge(records, findingId, { by = '', note = '' } = {}, at = null) {
    const who = String(by || '').trim().slice(0, 80);
    if (!who) return null;
    const list = Array.isArray(records) ? records : [];
    const i = list.findIndex((r) => r && r.finding_id === findingId);
    if (i < 0 || list[i].state !== STATE.ACTIVE) return null;
    const disposition = {
        by: who,
        note: String(note || '').trim().slice(0, 500),
        at: typeof at === 'string' && at ? at : new Date().toISOString(),
    };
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
    STATE, MAX_FINDINGS, RESOLVED_CAP, LEDGER_CAP,
    record, parse, merge, fromReview, capFindings, acknowledge, priorBrief, lifecycleLine,
};
