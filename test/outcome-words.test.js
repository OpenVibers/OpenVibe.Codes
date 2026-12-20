'use strict';
// UI note #501 (12-11): a failed task's red line said "Didn't finish Didn't finish, with what is left: …", showed an
// internal usr_ id and the router's JSON. peopleNote keeps the sentence, says the state once, names "your account".
const assert = require('assert');
const { peopleNote } = require('../server/http/outcome-words');
const note = "Didn't finish, with what is left: review: the review failed: OpenVibe.AI refused the review (HTTP 402, ai.allowance_spent): The free AI allowance for usr_01KKT9AC60ABCDEFGHJKMNPQRS is spent, and the calling service has no budget to cover this run. Add a key for the person, or wait for the allowance to reset. {\"explain\":{\"objective\":\"exact\"}}";
const out = peopleNote("Didn't finish", note);
assert.ok(out.startsWith('With what is left: review: the review failed'), out);
assert.ok(!/Didn't finish/.test(out), 'the state is said once (in the bold word before it)');
assert.ok(!/usr_/.test(out), 'no internal id');
assert.ok(!/[{]/.test(out), 'no JSON after the sentence');
// 12-13 (UI note #824): the AI refusal in words, what led to it kept; the status and code are in the task's Details.
assert.strictEqual(out, "With what is left: review: the review failed: Today's free AI is used up. It comes back at midnight UTC; run it on your own plan or key meanwhile.");
assert.strictEqual(peopleNote("Didn't finish", 'HTTP 402 ai.allowance_spent: The free AI allowance for today is spent (200000 of 200000 tokens).'),
    "Today's free AI is used up. It comes back at midnight UTC; run it on your own plan or key meanwhile.");
assert.strictEqual(peopleNote("Didn't finish", 'the work failed: 429 quota.exceeded: quota exceeded for global *: $1 per day'), "The work failed: OpenVibe's AI reached its limit for today. Try again later.");
assert.strictEqual(peopleNote('Stopped', 'You stopped it.'), 'You stopped it.', 'a plain note is kept as it is');
assert.strictEqual(peopleNote('Failed', ''), '');
console.log('outcome-words: the state once, no internal ids, no machine JSON in a failed task\'s line');
