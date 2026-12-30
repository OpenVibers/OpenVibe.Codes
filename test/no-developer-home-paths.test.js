'use strict';
// Source-only portability guard: test files must not depend on one person's
// absolute home directory. No browser, application, or fixture is executed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { TextDecoder } = require('node:util');

// Keep the spelling split so this guard does not report its own examples.
const roots = ['home', 'Users'];
const homePath = new RegExp('/(?:' + roots.join('|') + ')/');
const example = (root) => ['', root, 'sample', 'library.js'].join('/');
assert.ok(homePath.test(example(roots[0])), 'Unix home literal is detected');
assert.ok(homePath.test(example(roots[1])), 'macOS home literal is detected');
assert.ok(!homePath.test(['.', 'node_modules', 'library.js'].join('/')), 'relative module is allowed');
assert.ok(!homePath.test(['', 'shared', 'library.js'].join('/')), 'non-home absolute path is allowed');

const root = __dirname;
const violations = [];
let scanned = 0;
let nonText = 0;
let symlinks = 0;
const decoder = new TextDecoder('utf-8', { fatal: true });
function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) { symlinks++; continue; } // never follow a path outside the test tree
        if (entry.isDirectory()) { walk(full); continue; }
        if (!entry.isFile()) continue;
        const bytes = fs.readFileSync(full);
        let source;
        try {
            if (bytes.includes(0)) { nonText++; continue; }
            source = decoder.decode(bytes);
        } catch { nonText++; continue; }
        scanned++;
        source.split(/\r?\n/).forEach((line, i) => {
            if (homePath.test(line)) violations.push(path.relative(root, full).split(path.sep).join('/') + ':' + (i + 1));
        });
    }
}
walk(root);
const files = new Set(violations.map((where) => where.replace(/:\d+$/, '')));
const report = violations.map((where) => 'test/' + where).join('\n');
console.log('home-path guard: ' + scanned + ' text files, ' + nonText + ' non-text, ' + symlinks + ' symlinks; ' +
    violations.length + ' matching lines in ' + files.size + ' files');
assert.ok(!violations.length, 'absolute home paths under test/ (including literal fixture examples):\n' + report);
