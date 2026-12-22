'use strict';

const fs = require('fs');
const { createServer } = require('./code-mode');

const [, , root, permission] = process.argv;
const server = createServer({ root, permission });
server.handle({ id: 1, method: 'tools/call', params: {
    name: 'execute', arguments: { code: fs.readFileSync(0, 'utf8') },
} }).then(({ result }) => {
    // The caller owns the group and reaps anything the script did not wait for after this reply is flushed.
    const text = result.content[0].text;
    process.stdout.write(text.startsWith('{') ? text : JSON.stringify({ ok: false, error: text }), () => process.exit(0));
}, (err) => {
    process.stderr.write(String(err.message || err));
    process.exitCode = 1;
});
