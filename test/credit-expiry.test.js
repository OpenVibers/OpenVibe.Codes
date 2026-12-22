'use strict';
/**
 * Promotional API credit expiry is its own kind of reading, never a plan window (plan card 59, W3-USAGE-04): the machine
 * sends it beside the windows, Codes' fleet refuses it among the windows, and the spare planner and its view never take
 * an expiry for a plan reset.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { check, done } = require('./helpers/boot');
const { isCreditExpiry, creditExpiryOf } = require('../engine/credit-expiry');
const { probe, windowsOf } = require('../engine/logins');
const { createStore } = require('../server/db');
const { createFleet } = require('../server/domain/fleet');
const { plan, createSpare } = require('../server/domain/spare');
const { testDb } = require('./helpers/db');

const SUBJECT = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2CE';
const NOW = Date.parse('2026-12-22T10:00:00Z');
const SOON = '2026-12-22T14:00:00Z';     // 4 h ahead: inside the planner's 12 h
const LATER = '2026-12-27T10:00:00Z';    // 5 days ahead
const promo = { name: 'promo API credit', kind: 'promotional_credit', balance: 4.5, currency: 'usd', expires_at: SOON, resets_at: SOON };
const SETTINGS = { enabled: true, reset_within_hours: 12, min_left_pct: 15, keep_pct: 5, max_running: 1 };
const TASK = { id: 'spt_1', state: 'queued', priority: 3, agent: 'any', created_at: '2026-12-01T00:00:00Z' };

(async () => {
    await check('a credit grant is told from a plan window by its kind, or by an expiry with no reset', () => {
        assert.equal(isCreditExpiry(promo), true, 'a promotional kind, even with a reset field');
        assert.equal(isCreditExpiry({ name: 'trial', amount: 5, expiresAt: SOON }), true, 'an expiry and no reset');
        assert.equal(isCreditExpiry({ name: 'week', used: 10, limit: 100, resets_at: LATER }), false, 'a plan window');
        assert.deepEqual(creditExpiryOf(promo), { kind: 'credit_expiry', name: 'promo API credit', balance: 4.5, currency: 'USD', expires_at: new Date(SOON).toISOString() });
        assert.equal(creditExpiryOf({ kind: 'credit', balance: 3 }), null, 'a credit with no readable date is no expiry reading');
    });

    await check('the machine sends a credit expiry beside its windows, never among them', () => {
        const login = { access_token: 'SECRET-token', limits: [{ name: '5h', used: 20, limit: 100, resets_at: SOON }, promo], credit_grants: [{ type: 'bonus', remaining: 2, expires_at: LATER }] };
        assert.deepEqual(windowsOf(login).map((w) => w.name), ['5h'], 'the credit is not a window');
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'credit-home-'));
        fs.mkdirSync(path.join(home, '.commandcode'), { recursive: true });
        fs.writeFileSync(path.join(home, '.commandcode', 'auth.json'), JSON.stringify(login));
        const row = probe({ home, env: { PATH: '' } }).find((r) => r.id === 'command-code');
        assert.deepEqual(row.windows.map((w) => w.name), ['5h']);
        assert.deepEqual(row.credit_expiry.map((c) => [c.kind, c.name, c.balance, c.expires_at]), [
            ['credit_expiry', 'promo API credit', 4.5, new Date(SOON).toISOString()],
            ['credit_expiry', 'API credit', 2, new Date(LATER).toISOString()],
        ]);
        assert.ok(!JSON.stringify(row).includes('SECRET'), 'never the key');
        assert.equal(probe({ home, env: { PATH: '' } }).find((r) => r.id === 'codex').credit_expiry, undefined, 'no credit, no field');
        fs.rmSync(home, { recursive: true, force: true });
    });

    await check('the planner never starts work on a credit about to expire', () => {
        const agents = [{ agent: 'command-code', signed_in: true, windows: [promo, { name: 'week', pct: 10, resets_at: LATER }] }];
        const p = plan({ settings: SETTINGS, tasks: [TASK], agents, now: NOW });
        assert.equal(p.picks.length, 0, 'the expiry is no reset coming up');
        assert.match(p.agents[0].why, /next reset is in 120 h/, 'it names the plan\'s own reset');
        const fullCredit = [{ agent: 'command-code', signed_in: true, windows: [{ ...promo, pct: 100 }, { name: '5h', pct: 30, resets_at: SOON }] }];
        assert.equal(plan({ settings: SETTINGS, tasks: [TASK], agents: fullCredit, now: NOW }).picks.length, 1, 'a spent credit does not block a plan window with room');
    });

    const testdb = await testDb();
    try {
        const store = createStore(testdb.db, { now: () => NOW });
        const fleet = createFleet({ config: { bot: { internalUrl: 'http://bot.test' } }, store, log: { warn() {} }, now: () => NOW, fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ machines: [
            { id: 'dev_ada_laptop', node_id: 'lnk_ada', name: 'ada-laptop', online: true, fleet_at: new Date(NOW).toISOString(), fleet: [
                { agent: 'command-code', installed: true, signed_in: true, windows: [promo, { name: 'week', used: 10, limit: 100, resets_at: LATER }], credit_expiry: [promo] },
            ] },
        ] }) }) });

        await check('a credit that arrives among the windows is not stored as one, so the view shows no reset for it', async () => {
            await fleet.refresh(SUBJECT, 'tok');
            const [row] = await fleet.agents(SUBJECT, null);
            assert.deepEqual(row.windows.map((w) => w.name), ['week']);
            const spare = createSpare({ store, fleet, log: { warn() {}, info() {} }, now: () => NOW });
            await spare.saveSettings(SUBJECT, { enabled: true });
            await spare.add(SUBJECT, { prompt: 'Tidy the README', repo: 'OpenVibers/OpenVibe.Codes' });
            const view = await spare.view(SUBJECT);
            const meter = view.agents.find((a) => a.agent === 'command-code');
            assert.deepEqual(meter.windows.map((w) => [w.name, w.resets_at]), [['week', new Date(LATER).toISOString()]]);
            assert.equal(meter.take, false, 'nothing starts on the credit\'s expiry');
        });
    } finally {
        await testdb.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
