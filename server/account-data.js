'use strict';
/**
 * Account export and deletion → Codes (ADR-033; openvibe-sdk/account-data).
 *
 * What Codes holds about a person:
 * - the coding tasks they started (run_tasks, plan T16), with their session lines (codes_session_lines);
 * - each task's attempts (codes_attempts, C2), the task's proof (codes_task_proof, C8) and the events Codes took in
 *   about it (codes_events_inbox);
 * - the run tokens minted for their attempts (codes_run_tokens, C3: ids and expiry, never the token);
 * - their workspace choices (codes_user_settings, C4b) and their placement rules;
 * - the files they attached to a message (codes_attachments, owner 2026-11-07): names, types and sizes, never bytes;
 * - the coding-agent sessions they imported (codes_session_imports, plan §AD.22): what each is, not its conversation;
 * - their agent home (codes_homes, plan §AD.22): the tools, agents, repositories and git identity their machines get;
 * - the placement counts learned about their tasks (placement_outcomes, A1): option keys and weights, never text;
 * - their conductor's turns (codes_conductor_messages, C9b) and the approvals it asked them (codes_approvals);
 * - the events Codes sent about them (codes_outbox);
 * - the last job their tasks finished on each of their machines, per agent (codes_machine_last_jobs): ids and times;
 * - the benchmark tasks still waiting for a slot (codes_bench_waiting, plan 276);
 * - the free minutes they used on OpenVibe's shared nodes (codes_free_minute_holds, plan new 269): per UTC day, what
 *   each job held and used, and the one lock row per person that keeps two starts from taking the last minute;
 * - the tasks they queued for their own worker and what it reported (codes_bridge_tasks, plan new 268), with the
 *   answers kept for the worker's retries (codes_bridge_requests): never a claim; and the harnesses that connected to it,
 *   with what each said it supports (codes_bridge_harnesses);
 * - telemetry samples that name them: the SDK covers telemetry_samples itself (telemetry.json, then subject NULL).
 *
 * Export carries the tasks whole, and the task-keyed rows as session-lines.json, attempts.json and proof.json.
 * Deletion erases everything task-keyed and then the tasks, in one transaction. Telemetry samples stay as numbers with
 * the person's id removed. The Run jobs themselves are OpenVibe.Run's records (usage billed to the project) and are
 * Run's to answer for.
 *
 * test/account-data.test.js asserts uncovered() is empty, so a new table with a person column fails CI until it is
 * added to TABLES or TASK_KEYED, or exempted there with a reason. A TASK_KEYED entry with key and parent must be a
 * real cascading foreign key (the same test checks the schema); one without them is covered by extraExport/extraErase.
 */
const { createAccountData, TOPICS } = require('openvibe-sdk/account-data');

const SESSION_LINES_MAX = 20000;
const TASK_ROWS_MAX = 20000;

const TABLES = [
    // The Workbench's notes (staff only): what the person wrote and marked, said about others' notes, and their pictures (the
    // bytes are the person's objects in OpenVibe.Media, which answers for them itself). What they did to a note stays in its
    // history without their name.
    { table: 'workbench_pictures', subject: 'owner', file: 'workbench-pictures.json', order: 'created_at', columns: ['id', 'note_id', 'name', 'mime', 'bytes', 'created_at'] },
    { table: 'workbench_comments', subject: 'author', file: 'workbench-comments.json', order: 'created_at', columns: ['id', 'note_id', 'text', 'created_at'] },
    { table: 'workbench_notes', subject: 'author', file: 'workbench-notes.json', order: 'created_at', columns: ['id', 'site', 'url', 'title', 'note', 'status', 'created_at', 'updated_at', 'done_at'] },
    { table: 'workbench_direct', subject: 'subject', file: 'workbench-direct.json', order: 'set_at', columns: ['set_at', 'role_since'] },
    { table: 'workbench_log', subject: 'actor', file: 'workbench-log.json', order: 'at', columns: ['at', 'note_id', 'what'], erase: { anonymize: { actor_name: 'a deleted account', detail: null } } },
    {
        table: 'run_tasks', subject: 'subject', file: 'run-tasks.json', order: 'created_at',
        columns: ['id', 'project_id', 'job_id', 'repo', 'ref', 'prompt', 'agent', 'push', 'pull_request', 'state', 'result', 'error', 'started_at', 'finished_at', 'created_at', 'updated_at', 'machine', 'pin', 'model_plan', 'plan_source', 'preset', 'role_runs', 'pinned_at', 'archived_at'],
        // Erased by extraErase below, after the rows that point at these task ids (the SDK deletes the table's rows
        // before calling it, so a default delete here would lose the ids first).
        erase: { keep: 'erased with its task-keyed rows by the service extraErase' },
    },
    // Race mode (compare-arena-ecosystem.md §5): the person's races, their two sides and the match body they
    // recorded. The check rows hang under a race (codes_race_checks.race_id, ON DELETE CASCADE) and leave with it.
    {
        table: 'codes_races', subject: 'subject', file: 'races.json', order: 'created_at',
        columns: ['id', 'project_id', 'source_task_id', 'repo', 'ref', 'prompt', 'permission', 'budget', 'sides', 'shown', 'state', 'match_id', 'match_body', 'match_recorded', 'merged_slot', 'merged_judged', 'error', 'created_at', 'updated_at'],
    },
    { table: 'codes_user_settings', subject: 'subject', file: 'settings.json', order: 'updated_at' },
    // Replays the person shared (plan §AD.6 (6)): which task, when, and when they stopped it. The links leave with
    // them and are erased with them, so a deleted account's replays stop answering.
    { table: 'codes_task_shares', subject: 'subject', file: 'replays.json', order: 'created_at', columns: ['token', 'task_id', 'created_at', 'revoked_at'] },
    { table: 'codes_model_plans', subject: 'subject', file: 'model-plans.json', order: 'updated_at' },
    // Spare usage (plan §AD.37): the person's list and when it may run; they leave with them and are erased with them.
    { table: 'codes_spare_settings', subject: 'subject', file: 'spare-settings.json', order: 'updated_at', columns: ['enabled', 'reset_within_hours', 'min_left_pct', 'keep_pct', 'max_running', 'agents', 'updated_at'] },
    { table: 'codes_spare_tasks', subject: 'subject', file: 'spare-tasks.json', order: 'created_at', columns: ['id', 'title', 'prompt', 'repo', 'agent', 'priority', 'repeat', 'state', 'task_id', 'last_agent', 'last_window', 'note', 'runs', 'created_at', 'updated_at', 'started_at', 'ended_at'] },
    // Benchmark tasks waiting for one of the person's three slots (plan 276): the prompt and model of each, which
    // matrix it belongs to. They leave with the person and are erased with them, so nothing starts after deletion.
    { table: 'codes_bench_waiting', subject: 'subject', file: 'bench-waiting.json', order: 'created_at', columns: ['id', 'session', 'project_id', 'request_key', 'args', 'actor_ref', 'n', 'task_id', 'cancelled_at', 'created_at'] },
    // The repositories a person watches for issues to work on (plan §AD.6 (2)): erased with them.
    { table: 'codes_issue_watches', subject: 'subject', file: 'issue-watches.json', order: 'created_at', columns: ['id', 'repo', 'label', 'created_at', 'checked_at', 'tickets'] },
    // The files a person attached to a message (owner 2026-11-07): what they are and which turn they belong to. The
    // bytes are theirs too, but the export carries the record, not a second copy of every 20 MB file; deletion takes
    // the rows (and their bytes) with the person.
    { table: 'codes_attachments', subject: 'subject', file: 'attachments.json', order: 'created_at', columns: ['id', 'task_id', 'attempt_n', 'message_id', 'name', 'mime', 'size', 'created_at', 'linked_at'] },
    // The sessions a person carried here (plan §AD.22, `openvibe-codes import`): what each one is; the conversation
    // itself is theirs too and leaves with them on deletion. The export carries the record, not the whole session.
    // Their agent home (plan §AD.22, openvibe.home@1): tools, agents, repositories and git's name, and where it was set up.
    { table: 'codes_homes', subject: 'subject', file: 'agent-home.json', order: 'updated_at', columns: ['spec', 'applied', 'updated_at'] },
    { table: 'codes_session_imports', subject: 'subject', file: 'session-imports.json', order: 'created_at', columns: ['id', 'harness', 'session_id', 'title', 'source_cwd', 'resumable', 'messages', 'records', 'size', 'created_at'] },
    // One-time import links (/import): when each was made, used and what it made. The token is only a hash, never exported.
    { table: 'codes_session_import_links', subject: 'subject', file: 'session-import-links.json', order: 'created_at', columns: ['created_at', 'expires_at', 'used_at', 'import_id'] },
    // Placement A1's learned counts: the person's rows leave and are erased with them. No text, no payload.
    { table: 'placement_outcomes', subject: 'person_id', file: 'placement-outcomes.json', order: 'updated_at', columns: ['person_id', 'option_key', 'step_kind', 'ok_w', 'n_w', 'updated_at'] },
    // What each of the person's machines reported with its heartbeat (Codes C9c): labels, numbers and times only, no
    // key, token or account name. Theirs to export and to erase.
    { table: 'codes_machine_fleet', subject: 'subject', file: 'fleet.json', order: 'machine', columns: ['machine', 'node_id', 'name', 'agent', 'installed', 'signed_in', 'windows', 'credit_expiry', 'online', 'reported_at', 'updated_at'] },
    // The last job the person's tasks finished on each of their machines, per agent (Codes plan 49): ids, state and
    // times only. Theirs to export. Erased in extraErase right after their tasks: a job ending at the same moment
    // reads its task FOR SHARE, so it either finds no task or its row is already there to erase.
    {
        table: 'codes_machine_last_jobs', subject: 'subject', file: 'machine-last-jobs.json', order: 'finished_at',
        columns: ['machine', 'agent', 'task_id', 'job_id', 'state', 'finished_at', 'updated_at'],
        erase: { keep: 'erased by the service extraErase after the tasks it points at' },
    },
    // The token itself is never stored; its jti is an internal handle and stays out of the export.
    { table: 'codes_run_tokens', subject: 'subject', file: 'run-tokens.json', order: 'created_at', columns: ['id', 'task_id', 'attempt_id', 'provider', 'expires_at', 'created_at'] },
    // Hosted coding jobs (plan 271): the budget, where it ran and what was billed. The jtis (tokens) stay out, as above.
    { table: 'codes_hosted_jobs', subject: 'subject', file: 'hosted-jobs.json', order: 'created_at', columns: ['id', 'project_id', 'job_id', 'agent', 'budget_usd', 'budget_minutes', 'state', 'hosted', 'stop_requested_at', 'spent_usd', 'spent_tokens', 'run_seconds', 'verdict', 'final', 'receipt_version', 'created_at', 'settled_at'] },
    { table: 'codes_outbox', subject: 'subject', file: 'events-sent.json', order: 'created_at', columns: ['event_id', 'topic', 'created_at', 'published_at'] },
    // The OpenVibe Git link: which forge account, and since when. The sealed tokens never leave; erased with the rest.
    { table: 'codes_forge_links', subject: 'subject', file: 'openvibe-git-link.json', order: 'created_at', columns: ['forge_user', 'expires_at', 'created_at', 'updated_at'] },
    // Know K5: the lessons and facts the person's runs taught. Theirs to take and to erase; a row already shared
    // with a team leaves with its owner's account (the team's other rows stay).
    { table: 'codes_knowledge', subject: 'subject', file: 'knowledge.json', order: 'created_at', columns: ['id', 'kind', 'text', 'repo', 'paths', 'visibility', 'team_id', 'pinned', 'redacted', 'seen', 'source_task', 'source_agent', 'created_at', 'updated_at', 'last_seen_at'] },
    // The person's default audience for new run tasks (design 2026-11-06): what their next task starts as.
    { table: 'codes_share_defaults', subject: 'subject', file: 'share-defaults.json', order: 'updated_at' },
    // The skills hub (Compute plan §5): the records they own and the ones they chose to sync. A record's body lives
    // in its versions, which leave with the record; the share rows are erased in extraErase with the record's ids.
    {
        table: 'codes_skills', subject: 'owner_subject', file: 'skills.json', order: 'created_at',
        columns: ['id', 'kind', 'slug', 'title', 'official', 'tools', 'latest_version', 'created_at', 'updated_at'],
        erase: { keep: 'deleted in extraErase with its versions, assignments and share rows' },
    },
    { table: 'codes_skill_assignments', subject: 'subject', file: 'skill-assignments.json', order: 'created_at', columns: ['skill_id', 'project', 'created_at'] },
    // Free minutes on shared nodes (plan new 269, domain/free-minutes.js): per UTC day, what each of the person's jobs
    // held and used. Theirs to take and to erase; the Run idempotency key, the job id and the shared node's device id
    // are internal handles and stay out of the export. A hold still open when the account is erased goes with it.
    { table: 'codes_free_minute_holds', subject: 'subject', file: 'free-minutes.json', order: 'created_at', columns: ['id', 'day', 'task_id', 'held_ms', 'used_ms', 'state', 'created_at', 'started_at', 'settled_at'] },
    // The one row per person a hold locks so two starts never both take the last minute: nothing but the id, so it is
    // not exported, and it is erased with them.
    { table: 'codes_free_minute_people', subject: 'subject', file: null },
    // The task bridge (plan new 268): the tasks a person queued for their own worker, with what the worker reported,
    // and the answers kept for the worker's retries (never a claim: only its hash is on the task, and it stays out).
    // Both leave with the person and are erased with them.
    {
        table: 'codes_bridge_tasks', subject: 'subject', file: 'bridge-tasks.json', order: 'created_at',
        columns: ['id', 'kind', 'role', 'instruction', 'allowed_paths', 'idempotency_key', 'state', 'revision', 'lease_expires_at', 'progress', 'result', 'created_at', 'updated_at'],
    },
    { table: 'codes_bridge_requests', subject: 'subject', file: 'bridge-requests.json', order: 'created_at', columns: ['request_id', 'op', 'response', 'created_at'] },
    {
        table: 'codes_bridge_harnesses', subject: 'subject', file: 'bridge-harnesses.json', order: 'first_seen_at',
        columns: ['instance', 'kind', 'name', 'version', 'transport', 'protocol_version', 'resume', 'cancel', 'subagents', 'scheduler', 'owns_schedule', 'first_seen_at', 'last_seen_at'],
    },
];

// The rows that hang under a person's tasks: exported under the task, erased before it.
const TASK_KEYED = [
    { table: 'codes_session_lines', file: 'session-lines.json', columns: 'l.task_id, l.seq, l.at, l.kind, l.body', order: 'l.seq ASC', kind: 'session_lines', max: SESSION_LINES_MAX },
    { table: 'codes_attempts', file: 'attempts.json', columns: 'l.id, l.task_id, l.n, l.agent, l.model, l.machine, l.state, l.reason, l.why, l.kind, l.cost_usd, l.tokens, l.steps, l.started_at, l.finished_at, l.created_at', order: 'l.n ASC', kind: 'attempts', max: TASK_ROWS_MAX },
    { table: 'codes_task_proof', file: 'proof.json', columns: 'l.task_id, l.attempt_n, l.n, l.kind, l.label, l.ok, l.skipped, l.summary, l.family, l.detail, l.created_at', order: 'l.n ASC', kind: 'proof', max: TASK_ROWS_MAX },
    // The conductor's turns (C9b): what the person said, and what the turn answered. An attached image is exported by
    // its name, type and size; its bytes stay in the database until the person's tasks are erased.
    {
        table: 'codes_conductor_messages', file: 'conductor-messages.json',
        columns: "l.id, l.task_id, l.n, l.prompt, l.state, l.job_id, l.error, l.created_at, l.started_at, l.finished_at, COALESCE((SELECT jsonb_agg(jsonb_build_object('name', a->>'name', 'mime', a->>'mime', 'size', a->'size')) FROM jsonb_array_elements(l.attachments) a), '[]'::jsonb) AS attachments",
        order: 'l.n ASC', kind: 'conductor_messages', max: TASK_ROWS_MAX,
    },
    // The approvals the person decided, and the ones still waiting when their account is erased.
    { table: 'codes_approvals', file: 'approvals.json', columns: 'l.id, l.task_id, l.tool, l.summary, l.decision, l.message, l.created_at, l.decided_at', order: 'l.created_at ASC', kind: 'approvals', max: TASK_ROWS_MAX },
    // A message sent while an attempt ran (ask 354): what the person said, taken by the next attempt.
    // Its task_id is a foreign key to run_tasks with ON DELETE CASCADE (0039), but run_tasks' table map entry keeps its
    // rows for extraErase, so the cascade proves nothing to the SDK (openvibe-sdk 0.269 uncovered() reports a child of
    // a kept parent): like the rest, extraErase deletes these rows by task_id before the task.
    {
        table: 'codes_task_messages', file: 'task-messages.json',
        columns: 'l.id, l.task_id, l.n, l.text, l.state, l.created_at',
        order: 'l.n ASC', kind: 'task_messages', max: TASK_ROWS_MAX,
    },
    { table: 'codes_events_inbox', file: null, kind: 'events_received' },
    // The one notice sent per task and state (Codes C9c): no content of its own, erased with the task, not exported.
    { table: 'codes_notices', file: null, kind: 'notices' },
];

// What uncovered() is told about these rows (plan W3-RIGHTS-01). A table counts as a task child only where the
// schema proves it: an entry with key and parent names a foreign key to an owned table declared ON DELETE CASCADE.
// The others have no such key (task_id is a plain column), so what covers them is this module's own extraExport and
// extraErase, which find their rows through run_tasks.subject and go by task_id: they are named in `tables` as rows
// the service handles, with the column its erase goes by ({ table, handles: ['task_id'] }), never by name alone
// (openvibe-sdk 0.256 uncovered() refuses a bare name in `tables` as in `taskKeyed`).
const COVERAGE = Object.freeze({
    tables: [...TABLES, ...TASK_KEYED.filter((k) => !k.parent).map((k) => ({ table: k.table, handles: ['task_id'] }))],
    taskKeyed: TASK_KEYED.filter((k) => k.parent).map(({ table, key, parent }) => ({ table, key, parent })),
});

async function exists(q, table) {
    return Boolean(await q.maybe('SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = $1', [table]));
}

// rowsMax lowers every task-keyed cap (tests only; left out, each entry keeps its own max).
function create({ db, log = console, rowsMax = null }) {
    if (rowsMax !== null && !(Number.isInteger(rowsMax) && rowsMax > 0)) throw new TypeError('account-data: rowsMax must be a positive integer');
    return createAccountData({
        db, service: 'codes', tables: TABLES, log,
        // The task-keyed rows of their tasks, newest tasks first (at most max rows each). One row past the cap is read
        // so a file that was cut says so (truncated: true): the part's truncated list and its README then name it,
        // instead of a short copy going out as if it were whole. Exactly max rows is complete and marks nothing.
        extraExport: async (d, subject) => {
            const files = [];
            for (const k of TASK_KEYED) {
                if (!k.file || !(await exists(d, k.table))) continue;
                const max = rowsMax ?? k.max;
                const rows = await d.many(
                    `SELECT ${k.columns} FROM ${k.table} l JOIN run_tasks r ON r.id = l.task_id
                     WHERE r.subject = $1 ORDER BY r.created_at DESC, ${k.order} LIMIT ${max + 1}`, [subject]);
                if (rows.length > max) files.push({ name: k.file, content: rows.slice(0, max), truncated: true });
                else if (rows.length) files.push({ name: k.file, content: rows });
            }
            return files;
        },
        extraErase: async (t, subjects, { erased, retained, add }) => {
            // Who asked to send somebody else's note, or let it go: a note on its way without them waits for the owner again.
            if (await exists(t, 'workbench_notes')) {
                await t.exec('UPDATE workbench_notes SET asked_by = NULL WHERE asked_by = ANY($1::text[])', [subjects]);
                await t.exec("UPDATE workbench_direct SET set_by = 'a deleted account' WHERE set_by = ANY($1::text[])", [subjects]);
                if (await exists(t, 'workbench_settings')) await t.exec("UPDATE workbench_settings SET set_by = 'a deleted account' WHERE set_by = ANY($1::text[])", [subjects]);
                await t.exec("UPDATE workbench_notes SET approved_by = NULL, approved_rev = NULL, approved_at = NULL, status = CASE WHEN status = 'sent' THEN 'waiting' ELSE status END WHERE approved_by = ANY($1::text[])", [subjects]);
            }
            const rows = await t.many('SELECT id FROM run_tasks WHERE subject = ANY($1::text[])', [subjects]);
            if (rows.length) {
                const ids = rows.map((r) => r.id);
                // A pending PR wake can carry its parent's brief while waiting for Run. Erase that copy
                // and its dispatch lease with the owner's task, without touching another owner's binding.
                if (await exists(t, 'pr_bindings')) {
                    add(erased, 'pr_wake_claims', await t.exec(
                        "UPDATE pr_bindings SET wake_claim = NULL WHERE task_id = ANY($1::text[]) AND wake_claim IS NOT NULL", [ids]));
                }
                if (await exists(t, 'pr_wake_deliveries')) {
                    add(erased, 'pr_wake_deliveries', await t.exec(
                        'DELETE FROM pr_wake_deliveries WHERE wake_id = ANY($1::text[]) OR binding_id IN (SELECT id FROM pr_bindings WHERE task_id = ANY($1::text[]))', [ids]));
                }
                for (const k of TASK_KEYED) {
                    if (!(await exists(t, k.table))) continue;
                    add(erased, k.kind, await t.exec(`DELETE FROM ${k.table} WHERE task_id = ANY($1::text[])`, [ids]));
                }
            }
            delete retained.run_tasks;
            add(erased, 'run_tasks', await t.exec('DELETE FROM run_tasks WHERE subject = ANY($1::text[])', [subjects]));
            delete retained.codes_machine_last_jobs;
            add(erased, 'codes_machine_last_jobs', await t.exec('DELETE FROM codes_machine_last_jobs WHERE subject = ANY($1::text[])', [subjects]));
            // The person's own skills, their versions (ON DELETE CASCADE) and the share rows of those records.
            const skills = await t.many('SELECT id FROM codes_skills WHERE owner_subject = ANY($1::text[])', [subjects]);
            if (skills.length) {
                const ids = skills.map((r) => r.id);
                await t.exec("DELETE FROM share_members WHERE service = 'codes' AND kind = 'skill' AND resource_id = ANY($1::text[])", [ids]);
                await t.exec("DELETE FROM share_access_requests WHERE service = 'codes' AND kind = 'skill' AND resource_id = ANY($1::text[])", [ids]);
                await t.exec("DELETE FROM shares WHERE service = 'codes' AND kind = 'skill' AND resource_id = ANY($1::text[])", [ids]);
                add(erased, 'codes_skills', await t.exec('DELETE FROM codes_skills WHERE id = ANY($1::text[])', [ids]));
            }
            // The sharing system's own rows (openvibe-sdk/share): a member or an access request is this person, and
            // the share rows they own carry their subject too. The subject column is jsonb, so the table map cannot
            // express it and they are erased here.
            const forms = subjects.map((s) => JSON.stringify({ type: 'user', id: s }));
            const members = await t.exec('DELETE FROM share_members WHERE subject = ANY($1::jsonb[])', [forms]);
            const requests = await t.exec('DELETE FROM share_access_requests WHERE subject = ANY($1::jsonb[])', [forms]);
            const owned = await t.exec("DELETE FROM shares WHERE service = 'codes' AND owner_subject = ANY($1::jsonb[])", [forms]);
            if (Number(members) || Number(requests) || Number(owned)) {
                add(erased, 'share_rows', Number(members) + Number(requests) + Number(owned));
            }
        },
    });
}

// The sharing system's own tables carry a person (a member, an access request). Their subject column is jsonb, so
// the table map cannot express them: they are erased in extraErase, with the rest of the person's rows.
const EXEMPT = {
    pr_wake_deliveries: 'operational event and task identifiers for PR delivery deduplication; erased in extraErase',
    share_members: 'the sharing system own member rows: the subject is a jsonb subject, so they are erased in extraErase',
    share_access_requests: 'the sharing system own access requests: the subject is a jsonb subject, so they are erased in extraErase',
    // created_by is the author of a version, not the person whose account is being erased: a record's versions leave
    // with the record (codes_skills), and a version never outlives it.
    codes_skill_versions: 'created_by is the author of a version, not a subject column; versions leave with their skill',
    // A check row names the person (subject) but hangs under its race (race_id, ON DELETE CASCADE): it is exported
    // and erased with codes_races, never on its own.
    codes_race_checks: 'the check jobs of a race: they hang under codes_races and leave with it (ON DELETE CASCADE)',
    // The owner's repository sources (ask 348): updated_by names the owner who last saved the setting (owner rank
    // only), not a person's account data; the rows are site configuration and stay.
    'repo_picker_sources.updated_by': 'the owner who last saved the repository sources setting, not a person\'s account data',
};

module.exports = { create, TABLES, TASK_KEYED, COVERAGE, TOPICS, EXEMPT };
