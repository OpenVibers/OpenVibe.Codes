'use strict';
// A finished task's branch proposed on its forge (12-11, Codex's Run test: the branch was pushed but the runner asked
// OpenVibe.Git for /pulls with "Authorization: token …"; Git reads only Basic or Bearer, saw nobody, and the private
// repository answered 404). OpenVibe.Git takes a change (POST …/changes { base_ref, head_ref }) and answers its row,
// whose page is /owner/name/changes/<number>; a Gitea-shaped forge keeps /pulls { head, base }. Both get Bearer.
const assert = require('assert');
const { changeRequest, changeUrl } = require('../harness/job');

let failed = 0;
const check = (name, fn) => { try { fn(); console.log(`  ✓ ${name}`); } catch (err) { failed += 1; console.log(`  ✗ ${name}\n      ${String(err && err.message).split('\n').slice(0, 6).join('\n      ')}`); } };

check('OpenVibe.Git: a change, with Bearer, base_ref and head_ref', () => {
    const r = changeRequest({ host: 'git.openvibe.codes', owner: 'alex', name: 'run-hello-1210-qa', branch: 'openvibe-codes/mxia4n26', base: 'main', prompt: 'add a line to hello.txt\nmore words', token: 'ogt_test' });
    assert.strictEqual(r.url, 'https://git.openvibe.codes/api/v1/repos/alex/run-hello-1210-qa/changes');
    assert.strictEqual(r.init.method, 'POST');
    assert.strictEqual(r.init.headers.Authorization, 'Bearer ogt_test');
    const body = JSON.parse(r.init.body);
    assert.deepStrictEqual({ title: body.title, base_ref: body.base_ref, head_ref: body.head_ref }, { title: 'add a line to hello.txt', base_ref: 'main', head_ref: 'openvibe-codes/mxia4n26' });
    assert.ok(!('head' in body) && !('base' in body), 'no Gitea fields');
});

check('another forge: a Gitea pull request, with Bearer', () => {
    const r = changeRequest({ host: 'codeberg.org', owner: 'ada', name: 'site', branch: 'b', base: 'main', prompt: 'x', token: 't' });
    assert.strictEqual(r.url, 'https://codeberg.org/api/v1/repos/ada/site/pulls');
    assert.strictEqual(r.init.headers.Authorization, 'Bearer t');
    const body = JSON.parse(r.init.body);
    assert.deepStrictEqual({ head: body.head, base: body.base }, { head: 'b', base: 'main' });
});

check('the page of the change', () => {
    assert.strictEqual(changeUrl({ id: 'chg_1', number: 7 }, { host: 'git.openvibe.codes', owner: 'alex', name: 'r' }), 'https://git.openvibe.codes/alex/r/changes/7');
    assert.strictEqual(changeUrl({ html_url: 'https://codeberg.org/ada/site/pulls/3' }, { host: 'codeberg.org', owner: 'ada', name: 'site' }), 'https://codeberg.org/ada/site/pulls/3');
    assert.strictEqual(changeUrl({ number: 3 }, { host: 'codeberg.org', owner: 'ada', name: 'site' }), null, 'a forge that names no page');
    assert.strictEqual(changeUrl(null, { host: 'git.openvibe.codes', owner: 'a', name: 'b' }), null);
});

if (failed) { console.log(`${failed} failed`); process.exitCode = 1; } else console.log('git-change-request: passed');
