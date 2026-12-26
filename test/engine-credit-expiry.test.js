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
const { spawnSync } = require('node:child_process');
const { check, done } = require('./helpers/boot');
const { isCreditExpiry, creditExpiryOf } = require('../engine/credit-expiry');
const { probe, probeWithUsage, windowsOf, creditsOf } = require('../engine/logins');
const { createStore } = require('../server/db');
const { createFleet, windowOf, stateOf } = require('../server/domain/fleet');
const { roomFor } = require('../engine/router');
const { plan, createSpare } = require('../server/domain/spare');
const { testDb } = require('./helpers/db');

const SUBJECT = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2CE';
const NOW = Date.parse('2026-12-22T10:00:00Z');
const SOON = '2026-12-22T14:00:00Z';     // 4 h ahead: inside the planner's 12 h
const LATER = '2026-12-27T10:00:00Z';    // 5 days ahead
// When the machine read its plan: a minute ago, fresh (the planner takes only a known, fresh reading: spare.js readingProblem).
const READ = new Date(NOW - 60_000).toISOString();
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

    // The CLI's own `logins` lines, from a home holding one Command Code login file (no provider is asked).
    const loginsLines = (login) => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'credit-cli-'));
        try {
            fs.mkdirSync(path.join(home, '.commandcode'), { recursive: true });
            fs.writeFileSync(path.join(home, '.commandcode', 'auth.json'), JSON.stringify(login));
            const env = { PATH: '/usr/bin:/bin', HOME: home, OPENVIBE_CODES_USAGE: '0', NO_COLOR: '1' };
            const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'openvibe-codes.js'), 'logins'], { env, encoding: 'utf8', timeout: 30_000 });
            assert.equal(r.status, 0, r.stderr || r.stdout);
            return r.stdout.split('\n').find((l) => l.includes('command-code')) || '';
        } finally {
            fs.rmSync(home, { recursive: true, force: true });
        }
    };

    await check('credit-expiry::bad-date-keeps-siblings: a date past what Date holds is no reading, and the other credits stay', () => {
        for (const bad of [1e20, -1e20, '9999999999999999', '275760-09-14T00:00:00Z', Number.MAX_VALUE]) {
            assert.doesNotThrow(() => creditExpiryOf({ kind: 'credit', balance: 1, expires_at: bad }), `${bad} does not throw`);
            assert.equal(creditExpiryOf({ kind: 'credit', balance: 1, expires_at: bad }), null, `${bad} is no date`);
        }
        const login = { limits: [{ name: '5h', used: 20, limit: 100, resets_at: SOON }, { kind: 'credit', name: 'broken', expires_at: 1e20 }], credit_grants: [{ type: 'bonus', name: 'good', remaining: 2, expires_at: LATER }] };
        assert.deepEqual(creditsOf(login).map((c) => [c.name, c.expires_at]), [['good', new Date(LATER).toISOString()]]);
        assert.deepEqual(windowsOf(login).map((w) => w.name), ['5h'], 'the windows stay too');
        const line = loginsLines({ access_token: 'x', ...login });
        assert.match(line, /good 2 left, expires 2026-12-27T10:00:00\.000Z \(no reset\)/, 'the CLI still answers with the good credit');
        assert.doesNotMatch(line, /broken/);
    });

    await check('credit-expiry::expiry-type: a boolean, a list or an object is no date', () => {
        for (const bad of [true, false, [SOON], [1797976800], { at: SOON }, 0, -5, NaN]) {
            assert.equal(creditExpiryOf({ kind: 'credit', balance: 1, expires_at: bad }), null, `${JSON.stringify(bad)} is unknown`);
        }
        assert.equal(creditExpiryOf({ kind: 'credit', expires_at: 1797976800 }).expires_at, '2026-12-22T22:00:00.000Z', 'epoch seconds');
        assert.equal(creditExpiryOf({ kind: 'credit', expires_at: '1797976800000' }).expires_at, '2026-12-22T22:00:00.000Z', 'epoch milliseconds as text');
    });

    await check('credit-expiry::calendar-offset: an impossible day or a time with no zone is unknown; an offset is honoured', () => {
        for (const bad of ['2026-02-30', '2026-02-29T10:00:00Z', '2026-13-01', '2026-04-31T00:00:00Z', '2026-12-22T24:00:00Z', '2026-12-22T14:00:00', '2026-12-22 14:00', 'Dec 22 2026', '2026-12-22T14:00:00+25:00', '0050-01-01']) {
            assert.equal(creditExpiryOf({ kind: 'credit', expires_at: bad }), null, `${bad} is unknown`);
        }
        assert.equal(creditExpiryOf({ kind: 'credit', expires_at: '2026-12-22T15:00:00+01:00' }).expires_at, '2026-12-22T14:00:00.000Z');
        assert.equal(creditExpiryOf({ kind: 'credit', expires_at: '2026-12-22T09:30:00-0430' }).expires_at, '2026-12-22T14:00:00.000Z');
        assert.equal(creditExpiryOf({ kind: 'credit', expires_at: '2028-02-29T00:00:00Z' }).expires_at, '2028-02-29T00:00:00.000Z', 'a leap day');
        assert.equal(creditExpiryOf({ kind: 'credit', expires_at: '2026-12-22' }).expires_at, '2026-12-22T00:00:00.000Z', 'a date alone is that day in UTC');
    });

    await check('credit-expiry::expiry-alias: a blank preferred date never hides a valid alternate', () => {
        for (const blank of ['', '   ', null]) {
            const item = { kind: 'promo', name: 'promo', balance: 3, expires_at: blank, expiresAt: SOON };
            assert.equal(isCreditExpiry(item), true);
            assert.equal(creditExpiryOf(item).expires_at, new Date(SOON).toISOString(), `expires_at ${JSON.stringify(blank)}`);
        }
        assert.equal(isCreditExpiry({ name: 'trial', expires_at: '', expires: LATER }), true, 'an expiry in an alias and no reset');
        assert.equal(isCreditExpiry({ name: 'week', used: 1, limit: 100, expires_at: ' ', resets_at: LATER }), false, 'a blank expiry is no expiry');
        const line = loginsLines({ access_token: 'x', credit_grants: [{ type: 'bonus', name: 'bonus', balance: 3, expires_at: '', expiresAt: SOON }] });
        assert.match(line, /bonus 3 left, expires 2026-12-22T14:00:00\.000Z \(no reset\)/);
    });

    await check('credit-expiry::unknown-balance: false, blank or a list is unknown, never 0; a genuine 0 stays 0', () => {
        for (const bad of [false, true, '', '  ', [], [5], {}, 'n/a', '-1', -1, NaN, Infinity]) {
            assert.equal(creditExpiryOf({ kind: 'credit', balance: bad, expires_at: SOON }).balance, null, `${JSON.stringify(bad)} is unknown`);
        }
        assert.equal(creditExpiryOf({ kind: 'credit', balance: 0, expires_at: SOON }).balance, 0);
        assert.equal(creditExpiryOf({ kind: 'credit', balance: '0', expires_at: SOON }).balance, 0);
        assert.equal(creditExpiryOf({ kind: 'credit', balance: ' 4.567 ', expires_at: SOON }).balance, 4.57);
        assert.equal(creditExpiryOf({ kind: 'credit', balance: '', remaining: 2, expires_at: SOON }).balance, 2, 'a blank balance never hides its alias');
        for (const big of [1e308, Number.MAX_VALUE, '9'.repeat(308)]) {
            const b = creditExpiryOf({ kind: 'credit', balance: big, expires_at: SOON }).balance;
            assert.ok(Number.isFinite(b) && b === Number(big), `${String(big).slice(0, 12)} stays the number read, never Infinity (#824 review)`);
        }
        const line = loginsLines({ access_token: 'x', credit_grants: [{ type: 'bonus', name: 'bonus', balance: false, expires_at: SOON }] });
        assert.match(line, /bonus, expires 2026-12-22T14:00:00\.000Z \(no reset\)/, 'no "0 left"');
    });

    await check('credit-expiry::grant-aliases: a blank kind or a label that says window still leaves a credit as a credit', () => {
        const blankKind = { kind: '', type: 'promotional_credit', name: 'blank kind', balance: 1, expires_at: LATER, resets_at: SOON };
        const overlapping = { kind: 'window', type: 'rate_limit', category: 'trial_grant', name: 'overlap', balance: 1, expires_at: LATER, resets_at: SOON };
        const spaced = { kind: '  ', category: 'bonus', name: 'spaced', expires_at: LATER, resets_at: SOON };
        for (const item of [blankKind, overlapping, spaced]) {
            assert.equal(isCreditExpiry(item), true, item.name);
            assert.equal(creditExpiryOf(item).expires_at, new Date(LATER).toISOString(), `${item.name}: its expiry, never its reset`);
        }
        assert.equal(isCreditExpiry({ kind: 'window', type: '', name: 'week', resets_at: LATER }), false, 'a plain window stays one');
        const login = { limits: [{ name: '5h', used: 20, limit: 100, resets_at: SOON }, blankKind, overlapping, spaced] };
        assert.deepEqual(windowsOf(login).map((w) => w.name), ['5h']);
        assert.deepEqual(creditsOf(login).map((c) => c.name), ['blank kind', 'overlap', 'spaced']);
        const agents = [{ agent: 'command-code', signed_in: true, windows: [{ ...blankKind, pct: 0 }, { ...overlapping, pct: 0 }, { name: 'week', pct: 10, resets_at: LATER, read_at: READ }] }];
        const p = plan({ settings: SETTINGS, tasks: [TASK], agents, now: NOW });
        assert.equal(p.picks.length, 0, 'their reset fields are no plan reset coming up');
        assert.match(p.agents[0].why, /next reset is in 120 h/);
    });

    await check('credit-expiry::declared-grant-with-both-dates: a grant in credit_grants with no kind and an unrelated reset still shows its own expiry', () => {
        const grant = { name: 'declared', balance: 3, expires_at: LATER, resets_at: SOON };
        assert.deepEqual(creditExpiryOf(grant, { declared: true }), { kind: 'credit_expiry', name: 'declared', balance: 3, expires_at: new Date(LATER).toISOString() }, 'its expiry, never its reset');
        assert.equal(creditExpiryOf(grant), null, 'undeclared, the same shape among windows is still read as a window');
        assert.equal(creditExpiryOf({ name: 'no date', balance: 3, resets_at: SOON }, { declared: true }), null, 'a declared grant with no expiry is no reading');
        for (const bad of [null, 'x', [grant]]) assert.equal(creditExpiryOf(bad, { declared: true }), null, `${JSON.stringify(bad)} is no grant`);
        const login = { limits: [{ name: '5h', used: 20, limit: 100, resets_at: SOON }], credit_grants: [grant, { type: 'bonus', name: 'labelled', expires_at: LATER }] };
        assert.deepEqual(creditsOf(login).map((c) => [c.name, c.expires_at]), [['declared', new Date(LATER).toISOString()], ['labelled', new Date(LATER).toISOString()]]);
        assert.deepEqual(windowsOf(login).map((w) => w.name), ['5h'], 'the grant never becomes a window');
        const line = loginsLines({ access_token: 'x', ...login });
        assert.match(line, /declared 3 left, expires 2026-12-27T10:00:00\.000Z \(no reset\)/, 'the CLI shows it as an expiry');
        assert.doesNotMatch(line, /declared[^,]*2026-12-22T14/, 'its reset field is never shown as its date');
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
        const agents = [{ agent: 'command-code', signed_in: true, windows: [promo, { name: 'week', pct: 10, resets_at: LATER, read_at: READ }] }];
        const p = plan({ settings: SETTINGS, tasks: [TASK], agents, now: NOW });
        assert.equal(p.picks.length, 0, 'the expiry is no reset coming up');
        assert.match(p.agents[0].why, /next reset is in 120 h/, 'it names the plan\'s own reset');
        const fullCredit = [{ agent: 'command-code', signed_in: true, windows: [{ ...promo, pct: 100 }, { name: '5h', pct: 30, resets_at: SOON, read_at: READ }] }];
        assert.equal(plan({ settings: SETTINGS, tasks: [TASK], agents: fullCredit, now: NOW }).picks.length, 1, 'a spent credit does not block a plan window with room');
    });

    await check('credit-expiry::unreadable-expiry-stays-a-window: a full window is never dropped as a credit that gives no reading', () => {
        // What reaches Codes is what the machine's windowsOf keeps (the Link and Bot pass name, used, limit and reset
        // only), so the chain is followed from the login file to the router's and the planner's decision.
        const decide = (item) => {
            // The machine stamps each window with when it was read (engine/usage.js), so the planner decides on a fresh reading.
            const windows = windowsOf({ limits: [item, { name: '5h', used: 30, limit: 100, resets_at: SOON }] }).map((w) => windowOf({ ...w, read_at: READ })).filter(Boolean);
            const agents = [{ agent: 'command-code', signed_in: true, windows }];
            return { names: windows.map((w) => w.name), room: roomFor({ 'command-code': { signed_in: true, windows } }, 'command-code', NOW), picks: plan({ settings: SETTINGS, tasks: [TASK], agents, now: NOW }).picks.length };
        };
        const full = { name: 'month', used: 100, limit: 100 };
        const shapes = [
            ...[false, 0, 'never', '2026-13-45', '2026-12-22T10:00', 1e20].map((exp) => [`expires_at ${JSON.stringify(exp)}`, { ...full, expires_at: exp }]),
            ['a credits plan that resets', { ...full, name: 'monthly credits', type: 'credit', resets_at: LATER }],
            ['a trial plan that resets', { ...full, name: 'trial', kind: 'trial', resets_at: LATER }],
        ];
        for (const [what, item] of shapes) {
            assert.equal(isCreditExpiry(item), false, `${what}: no readable expiry, so no credit`);
            const d = decide(item);
            assert.deepEqual(d.names, [item.name, '5h'], `${what}: it stays a window`);
            assert.equal(d.room, false, `${what}: the full window still stops the router`);
            assert.equal(d.picks, 0, `${what}: the planner starts nothing on a full plan`);
        }
        // Whatever is taken out of the windows leaves as a credit reading: nothing is lost between the two.
        for (const item of [promo, { name: 'trial', amount: 5, expiresAt: SOON }, { kind: 'bonus', used: 5, limit: 5, expires_at: LATER }, ...shapes.map(([, i]) => i)]) {
            assert.equal(isCreditExpiry(item), creditExpiryOf(item) != null, JSON.stringify(item));
        }
        assert.deepEqual(decide({ kind: 'bonus', name: 'bonus', used: 5, limit: 5, expires_at: LATER }), { names: ['5h'], room: true, picks: 1 }, 'a spent credit with a real expiry still does not block the plan');
    });

    // The Link and Bot pass only name, used, limit and resets_at to Codes: credit_expiry never reaches the fleet's dot,
    // the router or the planner. So a credit an agent reports alone must still arrive as what it has used.
    const viaBot = (w) => {
        const o = { name: w.name };
        for (const k of ['used', 'limit']) if (typeof w[k] === 'number') o[k] = w[k];
        if (w.resets_at) o.resets_at = w.resets_at;
        return o;
    };
    const atCodes = (windows) => {
        const stored = windows.map(viaBot).map(windowOf).filter(Boolean);
        const row = { installed: true, signed_in: true, windows: stored };
        row.room = roomFor({ 'command-code': row }, 'command-code', NOW);
        return { names: stored.map((w) => [w.name, w.pct, w.resets_at]), room: row.room, dot: stateOf(row), picks: plan({ settings: SETTINGS, tasks: [TASK], agents: [{ agent: 'command-code', signed_in: true, windows: stored }], now: NOW }).picks.length };
    };

    await check('credit-expiry::credits-only-budget: a spent credit an agent reports alone still stops the router and the dot', () => {
        const spent = [
            ['a spent trial with a reset field', { limits: [{ kind: 'trial', name: 'trial', used: 100, limit: 100, expires_at: SOON, resets_at: SOON }] }, 'trial'],
            ['a spent credit with an expiry and no reset', { rate_limits: [{ name: 'monthly credit', used_percent: 100, total: 100, expires_at: LATER }] }, 'monthly credit'],
            ['a spent promo as the one window', { window: { kind: 'promo', name: 'promo', used: 5, limit: 5, expires_at: SOON } }, 'promo'],
        ];
        for (const [what, login, name] of spent) {
            const windows = windowsOf(login);
            assert.deepEqual(windows.map((w) => [w.name, w.resets_at]), [[name, null]], `${what}: kept as what it has used, never with a reset`);
            assert.deepEqual(atCodes(windows), { names: [[name, 100, null]], room: false, dot: 'limited', picks: 0 }, `${what}: no room, a red dot, nothing picked`);
            assert.deepEqual(creditsOf(login).map((c) => c.name), [name], `${what}: still reported as its own expiry`);
        }
        const room = windowsOf({ limits: [{ kind: 'bonus', name: 'bonus', used: 2, limit: 10, expires_at: SOON }] });
        assert.deepEqual(atCodes(room), { names: [['bonus', 20, null]], room: true, dot: 'ok', picks: 0 }, 'a credit with room leaves room, and its expiry is no reset to use up');
        const withPlan = windowsOf({ limits: [{ kind: 'trial', name: 'trial', used: 100, limit: 100, expires_at: SOON }, { name: '5h', used: 30, limit: 100, resets_at: SOON }] });
        assert.deepEqual(atCodes(withPlan).names.map(([n]) => n), ['5h'], 'beside a plan window a credit is never a window');
        assert.equal(atCodes(withPlan).room, true, 'a spent credit does not block a plan window with room');
        assert.deepEqual(windowsOf({ limits: [{ kind: 'credit', name: 'balance only', balance: 0, expires_at: SOON }] }), [], 'a credit that reports nothing used is no window, as before');
    });

    await check('credit-expiry::credits-only-upstream: the provider\'s plan windows replace a credit-only reading; an upstream that fails keeps it', async () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'credit-usage-'));
        try {
            fs.mkdirSync(path.join(home, '.commandcode'), { recursive: true });
            fs.writeFileSync(path.join(home, '.commandcode', 'auth.json'), JSON.stringify({ apiKey: 'SECRET-key', limits: [{ kind: 'trial', name: 'trial', used: 100, limit: 100, expires_at: SOON }] }));
            const read = (fetchImpl, n) => probeWithUsage({ home, env: { PATH: '' }, fetchImpl, now: () => NOW, cacheFile: path.join(home, `usage-${n}.json`) }).then((rows) => rows.find((r) => r.id === 'command-code'));
            const ok = async (url) => ({ ok: true, status: 200, json: async () => (String(url).includes('/whoami') ? {} : { windowLimits: { fiveHour: { used: 30, cap: 100, resetAt: Date.parse(SOON) } } }) });
            const fine = await read(ok, 1);
            assert.deepEqual(fine.windows.map((w) => w.name), ['5h'], 'with a plan window from the provider the credit gives way');
            assert.equal(atCodes(fine.windows).room, true);
            for (const [n, bad] of [[2, async () => ({ ok: false, status: 503, json: async () => ({}) })], [3, async () => { throw Object.assign(new Error('slow'), { name: 'TimeoutError' }); }], [4, async () => ({ ok: true, status: 200, json: async () => 'not json' })]]) {
                const row = await read(bad, n);
                assert.deepEqual(row.windows.map((w) => w.name), ['trial'], `upstream ${n}: the spent credit stays`);
                assert.deepEqual(atCodes(row.windows), { names: [['trial', 100, null]], room: false, dot: 'limited', picks: 0 }, `upstream ${n}: an upstream that failed is no room`);
                assert.ok(!JSON.stringify(row).includes('SECRET') && !JSON.stringify(row).includes('credits_only'), 'never the key, nor the marker');
            }
        } finally {
            fs.rmSync(home, { recursive: true, force: true });
        }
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

        await check('credit-expiry::credits-only-fleet: Codes stores a spent credit an agent reports alone as full, and the view shows it', async () => {
            const OTHER = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2CF';
            const trial = { kind: 'trial', name: 'trial', used: 100, limit: 100, expires_at: SOON, resets_at: SOON, read_at: READ };
            const own = createFleet({ config: { bot: { internalUrl: 'http://bot.test' } }, store, log: { warn() {} }, now: () => NOW, fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ machines: [
                { id: 'dev_bo_laptop', node_id: 'lnk_bo', name: 'bo-laptop', online: true, fleet_at: new Date(NOW).toISOString(), fleet: [
                    { agent: 'command-code', installed: true, signed_in: true, windows: [trial] },
                    { agent: 'codex', installed: true, signed_in: true, windows: [trial, { name: '5h', used: 30, limit: 100, resets_at: SOON }] },
                ] },
            ] }) }) });
            await own.refresh(OTHER, 'tok');
            const rows = await own.agents(OTHER, null);
            const cc = rows.find((r) => r.agent === 'command-code');
            assert.deepEqual(cc.windows.map((w) => [w.name, w.pct, w.resets_at]), [['trial', 100, null]], 'what it has used, never its expiry or reset as a reset');
            assert.equal(cc.windows[0].read_at, READ, 'it keeps when it was read, as every stored window does');
            assert.equal(cc.state, 'limited', 'the dot is red, not "ok"');
            const router = await own.forRouter(OTHER);
            assert.equal(router['command-code'].room, false, 'the router gives it no job');
            assert.equal(router.codex.room, true, 'beside a plan window with room the credit blocks nothing');
            assert.deepEqual(rows.find((r) => r.agent === 'codex').windows.map((w) => w.name), ['5h']);
            const raw = { agents: async () => [{ agent: 'command-code', name: 'Command Code', state: 'ok', signed_in: true, windows: [trial] }] };
            const spare = createSpare({ store, fleet: raw, log: { warn() {}, info() {} }, now: () => NOW });
            await spare.saveSettings(OTHER, { enabled: true });
            await spare.add(OTHER, { prompt: 'Tidy the README', repo: 'OpenVibers/OpenVibe.Codes' });
            const meter = (await spare.view(OTHER)).agents.find((a) => a.agent === 'command-code');
            assert.deepEqual(meter.windows, [{ name: 'trial', used_pct: 100, resets_at: null, read_at: READ }], 'the spare view shows it full, with no reset');
            assert.equal(meter.take, false);
        });
    } finally {
        await testdb.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
