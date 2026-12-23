'use strict';
/**
 * A session is continued only by the agent that made it (harness/index.js resumePlan, plan 145). The machine's own
 * records (the kept runs, an API agent's saved conversation) say who made it: with no agent named, that agent takes the
 * resume even when routing would pick another; a named agent another agent's session belongs to is refused before any
 * agent starts; a session the records tie to no single agent available here is never handed to whichever agent routing
 * picks: the run starts a new session and says so.
 */
const assert = require('assert');
const { createHarness } = require('../harness');
const { createStore } = require('../harness/sessions');
const { fakeAgents } = require('./helpers/fake-agents');
const { check, done } = require('./helpers/boot');

const collect = async (run) => { const out = []; for await (const e of run) out.push(e); return out; };
const BIN = { 'claude-code': 'claude', codex: 'codex', opencode: 'opencode', 'command-code': 'cmd' };

(async () => {
    const f = fakeAgents();
    const harness = (env = f.env) => createHarness({ env, store: createStore({ env }) });
    const h = harness();

    // Every start any adapter gets, with the session it was asked to continue.
    const starts = [];
    for (const adapter of Object.values(h.adapters)) {
        if (adapter._resumeSpy) continue;
        const start = adapter.start;
        adapter.start = (t, ctx) => { starts.push({ agent: adapter.id, resume: t.resume || null }); return start.call(adapter, t, ctx); };
        adapter._resumeSpy = true;
    }
    const opts = { cwd: f.work, sandboxed: true, handoff: false };

    // The agent routing picks here, and one of the others: the session to continue is the other one's.
    const picked = h.route({ task: 'edit', permission: 'edit', sandboxed: true }).selected.split(':')[0];
    const owner = ['claude-code', 'codex'].find((a) => a !== picked);
    const other = Object.keys(BIN).find((a) => a !== owner);
    const first = h.run({ prompt: 'start the work', agent: owner, ...opts });
    await collect(first);
    const session = first.summary().attempts[0].session_id;
    assert.ok(session, 'the first run kept its session');

    await check('no agent named: the agent that made the session continues it, not the one routing picks', async () => {
        starts.length = 0;
        const run = h.run({ prompt: 'carry on', resume: session, ...opts });
        const events = await collect(run);
        assert.deepStrictEqual(starts, [{ agent: owner, resume: session }]);
        assert.strictEqual(run.summary().attempts[0].agent, owner);
        assert.strictEqual(events.find((e) => e.type === 'result').is_error, false);
    });

    await check('a named agent cannot continue another agent\'s session: refused before anything starts', async () => {
        starts.length = 0;
        const run = h.run({ prompt: 'carry on', agent: other, resume: session, ...opts });
        const events = await collect(run);
        assert.deepStrictEqual(starts, []);
        const r = events.find((e) => e.type === 'result');
        assert.strictEqual(r.is_error, true);
        assert.match(r.result, /cannot continue that session: .* made it/);
        assert.strictEqual(run.summary().attempts.length, 0);
    });

    await check('the agent that made it, named, continues it', async () => {
        starts.length = 0;
        await collect(h.run({ prompt: 'carry on', agent: owner, resume: session, ...opts }));
        assert.deepStrictEqual(starts, [{ agent: owner, resume: session }]);
    });

    await check('an API agent\'s saved conversation names its agent too', async () => {
        h.store.save('api_saved1', { agent: 'deepseek', model: 'm', messages: [{ role: 'system', content: 'x' }] });
        starts.length = 0;
        const events = await collect(h.run({ prompt: 'carry on', agent: 'claude-code', resume: 'api_saved1', ...opts }));
        assert.deepStrictEqual(starts, []);
        assert.match(events.find((e) => e.type === 'result').result, /cannot continue that session: DeepSeek made it/);
    });

    await check('no agent named and no record of the session: a new session, said so, never someone else\'s id', async () => {
        starts.length = 0;
        const events = await collect(h.run({ prompt: 'carry on', resume: 'nobody-made-this', ...opts }));
        assert.strictEqual(starts.length, 1);
        assert.strictEqual(starts[0].resume, null);
        const note = events.find((e) => e.type === 'system' && e.subtype === 'warning');
        assert.match(note.text, /not continued: no run kept on this machine made that session\. This run starts a new session/);
    });

    await check('two agents with a session by the same id: neither is trusted with it', async () => {
        const twin = h.run({ prompt: 'start', agent: other, ...opts });
        await collect(twin);
        const theirs = twin.summary().attempts[0].session_id;
        // A record that says another agent made the same id (an id is the harness's own, not a unique key across them).
        h.store.saveRun('run_00000000000000_twin00', { attempts: [{ agent: owner, session_id: theirs }] });
        starts.length = 0;
        const events = await collect(h.run({ prompt: 'carry on', resume: theirs, ...opts }));
        assert.strictEqual(starts[0].resume, null);
        assert.match(events.find((e) => e.subtype === 'warning').text, /more than one agent here/);
    });

    await check('the agent that made it is not here: a new session with another agent, said so', async () => {
        const without = fakeAgents({}, { include: Object.values(BIN).filter((b) => b !== BIN[owner]) });
        const env = { ...without.env, OPENVIBE_CODES_HOME: f.env.OPENVIBE_CODES_HOME };
        const h2 = harness(env);
        starts.length = 0;
        const events = await collect(h2.run({ prompt: 'carry on', resume: session, ...opts }));
        assert.strictEqual(starts.length, 1);
        assert.notStrictEqual(starts[0].agent, owner);
        assert.strictEqual(starts[0].resume, null);
        assert.match(events.find((e) => e.subtype === 'warning').text, /made it and cannot take this run here \(.*not on PATH/);
        without.cleanup();
    });

    await check('a run kept unreadable names no one: the session is not handed on', async () => {
        const broken = createHarness({ env: f.env, store: { ...createStore({ env: f.env }), listRuns() { throw new Error('disk'); }, load() { throw new Error('disk'); } } });
        starts.length = 0;
        const events = await collect(broken.run({ prompt: 'carry on', resume: session, ...opts }));
        assert.strictEqual(starts[0].resume, null);
        assert.ok(events.some((e) => e.subtype === 'warning'));
    });

    f.cleanup();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
