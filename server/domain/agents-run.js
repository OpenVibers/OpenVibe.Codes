'use strict';

/**
 * Codes' run as `agents.run@1` (OpenVibe.Contracts docs/agents-runs.md, plan 59): the task is the run, with its
 * newest attempt's model and harness so a coding run says how it runs like an Actor run.
 *
 *   createAgentsRunView({ store, harnesses, config })(row) → agents.run@1
 */
const { titleOf } = require('./task-summary');

const STATUS = {
    queued: 'planning',
    placed: 'planning',
    running: 'running',
    succeeded: 'done',
    failed: 'failed',
    expired: 'failed',
    cancelled: 'stopped',
};
const MODEL_ID = /^[A-Za-z0-9._:/@+| -]{1,200}$/;
const HARNESS = /^[a-z][a-z0-9-]{0,59}$/;
const KIND = /^[a-z][a-z0-9-]{0,30}$/;

function iso(v) {
    const n = Number(v);
    const t = Number.isFinite(n) && n > 0 ? n : Date.parse(String(v || ''));
    return new Date(Number.isFinite(t) ? t : 0).toISOString();
}

function createAgentsRunView({ store, harnesses, config }) {
    const db = store && store.db;
    async function newestAttempt(row) {
        if (!db || !row || !row.id) return null;
        if (row.run_attempt) return db.maybe('SELECT * FROM codes_attempts WHERE task_id = $1 AND n = $2', [row.id, Number(row.run_attempt)]);
        return db.maybe('SELECT * FROM codes_attempts WHERE task_id = $1 ORDER BY n DESC LIMIT 1', [row.id]);
    }

    return async function agentsRun(row) {
        const attempt = await newestAttempt(row).catch(() => null);
        const asked = String((attempt && attempt.agent) || row.agent || 'auto').trim().toLowerCase();
        const harness = HARNESS.test(asked) ? asked : 'auto';
        const offer = harnesses && typeof harnesses.list === 'function' ? harnesses.list().find((h) => h && h.id === harness) : null;
        const name = String((offer && offer.name) || (harness === 'auto' ? 'Auto' : harness)).trim().slice(0, 160) || harness;
        const run = {
            id: String(row.id),
            owner: { type: 'user', id: String(row.subject) },
            agent: { id: harness, name, product: 'codes', harness },
            status: STATUS[row.state] || 'running',
            created_at: iso(row.created_at),
            updated_at: iso(row.updated_at || row.created_at),
            title: String(titleOf(row) || 'A coding task').slice(0, 200),
            kind: KIND.test(String(row.kind || '')) ? String(row.kind) : 'code',
            ref: `codes:${row.id}`,
        };
        if (config && config.baseUrl) run.url = `${String(config.baseUrl).replace(/\/+$/, '')}/tasks/${encodeURIComponent(row.id)}`;
        const model = String((attempt && attempt.model) || row.model || '').trim();
        if (model && MODEL_ID.test(model)) run.model = { id: model };
        return run;
    };
}

module.exports = { createAgentsRunView };
