'use strict';
// Size budgets for openvibe.codes' home page (roadmap WS-T task 1, openvibe-shared/perf-budget): the
// server as it runs (a fresh database), measured without a browser. Budgets sit a little above the
// 2026-09-29 measurement; raising one is a decision to state in the commit.
//   node test/perf-budget.test.js
const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { measure, check, format } = require('openvibe-shared/perf-budget');

// 2026-11-08: openvibe-shared v4.152.0; CI measured JS 373.8 KB raw / 89.4 KB brotli.
// 2026-11-08: openvibe-shared v4.150.0; CI measured JS 371.1 KB raw / 88.8 KB brotli.
// 2026-11-08: openvibe-shared v4.149.0; CI measured JS 370.2 KB raw / 88.6 KB brotli.
const BUDGETS = {
    htmlRawKB: 60.5, // 60.5 openvibe-shared v4.531.0 (2026-12-26: measured 60.3, raised by pin-bump from 59); 59 openvibe-shared v4.492.0 (2026-12-23: measured 58.8, raised by pin-bump from 58); 58 openvibe-shared v4.479.0 (2026-12-21: measured 57.6, raised by pin-bump from 55); 55 openvibe-shared v4.422.0 (2026-12-13: measured 54.6, raised by pin-bump from 51.5); 51.5 openvibe-shared v4.405.0 (2026-12-11: measured 51.5, raised by pin-bump from 51); 51 with the twenty-three ACP agents of runner 0.18.0 (2026-11-29: CI measured 50.2; the home lists every harness); 49.5 openvibe-shared v4.345.0 (2026-11-28: measured 49.3, raised by pin-bump from 49); 49 openvibe-shared v4.336.0 (2026-11-21: measured 48.8, raised by pin-bump from 48); 48 with the sixteen ACP agents the catalogue holds (2026-11-15: CI measured 47.5; the home lists every harness); 45.5 openvibe-shared v4.249.0 (2026-11-14: measured 45.5, raised by pin-bump from 45); 45 openvibe-shared v4.248.0 (2026-11-14: measured 44.9, raised by pin-bump from 42); 40.4 with the ten harnesses the catalogue holds (2026-10-30: MiniMax Code and Claude Code on another provider joined it, and the home lists every one); 35.7 with the Part of OpenVibe section (Shared 4.13, 2026-10-26); 31.5 with the home's quick start, OpenVibe Git and six FAQs with their FAQPage JSON-LD (2026-10-22; in production the forge's eight repositories add about 2.5); measured 27.0 (fresh database; the showcase home, 2026-09-29: sections + six inline ring icons)
    htmlBrotliKB: 12.5, // 12.5 openvibe-shared v4.492.0 (2026-12-23: measured 12.1, raised by pin-bump from 12); 12 openvibe-shared v4.479.0 (2026-12-21: measured 11.8, raised by pin-bump from 11.5); 11.5 openvibe-shared v4.422.0 (2026-12-13: measured 11.3, raised by pin-bump from 11); 9.2 openvibe-shared 4.15 footer: the compact footer opens into the whole one, and the pulse line; 7.7 with those sections (2026-10-22); 6.7
    jsFiles: 8, // 8 openvibe-shared v4.583.0 (2026-12-30: measured 8, raised by pin-bump from 7); 7 openvibe-shared v4.576.0 (2026-12-29: measured 7, raised by pin-bump from 6); C4 adds the live task stream client to the shared theme, navbar, footer and boost scripts.
    jsRawKB: 411.5, // 2026-11-10: openvibe-shared 4.197.0 (the menu's row of places, the You tab's row, the Sign in mark, the tooltip)
    jsBrotliKB: 98.5, // 2026-11-11: openvibe-shared 4.190.0 (the site name's dropdown, the footer's online strip, the balances pill); 94.2: measured 94.1 KB brotli with openvibe-shared 4.186.0 (2026-11-10: the mark's Working and Thinking states, the Dock and the menu as one sheet, bare controls styled by the loader); 94: measured 92 with openvibe-shared 4.163.0, plus room for 4.162.0–4.163.0, 2026-11-09
    cssFiles: 6, // 6 openvibe-shared v4.576.0 (2026-12-29: measured 6, raised by pin-bump from 4); 4 openvibe-shared v4.547.0 (2026-12-27: measured 4, raised by pin-bump from 3); C4 adds its responsive workspace stylesheet alongside codes.css and run.css.
    cssRawKB: 160, // 160 openvibe-shared v4.613.0 (2027-01-02: measured 159.6, raised by pin-bump from 159.5); 159.5 openvibe-shared v4.600.0 (2027-01-01: measured 159.2, raised by pin-bump from 158.5); 158.5 openvibe-shared v4.583.0 (2026-12-30: measured 158.3, raised by pin-bump from 158); 158 openvibe-shared v4.576.0 (2026-12-29: measured 157.7, raised by pin-bump from 148.5); 148.5 openvibe-shared v4.559.0 (2026-12-28: measured 148.2, raised by pin-bump from 147); 147 openvibe-shared v4.554.0 (2026-12-27: measured 146.6, raised by pin-bump from 146.5); 146.5 openvibe-shared v4.549.0 (2026-12-27: measured 146.2, raised by pin-bump from 145.5); 145.5 openvibe-shared v4.547.0 (2026-12-27: measured 145.5, raised by pin-bump from 119); 119 Memory: the portable review (2026-12-25: measured 118.6 with its conflict-in-tick styles in c4.css, raised from 118.5); 118.5 openvibe-shared v4.523.0 (2026-12-25: measured 118.4, raised by pin-bump from 117.5); 117.5 UI notes 1216 (2026-12-16: measured 117.2 with the optional setup-chip mark, raised from 117); 117, // 117 (2026-12-16: measured 116.9, the Skills page's 44 px touch targets, from 116.5); 116.5 Get started install command + Copy (2026-12-09: measured 116, UI note #45); 115.5 Loops (2026-11-28: measured 114.8); 112 Settings → Spare usage (2026-11-21: measured 111.3); 109 Settings → Coding agents (2026-11-18: measured 108.3); 107.5 openvibe-shared v4.291.0 (2026-11-17: measured 107.3, raised by pin-bump from 100.5); 100.5 Settings → Issues as tasks (2026-11-15: measured 99.7); 99 openvibe-shared v4.256.0 (2026-11-14: measured 99, raised by pin-bump from 98); 98 openvibe-shared v4.248.0 (2026-11-14: measured 97.8, raised by pin-bump from 95.5); 95.5 openvibe-shared v4.231.0 (2026-11-12: measured 95.4, raised by pin-bump from 86.5); 86.5 openvibe-shared v4.227.0 (2026-11-12: measured 86.1, raised by pin-bump from 86); 86: measured 84.5 with the model plan editor's styles in c4.css (2026-11-11); 84.4: measured 79.4 with openvibe-shared 4.161.0, plus room for 4.162.0–4.163.0, 2026-11-09
    cssBrotliKB: 30.5, // 30.5 openvibe-shared v4.604.0 (2027-01-02: measured 30.1, raised by pin-bump from 30); 30 openvibe-shared v4.576.0 (2026-12-29: measured 29.8, raised by pin-bump from 28); 28 openvibe-shared v4.561.0 (2026-12-28: measured 27.6, raised by pin-bump from 27.5); 27.5 openvibe-shared v4.547.0 (2026-12-27: measured 27.1, raised by pin-bump from 22.5); 22.5 openvibe-shared v4.523.0 (2026-12-25: measured 22.1, raised by pin-bump from 22); 22 (2026-12-16: measured 21.9, the Skills page's 44 px touch targets, from 21.8); 21.8 Loops (2026-11-28: measured 21.5); 21.2 Settings → Spare usage (2026-11-21: measured 20.9); 20.5 Settings → Coding agents (2026-11-18: measured 20.2); 20 openvibe-shared v4.291.0 (2026-11-17: measured 19.9, raised by pin-bump from 18.8); 18.8 Settings → Issues as tasks (2026-11-15: measured 18.6); 18.5 openvibe-shared v4.248.0 (2026-11-14: measured 18.3, raised by pin-bump from 18); 18 openvibe-shared v4.231.0 (2026-11-12: measured 17.9, raised by pin-bump from 17.5); 17.5: measured 16.3 with openvibe-shared 4.161.0, plus room for 4.162.0–4.163.0, 2026-11-09
    externalFiles: 2,   // 0
};

const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

(async () => {
    // A database of its own (not the shared dev PGlite in data/pglite, and not whatever the caller's
    // DATABASE_URL names), so the measurement is the server on a fresh database and the run leaves nothing.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-budget-'));
    const pgliteDir = path.join(dir, 'pglite');
    const port = await freePort();
    const child = spawn(process.execPath, ['--require', require.resolve('./helpers/hermetic-server'), path.join(__dirname, '..', 'server', 'index.js')], {
        cwd: path.join(__dirname, '..'),
        // Do not inherit developer URL, key, database, or IndexNow settings.
        env: {
            PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
            TMPDIR: dir, TEMP: dir, TMP: dir,
            PORT: String(port), HOST: '127.0.0.1', NODE_ENV: 'test', CODES_PGLITE_DIR: pgliteDir,
        },
        stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '', outside = false;
    const closed = new Promise((resolve) => child.once('close', resolve));
    child.stderr.on('data', (d) => {
        stderr = (stderr + d).slice(-2000);
        outside ||= stderr.includes('Non-loopback Codes test connection refused before dial:');
    });
    const base = `http://127.0.0.1:${port}`;
    try {
        let up = false;
        for (let i = 0; i < 300 && !up; i++) {
            up = await fetch(`${base}/api/health`).then((r) => r.ok).catch(() => false);
            if (!up) await new Promise((r) => setTimeout(r, 100));
        }
        assert.ok(up, `the server did not start:\n${stderr}`);
        assert.ok(fs.existsSync(pgliteDir), 'the server did not use the isolated database (CODES_PGLITE_DIR)');
        const m = await measure({ base });
        const over = check(m, BUDGETS);
        assert.deepStrictEqual(over, [], format(m, over));
        console.log(format(m));
        console.log('perf budget: all checks passed');
    } finally {
        child.kill();
        const kill = setTimeout(() => child.kill('SIGKILL'), 6000);
        try {
            await closed;
            assert.ok(!outside, 'the budget server attempted an outside connection:\n' + stderr);
        } finally {
            clearTimeout(kill);
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
