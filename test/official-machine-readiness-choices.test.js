'use strict';
const assert = require('node:assert/strict');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    let doc, status = 200;
    const reads = [];
    const t = await boot({ fetchImpl: (url, init) => {
        if (new URL(url).pathname !== '/api/v1/nodes') return fetch(url, init);
        reads.push({ url: String(url), init });
        return Promise.resolve(Response.json(doc, { status }));
    } });
    const viewer = t.network.addUser('fixture');
    const node = (agents, patch = {}) => ({ official: true, online: true, name: 'Demo & Co', id: 'dev_fixture',
        agent_readiness: { checked_at: new Date().toISOString(), why: null, agents }, ...patch });
    const yes = { agent: 'claude', ready: true, why: null };
    const page = async () => {
        const r = await t.get('/', { as: viewer }); assert.equal(r.status, 200);
        const match = r.text.match(/<select\b([^>]*data-ch-official[^>]*)>([\s\S]*?)<\/select>/);
        assert.ok(match, 'official readiness picker on start form');
        assert.doesNotMatch(match[1], /\bname=/, 'never submitted as a task pin');
        return match[2];
    };
    try {
        await check('only confirmed ready official machines are offered per agent', async () => {
            doc = { nodes: [node([yes, { agent: 'codex', ready: false, why: 'Not signed in' }]),
                node([yes], { official: false, name: 'Community secret' })] };
            const html = await page();
            assert.match(html, /<option data-agent="claude-code">Claude Code · Demo &amp; Co · Ready<\/option>/);
            assert.match(html, /<option data-agent="codex" disabled>Codex · Demo &amp; Co · Not signed in<\/option>/);
            assert.match(html, /disabled>OpenCode · Demo &amp; Co · Not checked yet</);
            assert.doesNotMatch(html, /Community secret|dev_fixture/);
            assert.equal(reads[0].url, t.bot.url + '/api/v1/nodes');
            assert.equal(new Headers(reads[0].init.headers).has('authorization'), false);
        });
        await check('stale, offline, missing and malformed readings are never ready', async () => {
            for (const patch of [{ online: false }, { online: null }, { agent_readiness: null },
                { agent_readiness: { agents: [yes], checked_at: '2001-01-01T00:00:00Z' } },
                { agent_readiness: { agents: [{ ...yes, ready: 'true' }], checked_at: new Date().toISOString() } }]) {
                doc = { nodes: [node([yes], patch)] };
                assert.match(await page(), /data-agent="claude-code" disabled>/);
            }
        });
        await check('unavailable is distinct from a successful empty official list', async () => {
            doc = { nodes: [] };
            assert.match(await page(), /No official machines listed/);
            status = 503;
            assert.match(await page(), /Official readiness unavailable/);
        });
    } finally { await t.close(); }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
