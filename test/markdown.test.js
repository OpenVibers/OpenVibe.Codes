'use strict';
/**
 * The ADR renderer (server/render/markdown.js): pipe tables render as tables (14 ADRs have them; they showed as a
 * paragraph of pipes), everything stays escaped, and a delimiter-looking line is checked in linear time.
 */
const assert = require('assert');
const { markdown } = require('../server/render/markdown');

const t = markdown('Intro\n\n| Concern | Owner |\n|---|:-:|\n| Rows | `authority` |\n| a \\| b | **x** |\n| <script> | |\n\nafter');
assert.strictEqual(t, '<p>Intro</p>\n<div class="table-wrap" tabindex="0" role="region" aria-label="Table: Concern, Owner"><table><thead><tr>'
    + '<th scope="col">Concern</th><th scope="col">Owner</th></tr></thead><tbody><tr><td>Rows</td><td><code>authority</code></td></tr>'
    + '<tr><td>a | b</td><td><strong>x</strong></td></tr><tr><td>&lt;script&gt;</td><td></td></tr></tbody></table></div>\n<p>after</p>');
assert.strictEqual(markdown('a | b\nc | d'), '<p>a | b c | d</p>', 'pipes without a delimiter row are text');
assert.strictEqual(markdown('| a | b |\n| --- |'), '<p>| a | b | | --- |</p>', 'a delimiter row must match the header');
function checkGrowth(message, input, size) {
    const sources = [input(size), input(2 * size)];
    const cpuUsage = process.threadCpuUsage ?? process.cpuUsage;
    const minimumMicros = 4000;
    const maxRepetitions = 65536;
    for (let round = 0; round < 3; round++) sources.forEach(src => markdown(src));
    for (let repetitions = 1; repetitions <= maxRepetitions; repetitions *= 2) {
        const samples = [[], []];
        for (let round = 0; round < 6; round++) {
            for (const i of [round % 2, 1 - round % 2]) {
                const started = cpuUsage();
                for (let sample = 0; sample < repetitions; sample++) markdown(sources[i]);
                const { user, system } = cpuUsage(started);
                samples[i].push(user + system);
            }
        }
        // Batch both sizes equally until the samples exceed the CPU clock's
        // resolution. Allow for collections and one unusually cheap sample.
        const [small, large] = samples.map(values => values.sort((a, b) => a - b)[1]);
        if (Math.min(small, large) < minimumMicros && repetitions < maxRepetitions) continue;
        assert.ok(Math.min(small, large) >= minimumMicros, `${message}: CPU samples were too short (${small}µs, ${large}µs)`);
        assert.ok(large < small * 3.5, `${message}: doubling input grew CPU time ${(large / small).toFixed(2)}×`);
        return;
    }
}

checkGrowth('wide tables', n => `${'|a'.repeat(n)}|\n${'|-'.repeat(n)}|\n${'| x | y |\n'.repeat(n)}`, 10000);
checkGrowth('nearly valid delimiters', n => `| a |\n${'|-'.repeat(n)}x`, 20000);
// A header beyond the column limit and a table beyond the row limit stay bounded.
const columns = '|a'.repeat(5000);
const divider = '|-'.repeat(5000);
const row = '|x'.repeat(5000) + '|\n';
const wide = markdown(`${columns}|\n${divider}|\n${row.repeat(5000)}`);
assert.ok(!wide.includes('<table>'), 'a header beyond 64 columns stays plain text');
const tall = markdown(`| a |\n|---|\n${'| x |\n'.repeat(3000)}`);
assert.strictEqual((tall.match(/<tr>/g) || []).length, 1001, 'a header and 1000 rows');
console.log('markdown: all checks passed');
