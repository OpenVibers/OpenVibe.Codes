'use strict';
/**
 * Promotional credit that expires, stored and shown apart from the plan windows (plan card 59, W3-USAGE-04). A machine
 * reports each agent's `credit_expiry` beside its windows; fleet.refresh keeps it in its own column (migration 0067), the
 * spare view and page show it as "expires", never as a meter, and the planner still reads windows only.
 */
const assert = require('node:assert/strict');
const { boot, check, done } = require('./helpers/boot');
const { mergeCredits } = require('../server/domain/fleet');

const inH = (h) => new Date(Date.now() + h * 3600e3).toISOString();

(async () => {
    const t = await boot({});
    const ada = t.network.addUser('ada');
    const bo = t.network.addUser('bo');
    const PROMO_AT = inH(72);
    const TRIAL_AT = inH(-2);
    // Each window says when it was read: the planner counts only a known, fresh plan reading (#787).
    const READ_AT = new Date().toISOString();
    const laptop = t.bot.addMachine({
        id: 'dev_ada_laptop', node_id: 'lnk_ada', name: 'ada-laptop', online: true, fleet_at: new Date().toISOString(),
        fleet: [
            {
                agent: 'codex', installed: true, signed_in: true,
                windows: [{ name: 'week', pct: 30, resets_at: inH(120), read_at: READ_AT }],
                credit_expiry: [
                    { kind: 'credit_expiry', name: 'promo', balance: 4.5, currency: 'usd', expires_at: PROMO_AT, key: 'sk-not-kept', account: 'ada@example.com' },
                    { kind: 'credit_expiry', name: 'trial', balance: 1, currency: 'USD', expires_at: TRIAL_AT },
                    { kind: 'credit_expiry', name: 'no date', balance: 3 },
                ],
            },
            { agent: 'minimax-code', installed: true, signed_in: true, windows: [{ name: 'week', pct: 10, resets_at: inH(100), read_at: READ_AT }] },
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

        await check('a credit whose expiry is past what a date holds is no reading, and the rest of the report is still kept', async () => {
            const codex = laptop.fleet.find((e) => e.agent === 'codex');
            codex.windows = [{ name: 'week', pct: 40, resets_at: inH(120) }];
            codex.credit_expiry = [
                { name: 'odd', balance: 1, currency: 'USD', expires_at: 1e16 },
                { name: 'odder', balance: 1, currency: 'USD', expires_at: '99999999999999999' },
                { name: 'promo', balance: 4.5, currency: 'USD', expires_at: PROMO_AT },
            ];
            const r = await t.get('/api/v1/fleet', { as: ada });
            assert.equal(r.status, 200, r.text);
            assert.equal(r.json().ok, true, `the refresh succeeds: ${JSON.stringify(r.json().problem)}`);
            const row = await t.ctx.store.db.one('SELECT windows, credit_expiry FROM codes_machine_fleet WHERE subject = $1 AND machine = $2 AND agent = $3', [ada.subject, 'dev_ada_laptop', 'codex']);
            assert.equal(row.windows[0].pct, 40, 'the new reading is stored');
            assert.deepEqual(row.credit_expiry.map((c) => c.name), ['promo'], 'the unreadable expiries are dropped');
        });

        await check('a stored credit follows the engine\'s sure reading: no guessed date or balance, and a blank field hides no alias', async () => {
            // #802 (engine/credit-expiry.js): a credit expiry is money a person loses, so a reading that cannot be read
            // for sure is unknown. The stored list follows the same rule as the machine's own `credit_expiry`.
            const codex = laptop.fleet.find((e) => e.agent === 'codex');
            codex.windows = [{ name: 'week', pct: 40, resets_at: inH(120), read_at: new Date().toISOString() }];
            codex.credit_expiry = [
                { name: 'impossible day', balance: 1, currency: 'USD', expires_at: '2027-02-30' },
                { name: 'no zone', balance: 1, currency: 'USD', expires_at: '2027-01-05T00:00:00' },
                { name: 'owed', balance: -3, currency: 'USD', expires_at: PROMO_AT },
                { name: 'unsure', balance: 'n/a', currency: 'USD', expires_at: PROMO_AT },
                { name: 'alias', balance: '', left: 7, currency: 'USD', expires_at: '', expiry: PROMO_AT },
                { balance: 2, currency: 'USD', expires_at: PROMO_AT },
            ];
            const r = await t.get('/api/v1/fleet', { as: ada });
            assert.equal(r.json().ok, true, `the refresh succeeds: ${JSON.stringify(r.json().problem)}`);
            const row = await t.ctx.store.db.one('SELECT credit_expiry FROM codes_machine_fleet WHERE subject = $1 AND machine = $2 AND agent = $3', [ada.subject, 'dev_ada_laptop', 'codex']);
            const expiresAt = new Date(PROMO_AT).toISOString();
            assert.deepEqual(row.credit_expiry, [
                { name: 'owed', balance: null, currency: 'USD', expires_at: expiresAt },
                { name: 'unsure', balance: null, currency: 'USD', expires_at: expiresAt },
                { name: 'alias', balance: 7, currency: 'USD', expires_at: expiresAt },
                { name: 'API credit', balance: 2, currency: 'USD', expires_at: expiresAt },
            ], 'an impossible day or a zone-less time is no date; a negative or text balance is unknown; a filled alias is read');
        });

        await check('two grants one machine reports with the same name and expiry are two grants, not the lower of them', async () => {
            const MONTH = inH(200);
            const codex = laptop.fleet.find((e) => e.agent === 'codex');
            codex.credit_expiry = [
                { name: 'API credit', balance: 5, currency: 'USD', expires_at: MONTH },
                { name: 'API credit', balance: 10, currency: 'USD', expires_at: MONTH },
            ];
            const r = await t.get('/api/v1/fleet', { as: ada });
            assert.equal(r.json().ok, true);
            const spare = await t.get('/api/v1/me/spare', { headers: { authorization: `Bearer ${t.network.userToken(ada)}` } });
            const got = spare.json().agents.find((a) => a.agent === 'codex').credit_expiry.filter((c) => c.name === 'API credit');
            assert.deepEqual(got.map((c) => c.balance).sort((a, b) => a - b), [5, 10], 'both grants, each with its own balance');
            // Across machines the same grant is still one, at its lowest balance; a balance in another currency is
            // another grant, never compared with it.
            const at = '2027-01-01T00:00:00.000Z';
            assert.deepEqual(mergeCredits([
                [{ name: 'c', balance: 10, currency: 'USD', expires_at: at }, { name: 'c', balance: 5, currency: 'USD', expires_at: at }],
                [{ name: 'c', balance: 4, currency: 'USD', expires_at: at }, { name: 'c', balance: 9, currency: 'USD', expires_at: at }],
            ]).map((c) => c.balance).sort((a, b) => a - b), [4, 9]);
            assert.deepEqual(mergeCredits([
                [{ name: 'promo', balance: 10, currency: 'USD', expires_at: at }],
                [{ name: 'promo', balance: 5, currency: 'EUR', expires_at: at }],
            ]).map((c) => `${c.balance} ${c.currency}`).sort(), ['10 USD', '5 EUR']);
        });
        await check('a huge balance stays a number when stored and is shown, never Infinity stored as null', async () => {
            // Review of #824: Math.round(1e308 * 100) / 100 is Infinity, and JSON.stringify(Infinity) is null.
            const BIG_AT = inH(300);
            const codex = laptop.fleet.find((e) => e.agent === 'codex');
            codex.windows = [{ name: 'week', pct: 40, resets_at: inH(120), read_at: new Date().toISOString() }];
            codex.credit_expiry = [{ name: 'huge', balance: 1e308, currency: 'USD', expires_at: BIG_AT }];
            const r = await t.get('/api/v1/fleet', { as: ada });
            assert.equal(r.json().ok, true, `the refresh succeeds: ${JSON.stringify(r.json().problem)}`);
            const row = await t.ctx.store.db.one('SELECT credit_expiry FROM codes_machine_fleet WHERE subject = $1 AND machine = $2 AND agent = $3', [ada.subject, 'dev_ada_laptop', 'codex']);
            assert.deepEqual(row.credit_expiry, [{ name: 'huge', balance: 1e308, currency: 'USD', expires_at: BIG_AT }], 'stored as the number read');
            const spare = await t.get('/api/v1/me/spare', { headers: { authorization: `Bearer ${t.network.userToken(ada)}` } });
            const huge = spare.json().agents.find((a) => a.agent === 'codex').credit_expiry.find((c) => c.name === 'huge');
            assert.equal(huge.balance, 1e308, 'the view keeps it');
            const page = await t.get('/settings/spare', { as: ada });
            assert.match(page.text, /<span>huge<\/span><span>1E308 USD left · expires in /, 'the page shows the balance, short');
        });

        await check('migration numbers are unique, so the merged tree boots (two 0062 files would stop it)', async () => {
            const nums = require('fs').readdirSync(require('../server/db').MIGRATIONS).filter((f) => f.endsWith('.sql')).map((f) => f.slice(0, 4));
            assert.deepEqual(nums.filter((n, i) => nums.indexOf(n) !== i), [], 'no two migrations share a number');
            assert.ok(require('fs').existsSync(require('path').join(require('../server/db').MIGRATIONS, '0067_fleet_credit_expiry.sql')), 'the credit column is after main\'s last migration');
        });
    } finally {
        await t.close();
    }
    done();
})();
