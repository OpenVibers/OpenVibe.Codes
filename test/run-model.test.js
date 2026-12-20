'use strict';
/**
 * Run locally's model (plan 3.6, 12-09): the start form offers every agent's models in a group of its own, and
 * OpenVibe.AI's from AI's catalog with their price; the chosen one's price is said under the picker before Start.
 * A model with Any chooses its agent; a model of another agent is refused; nothing chosen is today's run (no model).
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');

const CATALOG = {
    object: 'list',
    data: [
        { id: 'openvibe/auto', name: 'Auto', policy: 'auto', dynamic: true, availability: 'available' },
        { id: 'openvibe/economy', name: 'Economy', policy: 'cheapest', dynamic: true, availability: 'available', description: 'The lowest cost per successful answer.' },
        {
            id: 'acme/m1:q4_k_m@rev1', object: 'model', display_name: 'alpha-1', availability: 'available', dynamic: false,
            retail_rate: { output_nano_usd_per_m: '1500000000' },
        },
    ],
};

(async () => {
    const ai = http.createServer((req, res) => {
        if (req.method === 'GET' && req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(CATALOG)); }
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end('{}');
    });
    await new Promise((ok) => ai.listen(0, '127.0.0.1', ok));
    const calls = [];
    const run = {
        enabled: true,
        async submit(o) { calls.push(o); return { id: `job_01J8Z3Q4R5S6T7V8W9X0Y1Z2J${calls.length}`, state: 'queued' }; },
        async read(jobId) { return { id: jobId, state: 'queued', result: null, error: null }; },
        async cancel(jobId) { return { id: jobId, state: 'cancelled' }; },
        async streamUrl() { return 'http://127.0.0.1:9/stream'; },
    };
    const t = await boot({ run, env: { CODES_AI_CATALOG: '1', CODES_AI_CATALOG_TTL_MS: '0', CODES_AI_URL: `http://127.0.0.1:${ai.address().port}` } });
    const ada = t.network.addUser('ada');
    const post = (p, as, form, headers = {}) => t.get(p, { as, form, headers, method: 'POST' });
    assert.strictEqual((await post('/run/project', ada, { name: 'My code' })).status, 303);
    const page = await t.get('/run', { as: ada });
    const project = /<option value="(prj_[0-9A-Z]{26})"/.exec(page.text)[1];
    const base = { repo: 'https://github.com/OpenVibers/OpenVibe.Codes', prompt: 'Fix the typo in README', project };
    const lastArgs = () => { const { env, ...args } = calls[calls.length - 1].args; return args; };

    await check('the form offers OpenVibe.AI\'s models with their price, grouped by agent, and says the price before Start', async () => {
        const select = (/<select name="model" data-run-model>([\s\S]*?)<\/select>/.exec(page.text) || [])[1];
        assert.ok(select, 'a Model picker on the form');
        assert.match(select, /^<option value="" selected>The agent's own default<\/option>/, 'nothing chosen first');
        assert.match(select, /<optgroup label="OpenVibe\.AI">/);
        assert.match(select, /<option value="openvibe-ai\|acme\/m1:q4_k_m@rev1"[^>]*data-desc="\$1\.50 per million output tokens"/, 'an exact model with its price');
        assert.match(select, /<option value="openvibe-ai\|openvibe\/auto"[^>]*data-badge="Dynamic"/, 'an alias says it is dynamic');
        assert.match(select, /<option value="openvibe-ai\|acme\/m1:q4_k_m@rev1"[^>]*data-run-line="Price: \$1\.50 per million output tokens"/, 'an exact model\'s line is its price');
        const econ = /<option value="openvibe-ai\|openvibe\/economy"[^>]*>/.exec(select);
        assert.ok(econ && !/data-run-line="Price:/.test(econ[0]), 'an alias\'s line is never called a price');
        assert.ok(page.text.includes('data-run-price'), 'the price line');
        const chosen = await post('/run', ada, { ...base, model: 'openvibe-ai|acme/m1:q4_k_m@rev1', agent: 'claude-code' });
        assert.strictEqual(chosen.status, 422, 'a model of another agent is refused');
        assert.match(chosen.text, /that model is one of OpenVibe\.AI(&#39;|')s: choose OpenVibe\.AI as the agent, or Any/);
        assert.match(chosen.text, /Model[\s\S]*?<p class="muted run-price" data-run-price aria-live="polite">Price: \$1\.50 per million output tokens<\/p>/, 'the chosen price is said on the page it comes back to');
    });

    await check('a model with Any chooses its agent, and is sent to the machine exactly as chosen', async () => {
        const r = await post('/run', ada, { ...base, model: 'openvibe-ai|acme/m1:q4_k_m@rev1' });
        assert.strictEqual(r.status, 303, r.text.slice(0, 300));
        assert.deepStrictEqual([lastArgs().agent, lastArgs().model], ['openvibe-ai', 'acme/m1:q4_k_m@rev1']);
    });

    await check('nothing chosen is today\'s run; a made-up model is refused', async () => {
        const r = await post('/run', ada, { ...base, agent: 'claude-code' });
        assert.strictEqual(r.status, 303);
        assert.deepStrictEqual([lastArgs().agent, lastArgs().model], ['claude-code', null]);
        const before = calls.length;
        const bad = await post('/run', ada, { ...base, model: 'nobody|thing' });
        assert.strictEqual(bad.status, 422);
        assert.ok(bad.text.includes('choose a model from the list'));
        assert.strictEqual(calls.length, before, 'nothing started');
    });

    await t.close();
    ai.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
