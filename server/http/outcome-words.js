'use strict';
/**
 * Why a task did not finish, in a person's words (UI note #501, 12-11): the red line under a failed task repeated its own
 * state ("Didn't finish Didn't finish, with what is left: …"), showed the person's internal id and the router's JSON, and
 * one long word pushed a phone page 9 px wide. The note keeps its sentence; the state word is not said twice, an internal
 * id reads "your account", and the machine detail after the sentence (a JSON object) stays in the task's record.
 */
/**
 * OpenVibe.AI's refusals, said for a person (12-13, Codex's UI note #824: the result read "HTTP 402 ai.allowance_spent: …"
 * with the whole explanation). The status and the code stay in the task's Details.
 */
const AI_REFUSALS = [
    [/ai\.allowance_spent|free AI allowance (?:for \S+ |for today )?is (?:spent|switched off)/i, 'Today\'s free AI is used up. It comes back at midnight UTC; run it on your own plan or key meanwhile.'],
    [/quota\.exceeded/i, 'OpenVibe\'s AI reached its limit for today. Try again later.'],
    [/ai\.task_cap_reached/i, 'It reached the cap you set for one task.'],
    [/ai\.run_budget_reached|billing\.insufficient_funds|billing\.payer_required/i, 'Not enough Vibes for this run. Add some, or run it on your own plan or key.'],
    [/ai\.rate_limited/i, 'Too many requests right now. Try again in a minute.'],
];
/** The plain sentence for a note that carries one of OpenVibe.AI's refusals, or null. */
function aiReason(note) {
    const t = String(note || '');
    for (const [re, words] of AI_REFUSALS) if (re.test(t)) return words;
    return null;
}

function peopleNote(word, note) {
    const ai = aiReason(note);
    let text = String(note || '').trim();
    const state = String(word || '').trim();
    if (state && text.toLowerCase().startsWith(state.toLowerCase())) {
        text = text.slice(state.length).replace(/^[\s,.:;\u2014-]+/, '');
        if (text) text = text.charAt(0).toUpperCase() + text.slice(1);
    }
    const json = text.search(/\s[{[]"/);
    if (json >= 0) text = text.slice(0, json).trim();
    text = text.replace(/\b(?:usr|sub|dev)_[0-9A-HJKMNP-TV-Z]{26}\b/g, 'your account');
    // An AI refusal: what led to it is kept ("the review failed"), the refusal itself said in words (UI note #824).
    if (ai) {
        const at = text.search(/OpenVibe\.AI refused|\(?(?:HTTP )?\d{3}\b(?=[\s:,]*(?:ai|quota|billing)\.)|\(?HTTP \d{3}\b|\bai\.[a-z_]+|\bquota\.exceeded|\bbilling\.[a-z_]+/i);
        const lead = at > 0 ? text.slice(0, at).replace(/[\s:,;(\u2014-]+$/, '') : '';
        text = lead ? `${lead.charAt(0).toUpperCase()}${lead.slice(1)}: ${ai}` : ai;
    }
    return text.length > 600 ? `${text.slice(0, 599)}\u2026` : text;
}

module.exports = { peopleNote, aiReason };
