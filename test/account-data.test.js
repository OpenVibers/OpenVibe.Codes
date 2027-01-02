'use strict';
/**
 * ADR-033: Codes' part of an account export and of an account deletion, through the signed loopback route
 * POST /internal/events with a stand-in Network. Ada and Bo each started a coding task on their own machine
 * (run_tasks, plan T16). Ada's export carries her task whole; her deletion erases it, leaves Bo's, and confirms once;
 * an unsigned delivery is refused.
 */
const assert = require('assert');
const http = require('http');
const { createNetworkSender, uncovered } = require('openvibe-sdk/account-data');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { ids } = require('openvibe-contracts');
const { create, TABLES, TASK_KEYED, COVERAGE, EXEMPT } = require('../server/account-data');
const { boot, check, done } = require('./helpers/boot');

const SECRET = `whsec_${'fixture'.repeat(6)}`;

// The single-column foreign keys of the current schema declared ON DELETE CASCADE, as 'table.column>parent': the
// relationship a task child must have before it may say so (the same proof openvibe-sdk's uncovered() asks for).
async function cascadingKeys(db) {
    const rows = await db.many(`SELECT cl.relname AS table, a.attname AS column, p.relname AS parent
        FROM pg_constraint con
        JOIN pg_class cl ON cl.oid = con.conrelid
        JOIN pg_class p ON p.oid = con.confrelid
        JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
        WHERE con.contype = 'f' AND con.confdeltype = 'c' AND array_length(con.conkey, 1) = 1
          AND cl.relnamespace = current_schema()::regnamespace AND p.relnamespace = cl.relnamespace`);
    return new Set(rows.map((r) => `${r.table}.${r.column}>${r.parent}`));
}

async function startNetworkStub() {
    const calls = [];
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
            if (req.url === '/oauth/token') return json(200, { access_token: 'tok_codes', token_type: 'Bearer', expires_in: 300 });
            calls.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString() || 'null') });
            return json(201, {});
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { url: `http://127.0.0.1:${server.address().port}`, calls, close: () => new Promise((r) => server.close(r)) };
}

(async () => {
    const stub = await startNetworkStub();
    const t = await boot({ env: { CODES_EVENTS_SECRET: SECRET }, accountSend: createNetworkSender({ networkInternalUrl: stub.url, clientId: 'codes', clientSecret: 'shh' }) });
    const db = t.ctx.store.db;
    const ada = ids.newId('user');
    const bo = ids.newId('user');
    const task = async (subject, prompt) => {
        const id = ids.newId('task').replace(/^[a-z]+_/, 'tsk_');
        await db.exec(`INSERT INTO run_tasks (id, subject, project_id, job_id, repo, prompt, state, result, created_at, updated_at)
            VALUES ($1, $2, $3, $4, 'https://github.com/a/b', $5, 'succeeded', '{"ok":true}'::jsonb, 1, 2)`, [id, subject, ids.newId('project'), `job_${ids.ulid()}`, prompt]);
        return id;
    };
    const adaTask = await task(ada, 'Ada’s task');
    const boTask = await task(bo, 'Bo’s task');
    // Everything later stages keep about a person or their tasks (C2 attempts, C3 run tokens, C8 proof, C4b settings,
    // the outbox, telemetry): each must leave with the person, and only theirs.
    for (const [subject, taskId] of [[ada, adaTask], [bo, boTask]]) {
        const binding = 'prb_' + ids.ulid();
        const wake = 'tsk_' + ids.ulid();
        await db.exec(`INSERT INTO pr_bindings
            (id, task_id, repo, pr_number, role, how_found, branch, wake_claim, created_at, updated_at)
            VALUES ($1, $2, 'a/b', 8, 'fix', 'created', 'test-branch', $3::jsonb, 1, 2)`,
        [binding, taskId, JSON.stringify({ id: wake, args: { prompt: `${subject} pending brief` } })]);
        await db.exec('INSERT INTO pr_wake_deliveries (binding_id, event_id, wake_id) VALUES ($1, $2, $3)', [binding, 'evt_' + ids.ulid(), wake]);
        await db.exec("INSERT INTO codes_attempts (id, task_id, n, state, agent) VALUES ($1, $2, 1, 'done', 'codex')", [`att_${ids.ulid()}`, taskId]);
        await db.exec("INSERT INTO codes_task_proof (id, task_id, attempt_n, n, kind, label, ok) VALUES ($1, $2, 1, 1, 'tests', 'tests', true)", [`prf_${ids.ulid()}`, taskId]);
        await db.exec("INSERT INTO codes_run_tokens (id, task_id, subject, provider, jti, expires_at) VALUES ($1, $2, $3, 'openai', $4, now())", [`rtk_${ids.ulid()}`, taskId, subject, `jti_${ids.ulid()}`]);
        // A race and its check row name the person too: the race is exported and erased, the check cascades with it.
        const raceId = `rce_${ids.ulid()}`;
        await db.exec("INSERT INTO codes_races (id, subject, project_id, repo, prompt, sides, shown, state, match_id, created_at, updated_at) VALUES ($1, $2, $3, 'https://github.com/a/b', $4, '[]'::jsonb, '[]'::jsonb, 'running', $5, 1, 2)",
            [raceId, subject, ids.newId('project'), `${subject} race`, `mat_${ids.ulid()}`]);
        await db.exec("INSERT INTO codes_race_checks (id, race_id, slot, subject, project_id, repo, ref, state, created_at, updated_at) VALUES ($1, $2, 'a', $3, $4, 'https://github.com/a/b', 'race/a', 'queued', 1, 2)",
            [`rch_${ids.ulid()}`, raceId, subject, ids.newId('project')]);
        await db.exec("INSERT INTO codes_user_settings (subject, default_agent) VALUES ($1, 'codex')", [subject]);
        await db.exec("INSERT INTO codes_model_plans (subject, scope, plan) VALUES ($1, 'account', '{\"mode\":\"single\"}'::jsonb)", [subject]);
        await db.exec("INSERT INTO codes_outbox (event_id, topic, subject, payload) VALUES ($1, 'codes.task.updated', $2, '{}'::jsonb)", [`evt_${ids.ulid()}`, subject]);
        await db.exec("INSERT INTO telemetry_samples (at, service, operation, subject) VALUES (now(), 'codes', 'task.start', $1)", [subject]);
        await db.exec("INSERT INTO codes_events_inbox (event_id, event_type, task_id) VALUES ($1, 'run.job.finished', $2)", [`evt_${ids.ulid()}`, taskId]);
        await db.exec("INSERT INTO codes_notices (task_id, kind) VALUES ($1, 'done')", [taskId]);
        await db.exec("INSERT INTO codes_task_messages (id, task_id, n, text, state) VALUES ($1, $2, 1, $3, 'queued')", [`msg_${ids.ulid()}`, taskId, `${subject} said`]);
        await db.exec(`INSERT INTO codes_machine_fleet (subject, machine, name, agent, installed, signed_in, windows, online, reported_at)
            VALUES ($1, 'dev_laptop', 'laptop', 'codex', true, true, '[]'::jsonb, true, now())`, [subject]);
        await db.exec(`INSERT INTO codes_machine_last_jobs (subject, machine, agent, task_id, job_id, state, finished_at)
            VALUES ($1, 'dev_laptop', 'codex', $2, $3, 'done', now())`, [subject, taskId, `job_${ids.ulid()}`]);
        await db.exec(`INSERT INTO codes_knowledge (id, subject, kind, text, repo, dedupe_key, created_at, updated_at, last_seen_at)
            VALUES ($1, $2, 'lesson', $3, 'github.com/a/b', $4, 1, 1, 1)`, [`kn_${ids.ulid()}`, subject, `${subject} learned this (README.md)`, ids.ulid()]);
        // Free minutes on shared nodes (plan new 269): the person's lock row and one settled hold.
        await db.exec('INSERT INTO codes_free_minute_people (subject) VALUES ($1)', [subject]);
        await db.exec(`INSERT INTO codes_free_minute_holds (id, subject, day, task_id, job_key, job_id, node, held_ms, used_ms, state, created_at, started_at, settled_at)
            VALUES ($1, $2, '2026-12-22', $3, $4, $5, 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2SH', 300000, 40000, 'settled', now(), now(), now())`,
        [`fmh_${ids.ulid()}`, subject, taskId, taskId, `job_${ids.ulid()}`]);
        // The task bridge (plan new 268): a task queued for the person's own worker, and a kept answer for its retry.
        await db.exec(`INSERT INTO codes_bridge_tasks (id, subject, kind, role, instruction, state, revision, claim_hash, created_at, updated_at)
            VALUES ($1, $2, 'build', 'builder', $3, 'claimed', 1, $4, 1, 1)`, [`brt_${ids.ulid()}`, subject, `${subject} bridge task`, 'f'.repeat(64)]);
        await db.exec(`INSERT INTO codes_bridge_requests (subject, request_id, op, response, created_at)
            VALUES ($1, 'claim-1', 'claim', '{"leases":[]}'::jsonb, 1)`, [subject]);
        await db.exec(`INSERT INTO codes_bridge_harnesses (subject, instance, kind, transport, protocol_version, resume, cancel, subagents, scheduler, owns_schedule, first_seen_at, last_seen_at)
            VALUES ($1, 'laptop-hermes', 'hermes', 'streamable-http', '2025-06-18', 'unsupported', true, false, 'self', true, 1, 1)`, [subject]);
    }
    const deliver = async (event, { secret = SECRET } = {}) => {
        const body = JSON.stringify({ event, seq: 1 });
        const res = await fetch(`${t.base}/internal/events`, { method: 'POST', body, headers: { 'Content-Type': 'application/json', ...(secret ? signDeliveryHeaders(body, secret) : {}) } });
        return { status: res.status };
    };
    const ev = (id, type, payload) => ({ event_id: id, event_type: type, source: 'network', version: 1, timestamp: new Date().toISOString(), payload });

    try {
        await check('every table that names a person is covered, task-keyed or exempted with a reason', async () => {
            const missing = await uncovered(db, {
                // The task-keyed rows are exported and erased by Codes' own extraExport/extraErase (by task_id, before
                // the task), and most have no foreign key to run_tasks: they are { table, handles: ['task_id'] } in
                // `tables` (openvibe-sdk 0.256), keeping `taskKeyed` for children whose ON DELETE CASCADE link the schema proves
                // (COVERAGE in server/account-data.js splits TASK_KEYED that way).
                tables: COVERAGE.tables,
                taskKeyed: COVERAGE.taskKeyed,
                exempt: {
                    account_data_events: 'the ledger of requests itself: which export and deletion Codes applied',
                    event_outbox: 'no person column (the SDK outbox keeps envelopes); dropped with the console in 0002 anyway',
                    config_snapshots: 'D11 configuration revisions: created_by names the owner who changed a setting, not a person\'s account data',
                    ...EXEMPT,
                },
            });
            assert.deepStrictEqual(missing, [], `a table with a person column is neither covered nor exempted: ${missing.join(', ')}`);
        });

        await check('a task child is declared only where the schema proves it, never by name alone', async () => {
            // A cascade proves a child only under a parent the erase deletes (openvibe-sdk 0.269): run_tasks is kept for
            // extraErase, so codes_task_messages, though its key cascades, is handled by the service, and declaring it a
            // child of run_tasks is reported.
            assert.ok((await cascadingKeys(db)).has('codes_task_messages.task_id>run_tasks'), 'codes_task_messages.task_id cascades from run_tasks');
            assert.ok(TABLES.find((t) => t.table === 'run_tasks').erase.keep, 'run_tasks rows are kept for extraErase');
            assert.ok(COVERAGE.tables.some((t) => t.table === 'codes_task_messages' && !t.subject && t.handles.includes('task_id')), 'codes_task_messages is handled by task_id');
            assert.ok(!COVERAGE.taskKeyed.some((l) => l.table === 'codes_task_messages'), 'and not declared a task child');
            const asChild = await uncovered(db, {
                tables: COVERAGE.tables.filter((t) => t.table !== 'codes_task_messages'),
                taskKeyed: [...COVERAGE.taskKeyed, { table: 'codes_task_messages', key: 'task_id', parent: 'run_tasks' }],
                exempt: { account_data_events: 'ledger', event_outbox: 'no person', config_snapshots: 'owner', ...EXEMPT },
            });
            assert.deepStrictEqual(asChild, ['codes_task_messages'], 'a child of the kept run_tasks does not hold');
            for (const link of COVERAGE.taskKeyed) {
                const parents = TABLES.filter((t) => t.table === link.parent);
                assert.ok(parents.every((t) => !t.erase || t.erase === 'delete'), `${link.table}: its parent ${link.parent} is deleted by the erase`);
                assert.deepStrictEqual(Object.keys(link).sort(), ['key', 'parent', 'table'], `${link.table}: { table, key, parent }`);
            }
            const keys = await cascadingKeys(db);
            const owner = (table) => TABLES.find((t) => t.table === table && t.subject);
            for (const link of COVERAGE.taskKeyed) {
                assert.ok(keys.has(`${link.table}.${link.key}>${link.parent}`), `${link.table}.${link.key} is a foreign key to ${link.parent} ON DELETE CASCADE`);
                const parent = owner(link.parent);
                assert.ok(parent, `${link.parent} is owned by a table map entry`);
                assert.ok(await db.maybe('SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2',
                    [parent.table, parent.subject]), `${parent.table} has its owner column ${parent.subject}`);
            }
            // Every task-keyed table is either a proven child or named as rows this service's own export and erase
            // handle, by the task_id column its erase goes by; none is left as a bare name, and none is both.
            assert.ok(COVERAGE.tables.every((t) => t && typeof t === 'object'), 'no bare name in COVERAGE.tables');
            const linked = new Set(COVERAGE.taskKeyed.map((l) => l.table));
            const handled = new Set(COVERAGE.tables.filter((t) => !t.subject && Array.isArray(t.handles) && t.handles.includes('task_id')).map((t) => t.table));
            for (const k of TASK_KEYED) {
                assert.ok(linked.has(k.table) !== handled.has(k.table), `${k.table}: a proven child or service-handled, exactly one`);
                assert.strictEqual(linked.has(k.table), Boolean(k.key && k.parent), `${k.table}: declared a child only with key and parent`);
            }
            // The control: a task-keyed table with a plain task_id column (no foreign key) cannot pass as a child.
            assert.ok(!keys.has('codes_attempts.task_id>run_tasks'), 'codes_attempts has no cascading key to run_tasks');
            assert.ok(handled.has('codes_attempts'), 'so it is covered by the service, not as a task child');
        });

        await check('an unsigned delivery is refused', async () => {
            const r = await deliver(ev(`evt_${ids.ulid()}`, 'network.account.deleted', { deletion_id: `del_${ids.ulid()}`, subject: ada, aliases: [] }), { secret: null });
            assert.strictEqual(r.status, 401);
            assert.strictEqual(Number(await db.value('SELECT count(*) FROM run_tasks')), 2);
        });

        await check('the export carries the person’s tasks whole', async () => {
            const exportId = `exp_${ids.ulid()}`;
            const r = await deliver(ev(`evt_${ids.ulid()}`, 'network.account.export_requested', { export_id: exportId, subject: ada }));
            assert.ok(r.status < 300, String(r.status));
            const part = stub.calls.find((c) => c.url === `/internal/account-exports/${exportId}/parts`);
            assert.ok(part, JSON.stringify(stub.calls));
            const file = part.body.files.find((f) => f.name === 'run-tasks.json');
            assert.strictEqual(file.content.length, 1);
            assert.strictEqual(file.content[0].prompt, 'Ada’s task');
            assert.deepStrictEqual(file.content[0].result, { ok: true });
            for (const name of ['attempts.json', 'proof.json', 'settings.json', 'model-plans.json', 'run-tokens.json', 'task-messages.json']) {
                const f = part.body.files.find((x) => x.name === name);
                assert.ok(f, `${name} is in the export`);
                assert.strictEqual(f.content.length, 1, `${name} holds Ada’s row only`);
            }
            assert.strictEqual(part.body.files.find((x) => x.name === 'task-messages.json').content[0].text, `${ada} said`);
            const tok = part.body.files.find((x) => x.name === 'run-tokens.json').content[0];
            assert.ok(!('jti' in tok), 'a run token’s jti stays out of the export');
            const telemetry = part.body.files.find((x) => x.name === 'telemetry.json');
            assert.ok(telemetry, 'telemetry.json is in the export (the SDK covers the table)');
            assert.strictEqual(telemetry.content.length, 1, 'Ada’s sample only');
            assert.deepStrictEqual(Object.keys(telemetry.content[0]).sort(), ['at', 'latency_ms', 'operation', 'resource', 'service', 'status']);
            const fleet = part.body.files.find((x) => x.name === 'fleet.json');
            assert.ok(fleet, 'fleet.json is in the export');
            assert.strictEqual(fleet.content.length, 1, 'Ada’s fleet only');
            assert.strictEqual(fleet.content[0].agent, 'codex');
            const lastJobs = part.body.files.find((x) => x.name === 'machine-last-jobs.json');
            assert.ok(lastJobs, 'machine-last-jobs.json is in the export');
            assert.strictEqual(lastJobs.content.length, 1, 'Ada’s last job only');
            assert.strictEqual(lastJobs.content[0].task_id, adaTask);
            assert.ok(!('subject' in lastJobs.content[0]), 'the export lists the job, not the account id again');
            const kn = part.body.files.find((x) => x.name === 'knowledge.json');
            assert.ok(kn, 'knowledge.json is in the export');
            assert.strictEqual(kn.content.length, 1, 'Ada’s knowledge only');
            assert.match(kn.content[0].text, /learned this \(README\.md\)/);
            const races = part.body.files.find((x) => x.name === 'races.json');
            assert.ok(races, 'races.json is in the export');
            assert.strictEqual(races.content.length, 1, 'Ada’s race only');
            assert.strictEqual(races.content[0].prompt, `${ada} race`);
            const free = part.body.files.find((x) => x.name === 'free-minutes.json');
            assert.ok(free, 'free-minutes.json is in the export');
            assert.strictEqual(free.content.length, 1, 'Ada’s hold only');
            assert.deepStrictEqual([free.content[0].task_id, Number(free.content[0].held_ms), Number(free.content[0].used_ms), free.content[0].state], [adaTask, 300000, 40000, 'settled']);
            for (const k of ['subject', 'job_key', 'job_id', 'node']) assert.ok(!(k in free.content[0]), `a hold’s ${k} stays out of the export`);
            const bridge = part.body.files.find((x) => x.name === 'bridge-tasks.json');
            assert.ok(bridge, 'bridge-tasks.json is in the export');
            assert.deepStrictEqual(bridge.content.map((r) => r.instruction), [`${ada} bridge task`], 'Ada’s bridge task only');
            assert.ok(!('claim_hash' in bridge.content[0]), 'a claim’s hash stays out of the export');
            const kept = part.body.files.find((x) => x.name === 'bridge-requests.json');
            assert.ok(kept, 'bridge-requests.json is in the export');
            assert.deepStrictEqual(kept.content.map((r) => r.request_id), ['claim-1'], 'Ada’s kept answer only');
            const harnesses = part.body.files.find((x) => x.name === 'bridge-harnesses.json');
            assert.ok(harnesses, 'bridge-harnesses.json is in the export');
            assert.deepStrictEqual(harnesses.content.map((r) => [r.instance, r.resume, r.owns_schedule]), [['laptop-hermes', 'unsupported', true]], 'Ada’s harness only');
        });

        await check('a task-keyed file cut at its cap is named truncated; one at exactly the cap is whole', async () => {
            // The same reader the app runs, with the 20,000-row cap lowered to 1 so the cut is cheap to reach.
            const small = create({ db, rowsMax: 1, log: { warn() {}, info() {}, error() {} } });
            const whole = (await small.exportReport(ada)).part;
            assert.strictEqual(whole.files.find((f) => f.name === 'attempts.json').content.length, 1);
            assert.ok(!whole.truncated.includes('attempts.json'), 'exactly the cap is complete and marks nothing');
            await db.exec("INSERT INTO codes_attempts (id, task_id, n, state, agent) VALUES ($1, $2, 2, 'done', 'claude')", [`att_${ids.ulid()}`, adaTask]);
            const { part } = await small.exportReport(ada);
            const attempts = part.files.find((f) => f.name === 'attempts.json');
            assert.deepStrictEqual(attempts.content.map((r) => Number(r.n)), [1], 'the cap still holds: the first attempt only');
            assert.ok(part.truncated.includes('attempts.json'), `a cut attempts.json is named truncated: ${JSON.stringify(part.truncated)}`);
            assert.ok(!part.truncated.includes('proof.json'), 'a file under its cap is not');
            assert.throws(() => create({ db, rowsMax: '1; DROP TABLE run_tasks' }), TypeError);
        });

        await check('a deletion erases them, keeps everyone else’s, and confirms once', async () => {
            const deletionId = `del_${ids.ulid()}`;
            const event = ev(`evt_${ids.ulid()}`, 'network.account.deleted', { deletion_id: deletionId, subject: ada, aliases: [] });
            assert.ok((await deliver(event)).status < 300);
            assert.ok((await deliver(event)).status < 300, 'a redelivery changes nothing');
            const rows = await db.many('SELECT subject FROM run_tasks');
            assert.deepStrictEqual(rows.map((r) => r.subject), [bo]);
            const confirmations = stub.calls.filter((c) => c.url === `/internal/account-deletions/${deletionId}/confirmations`);
            assert.strictEqual(confirmations.length, 1);
            assert.strictEqual(confirmations[0].body.erased.run_tasks, 1);
            assert.strictEqual(confirmations[0].body.erased.pr_wake_claims, 1);
            assert.strictEqual(confirmations[0].body.erased.pr_wake_deliveries, 1);
            assert.strictEqual(confirmations[0].body.erased.codes_machine_last_jobs, 1, 'the last job is counted as erased');
            assert.ok(!('codes_machine_last_jobs' in (confirmations[0].body.retained || {})), 'and not as retained');
            const receipts = await db.many('SELECT b.task_id FROM pr_wake_deliveries d JOIN pr_bindings b ON b.id = d.binding_id');
            assert.deepStrictEqual(receipts.map(r => r.task_id), [boTask]);
            const claims = await db.many('SELECT task_id, wake_claim FROM pr_bindings WHERE wake_claim IS NOT NULL');
            assert.deepStrictEqual(claims.map((r) => r.task_id), [boTask]);
            for (const [table, key, who] of [
                ['codes_attempts', 'task_id', [boTask]], ['codes_task_proof', 'task_id', [boTask]], ['codes_events_inbox', 'task_id', [boTask]],
                ['codes_notices', 'task_id', [boTask]], ['codes_task_messages', 'task_id', [boTask]], ['codes_machine_fleet', 'subject', [bo]], ['codes_machine_last_jobs', 'subject', [bo]],
                ['codes_run_tokens', 'subject', [bo]], ['codes_user_settings', 'subject', [bo]], ['codes_model_plans', 'subject', [bo]], ['codes_outbox', 'subject', [bo]],
                ['codes_knowledge', 'subject', [bo]], ['codes_free_minute_holds', 'subject', [bo]], ['codes_free_minute_people', 'subject', [bo]],
                ['codes_bridge_tasks', 'subject', [bo]], ['codes_bridge_requests', 'subject', [bo]],
                ['codes_bridge_harnesses', 'subject', [bo]],
            ]) {
                const left = (await db.many(`SELECT ${key} FROM ${table}`)).map((r) => r[key]);
                assert.deepStrictEqual(left, who, `${table}: only Bo’s row is left`);
            }
            assert.deepStrictEqual((await db.many('SELECT subject FROM codes_races')).map((r) => r.subject), [bo], 'codes_races: only Bo’s race is left');
            assert.deepStrictEqual((await db.many('SELECT subject FROM codes_race_checks')).map((r) => r.subject), [bo], 'codes_race_checks: Ada’s check cascaded with her race');
            const samples = await db.many('SELECT subject FROM telemetry_samples ORDER BY subject NULLS FIRST');
            assert.deepStrictEqual(samples.map((r) => r.subject), [null, bo], 'Ada’s telemetry sample stays, without her');
        });
    } finally {
        await t.close();
        await stub.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
