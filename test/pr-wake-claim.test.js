'use strict';
/**
 * Item 53 (AL4): the async wake must claim its binding before starting the follow-up. Two red checks on the
 * same PR arrive as two envelopes; handled concurrently (as they are on Postgres, where each delivery runs in
 * its own transaction), both used to pass the "ticket finished" check and start two follow-ups for one ticket,
 * overshooting the per-PR fix count. The wake now claims the binding with a separate claim, before it calls Run:
 * exactly one concurrent wake starts a follow-up, the other answers fix_running, and a failed start releases
 * the claim so the next red check can wake again.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { parseArgs } = require('../harness/job');
const { boot, check, done } = require('./helpers/boot');

const NOW = Date.now();
const REPO = 'https://github.com/OpenVibers/OpenVibe.Codes';
const PROJECT = 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1';
const SUBJECT = 'openvibers/openvibe.codes#999';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const redCheck = (name) => ({
    event_id: ids.newId('event'), event_type: 'github.check.completed', version: 1, source: 'github',
    actor: { type: 'service', id: 'github' }, timestamp: new Date(NOW).toISOString(),
    subject: { type: 'pr', id: SUBJECT },
    payload: {
        repo: 'openvibers/openvibe.codes', kind: 'check_run', conclusion: 'failure', check_name: name,
        head_sha: 'abc123', html_url: 'https://github.com/OpenVibers/OpenVibe.Codes/actions/runs/111',
        output: { title: 'broken', summary: 'it broke', text: 'not ok' },
    },
});

(async () => {
    const submissions = [];
    let delayMs = 0;
    const run = {
        enabled: true,
        async submit(o) {
            if (delayMs) await sleep(delayMs);
            submissions.push(o);
            return { id: `job_01J8Z3Q4R5S6T7V8W9X0Y1Z2J${submissions.length}`, state: 'queued' };
        },
        async read() { throw new Error('not used'); },
        async cancel() { return { state: 'cancelled' }; },
    };
    // Every launch first reads the PR from GitHub (AW-07): here it is open, and merges the ticket's branch.
    const github = { async pullRequestNow() { return { state: 'open', head_ref: 'al5-scratch', head_same_repo: true }; } };
    const t = await boot({ run, github, env: { CODES_PR_FOLLOW_ENABLED: '1' } });
    const db = t.ctx.store.db;
    const ada = t.network.addUser('ada');
    const args = parseArgs(JSON.stringify({ repo: REPO, prompt: 'Fix the typo on the page', permission: 'edit', push: { pull_request: true } }));
    const bindings = t.ctx.prBindings;

    // One bound ticket, as in test/pr-bindings.test.js.
    const task = await t.ctx.tasks.start({ subject: ada.subject, project: PROJECT, args });
    const job = {
        state: 'succeeded',
        result: { ok: true, summary: 'did it', push: { pushed: true, branch: 'al5-scratch', pull_request: `${REPO}/pull/999` } },
        timings: { started_at: new Date(NOW).toISOString(), finished_at: new Date(NOW).toISOString() },
        error: null,
    };
    await t.ctx.tasks.applyEvent(await db.maybe('SELECT * FROM run_tasks WHERE id = $1', [task.id]), { state: 'succeeded', job, timings: job.timings });
    const bound = await db.maybe('SELECT * FROM pr_bindings WHERE task_id = $1', [task.id]);
    assert.ok(bound && bound.state === 'active', 'setup: the ticket binds its PR');

    const bindingRow = () => db.maybe('SELECT * FROM pr_bindings WHERE repo = $1 AND pr_number = $2 ORDER BY created_at ASC', ['openvibers/openvibe.codes', 999]);

    await check('two concurrent red checks wake the ticket exactly once', async () => {
        delayMs = 120; // the follow-up start is in flight while the second wake looks at the binding
        const before = submissions.length;
        const [a, b] = await Promise.all([bindings.handleGithubEvent(redCheck('ci-a')), bindings.handleGithubEvent(redCheck('ci-b'))]);
        delayMs = 0;
        assert.strictEqual(submissions.length, before + 1, `expected exactly one follow-up, got ${submissions.length - before}`);
        assert.deepStrictEqual([a.outcome, b.outcome].sort(), ['ignored:fix_running', 'woke']);
        const row = await bindingRow();
        assert.strictEqual(row.fix_count, 1, 'the automatic-fix count moves once, not once per racing wake');
    });

    await check('a failed start releases the claim, so the next red check wakes again', async () => {
        // Finish the child task, then make the next start fail before dispatch (no branch to push).
        const row = await bindingRow();
        await db.exec("UPDATE run_tasks SET state = 'succeeded' WHERE id = $1", [row.task_id]);
        await db.exec("UPDATE pr_bindings SET branch = NULL WHERE id = $1", [row.id]);
        const before = submissions.length;
        const failed = await bindings.handleGithubEvent(redCheck('ci-c'));
        // A binding with no branch is not the PR's head branch on GitHub: nothing is claimed or started.
        assert.strictEqual(failed.outcome, 'ignored:not_pr_branch', failed.outcome);
        assert.strictEqual(submissions.length, before, 'a failed start submits nothing');
        assert.strictEqual((await bindingRow()).fix_count, 1, 'a failed start spends no fix');
        await db.exec("UPDATE pr_bindings SET branch = 'al5-scratch' WHERE id = $1", [row.id]);
        const again = await bindings.handleGithubEvent(redCheck('ci-d'));
        assert.strictEqual(again.outcome, 'woke', again.outcome);
        assert.strictEqual(submissions.length, before + 1, 'the released claim lets the next wake through');
        assert.strictEqual((await bindingRow()).fix_count, 2);
    });

    await t.close();
    done();
})().catch((e) => { process.stderr.write((e.stack || String(e)) + '\n'); process.exit(1); });
