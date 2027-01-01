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

        // pushed-branch::patch-without-files — the count comes from the file list alone, the diff stands on its own.
        const PATCH = '@@ -1 +1 @@\n-teh\n+the\n';
        const PATCH_ONLY = 'tsk_01ARZ3NDEKTSV4RRFFQ69G5FB5';
        const PATCH_FILES = 'tsk_01ARZ3NDEKTSV4RRFFQ69G5FB6';
        await seed(PATCH_ONLY, 'Fix the title', 'succeeded', { ok: true, base: 'main', patch: PATCH, push });
        await seed(PATCH_FILES, 'Fix the title again', 'succeeded', { ok: true, base: 'main', files: [{ path: 'README.md', added: 1, removed: 1 }], patch: PATCH, push });
        const count = (text, needle) => text.split(needle).length - 1;

        await check('pushed-branch::patch-without-files: the chat card shows the branch, its patch link and the diff, with no invented count', async () => {
            const page = await t.get(`/tasks/${PATCH_ONLY}`, { as: ada });
            assert.strictEqual(page.status, 200, page.text.slice(0, 200));
            assert.ok(!/\d+ files? changed/.test(page.text), 'no "0 files changed" above a real edit');
            assert.ok(page.text.includes(`<a href="${COMPARE}" rel="noopener noreferrer">See the patch</a>`), 'the patch on its branch');
            assert.strictEqual(count(page.text, '<details class="ch-diff">'), 1, 'the diff, once');
            assert.ok(page.text.includes('+the'), 'with the edit in it');
            const full = await t.get(`/tasks/${PATCH_FILES}`, { as: ada });
            assert.ok(full.text.includes('<b>1 file changed</b>') && full.text.includes('<code>README.md</code>'), 'with README.md: 1 file');
            assert.strictEqual(count(full.text, '<details class="ch-diff">'), 1, 'and one diff');
        });

        await check('pushed-branch::patch-without-files: the C4 Changes panel says the same', async () => {
            const express = require('express');
            const http = require('http');
            const { createC4Routes } = require('../server/http/c4');
            const app = express();
            app.use((req, res, next) => { req.viewer = { kind: 'user', subject: ada.subject, name: 'Ada' }; next(); });
            app.use(createC4Routes({ ...t.ctx, chatShell: null }));
            const server = await new Promise((resolve) => { const s = http.createServer(app); s.listen(0, '127.0.0.1', () => resolve(s)); });
            try {
                const changes = async (id) => {
                    const r = await fetch(`http://127.0.0.1:${server.address().port}/tasks/${id}`);
                    const text = await r.text();
                    assert.strictEqual(r.status, 200, text.slice(0, 300));
                    const m = /<section id="changes" class="c4-panel" role="tabpanel">([\s\S]*?)<\/section><section id="proof"/.exec(text);
                    assert.ok(m, 'the Changes panel');
                    return m[1];
                };
                const only = await changes(PATCH_ONLY);
                assert.ok(!/\d+ files? changed/.test(only), 'no "0 files changed" above a real edit');
                assert.ok(only.includes(`The changes are on <a href="${BRANCH_URL}" rel="noopener noreferrer"><code>${BRANCH}</code></a>.`), 'the branch');
                assert.ok(only.includes(`href="${COMPARE}"`) && only.includes('See the patch on GitHub'), 'its patch');
                assert.strictEqual(count(only, 'class="c4-diff"'), 1, 'the diff, once');
                const full = await changes(PATCH_FILES);
                assert.ok(full.includes('1 file changed') && full.includes('<code>README.md</code>'), 'with README.md: 1 file');
                assert.ok(!full.includes('The changes are on'), 'no second line for the same work');
                assert.strictEqual(count(full, 'class="c4-diff"'), 1, 'and one diff');
            } finally {
                await new Promise((resolve) => server.close(resolve));
            }
        });

        await check('pushed-branch::patch-without-files: the Run page shows the patch, never "No files changed" above it', async () => {
            const T = 'tsk_01ARZ3NDEKTSV4RRFFQ69G5FB8';
            await seed(T, 'Fix the title, not pushed', 'succeeded', { ok: true, base: 'main', patch: PATCH });
            for (const id of [PATCH_ONLY, T]) {
                const page = await t.get(`/run/tasks/${id}`, { as: ada });
                assert.strictEqual(page.status, 200, page.text.slice(0, 200));
                assert.ok(!page.text.includes('No files changed'), `${id}: no "No files changed" above the patch`);
                assert.strictEqual(count(page.text, 'data-patch>'), 1, `${id}: the patch, once`);
            }
        });

        // pushed-branch::stored-run — a result kept as JSON text reads as the object it holds.
        await check('pushed-branch::stored-run: the Run page reads a result stored as text like the object', async () => {
            const T = 'tsk_01ARZ3NDEKTSV4RRFFQ69G5FB7';
            await seed(T, 'Fix the nav', 'succeeded', JSON.stringify({ ok: true, base: 'main', push }));
            const stored = await db.one('SELECT jsonb_typeof(result) AS kind FROM run_tasks WHERE id = $1', [T]);
            assert.strictEqual(stored.kind, 'string', 'the row holds the result as JSON text');
            const page = await t.get(`/run/tasks/${T}`, { as: ada });
            assert.strictEqual(page.status, 200, page.text.slice(0, 200));
            assert.ok(page.text.includes(`<a href="${COMPARE}">see the patch</a>`), 'the patch link');
            assert.ok(page.text.includes(`<a href="${COMPARE}?expand=1">open it from the branch</a>`), 'the pull request from the branch');
            assert.ok(page.text.includes('the pull request was not opened (GitHub answered 422)'), 'and why it did not open');
            const plain = await t.get(`/run/tasks/${ONLY_BRANCH}`, { as: ada });
            assert.ok(plain.text.includes(`<a href="${COMPARE}">see the patch</a>`) && plain.text.includes(`<a href="${COMPARE}?expand=1">open it from the branch</a>`), 'an ordinary object: both links');
        });

        // pushed-branch::stored-run-sparse — a file row that is not a file (null, no path) is skipped, never a 500.
        await check('pushed-branch::stored-run-sparse: the Run page skips an unusable file row and keeps the branch and the patch', async () => {
            const SPARSE = 'tsk_01ARZ3NDEKTSV4RRFFQ69G5FB9';
            const MIXED = 'tsk_01ARZ3NDEKTSV4RRFFQ69G5FBA';
            await seed(SPARSE, 'Fix the nav again', 'succeeded', JSON.stringify({ ok: true, base: 'main', push, patch: PATCH, files: [null] }));
            await seed(MIXED, 'Fix the nav once more', 'succeeded', JSON.stringify({ ok: true, base: 'main', push, patch: PATCH, files: [null, { added: 2 }, { path: 'README.md', added: 1, removed: 1 }] }));
            const page = await t.get(`/run/tasks/${SPARSE}`, { as: ada });
            assert.strictEqual(page.status, 200, page.text.slice(0, 300));
            assert.ok(!page.text.includes('Changed files'), 'no file table for a list with no file in it');
            assert.ok(page.text.includes(`<a href="${COMPARE}">see the patch</a>`), 'the branch and its patch link');
            assert.ok(page.text.includes(`<a href="${COMPARE}?expand=1">open it from the branch</a>`), 'the pull request from the branch');
            assert.strictEqual(count(page.text, 'data-patch>'), 1, 'the patch, once');
            assert.ok(!page.text.includes('No files changed'), 'never "No files changed"');
            const mixed = await t.get(`/run/tasks/${MIXED}`, { as: ada });
            assert.strictEqual(mixed.status, 200, mixed.text.slice(0, 300));
            assert.strictEqual(count(mixed.text, '<tr>'), 1, 'README.md alone: one file row');
            assert.ok(mixed.text.includes('<code>README.md</code>'), 'and it is README.md');
            assert.strictEqual(count(mixed.text, 'data-patch>'), 1, 'with the patch, once');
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
