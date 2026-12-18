'use strict';
// The Codes home (390x844, the owner's phone shot 12-18): the animated composer prompt walked through long coding
// examples that were cut on the one-line phone box. On a phone the examples are short enough to fit whole; the computer
// keeps the full list. A Chrome test at both widths measures the rendered line.
const assert = require('assert');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('home-composer-prompt-chrome: skipped (no Chrome)'); process.exit(0); }
const { boot } = require('./helpers/boot');
const say = (s) => process.stdout.write(s + '\n');
(async () => {
    const t = await boot();
    let b = null;
    try {
        const ada = t.network.addUser('prompt-ada');
        const cookie = t.signIn(ada).replace(/^codes_at=/, '');
        b = await h.launch({ tmpDir: require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'codes-prompt-')) });
        for (const width of [390, 1280]) {
            const p = await h.openPage(b, await b.newContext(), { width, height: 844 });
            await p.send('Network.setCookie', { name: 'codes_at', value: cookie, url: t.base, path: '/' });
            await p.goto(t.base + '/', { maxMs: 20000 });
            const r = JSON.parse(await p.evaluate(`new Promise((resolve, reject) => {
                const t0 = Date.now();
                const look = () => {
                    const ta = document.querySelector('.ovt-composer textarea');
                    const ghost = document.querySelector('.ovt-composer .ovt-ghost');
                    const term = ghost && ghost.querySelector('.ovt-term');
                    if (!ta || !ghost || ghost.hidden || !term || !term.textContent.trim()) {
                        if (Date.now() - t0 > 15000) return reject(new Error('the animated prompt never showed at ' + innerWidth + ' ' + location.href + ' ta=' + !!ta + ' ghost=' + !!ghost + ' hidden=' + (ghost && ghost.hidden) + ' term=' + (term && term.textContent)));
                        return setTimeout(look, 50);
                    }
                    setTimeout(() => {
                        const line = ghost.querySelector('.ovt-line');
                        const cs = getComputedStyle(term);
                        const gr = ghost.getBoundingClientRect();
                        const tr = term.getBoundingClientRect();
                        let examples = []; try { examples = JSON.parse((ta.form && ta.form.getAttribute('data-ovc-examples')) || '[]'); } catch { /* none */ }
                        resolve(JSON.stringify({ w: innerWidth, examples, term: term.textContent, long: line.classList.contains('is-long'),
                            over: term.scrollWidth - term.clientWidth, size: parseFloat(cs.fontSize), ghostW: gr.width, ghostH: gr.height,
                            inside: tr.left >= gr.left - 1 && tr.right <= gr.right + 1, doc: document.documentElement.scrollWidth,
                            client: document.documentElement.clientWidth }));
                    }, 180);
                };
                look();
            })`));
            assert.strictEqual(r.w, width, `${width}: viewport width`);
            assert.ok(r.examples.length >= 3, `${width}: the prompt has examples (${r.examples.length})`);
            assert.ok(r.term.trim(), `${width}: a prompt is on screen`);
            assert.ok(r.over <= 1 && r.inside, `${width}: the prompt fits its line (${r.term}: over ${r.over}, inside ${r.inside})`);
            assert.strictEqual(r.long, false, `${width}: the prompt does not slide under the controls`);
            assert.ok(r.ghostH <= r.size * 2.2, `${width}: the prompt stays on one line (${r.ghostH}px)`);
            assert.strictEqual(r.doc, r.client, `${width}: no horizontal overflow`);
            if (width === 390) {
                assert.ok(r.examples.every((x) => x.length <= 24), `phone examples are short enough to fit: ${r.examples.join(' | ')}`);
                assert.ok(r.examples.includes('Fix a failing test'), 'phone example list is the short one');
                assert.ok(!r.examples.includes('Fix the failing test in my repository'), 'the long computer example is not on a phone');
            } else {
                assert.ok(r.examples.includes('Fix the failing test in my repository'), 'computer keeps the full example list');
            }
            await p.close();
        }
        say('home-composer-prompt-chrome: 390 and 1280 animated prompt fits');
    } finally { if (b) await b.close(); await t.close(); }
})().catch((e) => { process.stderr.write(String(e.stack || e) + '\n'); process.exit(1); });
