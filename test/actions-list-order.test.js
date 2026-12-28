'use strict';

// Exercise only the exact read query in an isolated, invented status ledger.
// No route, service, live database or task runner is started.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');

(async () => {
    const source = fs.readFileSync(path.join(__dirname, '../server/http/actions-api.js'), 'utf8');
    const query = source.match(/store\.db\.many\(`([^\x60]+)`,\s*\[req\.principal\.subject, RUNNING, cutoff\]\)/);
    assert.ok(query, 'the status-list read uses the declared parameters');
    const states = source.match(/const RUNNING = \[([^\]]+)\]/);
    assert.ok(states, 'use the existing active-state set');
    const active = [...states[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
    const db = new PGlite();
    try {
        await db.exec('CREATE TABLE run_tasks (id text PRIMARY KEY, subject text NOT NULL, state text NOT NULL, updated_at bigint NOT NULL)');
        const now = 2_000_000_000_000;
        const cutoff = now - 30 * 86_400_000;
        const insert = (id, state, updated) => db.query('INSERT INTO run_tasks VALUES ($1,$2,$3,$4)', [id, 'fixture', state, updated]);
        const read = async () => (await db.query(query[1], ['fixture', active, cutoff])).rows.map((r) => r.id);
        for (let i = 0; i < 55; i++) await insert('finished-' + i, 'succeeded', now - i);
        await insert('waiting-old', 'queued', cutoff - 20);
        await insert('placed-old', 'placed', cutoff - 10);
        await insert('running-old', 'running', cutoff);
        await insert('terminal-too-old', 'failed', cutoff - 1);
        assert.deepEqual(await read(), ['running-old', 'placed-old', 'waiting-old', ...Array.from({ length: 47 }, (_, i) => 'finished-' + i)],
            'older active rows stay visible before terminal rows, newest first in both groups, at most 50');

        for (let i = 0; i < 55; i++) await insert('active-' + i, i % 2 ? 'queued' : 'running', now + 100 - i);
        assert.deepEqual(await read(), Array.from({ length: 50 }, (_, i) => 'active-' + i),
            'when active rows alone exceed the cap, keep the newest 50');

        await db.exec('DELETE FROM run_tasks');
        await insert('done', 'succeeded', now);
        await insert('failed', 'failed', cutoff);
        await insert('expired-old', 'expired', cutoff - 1);
        assert.deepEqual(await read(), ['done', 'failed'], 'terminal-only list remains newest-first, with the same cutoff');
        await db.exec('DELETE FROM run_tasks');
        assert.deepEqual(await read(), [], 'empty remains empty');
        console.log('PASS actions-list-order: priority, cap, terminal cutoff, empty');
    } finally { await db.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
