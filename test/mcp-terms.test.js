'use strict';
/**
 * The MCP linker tool (plan-link-graph-1218, piece 6): an agent asks which of our terms a post names, and the post
 * comes back with links to the OpenVibe pages - Connect to its own site, WHIP to the docs page. The shared linker's
 * rules are the rules here too: a heading, a quote, a code block and an existing link stay as they were, a term is
 * linked once in a section, two links keep sixty words between them, only our own pages are targets, and a registry
 * that cannot be read leaves the text alone.
 */
const assert = require('assert');
const http = require('http');
const { check, done } = require('./helpers/boot');
const { RUNNERS, TOOLS } = require('../bin/mcp.js');
const { linkTerms, MAX_TEXT, MAX_BODY_BYTES, MAX_TERMS } = require('../server/domain/terms');

const TERMS = [
    { id: 'connect', label: 'OpenVibe Connect', aliases: ['Connect'], url: 'https://connect.openvibe.link/', summary: 'Share one port with the people you pick', site: 'connect', kind: 'feature' },
    { id: 'whip', label: 'WHIP ingest', aliases: ['WHIP'], url: 'https://openvibe.live/docs/whip', summary: 'Publish a stream with WHIP', site: 'live', kind: 'page' },
    // A term whose page is not ours: an outside link stays what the author wrote.
    { id: 'elsewhere', label: 'Elsewhere', aliases: ['Elsewhere'], url: 'https://elsewhere.example/thing', summary: 'Not one of our pages', site: null, kind: 'concept' },
];

/** The registry OpenVibe.Network answers: the version and the terms. */
async function registry(answer) {
    const server = http.createServer((req, res) => {
        const body = (typeof answer === 'function' ? answer(req) : answer) || { status: 200, json: { version: 'v1', count: TERMS.length, terms: TERMS } };
        res.writeHead(body.status || 200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body.json || { version: 'v1', count: TERMS.length, terms: TERMS }));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { url: 'http://127.0.0.1:' + server.address().port, close: () => new Promise((r) => server.close(r)) };
}

/** A registry stub that answers exactly what the test writes: raw bytes, headers, a delay, a count of the reads. */
async function rawRegistry(handle) {
    const seen = { calls: 0 };
    const server = http.createServer((req, res) => { seen.calls++; handle(req, res, seen); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    seen.url = 'http://127.0.0.1:' + server.address().port;
    seen.close = () => new Promise((r) => { server.closeAllConnections(); server.close(r); });
    return seen;
}

function answerOf(out) {
    return JSON.parse(out.content[0].text);
}

/** The links the linker made: a markdown link to one of our own pages (not the image in the text). */
const linkCount = (s) => (s.match(/\]\(https:\/\/(connect\.openvibe\.link|openvibe\.live)\/[^)]*\)/g) || []).length;

/** Words to put between two mentions: the linker keeps one link every sixty words. */
const FILLER = 'The linker keeps one link every sixty words, so a longer text carries more than one of them. '.repeat(4);

(async () => {
    const net = await registry();
    process.env.OPENVIBE_NETWORK_URL = net.url;
    try {
        await check('the tool links the terms a post names and says which ones', async () => {
            const src = 'We use Connect to reach a machine, ' + FILLER + 'and we publish it with WHIP to the live page.';
            const got = answerOf(await RUNNERS.codes_link_terms({ text: src }));
            assert.strictEqual(got.ok, true, JSON.stringify(got));
            assert.match(got.text, /\[Connect\]\(https:\/\/connect\.openvibe\.link\/\)/);
            assert.match(got.text, /\[WHIP\]\(https:\/\/openvibe\.live\/docs\/whip\)/);
            assert.deepStrictEqual(got.mentions.map((m) => m.id).sort(), ['connect', 'whip']);
        });

        await check('a quote and a code block stay as they were', async () => {
            const src = ['We use Connect every day.', '', '> Connect stays verbatim in a quote.', '', '```', 'Connect in code', '```'].join('\n');
            const got = answerOf(await RUNNERS.codes_link_terms({ text: src }));
            assert.match(got.text, /\[Connect\]\(https:\/\/connect\.openvibe\.link\/\)/);
            assert.match(got.text, /> Connect stays verbatim in a quote\./);
            assert.match(got.text, /^Connect in code$/m);
        });
        await check('inline code, an existing link and a bare URL stay as they were', async () => {
            const src = 'We use `Connect` in code, [Connect](https://example.com/connect) in a link and https://openvibe.live/docs/whip as a URL.';
            const got = answerOf(await RUNNERS.codes_link_terms({ text: src }));
            assert.strictEqual(got.text, src, 'nothing in that line is linked');
            assert.deepStrictEqual(got.mentions, []);
        });

        await check('a heading, a continued quote, an indented code block and a reference stay as they were', async () => {
            const src = [
                '# Connect in a heading',
                '',
                '> we use Connect in a quote',
                'and the quote goes on',
                '',
                '    we use Connect in an indented code block',
                '',
                'We use Connect in a [reference][ref] and in an ![image](https://example.com/i.png).',
            ].join('\n');
            const got = answerOf(await RUNNERS.codes_link_terms({ text: src }));
            assert.match(got.text, /^# Connect in a heading$/m, 'the heading');
            assert.match(got.text, /^> we use Connect in a quote$/m, 'the quote');
            assert.match(got.text, /^and the quote goes on$/m, 'the continued quote');
            assert.match(got.text, /^ {4}we use Connect in an indented code block$/m, 'the indented code');
            assert.match(got.text, /\[reference\]\[ref\]/, 'the reference link');
            assert.match(got.text, /!\[image\]\(https:\/\/example\.com\/i\.png\)/, 'the image');
            assert.strictEqual(linkCount(got.text), 1, 'only the plain text is linked');
        });

        await check('a term is linked once in the text', async () => {
            const got = answerOf(await RUNNERS.codes_link_terms({ text: 'We use Connect and Connect again.' }));
            assert.strictEqual(got.text.match(/Connect/g).length, 2, 'the second mention stays plain');
            assert.strictEqual(linkCount(got.text), 1, 'one link for the term');
        });

        await check('two links keep sixty words between them', async () => {
            const got = answerOf(await RUNNERS.codes_link_terms({ text: 'We use Connect here and WHIP there, in one short paragraph.' }));
            assert.strictEqual(linkCount(got.text), 1, 'one link in a short paragraph');
            assert.deepStrictEqual(got.mentions.map((m) => m.id), ['connect']);
        });

        await check('a term is linked again in a later section', async () => {
            const src = 'we use Connect here\n\n## Another section\n\n' + FILLER + 'and we use Connect again';
            const got = answerOf(await RUNNERS.codes_link_terms({ text: src }));
            assert.strictEqual(linkCount(got.text), 2, 'the term is linked in both sections');
        });

        await check('a term whose page is not ours is not linked', async () => {
            const got = answerOf(await RUNNERS.codes_link_terms({ text: 'we saw Elsewhere today' }));
            assert.strictEqual(got.text, 'we saw Elsewhere today', 'an outside page stays what the author wrote');
            assert.deepStrictEqual(got.mentions, []);
        });

        await check('the page never links to its own subject', async () => {
            const src = 'We use Connect to reach a machine.';
            const got = answerOf(await RUNNERS.codes_link_terms({ text: src, self: 'connect' }));
            assert.strictEqual(got.text, src);
            assert.deepStrictEqual(got.mentions, []);
        });

        await check('a registry that cannot be read leaves the text alone', async () => {
            const broken = await registry({ status: 503, json: { error: 'unavailable' } });
            process.env.OPENVIBE_NETWORK_URL = broken.url;
            const src = 'We use Connect to reach a machine.';
            const got = answerOf(await RUNNERS.codes_link_terms({ text: src }));
            assert.strictEqual(got.ok, false, JSON.stringify(got));
            assert.strictEqual(got.text, src);
            process.env.OPENVIBE_NETWORK_URL = net.url;
            await broken.close();
        });

        await check('an expired registry that cannot be refreshed leaves the text alone', async () => {
            let calls = 0;
            const flaky = await registry(() => (calls++ === 0
                ? { status: 200, json: { version: 'v1', count: TERMS.length, terms: TERMS } }
                : { status: 503, json: { error: 'unavailable' } }));
            let t = Date.parse('2026-12-19T12:00:00Z');
            const src = 'We use Connect to reach a machine.';
            const first = await linkTerms({ text: src }, { url: flaky.url, now: () => t });
            assert.match(first.text, /\[Connect\]/, 'the fresh registry links the term');
            t += 11 * 60_000;                      // the registry is expired now
            const second = await linkTerms({ text: src }, { url: flaky.url, now: () => t });
            assert.strictEqual(second.ok, false, JSON.stringify(second));
            assert.strictEqual(second.text, src, 'an expired registry that cannot be read adds no link');
            await flaky.close();
        });

        await check('a registry reply over the byte limit is refused before it is parsed', async () => {
            const src = 'We use Connect to reach a machine.';
            // The production limit: a well-formed registry padded past two megabytes is not used.
            const padded = JSON.stringify({ version: 'v1', terms: TERMS, pad: 'x'.repeat(MAX_BODY_BYTES) });
            const big = await rawRegistry((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(padded); });
            const refused = await linkTerms({ text: src }, { url: big.url });
            assert.deepStrictEqual([refused.ok, refused.text, refused.mentions], [false, src, []], JSON.stringify(refused).slice(0, 200));
            await big.close();

            // An ordinary small limit for the rest of the cases.
            const LIMIT = 4096;
            const json = (pad) => JSON.stringify({ version: 'v1', terms: TERMS, pad: 'x'.repeat(pad) });
            // A declared length over the limit is refused without reading the body.
            const declaredBody = json(LIMIT);
            const declared = await rawRegistry((req, res) => {
                res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(declaredBody) });
                res.end(declaredBody);
            });
            const d = await linkTerms({ text: src }, { url: declared.url, maxBytes: LIMIT });
            assert.deepStrictEqual([d.ok, d.text], [false, src], 'a declared body over the limit is refused');
            await declared.close();
            // A chunked body with no length is cut at the limit as it streams in.
            const chunked = await rawRegistry((req, res) => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                const body = json(16 * LIMIT);
                for (let i = 0; i < body.length; i += 1024) res.write(body.slice(i, i + 1024));
                res.end();
            });
            const c = await linkTerms({ text: src }, { url: chunked.url, maxBytes: LIMIT });
            assert.deepStrictEqual([c.ok, c.text], [false, src], 'a streamed body over the limit is refused');
            await chunked.close();
            // An ordinary reply under the limit is still used.
            const small = await rawRegistry((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(json(0)); });
            const ok = await linkTerms({ text: src }, { url: small.url, maxBytes: LIMIT });
            assert.strictEqual(ok.ok, true, JSON.stringify(ok));
            assert.match(ok.text, /\[Connect\]\(https:\/\/connect\.openvibe\.link\/\)/);
            await small.close();
        });

        await check('only the first MAX_TERMS registry terms are looked at', async () => {
            const src = 'We use Connect to reach a machine.';
            const outsider = (i) => ({ id: 'o' + i, label: 'Outside ' + i, url: 'https://elsewhere.example/' + i });
            const serve = (terms) => rawRegistry((req, res) => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ version: 'v1', count: terms.length, terms }));
            });
            const crowd = Array.from({ length: MAX_TERMS }, (_, i) => outsider(i));
            // Past the first ten thousand, a term is never read, even when it is one of ours.
            const late = await serve([...crowd, TERMS[0]]);
            const past = await linkTerms({ text: src }, { url: late.url });
            assert.strictEqual(past.ok, true, JSON.stringify(past).slice(0, 200));
            assert.deepStrictEqual([past.text, past.mentions], [src, []], 'a term after the first MAX_TERMS is not linked');
            await late.close();
            // The registry lists its curated terms first, so those are the ones kept.
            const early = await serve([TERMS[0], ...crowd]);
            const kept = await linkTerms({ text: src }, { url: early.url });
            assert.deepStrictEqual(kept.mentions.map((m) => m.id), ['connect'], 'the first terms are kept and linked');
            await early.close();
        });

        await check('a registry reply of the wrong shape leaves the text alone', async () => {
            const src = 'We use Connect to reach a machine.';
            for (const body of ['{"terms":[', '[]', 'null', '{"terms":"Connect"}', '']) {
                const bad = await rawRegistry((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(body); });
                const got = await linkTerms({ text: src }, { url: bad.url });
                assert.deepStrictEqual([got.ok, got.text, got.mentions], [false, src, []], 'for ' + JSON.stringify(body));
                await bad.close();
            }
        });

        await check('a registry reply that starts with a byte order mark is read as res.json() read it', async () => {
            const src = 'We use Connect to reach a machine.';
            const body = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify({ version: 'v1', count: TERMS.length, terms: TERMS }))]);
            const bom = await rawRegistry((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(body); });
            const got = await linkTerms({ text: src }, { url: bom.url });
            assert.strictEqual(got.ok, true, JSON.stringify(got));
            assert.deepStrictEqual(got.mentions.map((m) => m.id), ['connect']);
            await bom.close();
        });

        await check('two callers at once read a cold registry once', async () => {
            const src = 'We use Connect to reach a machine.';
            const slow = await rawRegistry((req, res) => setTimeout(() => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ version: 'v1', count: TERMS.length, terms: TERMS }));
            }, 100));
            let t = Date.parse('2026-12-23T12:00:00Z');
            const both = await Promise.all([linkTerms({ text: src }, { url: slow.url, now: () => t }), linkTerms({ text: src }, { url: slow.url, now: () => t })]);
            assert.deepStrictEqual(both.map((g) => g.ok), [true, true], JSON.stringify(both));
            assert.strictEqual(slow.calls, 1, 'one read for both callers');
            // Expired, the next two callers share one read again.
            t += 11 * 60_000;
            await Promise.all([linkTerms({ text: src }, { url: slow.url, now: () => t }), linkTerms({ text: src }, { url: slow.url, now: () => t })]);
            assert.strictEqual(slow.calls, 2, 'one read for the expired registry');
            await slow.close();
        });

        await check('a text that is too big is refused, and the linker leaves it alone', async () => {
            // One limit, not two: the schema says the same number the linker enforces.
            const schema = TOOLS.find((t) => t.name === 'codes_link_terms');
            assert.strictEqual(schema.inputSchema.properties.text.maxLength, MAX_TEXT, 'the schema and the linker share one limit');
            const huge = 'Connect ' + 'x'.repeat(50_000);
            const refused = await RUNNERS.codes_link_terms({ text: huge });
            assert.strictEqual(refused.isError, true, JSON.stringify(refused));
            assert.match(refused.content[0].text, /longer than 50000 characters/);
            // And the linker itself never walks a text that big: it comes back as it was.
            const direct = await linkTerms({ text: huge });
            assert.strictEqual(direct.ok, false, JSON.stringify(direct));
            assert.strictEqual(direct.text, huge, 'the text is unchanged');
            assert.deepStrictEqual(direct.mentions, []);
            // A text of exactly the limit is still taken.
            const atLimit = 'x'.repeat(50_000);
            const ok = answerOf(await RUNNERS.codes_link_terms({ text: atLimit }));
            assert.strictEqual(ok.ok, true, JSON.stringify(ok).slice(0, 200));
        });

        await check('the tool refuses what its schema does not take', async () => {
            const object = await RUNNERS.codes_link_terms({ text: { not: 'a string' } });
            assert.strictEqual(object.isError, true, JSON.stringify(object));
            assert.match(object.content[0].text, /the text must be a string/);
            const format = await RUNNERS.codes_link_terms({ text: 'we use Connect', format: 'pdf' });
            assert.strictEqual(format.isError, true, JSON.stringify(format));
            assert.match(format.content[0].text, /the format must be/);
            const self = await RUNNERS.codes_link_terms({ text: 'we use Connect', self: { id: 'connect' } });
            assert.strictEqual(self.isError, true, JSON.stringify(self));
            assert.match(self.content[0].text, /self must be/);
        });
    } finally {
        delete process.env.OPENVIBE_NETWORK_URL;
        await net.close();
    }
    done();
})();
