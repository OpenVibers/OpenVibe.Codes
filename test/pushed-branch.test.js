'use strict';
/**
 * A task whose pull request did not open, with its branch pushed (config-agent-1205: the branch held the exact patch,
 * the pull request route failed, and the page said nothing changed). The task page says where the work is, links to
 * its patch, and opens the pull request from that branch, instead of "changed no files" or a whole new task.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { pushedBranch } = require('../server/http/pushed-branch');

const ONLY_BRANCH = 'tsk_01ARZ3NDEKTSV4RRFFQ69G5FB1';
const WITH_FILES = 'tsk_01ARZ3NDEKTSV4RRFFQ69G5FB2';
const NO_RESULT = 'tsk_01ARZ3NDEKTSV4RRFFQ69G5FB3';
const REPO = 'https://github.com/OpenVibers/OpenVibe.Codes';
const BRANCH = 'openvibe-codes/fix-footer';
const BRANCH_URL = `${REPO}/tree/${encodeURIComponent(BRANCH)}`;
const COMPARE = `${REPO}/compare/main...openvibe-codes/fix-footer`;
const push = { pushed: true, branch: BRANCH, branch_url: BRANCH_URL, pull_request_error: 'GitHub answered 422' };

(async () => {
    await check('the branch, its patch and its pull request come from the result, and only from what it proves', async () => {
        assert.deepStrictEqual(pushedBranch({ base: 'main', push }), { branch: BRANCH, href: BRANCH_URL, compare: COMPARE, open: `${COMPARE}?expand=1` });
        assert.deepStrictEqual(pushedBranch(JSON.stringify({ push })), { branch: BRANCH, href: BRANCH_URL, compare: `${REPO}/compare/openvibe-codes/fix-footer`, open: `${REPO}/compare/openvibe-codes/fix-footer?expand=1` }, 'stored text reads too; no base compares with the default branch');
        assert.strictEqual(pushedBranch({ push: { ...push, pushed: false } }), null, 'a push that failed is no branch');
        assert.strictEqual(pushedBranch({ push: { pushed: 'true', branch: BRANCH } }), null, 'only pushed: true counts');
        assert.strictEqual(pushedBranch({ push: { ...push, branch: '../main' } }), null, 'nor a name no branch can have');
        assert.strictEqual(pushedBranch(null), null);
        const hostile = pushedBranch({ push: { ...push, branch_url: 'javascript:alert(1)' } });
        assert.deepStrictEqual(hostile, { branch: BRANCH, href: null, compare: null, open: null }, 'a link that is not https is dropped');
        const forge = pushedBranch({ push: { ...push, branch_url: 'https://git.openvibe.codes/ada/site/tree?ref=openvibe-codes%2Ffix-footer' } });
        assert.strictEqual(forge.href, 'https://git.openvibe.codes/ada/site/tree?ref=openvibe-codes%2Ffix-footer', 'another forge keeps its branch page');
        assert.strictEqual(forge.compare, null, 'and gets no GitHub compare view');
        assert.strictEqual(pushedBranch({ base: BRANCH, push }).compare, null, 'a follow-up pushed onto its own base has nothing to compare');
    });

    const t = await boot();
    const db = t.ctx.store.db;
    const ada = t.network.addUser('pushed-branch-ada');
    const now = Date.now();
    const seed = (id, prompt, state, result) => db.exec(`INSERT INTO run_tasks (id, subject, project_id, repo, ref, prompt, agent, state, result, pull_request, created_at, updated_at)
        VALUES ($1,$2,'prj_01ARZ3NDEKTSV4RRFFQ69G5FAW',$3,'main',$4,'codex',$5,$6::jsonb,true,$7,$7)`, [id, ada.subject, REPO, prompt, state, result == null ? null : JSON.stringify(result), now]);

    try {
        await check('a result without a file list, but with its branch pushed, shows the branch and its patch', async () => {
            await seed(ONLY_BRANCH, 'Fix the footer', 'succeeded', { ok: true, base: 'main', push });
            const page = await t.get(`/tasks/${ONLY_BRANCH}`, { as: ada });
            assert.strictEqual(page.status, 200, page.text.slice(0, 200));
            assert.ok(page.text.includes(`The changes are on <a href="${BRANCH_URL}" rel="noopener noreferrer"><code>${BRANCH}</code></a>.`), 'the Changes line names the branch');
            assert.ok(page.text.includes(`<a href="${COMPARE}" rel="noopener noreferrer">See the patch</a>`), 'and links to its patch');
            assert.ok(page.text.includes('The pull request was not opened: GitHub answered 422'), 'the pull request failure is said');
            assert.ok(page.text.includes(`<a href="${COMPARE}?expand=1" rel="noopener noreferrer">Open it from the branch</a>`), 'and it opens from the branch');
            assert.ok(!/changed no files|No files changed/.test(page.text), 'never "changed no files"');
        });

        await check('a result with its files keeps them, and its pull request still opens from the branch', async () => {
            await seed(WITH_FILES, 'Fix the header', 'succeeded', { ok: true, base: 'main', files: [{ path: 'README.md', added: 1, removed: 1 }], patch: '@@ -1 +1 @@\n-teh\n+the\n', push });
            const page = await t.get(`/tasks/${WITH_FILES}`, { as: ada });
            assert.strictEqual(page.status, 200);
            assert.ok(page.text.includes('1 file changed') && page.text.includes('+the'), 'the files and the diff');
            assert.ok(!page.text.includes('The changes are on'), 'no second line for the same work');
            assert.ok(page.text.includes(`${COMPARE}?expand=1`), 'the pull request opens from the branch');
        });

        await check('a branch link that is not https is never a link', async () => {
            const T = 'tsk_01ARZ3NDEKTSV4RRFFQ69G5FB4';
            await seed(T, 'Fix the menu', 'succeeded', { ok: true, push: { ...push, branch_url: 'javascript:alert(1)' } });
            const page = await t.get(`/tasks/${T}`, { as: ada });
            assert.ok(!page.text.includes('javascript:alert(1)'), 'the link is dropped');
            assert.ok(page.text.includes(`The changes are on <code>${BRANCH}</code>.`), 'the branch is still named');
        });

        await check('the Run page says the same', async () => {
            const page = await t.get(`/run/tasks/${ONLY_BRANCH}`, { as: ada });
            assert.strictEqual(page.status, 200, page.text.slice(0, 200));
            assert.ok(page.text.includes(`<a href="${COMPARE}">see the patch</a>`), 'the patch link');
            assert.ok(page.text.includes(`<a href="${COMPARE}?expand=1">open it from the branch</a>`), 'the pull request from the branch');
            assert.ok(!page.text.includes('No files changed'), 'never "No files changed"');
        });

        await check('a task that sent no result is not a task that changed nothing', async () => {
            await seed(NO_RESULT, 'Fix the logo', 'failed', null);
            const page = await t.get(`/tasks/${NO_RESULT}`, { as: ada });
            assert.strictEqual(page.status, 200);
            assert.ok(!/changed no files|The changes are on/.test(page.text));
        });
    } finally {
        await t.close();
        done();
    }
})();
