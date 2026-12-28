'use strict';

/**
 * The second opinion on a change: a model of another family than the one that wrote it.
 *
 * "Another family" is the rule that makes the second opinion worth reading. A model of the same family tends to
 * repeat its own reasoning, so the family is part of the verdict: a review by the author's own family is not
 * accepted, and the collector says so instead of pretending a second look happened.
 *
 * The call goes to OpenVibe.AI, the one place that holds the person's keys (stage C3): POST /v1/chat/completions with
 * the attempt's run token, or /v1/messages for a provider that speaks that dialect. The token is passed in, never read
 * from here: this module never sees a secret and never logs one.
 *
 *   familyOf(model)                 the family a model belongs to ('anthropic', 'openai', 'deepseek', …)
 *   authorFamily({ agent, model })  the family that wrote the change
 *   pickReviewer({ models, author }) a model of another family, or null when there is none
 *   reviewWithAi({ … })             the review as { family, verdict, summary, findings, lifecycle, lifecycle_line }
 *   readReview(text)                { verdict, summary, findings } from JSON or from the words
 *
 * The verdict is 'approved' or 'changes_requested'. The model is asked for JSON with its findings; a model that answers
 * in prose is read by its words ('approved', 'looks good' → approved; 'changes', 'needs work' → changes_requested),
 * because a review that cannot be read is not a review. Quiet by default: only issues this diff introduces, at most
 * three, no style, no speculation, and no synthetic "no issues" finding. Re-review is given the prior ledger so a
 * finding is addressed, reappeared, still open or new rather than lost in a fresh paragraph.
 */

const { MAX_FINDINGS, priorBrief, fromReview, lifecycleLine, read: readFindings, normalize } = require('./findings');

/** The families this knows, by the model's own name. */
const FAMILIES = [
    { family: 'anthropic', re: /claude/i },
    { family: 'openai', re: /\bgpt-|\bo[134]\b|codex/i },
    { family: 'google', re: /gemini/i },
    { family: 'deepseek', re: /deepseek/i },
    { family: 'minimax', re: /minimax|abab/i },
    { family: 'qwen', re: /qwen/i },
    { family: 'moonshot', re: /kimi|moonshot/i },
];

/** The families Codes' own harnesses belong to, by the harness id. */
const HARNESS_FAMILY = {
    'claude-code': 'anthropic',
    codex: 'openai',
    'command-code': 'deepseek',
    muse: 'meta',
    antigravity: 'google',
    opencode: 'qwen',
    deepseek: 'deepseek',
    aider: 'openai',
    'openvibe-ai': 'openai',
    'openai-compatible': 'openai',
};

/**
 * The family a model belongs to, or null when its name says nothing.
 *
 * @param {string} model the model's name
 * @returns {string|null} the family
 */
function familyOf(model) {
    const name = String(model || '').trim();
    if (!name) return null;
    for (const f of FAMILIES) if (f.re.test(name)) return f.family;
    return null;
}

/**
 * The family that wrote the change: the model's own name first, the harness second.
 *
 * @param {object} what { agent, model }
 * @returns {string|null} the family
 */
function authorFamily({ agent = null, model = null } = {}) {
    return familyOf(model) || HARNESS_FAMILY[String(agent || '')] || null;
}

/**
 * A model of another family, for the second opinion. The first one that is not the author's family wins.
 *
 * @param {object} what { models, author }
 * @returns {{ model: string, family: string }|null} the reviewer, or null when every model is the author's family
 */
function pickReviewer({ models = [], author = null } = {}) {
    const list = Array.isArray(models) ? models : [];
    for (const m of list) {
        const name = typeof m === 'string' ? m : (m && m.model) || null;
        if (!name) continue;
        const family = familyOf(name);
        if (!family || (author && family === author)) continue;
        return { model: name, family };
    }
    return null;
}

/**
 * The prompt the reviewer gets: the change, what it was for, the tests, and the prior findings on a re-review.
 * Quiet by default — the rules are the point: only what this diff introduces, at most three findings, no style, no
 * speculation, and an approval is an empty list rather than a "no issues" note.
 */
function reviewPrompt({ patch = '', summary = '', tests = null, prior = [], reviewedHead = null, head = null, axis = null, standards = '' } = {}) {
    const before = priorBrief(prior);
    return [
        'You are reviewing a change to a repository. Answer only with JSON:',
        `{"verdict":"approved"|"changes_requested","summary":"one sentence, what you checked","findings":[{"file":"path","line":12,"text":"what is wrong and the concrete fix","severity":"low"|"medium"|"high"|"critical"}]}`,
        axis === 'standards' ? 'Standards axis only: check the repository rules below and concrete code smells in the changed lines (duplication, misleading names, hidden side effects, tangled control flow). Do not judge whether the ticket was fulfilled.' : '',
        axis === 'spec' ? 'Spec axis only: check the change against the ticket below. Do not judge repository conventions or general code smells.' : '',
        axis === 'standards' && standards ? 'Repository rules:\n' + String(standards).slice(0, 8000) : '',
        axis === 'standards' ? 'Flag only concrete violations introduced by this change, with a file, line and fix.' : 'Flag only issues this change introduces: a correctness bug, a security problem, a missing or broken test, or a requirement the change leaves undone.',
        `At most ${MAX_FINDINGS} findings, worst first. No style nits, no "may be`,
        'unsafe" without the path that reaches it, and no re-raising a design choice the change was asked to make. If a',
        'high-impact point is plausible but not proven, say "uncertain" in its text and keep the severity low. If nothing',
        'is wrong, "approved" with an empty findings list; never write a "no issues" finding or a comment.',
        '',
        before ? 'A previous review of an earlier revision raised the findings below. Treat them as the ledger: say in your\nsummary which are addressed, and report one again only when it still stands in this revision; then add only new\nissues this revision introduced. The ids stay stable across re-wrapping.\n' + before : '',
        reviewedHead && head ? `This is an incremental re-review of ${reviewedHead}..${head}. The supplied diff is anchored on the last reviewed head; review only the changes in that range and reconcile the earlier findings above.` : '',
        axis !== 'standards' && summary ? 'What the change was asked to do:\n' + String(summary).slice(0, 4000) : '',
        tests ? 'The tests the author says pass:\n' + String(tests).slice(0, 2000) : '',
        '',
        'The diff:\n' + String(patch || '').slice(0, 120000),
    ].filter(Boolean).join('\n');
}

/**
 * Approval wording that is no approval: negated ("not approved", "can't approve", "disapproved"), withheld or
 * deferred ("approval pending", "awaiting approval", "approval denied", "approved pending CI", "conditionally
 * approved"). Any of these reads as a change request, which with no findings is inconclusive and resolves nothing.
 */
const NOT_APPROVED = new RegExp([
    /\b(?:dis|un)approv|\bno\s+approv/.source,
    /\b(?:not|never|cannot|can't|can not|won't|wouldn't|don't|doesn't|do not|does not|isn't|is not|unable to)\s+(?:(?:yet|be|been|i|we|really|fully|quite|ready to|able to)\s+){0,2}(?:approv|lgtm|looks? (?:good|fine))/.source,
    /\b(?:pending|awaiting|awaits?|withh[oe]ld\w*|den(?:y|ies|ied|ying)|refus\w*|reject\w*|declin\w*|revok\w*|withdr[ae]w\w*|block\w*|requir\w*|needs?|needed|needing|seek\w*|sought|request\w*|subject to|before|until|without|for|conditional(?:ly)?|provisional(?:ly)?|tentative(?:ly)?|partial(?:ly)?|partly)\s+(?:(?:the|an?|your|my|our|their|its|final|formal|full|further|any)\s+){0,2}approv/.source,
    /\bapprov\w*[\s:,\u2013\u2014-]+(?:(?:is|was|has|have|had|been|be|being|are|were|remains?|remained|still|currently|stays?|now|yet|on)\s+){0,3}(?:pending|denied|withheld|refused|rejected|declined|revoked|withdrawn|blocked|required|needed|requested|conditional|deferred|postponed|hold|outstanding|missing|not\b|subject to|until|once|if|when|after)/.source,
].join('|'), 'i');
const APPROVED_WORDS = /\bapprov|looks good|looks fine|lgtm|no changes\b/i;
/** A verdict field that approves: one of the approval words alone. "approval pending" or "approved?" is not one. */
const APPROVED_VERDICT = /^(?:approved?|lgtm|ship(?: it)?|looks good(?: to me)?)[.!]?$/;

/**
 * The answer as JSON, or as the words in it, with the findings it raised (an empty list on approval).
 *
 * `complete` says whether this reply may resolve prior findings: an approval, or a change request whose findings
 * list was read whole (engine/findings.js read: every entry a finding, none past the cap). The findings are the
 * same records the ledger is built from, so what counts as read here is what the merge sees.
 */
function readReview(text) {
    const raw = String(text || '').trim();
    if (!raw) return { verdict: 'changes_requested', summary: 'the reviewer said nothing', findings: [], complete: false };
    const { records, intact } = readFindings(raw);
    const findings = records.map((r) => ({ file: r.file, line: r.line, text: r.text, severity: r.severity }));
    const out = (verdict, summary) => ({
        verdict, summary: String(summary).slice(0, 4000), findings,
        complete: intact && (verdict === 'approved' || findings.length > 0),
    });
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start >= 0 && end > start) {
        let doc = null;
        try { doc = JSON.parse(raw.slice(start, end + 1)); } catch { /* not JSON: read the words */ }
        if (doc && typeof doc === 'object') {
            const verdict = String(doc.verdict || '').toLowerCase().trim();
            // A verdict the reviewer wrote is read as written: only a bare approval word approves; any other
            // verdict ("not approved", "approval pending", "approval denied", "needs work") is a change request.
            if (verdict) return out(APPROVED_VERDICT.test(verdict.replace(/[\s_]+/g, ' ')) ? 'approved' : 'changes_requested', doc.summary || raw);
            if (doc.summary) return out('changes_requested', doc.summary);
        }
    }
    return out(!NOT_APPROVED.test(raw) && APPROVED_WORDS.test(raw) ? 'approved' : 'changes_requested', raw);
}

/** The verdict alone (the older callers). */
function readVerdict(text) {
    const read = readReview(text);
    return { verdict: read.verdict, summary: read.summary };
}

/**
 * The review itself: one request to OpenVibe.AI, read as a verdict.
 *
 * @param {object} what
 * @param {string} what.baseUrl OpenVibe.AI's OpenAI-compatible root
 * @param {string} what.token the task's token (never logged)
 * @param {string} what.model the reviewer's model
 * @param {string} what.family the reviewer's family
 * @param {string} [what.patch] the diff
 * @param {string} [what.reviewedHead] last commit already reviewed; when paired with head, patch is that incremental range
 * @param {string} [what.head] current commit being reviewed
 * @param {string} [what.summary] what the change was for
 * @param {function} [what.fetchImpl] fetch, for a test
 * @returns {Promise<{ family: string, model: string, verdict: string, summary: string, resolved_model?: string, disclosure?: object }>} the verdict
 */
async function reviewWithAi({
    baseUrl = 'https://ai.openvibe.services/v1',
    token,
    model,
    family = null,
    patch = '',
    summary = '',
    tests = null,
    prior = [],
    reviewedHead = null,
    head = null,
    axis = null,
    standards = '',
    fetchImpl = globalThis.fetch,
    ask = null,
} = {}) {
    const prompt0 = reviewPrompt({ patch, summary, tests, prior, reviewedHead, head, axis, standards });
    // 12-13 (the owner: "If it's running on the user's own machine, why would it spend vibes?"): a task on the person's
    // own signed-in machine carries no run token; an agent of another family signed in there answers instead, on their
    // own plan. `ask(prompt)` -> { text, model, family }.
    if (typeof ask === 'function') return reviewLocally({ ask, prompt: prompt0, model, family, prior, reviewedHead, head });
    if (!token) throw new Error('the review needs the task\'s token');
    if (!model) throw new Error('the review needs a model');
    const root = String(baseUrl).replace(/\/+$/, '');
    const prompt = prompt0;
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
    let res = await fetchImpl(`${root}/chat/completions`, {
        method: 'POST', headers, body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }] }),
    });
    let doc = res ? await res.json().catch(() => null) : null;
    const codeOf = (body) => (body && body.error && typeof body.error === 'object' ? body.error.code : null) || (body && body.code) || null;
    // A 404 for a model AI refused is final; only a provider that does not speak chat completions gets the other
    // dialect, and it is asked for the same model.
    if (res && res.status === 404 && !/^ai\.model_/.test(String(codeOf(doc) || ''))) {
        res = await fetchImpl(`${root}/messages`, {
            method: 'POST', headers, body: JSON.stringify({ model, max_tokens: 1200, messages: [{ role: 'user', content: prompt }] }),
        });
        doc = await res.json().catch(() => null);
    }
    if (!res || !res.ok) {
        const err = (doc && doc.error && typeof doc.error === 'object') ? doc.error : null;
        const code = String((err && err.code) || (doc && doc.code) || '') || null;
        const detail = String((err && (err.message || err.detail)) || (doc && (doc.detail || doc.title)) || '').slice(0, 300);
        throw new Error(`OpenVibe.AI refused the review (HTTP ${res && res.status}${code ? `, ${code}` : ''})${detail ? `: ${detail}` : ''}`);
    }
    const body = doc;
    const text = body && body.choices && body.choices[0] && body.choices[0].message && body.choices[0].message.content
        ? body.choices[0].message.content
        : (body && body.content && Array.isArray(body.content) ? body.content.map((c) => c && c.text).filter(Boolean).join(' ') : '');
    const read = readReview(text);
    // A reviewer that said nothing reviewed nothing: its prior findings are kept, never silently marked addressed.
    // The same holds for an inconclusive reply (a change request whose findings could not all be read): only an
    // approval, or a reply whose findings were read whole, may resolve missing priors (readReview's complete).
    const ledger = String(text || '').trim() ? fromReview(text, prior, { complete: read.complete }) : { findings: normalize(prior), lifecycle: null, line: null };
    // The route disclosure (D3'): the model that actually ran, the deployment and the cost, inside x_openvibe.
    const x = body && body.x_openvibe && typeof body.x_openvibe === 'object' ? body.x_openvibe : null;
    const resolved = x && x.resolved_model ? String(x.resolved_model) : (body && body.model ? String(body.model) : model);
    return {
        family: familyOf(resolved) || family || familyOf(model) || null,
        model: resolved,
        requested_model: model,
        ...(reviewedHead && head ? { reviewed_head: reviewedHead, head } : {}),
        ...(x && x.resolved_model ? { resolved_model: String(x.resolved_model) } : {}),
        ...(x ? { disclosure: x } : {}),
        ...(x && Number.isFinite(+x.cost_usd) ? { cost_usd: +x.cost_usd } : {}),
        verdict: read.verdict,
        summary: read.summary.trim().split(/\s+/).slice(0, 400).join(' '),
        raw_findings: read.findings,
        complete: read.complete,
        reviewed: !!String(text || '').trim(),
        // The persisted lifecycle: ACTIVE/RESOLVED records and the addressed/reappeared/still open/new line.
        findings: ledger.findings,
        lifecycle: ledger.lifecycle,
        lifecycle_line: lifecycleLine(ledger.lifecycle),
    };
}

/** The review by an agent on the person's own machine: the same prompt and reading, no token and no cost. */
async function reviewLocally({ ask, prompt, model, family, prior = [], reviewedHead = null, head = null }) {
    const answer = await ask(prompt);
    const text = String((answer && answer.text) || '');
    const read = readReview(text);
    const ledger = text.trim() ? fromReview(text, prior, { complete: read.complete }) : { findings: normalize(prior), lifecycle: null, line: null };
    const ran = (answer && answer.model) || model || null;
    return {
        family: (answer && answer.family) || familyOf(ran) || family || null,
        model: ran,
        requested_model: model || ran,
        local: true,
        ...(answer && answer.agent ? { agent: answer.agent } : {}),
        ...(reviewedHead && head ? { reviewed_head: reviewedHead, head } : {}),
        cost_usd: 0,
        verdict: read.verdict,
        summary: read.summary.trim().split(/\s+/).slice(0, 400).join(' '),
        raw_findings: read.findings,
        complete: read.complete,
        reviewed: !!text.trim(),
        findings: ledger.findings,
        lifecycle: ledger.lifecycle,
        lifecycle_line: lifecycleLine(ledger.lifecycle),
    };
}

/** Separate model contexts. A missing ticket is recorded as not run, never as an approval. */
async function reviewTwoAxes(options = {}) {
    const spec = String(options.summary || '').trim();
    const prior = Array.isArray(options.prior) ? options.prior : [];
    // Each axis is shown its own priors, the ones both raised, and those with no axis.
    const standards = await reviewWithAi({ ...options, axis: 'standards', summary: '', prior: prior.filter((f) => f.axis !== 'spec') });
    const specification = spec ? await reviewWithAi({ ...options, axis: 'spec', prior: prior.filter((f) => f.axis !== 'standards') }) : null;
    const { merge, lifecycleLine, parse } = require('./findings');
    if (!standards.reviewed || (specification && !specification.reviewed)) return {
        ...standards, verdict: 'changes_requested', summary: 'a reviewer said nothing',
        axes: { standards: { verdict: standards.reviewed ? standards.verdict : 'not_run' }, spec: { verdict: specification ? (specification.reviewed ? specification.verdict : 'not_run') : 'not_run' } },
        complete: false, findings: normalize(prior), lifecycle: null, lifecycle_line: null,
    };
    const standardFindings = parse(JSON.stringify({ findings: standards.raw_findings.map((f) => ({ ...f, axis: 'standards' })) }));
    const specFindings = specification ? parse(JSON.stringify({ findings: specification.raw_findings.map((f) => ({ ...f, axis: 'spec' })) })) : [];
    const interleaved = [];
    for (let i = 0; i < MAX_FINDINGS; i++) {
        if (standardFindings[i]) interleaved.push(standardFindings[i]);
        if (specFindings[i]) interleaved.push(specFindings[i]);
    }
    // One finding raised on both axes is one record owned by both: a later round that skips either axis then
    // never resolves it (nor drops its acknowledgement) just because the axis that happened to be kept was quiet.
    const onSpec = new Set(specFindings.map((f) => f.finding_id));
    const onBoth = new Set(standardFindings.filter((f) => onSpec.has(f.finding_id)).map((f) => f.finding_id));
    const current = interleaved.map((f) => (onBoth.has(f.finding_id) ? { ...f, axis: 'both' } : f));
    // Either axis inconclusive (a change request whose findings were not all read) resolves nothing this round.
    const complete = standards.complete === true && (!specification || specification.complete === true);
    // Without a ticket spec the spec axis did not run: its priors (spec, or both axes) are out of scope — never
    // resolved by their absence, and one Standards raises again is matched against them (still open or
    // reappeared, never new) while an ACTIVE one keeps its axis and acknowledgement.
    const merged = merge(prior, current, { complete, inScope: spec ? null : (f) => f.axis !== 'spec' && f.axis !== 'both' });
    const failed = standards.verdict !== 'approved' || (specification && specification.verdict !== 'approved');
    return {
        ...standards,
        ...(specification ? { cost_usd: (standards.cost_usd || 0) + (specification.cost_usd || 0) } : {}),
        verdict: failed ? 'changes_requested' : 'approved',
        complete,
        summary: `Standards: ${standards.summary}; Spec: ${specification ? specification.summary : 'not run (no ticket spec)'}`.slice(0, 4000),
        axes: {
            standards: { verdict: standards.verdict, summary: standards.summary },
            spec: specification ? { verdict: specification.verdict, summary: specification.summary } : { verdict: 'not_run', summary: 'no ticket spec' },
        },
        findings: merged.findings,
        lifecycle: merged.lifecycle,
        lifecycle_line: lifecycleLine(merged.lifecycle),
    };
}

module.exports = {
    FAMILIES, HARNESS_FAMILY,
    familyOf, authorFamily, pickReviewer, reviewPrompt, readReview, readVerdict, reviewWithAi, reviewTwoAxes,
};
