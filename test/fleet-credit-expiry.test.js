'use strict';
/**
 * Promotional credit that expires, stored and shown apart from the plan windows (plan card 59, W3-USAGE-04). A machine
 * reports each agent's `credit_expiry` beside its windows; fleet.refresh keeps it in its own column (migration 0057), the
 * spare view and page show it as "expires", never as a meter, and the planner still reads windows only.
 */
const assert = require('node:assert/strict');
const { boot, check, done } = require('./helpers/boot');

const inH = (h) => new Date(Date.now() + h * 3600e3).toISOString();

(async () => {
    const t = await boot({});
    const ada = t.network.addUser('ada');
    const bo = t.network.addUser('bo');
    const PROMO_AT = inH(72);
    const TRIAL_AT = inH(-2);
    t.bot.addMachine({
        id: 'dev_ada_laptop', node_id: 'lnk_ada', name: 'ada-laptop', online: true, fleet_at: new Date().toISOString(),
        fleet: [
            {
                agent: 'codex', installed: true, signed_in: true,
                windows: [{ name: 'week', pct: 30, resets_at: inH(120) }],
                credit_expiry: [
                    { kind: 'credit_expiry', name: 'promo', balance: 4.5, currency: 'usd', expires_at: PROMO_AT, key: 'sk-not-kept', account: 'ada@example.com' },
                    { kind: 'credit_expiry', name: 'trial', balance: 1, currency: 'USD', expires_at: TRIAL_AT },
                    { kind: 'credit_expiry', name: 'no date', balance: 3 },
                ],
            },
            { agent: 'minimax-code', installed: true, signed_in: true, windows: [{ name: 'week', pct: 10, resets_at: inH(100) }] },
        ],
    });
    t.bot.addMachine({
        id: 'dev_ada_desk', node_id: 'lnk_desk', name: 'ada-desk', online: true, fleet_at: new Date().toISOString(),
        fleet: [{ agent: 'codex', installed: true, signed_in: true, windows: [], credit_expiry: [{ name: 'promo', balance: 2, currency: 'USD', expires_at: PROMO_AT }] }],
    });

    try {
        await check('fleet.refresh keeps each machine\'s credits in their own column: labels, numbers and a time, never a window', async () => {
            assert.equal((await t.get('/agents', { as: ada })).status, 200, 'the Agents page reads Bot and stores the fleet');
            const rows = await t.ctx.store.db.many(
                'SELECT machine, windows, credit_expiry FROM codes_machine_fleet WHERE subject = $1 AND agent = $2 ORDER BY machine',
                [ada.subject, 'codex'],
            );
            const laptop = rows.find((r) => r.machine === 'dev_ada_laptop');
            assert.deepEqual(laptop.windows.map((w) => w.name), ['week'], 'a credit is never stored as a window');
            assert.deepEqual(laptop.credit_expiry, [
                { name: 'promo', balance: 4.5, currency: 'USD', expires_at: PROMO_AT },
                { name: 'trial', balance: 1, currency: 'USD', expires_at: TRIAL_AT },
            ], 'stored as read (an expired one too: the view drops it); a credit with no date is no reading');
            assert.ok(!JSON.stringify(rows).includes('sk-not-kept') && !JSON.stringify(rows).includes('example.com'), 'no key or account is kept');
            const mm = await t.ctx.store.db.one('SELECT credit_expiry FROM codes_machine_fleet WHERE subject = $1 AND agent = $2', [ada.subject, 'minimax-code']);
            assert.deepEqual(mm.credit_expiry, [], 'an agent that reports no credit has none');
        });

        await check('the spare view shows the credit as expiring, apart from the meters, and the planner does not count it', async () => {
            const r = await t.get('/api/v1/me/spare', { headers: { authorization: `Bearer ${t.network.userToken(ada)}` } });
            assert.equal(r.status, 200, r.text);
            const codex = r.json().agents.find((a) => a.agent === 'codex');
            assert.deepEqual(codex.windows.map((w) => w.name), ['week'], 'the meters are the plan windows only');
            assert.deepEqual(codex.credit_expiry, [{ name: 'promo', balance: 2, currency: 'USD', expires_at: PROMO_AT }],
                'one per grant across machines, the lowest balance read; an expired one is gone');
            assert.match(codex.why, /next reset is in 120 h/, 'the reason is the plan\'s own reset, not the credit\'s expiry');
            assert.deepEqual(r.json().agents.find((a) => a.agent === 'minimax-code').credit_expiry, []);
            // The stand-in Bot answers every bearer with the same machines, so it is off for bo: what is checked is
            // that Codes' own stored readings are the person's own.
            t.bot.setDown(true);
            const other = await t.get('/api/v1/me/spare', { headers: { authorization: `Bearer ${t.network.userToken(bo)}` } });
            t.bot.setDown(false);
            assert.equal(other.status, 200);
            assert.ok(!JSON.stringify(other.json()).includes('promo'), 'another person sees none of it');
        });

        await check('the page says "expires", with no bar and no reset for the credit', async () => {
            const page = await t.get('/settings/spare', { as: ada });
            assert.equal(page.status, 200);
            const card = page.text.slice(page.text.indexOf('<li class="sp-agent'), page.text.lastIndexOf('</ul>'));
            assert.match(page.text, /<span>promo<\/span><span>2 USD left · expires in 3 days<\/span>/);
            assert.match(page.text, /Credit, not a plan: it does not reset\./);
            assert.ok(!/role="meter" aria-label="[^"]*promo"/.test(page.text), 'no meter for the credit');
            assert.equal((card.match(/role="meter"/g) || []).length, 2, 'one meter per plan window (Codex week, MiniMax week), none for credit');
            assert.ok(!page.text.includes('trial'), 'an expired credit is not shown');
            assert.equal((page.text.match(/class="sp-credits"/g) || []).length, 1, 'only the agent with a credit has the list');
        });
    } finally {
        await t.close();
    }
    done();
})();
