'use strict';
/**
 * The public crawl artifacts (plan T11), fetched from the booted app: /robots.txt, /sitemap.xml,
 * /llms.txt, /llms-full.txt and the home page's JSON-LD. Each is served with the right status and
 * content type, carries at least one real entry, lists public pages only, and takes lastmod from the
 * site's own data (STATUS.json) — never from the clock.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { boot, check, done } = require('./helpers/boot');

const jq = (selector, body) => JSON.parse(execFileSync('jq', ['-c', selector], { input: body, encoding: 'utf8' }).trim());

const STATUS_UPDATED = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'STATUS.json'), 'utf8')).updated;
const PRIVATE = ['/projects', '/staff', '/auth/', '/oauth/test-callback'];

(async () => {
    const t = await boot();
    try {
        await check('robots.txt: 200 text/plain, sign-in and the API disallowed, the moved addresses crawlable (their 301s carry the ranking to openvibe.services), sitemap named', async () => {
            const r = await t.get('/robots.txt');
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('content-type'), /^text\/plain/);
            assert.match(r.headers.get('cache-control') || '', /public, max-age=\d+/);
            for (const d of ['/auth/', '/api/']) assert.ok(r.text.includes(`Disallow: ${d}`), `missing Disallow: ${d}`);
            for (const d of ['/projects', '/staff', '/docs']) assert.ok(!r.text.includes(`Disallow: ${d}`), `${d} must stay crawlable so engines follow its 301`);
            assert.ok(r.text.includes('Sitemap: https://openvibe.codes/sitemap.xml'), 'sitemap not named');
            assert.ok(/^User-agent: \*$/m.test(r.text), 'no User-agent: * group');
        });

        await check('sitemap.xml: 200 application/xml, real entries, lastmod from the data', async () => {
            const r = await t.get('/sitemap.xml');
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('content-type'), /^application\/xml/);
            assert.match(r.headers.get('cache-control') || '', /public, max-age=\d+/);
            for (const p of ['/', '/start', '/harnesses', '/improve', '/policy']) assert.ok(r.text.includes(`<loc>https://openvibe.codes${p}</loc>`), `no ${p} entry`);
            for (const p of ['/docs', '/projects', '/oauth', '/tools/webhooks', '/policy/transparency']) assert.ok(!r.text.includes(`<loc>https://openvibe.codes${p}</loc>`), `${p} moved to openvibe.services`);
            const lastmods = [...r.text.matchAll(/<lastmod>([^<]+)<\/lastmod>/g)].map((m) => m[1]);
            assert.ok(lastmods.length > 0, 'no lastmod anywhere');
            assert.ok(lastmods.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)), `bad lastmod: ${lastmods.slice(0, 3)}`);
            assert.ok(lastmods.every((d) => d === STATUS_UPDATED), `lastmod must come from STATUS.json (${STATUS_UPDATED}), got ${[...new Set(lastmods)].join(', ')}`);
            for (const p of PRIVATE) assert.ok(!r.text.includes(`https://openvibe.codes${p}`), `private path in sitemap: ${p}`);
        });

        await check('llms.txt: 200 text/plain, real links, nothing private', async () => {
            const r = await t.get('/llms.txt');
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('content-type'), /^text\/plain/);
            assert.match(r.headers.get('cache-control') || '', /public, max-age=\d+/);
            assert.ok(r.text.startsWith('# OpenVibe.Codes'), 'no title');
            // AGT-5: own pages are linked at their Markdown twins; Optional is the last section.
            assert.ok(r.text.includes('(https://openvibe.codes/harnesses.md)'), 'no agents link');
            assert.ok(r.text.includes('(https://openvibe.codes/improve.md)'), 'no Improve OpenVibe link');
            assert.ok(r.text.includes('(https://openvibe.codes/index.md)') && r.text.includes('(https://openvibe.codes/api/v1/harnesses)'), 'the home at its twin, the API as it is');
            assert.ok(r.text.includes('\n## Optional\n') && r.text.lastIndexOf('\n## ') === r.text.indexOf('\n## Optional\n'), 'Optional is last');
            assert.ok(r.text.includes('(https://openvibe.services)'), 'no pointer to the developer platform');
            assert.ok(r.text.includes('https://openvibe.codes/sitemap.xml'), 'sitemap not listed');
            assert.ok(r.text.includes('(https://openvibe.codes/llms-full.txt)'), 'llms-full.txt not listed');
            const hosts = new Set((r.text.match(/https:\/\/[a-z0-9.-]+/g) || []).map((u) => new URL(u).hostname));
            const sites = require(require('path').join(require('path').dirname(require.resolve('openvibe-shared/seo')), 'crawl-sites.json')).sites.map((x) => new URL(x.url).hostname).filter((h) => h !== 'openvibe.codes');
            assert.deepStrictEqual(sites.filter((h) => !hosts.has(h)), [], 'every other OpenVibe site is named');
            assert.ok(!r.text.includes('\n## Optional') || r.text.lastIndexOf('\n## ') === r.text.indexOf('\n## Optional'), 'Optional stays last');
            for (const p of PRIVATE) assert.ok(!r.text.includes(`https://openvibe.codes${p}`), `private path in llms.txt: ${p}`);
        });

        await check('llms.txt: every URL it lists answers a GET, and the POST-only endpoint is described, not linked', async () => {
            const r = await t.get('/llms.txt');
            const SITE = 'https://openvibe.codes';
            // Every link the file names must answer when it is fetched as a link.
            const links = r.text.split('](').slice(1).map((s) => s.split(')')[0]).filter((u) => u.startsWith('http'));
            assert.ok(links.length >= 8, 'too few links: ' + links.length);
            for (const url of links) {
                if (!url.startsWith(SITE)) continue;   // the other OpenVibe sites are not this app to fetch
                const res = await t.get(new URL(url).pathname);
                assert.ok(res.status < 400, url + ' answers ' + res.status);
            }
            // The router answers POST only, so it is described in the section body, never linked.
            const endpoint = '/api/v1/harnesses/route';
            assert.ok(!r.text.includes('](' + SITE + endpoint + ')'), 'the POST-only endpoint is still a link');
            const described = r.text.split('\n').find((l) => l.startsWith('POST ' + endpoint + ' — '));
            assert.ok(described, 'the POST-only endpoint is not described');
            assert.ok(described.includes('POST only'), 'the description does not say it answers POST only');
            assert.ok(!described.includes(']('), 'the described POST endpoint is a link');
            assert.ok(!described.includes('http'), 'the described POST endpoint names a URL to fetch');
        });
        await check('documented CLI recipes run on Codes fixtures; MCP card and descriptor are exposed', async () => {
            const harnesses = await t.get('/api/v1/harnesses');
            assert.strictEqual(harnesses.status, 200);
            const hBody = harnesses.json();
            assert.ok(hBody.harnesses.length > 0);
            assert.strictEqual(jq('.harnesses | length', harnesses.text), hBody.harnesses.length, 'harness recipe selector returns the catalog count');
            const models = await t.get('/api/v1/harnesses/models');
            assert.strictEqual(models.status, 200);
            const mBody = models.json();
            assert.ok(Array.isArray(mBody.agents));
            assert.strictEqual(jq('.agents | length', models.text), mBody.agents.length, 'models recipe selector returns the agent count');
            const md = await t.get('/start', { headers: { Accept: 'text/markdown' } });
            assert.strictEqual(md.status, 200);
            assert.match(md.headers.get('content-type') || '', /^text\/markdown/);
            assert.ok(md.text.includes('Permission levels'), 'Markdown request returns the documented twin');

            const agent = await t.get('/.well-known/agent.json');
            assert.strictEqual(agent.status, 200);
            const manifest = agent.json();
            assert.strictEqual(manifest.mcp.url, 'https://openvibe.services/mcp');
            assert.strictEqual(manifest.mcp.transport, 'streamable-http');
            const mcp = await t.get('/.well-known/mcp.json');
            assert.strictEqual(mcp.status, 200);
            const card = mcp.json();
            assert.strictEqual(card.site, 'openvibe.codes');
            assert.ok(card.servers.some((x) => x.url === 'https://openvibe.services/mcp' && x.transport === 'streamable-http'));
            assert.strictEqual(card.agentCard, 'https://openvibe.codes/.well-known/agent.json');

            const llms = (await t.get('/llms.txt')).text;
            assert.strictEqual((llms.match(/## Command line/g) || []).length, 1, 'one Command line section');
            assert.ok(llms.includes('curl -fsS "https://openvibe.codes/api/v1/harnesses" | jq \'.harnesses | length\''), 'harnesses recipe');
            assert.ok(llms.includes('curl -fsS "https://openvibe.codes/api/v1/harnesses/models" | jq \'.agents | length\''), 'models recipe');
            assert.ok(llms.includes('-H "Accept: text/markdown" "https://openvibe.codes/start" | head -20'), 'Markdown recipe');
            assert.ok(llms.includes('https://openvibe.codes/.well-known/agent.json'));
            assert.ok(llms.includes('https://openvibe.codes/.well-known/mcp.json'));
            assert.ok(llms.includes('https://openvibe.codes/openapi.json'));
            assert.ok(llms.includes('https://openvibe.network/agents'));
        });

        await check('llms-full.txt: 200 text/plain, the site title, and every page the sitemap lists', async () => {
            const r = await t.get('/llms-full.txt');
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('content-type'), /^text\/plain/);
            assert.match(r.headers.get('cache-control') || '', /public, max-age=\d+/);
            assert.ok(r.text.startsWith('# OpenVibe.Codes'), 'no title');
            const sitemap = await t.get('/sitemap.xml');
            const locs = [...sitemap.text.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
            assert.ok(locs.length >= 5, `sitemap too small: ${locs.length}`);
            for (const loc of locs) assert.ok(r.text.includes(loc), `llms-full.txt is missing ${loc}`);
            assert.ok(r.text.includes('URL: https://openvibe.codes/harnesses\n'), 'no /harnesses entry');
            for (const p of PRIVATE) assert.ok(!r.text.includes(`https://openvibe.codes${p}`), `private path in llms-full.txt: ${p}`);
            assert.ok(!r.text.includes('https://openvibe.codes/api/'), 'api path in llms-full.txt');
        });

        await check('every public page: unique bounded metadata, social cards, structured data and readable HTML', async () => {
            const sitemap = await t.get('/sitemap.xml');
            const llms = await t.get('/llms.txt');
            const urls = [...sitemap.text.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]);
            const titles = new Set(), descriptions = new Set();
            for (const url of urls) {
                const path = new URL(url).pathname;
                const r = await t.get(path);
                assert.equal(r.status, 200, path);
                const title = /<title>(.*?)<\/title>/.exec(r.text)[1];
                const description = /<meta name="description" content="([^"]*)"/.exec(r.text)[1];
                assert.ok(title.length <= 60 && !titles.has(title), `${path}: title ${title}`);
                assert.ok(description.length <= 155 && !descriptions.has(description), `${path}: description ${description}`);
                titles.add(title); descriptions.add(description);
                assert.ok(r.text.includes(`rel="canonical" href="${url}"`), path);
                assert.ok(!/name="robots" content="noindex/.test(r.text), path);
                for (const key of ['og:title', 'og:description', 'og:image', 'twitter:card', 'twitter:image']) assert.ok(r.text.includes(`="${key}"`), `${path}: ${key}`);
                assert.equal((r.text.match(/<h1\b/g) || []).length, 1, path);
                const headings = [...r.text.matchAll(/<h([1-6])\b/g)].map(m => Number(m[1]));
                headings.forEach((h, i) => { if (i) assert.ok(h <= headings[i - 1] + 1, `${path}: heading skips to h${h}`); });
                for (const image of r.text.matchAll(/<img\b[^>]*>/g)) assert.match(image[0], /\balt="[^"]*"/, path);
                const nodes = [...r.text.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m => JSON.parse(m[1]));
                const types = nodes.map(n => n['@type']);
                assert.ok(types.includes(path === '/' ? 'SoftwareApplication' : 'BreadcrumbList'), `${path}: ${types}`);
                if (['/start', '/run'].includes(path)) assert.ok(types.includes('HowTo'), path);
                assert.ok(!types.includes('FAQPage'), 'no FAQ is shown');
                assert.ok(llms.text.includes(`](${url})`), `llms missing ${path}`);
            }
        });
        await check('Markdown negotiation uses complete public text, including run and skills', async () => {
            for (const [path, expected] of [['/start', 'Permission levels'], ['/run', 'Run AI Coding Tasks on Your Own Machine'], ['/skills', 'The gallery']]) {
                const r = await t.get(path, { headers: { Accept: 'text/markdown' } });
                assert.equal(r.status, 200);
                assert.match(r.headers.get('content-type'), /^text\/markdown/);
                assert.ok(r.text.includes(expected), path);
                assert.ok(!r.text.includes('<html'), path);
            }
            // The guest /run twin carries the actual guest body, not just the metadata header: the H1-derived
            // heading (bare, without the site suffix the frontmatter header carries) and the lead paragraph.
            // Removing the guest H1 or lead must fail here even though the title phrase still repeats above.
            const runMd = await t.get('/run', { headers: { Accept: 'text/markdown' } });
            assert.ok(runMd.text.includes('\n# Run AI Coding Tasks on Your Own Machine\n'), 'run twin carries the guest H1 heading');
            assert.ok(runMd.text.includes('Start a task from any browser, your phone included'), 'run twin carries the guest lead paragraph');
            assert.ok(runMd.text.includes('Sign in to start'), 'run twin carries the guest sign-in call');
            const full = await t.get('/llms-full.txt');
            assert.ok(full.text.includes('Permission levels') && full.text.includes('Where runs are kept'));
        });
        await check('crawler rules protect private paths for search and AI crawlers', async () => {
            const r = await t.get('/robots.txt');
            // Shared repeats public Allow and private exclusions for its search/AI group.
            assert.ok(r.text.includes('User-agent: *'));
            const groups = r.text.split(/\n\s*\n/).filter(g => g.includes('User-agent:'));
            for (const group of groups) {
                assert.ok(group.includes('Allow: /'));
                for (const path of ['/tasks', '/run/tasks', '/settings', '/auth/', '/api/']) assert.ok(group.includes(`Disallow: ${path}`));
            }
            for (const path of ['/tasks', '/run/tasks', '/settings', '/auth/', '/api/']) assert.ok(r.text.includes(`Disallow: ${path}`), path);
            for (const name of ['Googlebot', 'Bingbot', 'GPTBot', 'OAI-SearchBot', 'ClaudeBot', 'Claude-SearchBot', 'PerplexityBot', 'Google-Extended', 'Applebot']) {
                assert.ok(!r.text.includes(`User-agent: ${name}\nDisallow: /\n`), name);
            }
        });

        await check('home page: WebSite + the site\'s primary type, the same for every crawler', async () => {
            const r = await t.get('/');
            assert.strictEqual(r.status, 200);
            const blocks = [...r.text.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
            const types = blocks.map((b) => b['@type']);
            assert.ok(types.includes('WebSite'), `no WebSite node: ${types}`);
            assert.ok(types.includes('SoftwareApplication'), `no primary-type node: ${types}`);
            const app = blocks.find(b => b['@type'] === 'SoftwareApplication');
            assert.equal(app.applicationCategory, 'DeveloperApplication');
            assert.ok(app.operatingSystem);
            assert.equal(app.offers.price, '0');
            const site = blocks.find((b) => b['@type'] === 'WebSite');
            assert.strictEqual(site.url, 'https://openvibe.codes');
            assert.strictEqual(site.name, 'OpenVibe.Codes');
            const page = blocks.find((b) => b['@type'] === 'WebPage');
            assert.strictEqual(page.url, 'https://openvibe.codes/');
        });
    } finally { await t.close(); }
    done();
})();
