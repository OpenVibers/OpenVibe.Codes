'use strict';
/**
 * The rail links the task bridge's queue (/bridge, plan new 268) exactly when the page is served: with the bridge off
 * there is no link and no page; switched on, every signed-in page's rail has one "Task bridge" link, marked current on
 * /bridge itself. A visitor who is not signed in has no rail and no link.
 */
const assert = require('node:assert/strict');
const { boot, check, done } = require('./helpers/boot');

const SECRET = 'bridge-nav-test-secret-'.repeat(2);
/** The rail's links to /bridge, as rendered (openvibe-shared kit.sidebar). */
const links = (html) => String(html).match(/<a class="ovk-sidebar-link[^"]*" href="\/bridge"[^>]*>[\s\S]*?<\/a>/g) || [];

(async () => {
    // Whatever the switch says, the link and the page come and go together.
    for (const [name, env] of [
        ['off', {}],
        ['on without its secret', { CODES_TASK_BRIDGE_ENABLED: '1' }],
        ['on', { CODES_TASK_BRIDGE_ENABLED: '1', CODES_TASK_BRIDGE_SECRET: SECRET }],
        ['set to something other than 1', { CODES_TASK_BRIDGE_ENABLED: 'true', CODES_TASK_BRIDGE_SECRET: SECRET }],
    ]) {
        const t = await boot({ env });
        const ada = t.network.addUser('ada');
        try {
            await check(`bridge ${name}: the rail links /bridge only when /bridge is served`, async () => {
                const served = (await t.get('/bridge', { as: ada })).status !== 404;
                const home = await t.get('/', { as: ada });
                assert.equal(home.status, 200);
                assert.equal(links(home.text).length, served ? 1 : 0, `served: ${served}`);
                const usage = await t.get('/usage', { as: ada });
                assert.equal(links(usage.text).length, served ? 1 : 0);
                if (name === 'off' || name.startsWith('set to')) assert.equal(served, false, 'off by default');
                if (name === 'on') assert.equal(served, true);
            });
        } finally { await t.close(); }
    }

    const t = await boot({ env: { CODES_TASK_BRIDGE_ENABLED: '1', CODES_TASK_BRIDGE_SECRET: SECRET } });
    const ada = t.network.addUser('ada');
    try {
        await check('on: the link is named for the page, and marked current only on /bridge', async () => {
            const [onHome] = links((await t.get('/', { as: ada })).text);
            assert.match(onHome, /Task bridge/);
            assert.doesNotMatch(onHome, /aria-current/);
            const page = await t.get('/bridge', { as: ada });
            assert.equal(page.status, 200);
            const [onPage] = links(page.text);
            assert.match(onPage, /aria-current="page"/);
            assert.match(onPage, /<svg[^>]*class="ch-i"/);
        });

        await check('on: a visitor who is not signed in gets no link to it', async () => {
            const home = await t.get('/');
            assert.equal(home.status, 200);
            assert.doesNotMatch(home.text, /href="\/bridge"/);
        });
    } finally { await t.close(); }
    done();
})();
