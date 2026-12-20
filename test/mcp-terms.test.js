'use strict';
/**
 * The MCP linker tool (plan-link-graph-1218, piece 6): an agent asks which of our terms a post names, and the post
 * comes back with links to the OpenVibe pages - Connect to its own site, WHIP to the docs page. A quote and a code
 * block stay as they were, and a registry that cannot be read leaves the text alone.
 */
const assert = require('assert');
const http = require('http');
const { check, done } = require('./helpers/boot');
const { RUNNERS } = require('../bin/mcp.js');

const TERMS = [
    { id: 'connect', label: 'OpenVibe Connect', aliases: ['Connect'], url: 'https://connect.openvibe.link/', summary: 'Share one port with the people you pick', site: 'connect', kind: 'feature' },
    { id: 'whip', label: 'WHIP ingest', aliases: ['WHIP'], url: 'https://openvibe.live/docs/whip', summary: 'Publish a stream with WHIP', site: 'live', kind: 'page' },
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

function answerOf(out) {
    return JSON.parse(out.content[0].text);
}

(async () => {
    const net = await registry();
    process.env.OPENVIBE_NETWORK_URL = net.url;
    try {
        await check('the tool links the terms a post names and says which ones', async () => {
            const got = answerOf(await RUNNERS.codes_link_terms({ text: 'We use Connect to reach a machine, and WHIP to publish a stream.' }));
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

        await check('a term is linked once in the text', async () => {
            const got = answerOf(await RUNNERS.codes_link_terms({ text: 'We use Connect, and Connect again.' }));
            assert.strictEqual(got.text.match(/Connect/g).length, 2, 'the second mention stays plain');
            assert.strictEqual((got.text.match(/\]\(/g) || []).length, 1, 'one link for the term');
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
    } finally {
        delete process.env.OPENVIBE_NETWORK_URL;
        await net.close();
    }
    done();
})();