'use strict';
/**
 * Why a task did not finish, in a person's words (UI note #501, 12-11): the red line under a failed task repeated its own
 * state ("Didn't finish Didn't finish, with what is left: …"), showed the person's internal id and the router's JSON, and
 * one long word pushed a phone page 9 px wide. The note keeps its sentence; the state word is not said twice, an internal
 * id reads "your account", and the machine detail after the sentence (a JSON object) stays in the task's record.
 */
function peopleNote(word, note) {
    let text = String(note || '').trim();
    const state = String(word || '').trim();
    if (state && text.toLowerCase().startsWith(state.toLowerCase())) {
        text = text.slice(state.length).replace(/^[\s,.:;\u2014-]+/, '');
        if (text) text = text.charAt(0).toUpperCase() + text.slice(1);
    }
    const json = text.search(/\s[{[]"/);
    if (json >= 0) text = text.slice(0, json).trim();
    text = text.replace(/\b(?:usr|sub|dev)_[0-9A-HJKMNP-TV-Z]{26}\b/g, 'your account');
    return text.length > 600 ? `${text.slice(0, 599)}\u2026` : text;
}

module.exports = { peopleNote };
