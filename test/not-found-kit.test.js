'use strict';
// An address nothing answers draws openvibe-shared's not-found card (12-13, the owner, of a not-found page on a phone: "the
// button styles are lame, need icons, and the overall layout and design for these kinda pages needs overhaul"): the agents,
// Improve OpenVibe and the developer platform with their icons, a repository search, a report link, kit.css.
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const t = await boot();
    await check('an unknown address: the shared not-found card', async () => {
        const r = await t.get('/ov-not-a-page-1213');
        assert.strictEqual(r.status, 404);
        assert.match(r.text, /<section class="ovk-gone[^"]*" aria-labelledby="ovk-gone-h">/, 'kit.gone');
        assert.match(r.text, /<h1 id="ovk-gone-h" class="ovk-gone-title">Page not found<\/h1>/);
        for (const href of ['/harnesses', '/improve', 'https://openvibe.services']) {
            const e = href.replace(/[/.]/g, (c) => `\\${c}`);
            assert.match(r.text, new RegExp(`class="ovk-btn[^"]*"[^>]*href="${e}"|href="${e}"[^>]*class="ovk-btn`), `a way on to ${href}`);
        }
        assert.match(r.text, /kit[^"]*\.css/, 'the kit\'s stylesheet');
    });
    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
