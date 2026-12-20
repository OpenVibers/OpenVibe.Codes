'use strict';
// The machine's report of its coding agents reads the person's sandbox (12-10, plan 8.9): a sign-in made through Codes
// lives in the sandbox's profile `me` (codes/profiles/me/claude), and the agents it installed in its tools. Link runs
// `openvibe-codes logins --json` for the fleet; with OPENVIBE_SANDBOX naming the sandbox, the runner reads what a job
// there sees. Without it, the Link user's own home, as before. Nothing of the login leaves: only installed/signed_in.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const BIN = path.join(__dirname, '..', 'bin', 'openvibe-codes.js');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-logins-sandbox-'));
const sandbox = path.join(root, 'sandbox');
const linkHome = path.join(root, 'link-home');
fs.mkdirSync(linkHome, { recursive: true });
// Claude Code installed in the sandbox's runner tools, signed in in its profile `me`.
const toolsBin = path.join(sandbox, 'codes', 'tools', 'bin');
fs.mkdirSync(toolsBin, { recursive: true });
fs.writeFileSync(path.join(toolsBin, 'claude'), '#!/bin/sh\necho 2.1.0\n', { mode: 0o755 });
const claudeDir = path.join(sandbox, 'codes', 'profiles', 'me', 'claude');
fs.mkdirSync(claudeDir, { recursive: true });
fs.writeFileSync(path.join(claudeDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'test-access', refreshToken: 'test-refresh', expiresAt: Date.now() + 3600e3 } }));
// The usage meter reads a fresh cache first: seeded, so this test never asks Anthropic anything with its made-up login.
const cacheDir = path.join(sandbox, 'codes', 'profiles', 'me', 'home', '.cache', 'openvibe-codes');
fs.mkdirSync(cacheDir, { recursive: true });
fs.writeFileSync(path.join(cacheDir, 'usage.json'), JSON.stringify({ 'claude-code': { windows: [], at: Date.now() } }));

const run = (extra) => {
    const env = { PATH: '/usr/bin:/bin', HOME: linkHome, ...extra };
    const r = spawnSync(process.execPath, [BIN, 'logins', '--json'], { env, encoding: 'utf8', timeout: 30_000 });
    assert.strictEqual(r.status, 0, r.stderr || r.stdout);
    const rows = JSON.parse(r.stdout);
    return rows.find((x) => x.id === 'claude-code');
};

let failed = 0;
const check = (name, fn) => { try { fn(); console.log(`  ✓ ${name}`); } catch (err) { failed += 1; console.log(`  ✗ ${name}\n      ${String(err && err.message).split('\n').slice(0, 6).join('\n      ')}`); } };

check('with OPENVIBE_SANDBOX: installed from the sandbox tools, signed in from its profile me', () => {
    const c = run({ OPENVIBE_SANDBOX: sandbox });
    assert.strictEqual(c.installed, true);
    assert.strictEqual(c.signed_in, true);
    assert.ok(!JSON.stringify(c).includes('test-access'), 'no token in the report');
});

check('without it: the Link user\'s own home, as before (nothing there)', () => {
    const c = run({});
    assert.strictEqual(c.signed_in, false);
});

fs.rmSync(root, { recursive: true, force: true });
if (failed) { console.log(`${failed} failed`); process.exitCode = 1; } else console.log('logins-sandbox: passed');
