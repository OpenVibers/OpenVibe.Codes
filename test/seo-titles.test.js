'use strict';
/**
 * Searched titles (M6-1): the public pages title themselves with what people type into a search engine
 * ("AI coding agent catalog", "run coding tasks on your own machine", "contribute to open source")
 * instead of internal names. The WebSite JSON-LD carries a SearchAction to /improve?q=, which the
 * improve page really reads, and the SoftwareApplication carries a truthful feature list.
 * Signed-out readers still get the public pages; a signed-in-only task page stays refused.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

const titleOf = (html) => ((html.match(/<title>([^<]*)<\/title>/) || [])[1] || '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const metaOf = (html, name) => (html.match(new RegExp(`<meta name="${name}" content="([^"]*)"`)) || [])[1] || '';
const ldOf = (html) => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));

(async () => {
    const t = await boot();
    try {
        await check('home title carries the searched phrase, with SearchAction and feature list', async () => {
            const r = await t.get('/');
            assert.strictEqual(r.status, 200);
            assert.ok(titleOf(r.text).includes('Code with Any AI Agent'), titleOf(r.text));
            assert.ok(titleOf(r.text).length <= 60, `home title too long (${titleOf(r.text).length})`);
            const ld = ldOf(r.text);
            const site = ld.find((x) => x['@type'] === 'WebSite');
            assert.ok(site && site.potentialAction && site.potentialAction['@type'] === 'SearchAction', 'WebSite SearchAction');
            assert.ok(String(site.potentialAction.target.urlTemplate).includes('/improve?q={search_term_string}'), site.potentialAction.target.urlTemplate);
            const app = ld.find((x) => x['@type'] === 'WebApplication' || x['@type'] === 'SoftwareApplication');
            assert.ok(app && Array.isArray(app.featureList) && app.featureList.some((f) => /hand-off/i.test(f)), 'featureList with hand-offs');
        });

        await check('harnesses, improve and run pages carry searched titles and descriptions', async () => {
            const cases = [
                ['/harnesses', 'AI Coding Agent Catalog', /Claude Code, Codex/],
                ['/improve', 'Contribute to Open Source', /pull request/i],
                ['/run', 'Run AI Coding Tasks on Your Own Machine', /patch, a branch or a pull request/i],
            ];
            for (const [path, needle, descRe] of cases) {
                const r = await t.get(path);
                assert.strictEqual(r.status, 200, `${path}: ${r.status}`);
                assert.ok(titleOf(r.text).includes(needle), `${path}: ${titleOf(r.text)}`);
                assert.ok(titleOf(r.text).length <= 60, `${path}: title too long (${titleOf(r.text).length})`);
                assert.ok(descRe.test(metaOf(r.text, 'description')), `${path} description: ${metaOf(r.text, 'description')}`);
                if (path === '/run') {
                    const h1 = r.text.match(/<h1>([^<]*)<\/h1>/);
                    assert.ok(h1 && h1[1] === 'Run AI Coding Tasks on Your Own Machine', `/run visible H1: ${h1 && h1[1]}`);
                }
            }
        });

        await check('the advertised /improve?q= search filters every representation, not just HTML', async () => {
            const needle = 'openvibe.shared';
            const reps = [
                ['HTML', `/improve?q=${needle}`, {}],
                ['named .md', `/improve.md?q=${needle}`, {}],
                ['Accept markdown', `/improve?q=${needle}`, { headers: { Accept: 'text/markdown' } }],
                ['query markdown', `/improve?format=markdown&q=${needle}`, {}],
            ];
            for (const [label, path, opts] of reps) {
                const r = await t.get(path, opts);
                assert.strictEqual(r.status, 200, `${label}: ${r.status}`);
                assert.ok(r.text.includes('/improve/OpenVibers/OpenVibe.Shared'), `${label}: the match is listed`);
                assert.ok(!r.text.includes('/improve/OpenVibers/OpenVibe.Blog'), `${label}: non-matches stay filtered out`);
            }
        });

        await check('signed out, a task page is still refused (not a public 200)', async () => {
            const r = await t.get('/run/tasks/nope');
            assert.strictEqual(r.status, 404, `expected the task refusal, got ${r.status}`);
        });
    } finally {
        await done(t);
    }
})().catch((e) => { console.error(e); process.exit(1); });
