'use strict';
// Pin and archive through the task API (plan 273, PATCH /api/v1/tasks/:id): other programs make the person's own
// choices too, not only the pages. Pinning takes a task out of the archive, archiving takes off its pin, nothing is
// deleted, updated_at does not move, and only the person themself (their own token) pins or archives.
const assert = require('assert');
const { validate } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const t = await boot();
    const ada = t.network.addUser('keep-ada');
    const bo = t.network.addUser('keep-bo');
    const db = t.ctx.store.db;
    const TASK = 'tsk_01ARZ3NDEKTSV4RRFFQ69G5KP1';
    const MOVED = Date.now() - 60_000;
    const patch = (who, json) => t.get(`/api/v1/tasks/${TASK}`, { bearer: t.network.userToken(who), method: 'PATCH', json });
    const row = () => db.one('SELECT title, pinned_at, archived_at, updated_at FROM run_tasks WHERE id = $1', [TASK]);
    try {
        await db.exec(`INSERT INTO run_tasks (id, subject, project_id, repo, ref, prompt, agent, state, result, created_at, updated_at) VALUES
            ($1, $2, 'prj_01ARZ3NDEKTSV4RRFFQ69G5FAW', 'https://github.com/a/b', 'main', 'Make the footer quieter', 'codex', 'succeeded', '{}'::jsonb, $3, $3)`,
        [TASK, ada.subject, MOVED]);

        await check('the person pins it: kept says when, the task is still codes.task@1, updated_at stays', async () => {
            const r = await patch(ada, { pinned: true });
            assert.strictEqual(r.status, 200, r.text);
            const body = r.json();
            assert.ok(validate('codes.task@1', body.task).valid, JSON.stringify(validate('codes.task@1', body.task).errors));
            assert.ok(!Number.isNaN(Date.parse(body.kept.pinned_at)), 'pinned_at is a time');
            assert.strictEqual(body.kept.archived_at, null);
            const now = await row();
            assert.ok(now.pinned_at, 'the pin is kept');
            assert.strictEqual(Number(now.updated_at), MOVED, 'a pin does not make it a task that just moved');
        });

        await check('archiving takes off the pin; unarchiving brings it back; nothing is deleted', async () => {
            const a = await patch(ada, { archived: true });
            assert.strictEqual(a.status, 200, a.text);
            assert.strictEqual(a.json().kept.pinned_at, null, 'archived is off the pins');
            assert.ok(a.json().kept.archived_at);
            const back = await patch(ada, { archived: false });
            assert.strictEqual(back.status, 200);
            assert.deepStrictEqual(back.json().kept, { pinned_at: null, archived_at: null });
            assert.strictEqual((await row()).title, null, 'the rest of the task is as it was');
        });

        await check('pinning an archived task brings it out of the archive', async () => {
            await patch(ada, { archived: true });
            const p = await patch(ada, { pinned: true });
            assert.strictEqual(p.json().kept.archived_at, null);
            assert.ok(p.json().kept.pinned_at);
            const off = await patch(ada, { pinned: false });
            assert.strictEqual(off.json().kept.pinned_at, null);
        });

        await check('a rename and a pin go in one call; a rename alone still answers as before', async () => {
            const r = await patch(ada, { title: 'Footer work', pinned: true });
            assert.strictEqual(r.status, 200, r.text);
            const now = await row();
            assert.strictEqual(now.title, 'Footer work');
            assert.ok(now.pinned_at);
            assert.notStrictEqual(Number(now.updated_at), MOVED, 'a rename still moves it');
            const named = await patch(ada, { title: '' });
            assert.strictEqual(named.status, 200);
            assert.ok(named.json().kept.pinned_at, 'a rename keeps the pin');
        });

        await check('pin and archive are true or false, never both, and something must be asked', async () => {
            assert.strictEqual((await patch(ada, { pinned: 'yes' })).status, 422);
            assert.strictEqual((await patch(ada, { archived: 1 })).status, 422);
            const both = await patch(ada, { pinned: true, archived: true });
            assert.strictEqual(both.status, 422);
            assert.strictEqual(both.json().code, 'codes.keep_invalid');
            assert.strictEqual((await patch(ada, {})).status, 422);
        });

        await check('another person gets 404; a service acting for the person gets 403 and changes nothing', async () => {
            const before = await row();
            assert.strictEqual((await patch(bo, { archived: true })).status, 404);
            const actor = t.network.mintService('svc:actor', 'openvibe.codes', ['codes.task.start', 'codes.task.read', 'codes.task.cancel']);
            const res = await fetch(`${t.base}/api/v1/tasks/${TASK}`, {
                method: 'PATCH', redirect: 'manual',
                headers: { Authorization: `Bearer ${actor}`, 'X-OV-Subject': ada.subject, 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify({ archived: true }),
            });
            assert.strictEqual(res.status, 403);
            assert.deepStrictEqual(await row(), before);
        });
    } finally {
        await done(t);
    }
})();
