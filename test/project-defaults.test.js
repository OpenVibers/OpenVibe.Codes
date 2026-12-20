'use strict';
/**
 * Codes new-project defaults (backlog item 72, Stages): a person with no project who starts work in Codes
 * gets exactly one default project, named for the surface that created it — 'My code' from the guided-run
 * and account paths, 'Conductor' from a conductor — and every later start reuses the first project they may
 * delegate in instead of minting another. An archived-only project list counts as none: the next start
 * creates a fresh default rather than running in an archived project. The singleton holds for sequential
 * starts on all three surfaces and for overlapping starts within one app instance across the Account and
 * Conductor paths (mixed pairs included: one shared in-flight ensure, server/domain/default-project.js).
 * Narrowed, disclosed limits: the guided path's ensure lives in pages.js, frozen by PR #761, so guided
 * overlaps (its own or mixed) are sequential-only until that merges; separate app instances cannot
 * coalesce in memory, so across instances tasks converge on the deterministic re-list-first project while
 * Network may still mint a duplicate there. A just-created project the re-list shows archived is never
 * returned on either covered path: a fresh one is minted instead.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { coalesced, eligible, pickFirst } = require('../server/domain/default-project');

const NODE = { ada: 'lnk_01J8Z3Q4R5S6T7V8W9X0Y1Z2N1', bo: 'lnk_01J8Z3Q4R5S6T7V8W9X0Y1Z2N2', cy: 'lnk_01J8Z3Q4R5S6T7V8W9X0Y1Z2N3', di: 'lnk_01J8Z3Q4R5S6T7V8W9X0Y1Z2N4' };
const DEVICE = { ada: 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2N1', bo: 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2N2', cy: 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2N3', di: 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2N4' };
const REPO = 'https://git.openvibe.codes/OpenVibers/OpenVibe.Codes';

(async () => {
    const calls = [];
    const jobs = new Map();
    let counter = 0;
    const run = {
        enabled: true,
        async submit(o) {
            counter++;
            const id = `job_01J8Z3Q4R5S6T7V8W9X0Y1Z2K${String(counter).padStart(2, '0')}`;
            jobs.set(id, { id, state: 'queued', args: o.args });
            calls.push(['submit', o]);
            return { id, state: 'queued' };
        },
        async read(jobId) { return jobs.get(jobId) || { id: jobId, state: 'running' }; },
        async cancel(jobId) { calls.push(['cancel', jobId]); return { id: jobId, state: 'cancelled' }; },
        async streamUrl() { throw new Error('no stream in this test'); },
    };
    const t = await boot({ run });
    const ada = t.network.addUser('ada');
    const bo = t.network.addUser('bo');
    const cy = t.network.addUser('cy');
    const di = t.network.addUser('di');
    for (const u of [ada, bo, cy, di]) {
        t.network.addNode(u.subject, { principal: NODE[u.username], node_id: 'node_' + u.username, name: 'laptop', status: 'active', last_seen_at: new Date().toISOString() });
        t.bot.addMachine({ id: DEVICE[u.username], node_id: NODE[u.username], name: 'laptop', online: true });
    }
    const post = (p, as, form) => t.get(p, { as, form, method: 'POST' });
    const submits = () => calls.filter((c) => c[0] === 'submit').map((c) => c[1]);
    const projectsOf = (user) => [...t.network.state.projects.values()].filter((p) => p.owner === user.subject);
    const addPerson = (name, n) => {
        const u = t.network.addUser(name);
        t.network.addNode(u.subject, { principal: `lnk_01J8Z3Q4R5S6T7V8W9X0Y1Z2N${n}`, node_id: 'node_' + name, name: 'laptop', status: 'active', last_seen_at: new Date().toISOString() });
        t.bot.addMachine({ id: `dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2N${n}`, node_id: `lnk_01J8Z3Q4R5S6T7V8W9X0Y1Z2N${n}`, name: 'laptop', online: true });
        return u;
    };
    // Simulates Network archiving a project the instant it is created (the re-list race): the first
    // project named `name` minted after this runs is archived before the creator's re-list reads it.
    const archiveFirstCreated = (name) => {
        const map = t.network.state.projects;
        const orig = map.set.bind(map);
        let done = false;
        map.set = (id, p) => { const r = orig(id, p); if (!done && p && p.name === name) { done = true; p.archived_at = new Date().toISOString(); } return r; };
        return () => { delete map.set; };
    };

    try {
        await check('the shared ensure coalesces per person, cleans up after rejection, and picks deterministically', async () => {
            let runs = 0;
            const slow = () => coalesced('unit-person', async () => { runs++; await new Promise((r) => setTimeout(r, 20)); return 'one'; });
            const [a, b] = await Promise.all([slow(), slow()]);
            assert.equal(a, 'one'); assert.equal(b, 'one');
            assert.equal(runs, 1, 'overlapping ensures ran the work once');
            await assert.rejects(coalesced('unit-person', async () => { runs++; throw new Error('db down'); }), /db down/);
            assert.equal(await coalesced('unit-person', async () => { runs++; return 'again'; }), 'again', 'a rejected ensure leaves nothing wedged (and no detached rejection)');
            const mk = (id, created_at, extra = {}) => ({ id, role: 'owner', archived_at: null, created_at, ...extra });
            const list = [mk('prj_b', '2026-01-01T00:00:00Z'), mk('prj_a', '2026-01-01T00:00:00Z'), mk('prj_old', '2025-01-01T00:00:00Z', { archived_at: '2026-02-01T00:00:00Z' })];
            assert.equal(eligible(list).length, 2, 'the archived project is never eligible');
            assert.equal(pickFirst(list).id, 'prj_a', 'earliest eligible, id breaks the tie, order-free');
            assert.equal(pickFirst([...list].reverse()).id, 'prj_a', 'same pick whatever order Network listed');
        });

        let adaProject = null;
        await check('the guided run creates the My code default once and reuses it', async () => {
            assert.equal(projectsOf(ada).length, 0, 'ada starts with no project');
            const first = await post('/improve/start', ada, { repo: REPO, ref: 'main', prompt: 'Fix the typo', agent: 'claude-code', permission: 'edit' });
            assert.equal(first.status, 303, first.text);
            const mine = projectsOf(ada);
            assert.equal(mine.length, 1, 'one default project was created');
            assert.equal(mine[0].name, 'My code', 'the guided-run default is named My code');
            adaProject = mine[0].id;
            assert.equal(submits().at(-1).project, adaProject, 'the run went into the default project');
            const second = await post('/improve/start', ada, { repo: REPO, ref: 'main', prompt: 'Fix another typo', agent: 'claude-code', permission: 'edit' });
            assert.equal(second.status, 303, second.text);
            assert.equal(projectsOf(ada).length, 1, 'the second start mints no duplicate');
            assert.equal(submits().at(-1).project, adaProject, 'the second run reuses the same project');
        });

        await check('a conductor creates the Conductor default only when the person has none', async () => {
            const res = await t.get('/api/v1/conductor', { as: bo, json: { folder: '/home/bo/openvibe', machine: NODE.bo, model: 'opus', safety: 'ask', note: 'carry on' } });
            assert.equal(res.status, 201, res.text);
            const mine = projectsOf(bo);
            assert.equal(mine.length, 1, 'one default project was created for bo');
            assert.equal(mine[0].name, 'Conductor', 'the conductor default is named Conductor');
            assert.equal(submits().at(-1).project, mine[0].id, 'the conductor turn runs in it');
            // Ada already has a default: her conductor reuses it instead of minting a Conductor project.
            const adaConductor = await t.get('/api/v1/conductor', { as: ada, json: { folder: '/home/ada/openvibe', machine: NODE.ada, model: 'opus', safety: 'ask', note: 'carry on' } });
            assert.equal(adaConductor.status, 201, adaConductor.text);
            assert.equal(projectsOf(ada).length, 1, 'no second project for ada');
            assert.equal(submits().at(-1).project, adaProject, 'ada conductor runs in her existing default');
        });

        await check('an archived-only project list counts as none: a fresh default is created', async () => {
            t.network.state.projects.get(adaProject).archived_at = new Date().toISOString();
            const again = await post('/improve/start', ada, { repo: REPO, ref: 'main', prompt: 'Fresh start', agent: 'claude-code', permission: 'edit' });
            assert.equal(again.status, 303, again.text);
            const mine = projectsOf(ada);
            assert.equal(mine.length, 2, 'a new default was minted beside the archived one');
            const fresh = mine.find((p) => p.id !== adaProject);
            assert.equal(fresh.name, 'My code', 'the fresh default carries the surface name');
            assert.equal(submits().at(-1).project, fresh.id, 'the run went into the fresh project, not the archived one');
        });

        await check('the Account path creates, reuses and replaces the My code default like the guided run', async () => {
            const account = (prompt) => t.get('/api/v1/me/tasks', { as: cy, method: 'POST', json: { repo: REPO, prompt } });
            assert.equal(projectsOf(cy).length, 0, 'cy starts with no project');
            const first = await account('Fix the typo via Account');
            assert.equal(first.status, 201, first.text);
            const mine = projectsOf(cy);
            assert.equal(mine.length, 1, 'Account created one default project');
            assert.equal(mine[0].name, 'My code', 'the Account default is named My code');
            assert.equal(submits().at(-1).project, mine[0].id, 'the Account task runs in the default project');
            const cyProject = mine[0].id;
            const second = await account('Another Account task');
            assert.equal(second.status, 201, second.text);
            assert.equal(projectsOf(cy).length, 1, 'the second Account start mints no duplicate');
            assert.equal(submits().at(-1).project, cyProject, 'the second Account task reuses the same project');
            t.network.state.projects.get(cyProject).archived_at = new Date().toISOString();
            const again = await account('Fresh Account start');
            assert.equal(again.status, 201, again.text);
            const all = projectsOf(cy);
            assert.equal(all.length, 2, 'archived-only: Account minted a fresh default beside the archived one');
            const fresh = all.find((p) => p.id !== cyProject);
            assert.equal(fresh.name, 'My code', 'the fresh Account default carries the surface name');
            assert.equal(submits().at(-1).project, fresh.id, 'the fresh Account task runs in the fresh project');
        });

        await check('a conductor with only an archived project mints a fresh Conductor default', async () => {
            const boProject = projectsOf(bo)[0].id;
            t.network.state.projects.get(boProject).archived_at = new Date().toISOString();
            const res = await t.get('/api/v1/conductor', { as: bo, json: { folder: '/home/bo/openvibe', machine: NODE.bo, model: 'opus', safety: 'ask', note: 'carry on after archive' } });
            assert.equal(res.status, 201, res.text);
            const mine = projectsOf(bo);
            assert.equal(mine.length, 2, 'a fresh default was minted beside the archived one');
            const fresh = mine.find((p) => p.id !== boProject);
            assert.equal(fresh.name, 'Conductor', 'the fresh conductor default carries the surface name');
            assert.equal(submits().at(-1).project, fresh.id, 'the conductor turn runs in the fresh project');
        });

        await check('two overlapping Account starts mint exactly one default project', async () => {
            assert.equal(projectsOf(di).length, 0, 'di starts with no project');
            const ask = (prompt) => t.get('/api/v1/me/tasks', { as: di, method: 'POST', json: { repo: REPO, prompt } });
            const [a, b] = await Promise.all([ask('Overlap one'), ask('Overlap two')]);
            assert.equal(a.status, 201, a.text);
            assert.equal(b.status, 201, b.text);
            const mine = projectsOf(di);
            assert.equal(mine.length, 1, 'overlapping starts converged on one project');
            assert.equal(mine[0].name, 'My code', 'the converged default is named My code');
            const mineSubmits = submits().filter((s) => s.subject === di.subject);
            assert.equal(mineSubmits.length, 2, 'both overlapping tasks started');
            assert.ok(mineSubmits.every((s) => s.project === mine[0].id), 'both overlapping tasks run in the one project');
        });

        await check('two overlapping conductor turns mint exactly one default project', async () => {
            const eli = t.network.addUser('eli');
            t.network.addNode(eli.subject, { principal: 'lnk_01J8Z3Q4R5S6T7V8W9X0Y1Z2N5', node_id: 'node_eli', name: 'laptop', status: 'active', last_seen_at: new Date().toISOString() });
            t.bot.addMachine({ id: 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2N5', node_id: 'lnk_01J8Z3Q4R5S6T7V8W9X0Y1Z2N5', name: 'laptop', online: true });
            const turn = () => t.get('/api/v1/conductor', { as: eli, json: { folder: '/home/eli/openvibe', machine: 'lnk_01J8Z3Q4R5S6T7V8W9X0Y1Z2N5', model: 'opus', safety: 'ask', note: 'overlap' } });
            const [a, b] = await Promise.all([turn(), turn()]);
            assert.equal(a.status, 201, a.text);
            assert.equal(b.status, 201, b.text);
            const mine = projectsOf(eli);
            assert.equal(mine.length, 1, 'overlapping conductor turns converged on one project');
            assert.equal(mine[0].name, 'Conductor', 'the converged default is named Conductor');
        });

        await check('overlapping Account and Conductor starts mint exactly one shared project', async () => {
            const fay = addPerson('fay', '6');
            const account = t.get('/api/v1/me/tasks', { as: fay, method: 'POST', json: { repo: REPO, prompt: 'Mixed overlap via Account' } });
            const conductor = t.get('/api/v1/conductor', { as: fay, json: { folder: '/home/fay/openvibe', machine: 'lnk_01J8Z3Q4R5S6T7V8W9X0Y1Z2N6', model: 'opus', safety: 'ask', note: 'mixed overlap via Conductor' } });
            const [a, b] = await Promise.all([account, conductor]);
            assert.equal(a.status, 201, a.text);
            assert.equal(b.status, 201, b.text);
            const mine = projectsOf(fay);
            assert.equal(mine.length, 1, 'the mixed overlap converged on one project');
            assert.ok(['My code', 'Conductor'].includes(mine[0].name), 'the one project carries a surface name');
            const mineSubmits = submits().filter((s) => s.subject === fay.subject);
            assert.equal(mineSubmits.length, 2, 'both mixed starts submitted');
            assert.ok(mineSubmits.every((s) => s.project === mine[0].id), 'both mixed tasks run in the one project');
        });

        await check('an Account start whose new project is archived at once mints a fresh one instead', async () => {
            const gus = addPerson('gus', '7');
            const restore = archiveFirstCreated('My code');
            try {
                const res = await t.get('/api/v1/me/tasks', { as: gus, method: 'POST', json: { repo: REPO, prompt: 'Archived at once via Account' } });
                assert.equal(res.status, 201, res.text);
            } finally { restore(); }
            const mine = projectsOf(gus);
            assert.equal(mine.length, 2, 'the archived-at-once project and its fresh replacement');
            const fresh = mine.find((p) => !p.archived_at);
            assert.ok(fresh, 'one project is still eligible');
            assert.equal(fresh.name, 'My code', 'the fresh replacement carries the surface name');
            assert.equal(submits().filter((s) => s.subject === gus.subject).at(-1).project, fresh.id, 'the task runs in the fresh project, not the archived one');
        });

        await check('a conductor whose new project is archived at once mints a fresh one instead', async () => {
            const hal = addPerson('hal', '8');
            const restore = archiveFirstCreated('Conductor');
            let res;
            try {
                res = await t.get('/api/v1/conductor', { as: hal, json: { folder: '/home/hal/openvibe', machine: 'lnk_01J8Z3Q4R5S6T7V8W9X0Y1Z2N8', model: 'opus', safety: 'ask', note: 'archived at once via conductor' } });
            } finally { restore(); }
            assert.equal(res.status, 201, res.text);
            const mine = projectsOf(hal);
            assert.equal(mine.length, 2, 'the archived-at-once project and its fresh replacement');
            const fresh = mine.find((p) => !p.archived_at);
            assert.ok(fresh, 'one project is still eligible');
            assert.equal(fresh.name, 'Conductor', 'the fresh replacement carries the surface name');
            assert.equal(submits().filter((s) => s.subject === hal.subject).at(-1).project, fresh.id, 'the conductor turn runs in the fresh project, not the archived one');
        });

        done();
    } catch (e) {
        console.error(e);
        process.exitCode = 1;
    }
})();
