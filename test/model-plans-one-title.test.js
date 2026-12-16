'use strict';
// The Model plans page says its title once (12-16, Codex's UI note #1256: the page's <h1> and the doc's own "# Model
// plans" stood one after the other). The page drops the doc's leading title; the doc keeps it for GitHub readers.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const doc = fs.readFileSync(path.join(root, 'docs', 'model-plans.md'), 'utf8');
assert.match(doc, /^# Model plans\n/, 'the doc starts with its own title');
const shown = doc.replace(/^#\s+[^\n]*\n+/, '');
assert.ok(!/^#\s/.test(shown) && shown.startsWith('Model plans choose'), 'the page starts with the explanation');
const pages = fs.readFileSync(path.join(root, 'server', 'http', 'pages.js'), 'utf8');
assert.ok(pages.includes("fs.readFileSync(path.join(ROOT, 'docs/model-plans.md'), 'utf8').replace(/^#\\s+[^\\n]*\\n+/, '').replace(/^#(#+)(?=\\s)/gm, '$1')"), 'the page strips it and moves the sections up');
console.log('model-plans-one-title: the title once');
