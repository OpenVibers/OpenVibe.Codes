'use strict';
/**
 * Codex inside OpenVibe Link's job sandbox (12-13): Link's Linux sandbox refuses new namespaces, so Codex's own bubblewrap
 * sandbox failed every command on ov-node-01 ("bwrap could not create a user namespace"). Runner 0.22.0 fixed the
 * engine's adapter; `openvibe-codes job` runs the harness adapter, which still asked for workspace-write. Inside Link
 * (Linux + OPENVIBE_JOB_ID) both now run Codex without its own sandbox; anywhere else the permission's sandbox stays.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cli = require('../harness/adapters/cli');
const { check, done } = require('./helpers/boot');

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-link-'));
    const argsFile = path.join(dir, 'args.json');
    const bin = path.join(dir, 'codex');
    fs.writeFileSync(bin, '#!' + process.execPath + '\nrequire("fs").writeFileSync(' + JSON.stringify(argsFile) + ', JSON.stringify(process.argv.slice(2)));\n', { mode: 0o755 });
    const argsOf = async (t, ctx) => {
        fs.rmSync(argsFile, { force: true });
        const it = cli.codex.start.call({ ...cli.codex, bin }, { cwd: dir, prompt: 'test', timeoutMs: 5000, ...t }, ctx);
        for await (const _ of it) { /* drain */ }
        return JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    };
    const sandboxOf = (args) => args[args.indexOf('-s') + 1];
    const savedJob = process.env.OPENVIBE_JOB_ID;
    delete process.env.OPENVIBE_JOB_ID;
    const plain = { ...process.env };
    try {
        await check('insideLinkSandbox: Linux with a Link job id only', async () => {
            assert.equal(cli.insideLinkSandbox({ OPENVIBE_JOB_ID: 'job_1' }, 'linux'), true);
            assert.equal(cli.insideLinkSandbox({ OPENVIBE_JOB_ID: 'job_1' }, 'darwin'), false, 'a Mac keeps its own sandbox');
            assert.equal(cli.insideLinkSandbox({}, 'linux'), false);
        });
        await check('inside Link, an edit job runs Codex without its own sandbox (bwrap cannot start there)', async () => {
            const args = await argsOf({ permission: 'edit' }, { env: { ...plain, OPENVIBE_JOB_ID: 'job_1' }, platform: 'linux' });
            assert.equal(sandboxOf(args), 'danger-full-access', args.join(' '));
        });
        await check('outside Link the permission picks the sandbox, as before', async () => {
            assert.equal(sandboxOf(await argsOf({ permission: 'edit' }, { env: plain, platform: 'linux' })), 'workspace-write');
            assert.equal(sandboxOf(await argsOf({ permission: 'read' }, { env: plain, platform: 'linux' })), 'read-only');
            assert.equal(sandboxOf(await argsOf({ permission: 'edit' }, { env: { ...plain, OPENVIBE_JOB_ID: 'job_1' }, platform: 'darwin' })), 'workspace-write');
        });
        await check('a resumed session inside Link also runs without the sandbox', async () => {
            const args = await argsOf({ permission: 'edit', resume: 'thr_1' }, { env: { ...plain, OPENVIBE_JOB_ID: 'job_1' }, platform: 'linux' });
            assert.deepEqual(args.slice(0, 3), ['exec', 'resume', 'thr_1']);
            assert.ok(args.includes('sandbox_mode="danger-full-access"'), args.join(' '));
        });
    } finally {
        if (savedJob !== undefined) process.env.OPENVIBE_JOB_ID = savedJob;
        fs.rmSync(dir, { recursive: true, force: true });
    }
    done('harness codex inside Link');
})();
