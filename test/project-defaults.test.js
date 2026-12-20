'use strict';
/**
 * Codes new-project defaults (backlog item 72, Stages): a person with no project who starts work in Codes
 * gets exactly one default project, named for the surface that created it — 'My code' from the guided-run
 * and account paths, 'Conductor' from a conductor — and every later start reuses the first project they may
 * delegate in instead of minting another. An archived-only project list counts as none: the next start
 * creates a fresh default rather than running in an archived project.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

const NODE = { ada: 'lnk_01J8Z3Q4R5S6T7V8W9X0Y1Z2N1', bo: 'lnk_01J8Z3Q4R5S6T7V8W9X0Y1Z2N2' };
const DEVICE = { ada: 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2N1', bo: 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2N2' };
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
    for (const u of [ada, bo]) {
        t.network.addNode(u.subject, { principal: NODE[u.username], node_id: 'node_' + u.username, name: 'laptop', status: 'active', last_seen_at: new Date().toISOString() });
        t.bot.addMachine({ id: DEVICE[u.username], node_id: NODE[u.username], name: 'laptop', online: true });
    }
    const post = (p, as, form) => t.get(p, { as, form, method: 'POST' });
    const submits = () => calls.filter((c) => c[0] === 'submit').map((c) => c[1]);
    const projectsOf = (user) => [...t.network.state.projects.values()].filter((p) => p.owner === user.subject);

    try {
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

        done();
    } catch (e) {
        console.error(e);
        process.exitCode = 1;
    }
})();
