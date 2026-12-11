'use strict';
// UI note #501 (12-11): a failed task's red line said "Didn't finish Didn't finish, with what is left: …", showed an
// internal usr_ id and the router's JSON. peopleNote keeps the sentence, says the state once, names "your account".
const assert = require('assert');
const { peopleNote } = require('../server/http/outcome-words');
const note = "Didn't finish, with what is left: review: the review failed: OpenVibe.AI refused the review (HTTP 402, ai.allowance_spent): The free AI allowance for usr_01KKT9AC60ABCDEFGHJKMNPQRS is spent, and the calling service has no budget to cover this run. Add a key for the person, or wait for the allowance to reset. {\"explain\":{\"objective\":\"exact\"}}";
const out = peopleNote("Didn't finish", note);
assert.ok(out.startsWith('With what is left: review: the review failed'), out);
assert.ok(!/Didn't finish/.test(out), 'the state is said once (in the bold word before it)');
assert.ok(!/usr_/.test(out) && /for your account is spent/.test(out), 'no internal id');
assert.ok(!/[{]/.test(out) && out.endsWith('wait for the allowance to reset.'), 'no JSON after the sentence');
assert.strictEqual(peopleNote('Stopped', 'You stopped it.'), 'You stopped it.', 'a plain note is kept as it is');
assert.strictEqual(peopleNote('Failed', ''), '');
console.log('outcome-words: the state once, no internal ids, no machine JSON in a failed task\'s line');
