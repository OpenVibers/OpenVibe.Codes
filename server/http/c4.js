'use strict';

/**
 * Phone-first Codes workspace (C4, finished in C4b). Pages stay useful without JavaScript: every panel is
 * server-rendered, and the script only adds the repository search and the fold-out proofs' details.
 *
 *   /                 the composer with the person's saved repositories and machines (last used first), running work
 *   /tasks, /tasks/:id  the person's tasks; a task's Live, Changes, Proof and Pull request panels are Codes' own
 *   /agents           the person's connections: their provider keys (they live in OpenVibe.AI), added, tested, removed
 *   /machines         their paired Link machines, their state, and Node's pairing flow with a one-time code
 *   /usage            what Codes knows: runs, minutes and tokens per day (no prices: Billing is Billing's)
 *   /memory           what the person's own assistants know about them (the notes live in OpenVibe.AI's store)
 *   /settings         their choices, remembered per person (codes_user_settings)
 *
 * Every write is a form post from this site (Origin checked), every read is the signed-in person's own.
 */
const express = require('express');
const kit = require('openvibe-shared/kit');
const { send } = require('../render/layout');
const { raw, esc } = require('../render/html');
const { asyncRouter } = require('./router');
const showcase = require('openvibe-shared/showcase');
const { homeJsonLd } = require('./discovery');
const models = require('../data/models');
const { formBody } = require('./upload');
const { pushedBranch } = require('./pushed-branch');

const stateLabel = (s) => ({ running: 'Running', queued: 'Queued', placed: 'On its way', done: 'Done', succeeded: 'Done', failed: "Didn't finish", cancelled: 'Stopped by you', expired: 'Expired' }[s] || s || 'Unknown');
const safeId = (s) => /^tsk_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(s || ''));
const money = (n) => Number.isFinite(Number(n)) ? `$${Number(n).toFixed(2)}` : '—';
// The models a Claude Code plan login offers; the alias is what the CLI is given, so it survives a point release.
const MODELS = [['opus', 'Opus 5.5 (default)'], ['sonnet', 'Sonnet 5.5'], ['haiku', 'Haiku 5.5']];
const { CONDUCTOR_AGENTS, AGENT_NAMES: failoverNames } = require('../domain/conductor-failover');
/** The agents a conductor may fall back to: every conductor agent but Claude Code, which is its own. */
const CONDUCTOR_FALLBACKS = CONDUCTOR_AGENTS.filter((a) => a !== 'claude-code');
const { readiness: agentReadiness, optionAttrs } = require('../domain/readiness');
const modelLabel = (m) => ({ opus: 'Opus 5.5', sonnet: 'Sonnet 5.5', haiku: 'Haiku 5.5' }[m] || m || 'Opus 5.5');
const age = (value) => {
    const numeric = Number(value);
    const ms = Number.isFinite(numeric) && numeric > 0 ? numeric : new Date(value).getTime();
    if (!Number.isFinite(ms)) return '';
    const mins = Math.max(0, Math.floor((Date.now() - ms) / 60000));
    return mins < 60 ? `${mins}m ago` : mins < 1440 ? `${Math.floor(mins / 60)}h ago` : `${Math.floor(mins / 1440)}d ago`;
};
/** When a limit window frees, in the one phrase the page uses: "frees in 2 d · Tue 14:00 UTC". */
const whenUtc = (value) => {
    const ms = Date.parse(String(value || ''));
    if (!Number.isFinite(ms)) return null;
    const text = new Date(ms).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC' }).replace(',', '');
    const mins = Math.round((ms - Date.now()) / 60000);
    const soon = mins <= 0 ? 'now' : mins < 60 ? `in ${mins} min` : mins < 2880 ? `in ${Math.round(mins / 60)} h` : `in ${Math.round(mins / 1440)} d`;
    return text ? `frees ${soon} · ${text} UTC` : null;
};
/** One usage window as a meter: its name, how full it is, and when it frees. */
const usageMeter = (w) => {
    const pct = Math.max(0, Math.min(100, Number(w.pct) || 0));
    const full = Number(w.pct) >= 95;
    const free = whenUtc(w.resets_at);
    const used = w.used != null && w.limit != null ? `${w.used} of ${w.limit}` : (w.pct != null ? `${Math.round(Number(w.pct))}%` : '');
    return `<div class="c4-meter"><span class="c4-meter-name">${esc(w.name || 'window')}</span><span class="c4-meter-track" role="img" aria-label="${esc(`${w.name || 'window'}: ${Math.round(pct)}% used${full ? ', full' : ''}`)}"><span class="c4-meter-fill${full ? ' is-full' : ''}" style="width:${pct}%"></span></span><span class="c4-meter-note">${used ? `<b>${esc(used)}</b>` : ''}${used && free ? ' · ' : ''}${esc(free || (used ? '' : 'no reading'))}</span></div>`;
};
/** The conductor's chain as its page says it: each agent's usage state, in a word and a tone. */
const CHAIN_STATE = {
    ok: ['Has room', 'ok'], near: ['Nearly full', 'skip'], full: ['Full', 'bad'], login: ['Sign in', 'bad'],
    absent: ['Not installed', 'skip'], unknown: ['Not reported', 'skip'],
};
const FLEET_STATE = {
    ok: ['Has room', 'ok'], low: ['Nearly full', 'skip'], login: ['Sign in', 'bad'], limited: ['Full', 'bad'],
    empty: ['Out of credit', 'bad'], absent: ['Not installed', 'skip'], unknown: ['Not reported', 'skip'],
};
const repoDetails = (repo) => {
    try {
        const url = new URL(String(repo || ''));
        if (!['http:', 'https:'].includes(url.protocol)) return null;
        url.username = '';
        url.password = '';
        const parts = url.pathname.split('/').filter(Boolean);
        const label = parts.at(-1)?.replace(/\.git$/i, '') || url.hostname;
        return { label, href: url.toString() };
    } catch { return null; }
};
const icon = (path) => `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${path}</svg>`;
const asObject = (v) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    if (typeof v === 'string') { try { const p = JSON.parse(v); return p && typeof p === 'object' && !Array.isArray(p) ? p : null; } catch { return null; } }
    return null;
};
const PROVIDER_NAMES = { anthropic: 'Anthropic', openai: 'OpenAI', gemini: 'Google Gemini', deepseek: 'DeepSeek', mistral: 'Mistral', xai: 'xAI', groq: 'Groq', cerebras: 'Cerebras', together: 'Together AI', fireworks: 'Fireworks', minimax: 'MiniMax', openrouter: 'OpenRouter', custom: 'Custom (OpenAI-compatible)' };
// A person's keys live in one place for every site and agent (plan L36, L39): Codes shows them and links there.
const YOUR_AI = 'https://ai.openvibe.services/you';

function createC4Routes(ctx) {
    const r = asyncRouter();
    const { config, store, harnesses, tasks, sso, connections, machines, userSettings, github, usage, conductor, approvals, fleet, attachments, sessionImports = null } = ctx;
    const db = store.db;
    const form = formBody({ maxBytes: attachments ? attachments.MAX_MESSAGE_BYTES : 50 * 1024 * 1024 });
    const page = (req, res, title, body, extra = {}) => {
        // A page may add its own stylesheet (the guided setup's), so c4.css stays the size every page pays for.
        const css = ['css/c4.css', ...(Array.isArray(extra.css) ? extra.css : [])];
        const own = Array.isArray(extra.scripts) ? extra.scripts : [];
        // The kit's empty states are on the signed-in/tool pages; the server-rendered front door has none, and its
        // size budget counts every stylesheet.
        const styles = [...(extra.index ? [] : ['kit.css']), ...(Array.isArray(extra.styles) ? extra.styles : [])];
        if (viewer(req) && ctx.chatShell && !extra.index) {
            const here = extra.here || '/' + (String(req.path || '/').split('/')[1] || '');
            return ctx.chatShell(req, res, { title: title || 'Codes', body: String(body), css, scripts: ['js/c4.js', ...own], styles, sharedScripts: extra.sharedScripts, here });
        }
        const wantsScript = req.path === '/' || /^\/tasks\/tsk_/.test(req.path) || /^\/(agents|machines|conductor)/.test(req.path);
        return send(res, 200, { viewer: req.viewer, config, path: req.originalUrl, ...(title ? { title: `${title} · Codes` } : {}), body: raw(body), ...extra, css, scripts: [...(wantsScript ? ['js/c4.js'] : []), ...own], styles });
    };
    const viewer = (req) => req.viewer && req.viewer.kind === 'user' && req.viewer.subject;
    /**
     * The page's frame. There is no sidebar and no second tab bar: the Frame owns the navigation — its navbar on a
     * wide screen, its app bar on a phone (openvibe.design/patterns/single-navbar, /bottom-tabs) — and the page only
     * reserves the bar's height (openvibe.design/patterns/bottom-tabs).
     */
    const wrap = (content) => `<div class="c4"><main class="c4-main">${content}</main></div>`;
    const signIn = (req) => `<section class="c4-card c4-empty"><h2>Sign in to see your work</h2><p>Your tasks, machines and usage belong to your OpenVibe account.</p><a class="c4-button" href="/auth/login?next=${encodeURIComponent(req.originalUrl || '/')}">Sign in</a></section>`;
    const sameOrigin = (req) => {
        const origin = req.get('origin');
        if (!origin) return true;
        try { return new URL(origin).origin === new URL(config.baseUrl).origin; } catch { return false; }
    };
    const flash = (req) => {
        const ok = String(req.query.ok || '').slice(0, 120);
        const error = String(req.query.error || '').slice(0, 200);
        return `${ok ? `<div class="notice c4-notice" role="status">${esc(ok)}</div>` : ''}${error ? `<div class="notice c4-notice c4-notice-bad" role="alert">${esc(error)}</div>` : ''}`;
    };
    const note = (text, kind = '') => `<div class="notice c4-notice${kind ? ` c4-notice-${kind}` : ''}" role="status">${text}</div>`;
    const pill = (text, kind = '') => `<span class="c4-pill${kind ? ` c4-pill-${kind}` : ''}">${esc(text)}</span>`;

    /**
     * The person's latest tasks; archived: only the ones they archived. A search (q, lower case) runs in the database
     * over every one of them, so a match older than the page is found too, by its title (a renamed one), its words, its
     * repository or its agent.
     */
    async function ownTasks(req, limit = 100, { archived = false, q = '' } = {}) {
        if (!viewer(req)) return [];
        const args = [req.viewer.subject, limit];
        let where = archived ? ' AND archived_at IS NOT NULL' : '';
        if (q) {
            args.push(q);
            where += ` AND strpos(lower(concat_ws(' ', title COLLATE "default", prompt, repo, agent)), $${args.length}) > 0`;
        }
        return db.many(`SELECT * FROM run_tasks WHERE subject = $1${where} ORDER BY created_at DESC LIMIT $2`, args);
    }
    /** The person's machines, read with their own token; a Network that does not answer is said, not hidden. */
    async function machinesOf(req, res = null) {
        if (!viewer(req)) return { ok: false, machines: [] };
        try {
            return await sso.asViewer(req, res, (token) => machines.list(token));
        } catch (e) {
            return { ok: false, machines: [], problem: { status: e && e.status, detail: 'your machines could not be read: sign in again' } };
        }
    }
    async function computeOf(req, res = null) {
        if (!viewer(req)) return { ok: false, sources: [], candidates: [] };
        try { return await sso.asViewer(req, res, (token) => machines.compute(token)); }
        catch (e) { return { ok: false, sources: [], candidates: [], problem: { detail: String(e && e.message || 'Link did not answer') } }; }
    }
    /** The person's own recent repositories (no GitHub call): what the pickers offer first. */
    async function recentRepos(req, limit = 8) {
        if (!viewer(req)) return [];
        try { return await github.recent(req.viewer.subject, limit); } catch { return []; }
    }
    /** The machines the person's tasks ran on, most recently first: the picker's order. */
    async function lastUsedMachines(req, limit = 20) {
        if (!viewer(req)) return [];
        try {
            const rows = await db.many(
                `SELECT a.machine, max(COALESCE(a.finished_at, a.started_at, a.created_at)) AS at
                   FROM codes_attempts a JOIN run_tasks t ON t.id = a.task_id
                  WHERE t.subject = $1 AND a.machine IS NOT NULL GROUP BY a.machine ORDER BY at DESC LIMIT $2`,
                [req.viewer.subject, limit],
            );
            return rows.map((r) => String(r.machine));
        } catch { return []; }
    }
    /**
     * The person's machines in the order they read: the ones their work ran on last come first, the ones never used
     * come after them. Their saved default is marked, not moved: the order the brief asks for is the order of use.
     */
    const orderMachines = (list, used) => {
        const rank = new Map(used.map((m, i) => [m, i]));
        const rankOf = (m) => (rank.has(m.id) ? rank.get(m.id) : rank.has(m.node_id) ? rank.get(m.node_id) : 1e6);
        return [...(list || [])].sort((a, b) => rankOf(a) - rankOf(b));
    };
    /** One machine as a picker option: its name, its state, and whether it is the person's saved default. */
    const machineOption = (m, settings) => {
        const saved = settings && settings.default_machine === m.id;
        const state = m.state === 'online' ? '' : m.state === 'revoked' ? ' (revoked)' : ' (seen before)';
        return `<option value="${esc(m.id)}"${saved ? ' selected' : ''}>${esc(m.name || m.node_id || m.id)}${state}${saved ? ' · your default' : ''}</option>`;
    };

    const taskHref = (row) => `/tasks/${encodeURIComponent(row.id)}`;
    const rowHtml = (row) => {
        const repo = repoDetails(row.repo);
        const attempts = Number(row.attempts_count || row.result?.attempts?.length || row.result?.attempts || 0);
        const meta = [repo?.label || 'Project not set', row.agent || 'Auto', age(row.created_at), attempts > 1 ? `${attempts} attempts` : ''].filter(Boolean).map(esc).join(' · ');
        return `<a class="c4-task" href="${taskHref(row)}"><span class="c4-status-dot c4-${esc(row.state)}" aria-label="${esc(stateLabel(row.state))}"></span><span class="c4-task-title">${esc(row.title || row.prompt || repo?.label || 'Coding task')}</span><span class="c4-task-meta">${meta}</span></a>`;
    };
    const header = (title, desc = '') => `<div class="c4-title"><div><h1>${esc(title)}</h1>${desc ? `<p>${esc(desc)}</p>` : ''}</div></div>`;
    const stateChip = (state) => `<span class="c4-status c4-${esc(state)}">${esc(stateLabel(state))}</span>`;
    const taskChips = (row, machineName = null) => {
        const repo = repoDetails(row.repo);
        const chips = [
            repo ? `<a class="c4-chip" href="${esc(repo.href)}" rel="noopener noreferrer">${esc(repo.label)}</a>` : '<span class="c4-chip">Project not set</span>',
            `<span class="c4-chip">${esc(row.ref || 'default branch')}</span>`,
            `<span class="c4-chip">${esc(row.agent || 'Auto')}</span>`,
            `<span class="c4-chip">${esc(machineName || 'Your computer')}</span>`,
            `<span class="c4-chip">${esc(money(row.result && row.result.cost_usd))}</span>`,
        ];
        return `<div class="c4-chips" aria-label="Task details">${chips.join('')}</div>`;
    };

    /** Why a task or a turn did not finish: an AI refusal in words, its status and code in Details (UI note #824). */
    const plainReason = (text) => {
        const t = String(text || '').trim();
        const ai = require('./outcome-words').aiReason(t);
        return ai ? { words: ai, raw: t } : { words: t, raw: null };
    };
    const reasonWords = (text, fallback) => esc(plainReason(text).words || fallback);
    const reasonDetails = (text) => {
        const r = plainReason(text);
        return r.raw ? `<details class="c4-why"><summary>Details</summary><pre tabindex="0" class="c4-code c4-code-small">${esc(r.raw)}</pre></details>` : '';
    };

    // ── The outcome row: one calm row, with pill actions ────────────────────────────────────────────────────────
    const outcomeRow = (row) => {
        const hasOutcome = row.outcome === 'unfinished' || Boolean(row.error);
        if (!hasOutcome) return '';
        const prompt = encodeURIComponent(row.prompt || '');
        const retry = `/run?prompt=${prompt}&repo=${encodeURIComponent(row.repo || '')}&agent=${encodeURIComponent(row.agent || '')}`;
        const switchAgent = `/run?prompt=${prompt}&repo=${encodeURIComponent(row.repo || '')}`;
        return `<div class="c4-outcome" data-c4-outcome><span class="c4-obadge" aria-hidden="true">${icon('<path d="m18 6-12 12M6 6l12 12"/>')}</span><div class="c4-outcome-copy"><b>Didn't finish</b><span data-outcome-reason>${reasonWords(row.outcome_note || row.error, 'The task stopped before it was complete.')}</span>${reasonDetails(row.outcome_note || row.error)}</div><div class="c4-outcome-actions"><a class="c4-opill c4-opill-primary" href="${retry}">${icon('<path d="M20 7v5h-5M4 17v-5h5"/><path d="M5.6 9a7 7 0 0 1 11.7-2L20 12M4 12l2.7 5a7 7 0 0 0 11.7-2"/>')}<span>Retry</span></a><a class="c4-opill" href="${switchAgent}">${icon('<path d="m16 3 4 4-4 4M4 7h16M8 21l-4-4 4-4m12 4H4"/>')}<span>Switch</span></a><a class="c4-opill" href="/tasks">${icon('<path d="m5 12 4 4L19 6"/>')}<span>Fine</span></a></div></div>`;
    };

    /** One proof line: a calm row that folds out to its detail. ok / skipped / failed is on the row itself. */
    const proofRow = (item) => {
        const state = item.skipped ? 'skip' : (item.ok ? 'ok' : 'bad');
        const word = item.skipped ? 'Skipped' : (item.ok ? 'Passed' : 'Failed');
        const detail = asObject(item.detail) || {};
        let body = '';
        if (item.kind === 'tests') {
            body = `${detail.command ? `<p class="c4-kv"><span>Command</span><code>${esc(detail.command)}</code></p>` : ''}${item.summary ? `<pre tabindex="0" class="c4-code c4-code-small">${esc(item.summary)}</pre>` : '<p class="c4-muted">No output was kept.</p>'}`;
        } else if (item.kind === 'screenshots') {
            const shots = Array.isArray(detail.shots) ? detail.shots : [];
            body = shots.length
                ? `<ul class="c4-shots">${shots.map((s) => {
                    const image = typeof s.data === 'string' && /^data:image\//.test(s.data) ? s.data : (typeof s.thumb === 'string' && /^data:image\//.test(s.thumb) ? s.thumb : null);
                    const label = `${s.route || '/'} at ${Number(s.width) || 0} px`;
                    const state = s.skipped ? 'Skipped' : (s.ok === false ? 'Failed' : 'Passed');
                    const tile = image
                        ? `<a class="c4-shot" href="${esc(image)}" target="_blank" rel="noopener"><img src="${esc(image)}" alt="${esc(label)}" loading="lazy" decoding="async"><span>${esc(label)}</span>${pill(state, s.ok === false ? 'bad' : 'ok')}</a>`
                        : `<span class="c4-shot c4-shot-ghost">${icon('<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8m-4-4v4"/>')}<span>${esc(label)}</span>${pill(state, s.ok === false ? 'bad' : 'ok')}</span>`;
                    const why = [s.summary, s.overflow ? 'the page scrolls sideways at this width' : null, Array.isArray(s.errors) && s.errors.length ? `the page threw: ${s.errors[0]}` : null].filter(Boolean)[0];
                    return `<li>${tile}${why ? `<p class="c4-shot-why">${esc(why)}</p>` : ''}</li>`;
                }).join('')}</ul><p class="c4-hint">The pictures stay on the machine that took them${shots.some((s) => s && s.path) ? ' (kept there as PNG files)' : ''}; the row carries what each one found.</p>`
                : '<p class="c4-muted">No page was shot for this task.</p>';
        } else if (item.kind === 'diff') {
            const files = Array.isArray(detail.files) ? detail.files : [];
            body = `${detail.stats ? `<pre tabindex="0" class="c4-code c4-code-small">${esc(detail.stats)}</pre>` : ''}${files.length ? `<ul class="c4-filelist">${files.map((f) => `<li><code>${esc(f)}</code></li>`).join('')}</ul>` : ''}${!detail.stats && !files.length ? '<p class="c4-muted">The diff was not kept with the proof.</p>' : ''}`;
        } else if (item.kind === 'review') {
            body = `<p class="c4-kv"><span>Reviewer</span><b>${esc(item.family || 'another model')}</b></p>${item.summary ? `<p class="c4-review">${esc(item.summary)}</p>` : ''}`;
        } else {
            body = item.summary ? `<p class="c4-review">${esc(item.summary)}</p>` : '<p class="c4-muted">Nothing more was kept.</p>';
        }
        return `<li class="c4-fold-row"><details class="c4-fold"><summary><span class="c4-row-dot c4-dot-${state}" aria-hidden="true"></span><span class="c4-row-label">${esc(item.label || item.kind)}</span><span class="c4-row-note">${esc(item.summary || (item.skipped ? 'it could not run here' : ''))}</span>${pill(word, state === 'ok' ? 'ok' : state === 'skip' ? 'skip' : 'bad')}</summary><div class="c4-row-body">${body}</div></details></li>`;
    };

    /** A pushed branch by name, linked to its page when the result gave an https one. */
    const branchLink = (p) => (p.href ? `<a href="${esc(p.href)}" rel="noopener noreferrer"><code>${esc(p.branch)}</code></a>` : `<code>${esc(p.branch)}</code>`);

    /** Where the work is when the result kept no file list: the branch, and its patch on GitHub when there is one. */
    const seeOnBranch = (p) => `<p class="c4-panel-lede">The changes are on ${branchLink(p)}.</p>${p.compare ? `<p><a class="c4-opill" href="${esc(p.compare)}" rel="noopener noreferrer">${icon('<path d="M14 3h7v7M21 3l-9 9"/><path d="M19 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h5"/>')}<span>See the patch on GitHub</span></a></p>` : ''}`;

    /** The Changes panel: the changed files first, then the diff itself, folded out. */
    const changesPanel = (row) => {
        const result = asObject(row.result) || {};
        const files = Array.isArray(result.files) ? result.files.filter((f) => f && f.path) : [];
        const patch = typeof result.patch === 'string' ? result.patch : '';
        const pushed = pushedBranch(row.result);
        if (!files.length && !patch) {
            if (['queued', 'placed', 'running'].includes(row.state)) return '<p class="c4-muted">The changes appear here when the task ends.</p>';
            // A pushed branch holds the work even when this result kept no file list, and a task that sent no result
            // never said what it changed: neither is "changed no files".
            if (pushed) return seeOnBranch(pushed);
            return `<p class="c4-muted">${asObject(row.result) ? 'This task changed no files.' : 'This task ended before it said what it changed.'}</p>`;
        }
        // The count comes from the file list alone; a patch without one says where the work is, never "0 files changed".
        const added = files.reduce((n, f) => n + (Number(f.added) || 0), 0);
        const removed = files.reduce((n, f) => n + (Number(f.removed) || 0), 0);
        const lede = files.length
            ? `<p class="c4-panel-lede">${files.length} file${files.length === 1 ? '' : 's'} changed · <span class="c4-add">+${added}</span> <span class="c4-del">−${removed}</span>${pushed ? ` · on ${branchLink(pushed)}` : ''}</p>`
            : (pushed ? seeOnBranch(pushed) : '');
        return `${lede}
${files.length ? `<ul class="c4-filelist c4-filelist-counts">${files.map((f) => `<li><code>${esc(f.path)}</code><span class="c4-add">+${f.added == null ? '·' : esc(f.added)}</span><span class="c4-del">−${f.removed == null ? '·' : esc(f.removed)}</span></li>`).join('')}</ul>` : ''}
${patch ? `<details class="c4-fold c4-fold-wide"><summary><span class="c4-row-label">The diff</span><span class="c4-row-note">${result.patch_truncated ? 'cut to fit' : `${patch.split('\n').length} lines`}</span>${pill('Show', 'skill')}</summary><div class="c4-row-body"><pre tabindex="0" class="c4-diff">${esc(patch)}</pre></div></details>` : ''}`;
    };

    /** The Pull request panel: the link, its CI state and its merge state when the task opened one. */
    const pullRequestPanel = async (row) => {
        const result = asObject(row.result) || {};
        const push = asObject(result.push) || {};
        const href = typeof push.pull_request === 'string' ? push.pull_request : null;
        if (!href) {
            const why = push.pull_request_error
                ? `The pull request was not opened: ${esc(push.pull_request_error)}`
                : (push.pushed ? 'The branch was pushed, but no pull request was asked for.' : (!row.pull_request ? 'This task did not ask for a pull request.' : 'The task did not reach the push.'));
            const prompt = encodeURIComponent(row.prompt || '');
            const pushed = pushedBranch(result);
            // The branch is there already: the pull request opens from it, not from a whole new task.
            if (push.pull_request_error && pushed && pushed.open) {
                return `<p class="c4-muted">${why}</p><p class="c4-muted">Branch: ${branchLink(pushed)}</p><p><a class="c4-opill c4-opill-primary" href="${esc(pushed.open)}" rel="noopener noreferrer">${icon('<path d="M6 3v12a3 3 0 0 0 3 3h6"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="6" r="3"/>')}<span>Open it from the branch</span></a></p>`;
            }
            return `<p class="c4-muted">${why}</p>${pushed ? `<p class="c4-muted">Branch: ${branchLink(pushed)}</p>` : ''}<p><a class="c4-opill" href="/run?prompt=${prompt}&repo=${encodeURIComponent(row.repo || '')}&push=1&pull_request=1">${icon('<path d="M6 3v12a3 3 0 0 0 3 3h6"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="6" r="3"/>')}<span>Start one with a pull request</span></a></p>`;
        }
        const pr = await github.pullRequest(href);
        const stateWord = pr.problem ? 'Not read' : (pr.state === 'merged' ? 'Merged' : pr.state === 'closed' ? 'Closed' : 'Open');
        // The deploy: the service's own /release.json, the same signal `ovhost status` reads (Codes C9c).
        const deploy = asObject(pr.deploy) || {};
        const deployWord = ({ deployed: 'Deployed', pending: 'Not live yet', waiting: 'Waiting for the merge', unknown: 'Not read' })[deploy.state] || 'Not read';
        const deployKind = deploy.state === 'deployed' ? 'ok' : (deploy.state === 'pending' ? 'open' : 'skip');
        const deployNote = deploy.state === 'deployed'
            ? `release ${esc(String(deploy.release || '').slice(0, 12))}${deploy.booted_at ? `, booted ${esc(age(deploy.booted_at))}` : ''}`
            : (deploy.detail ? esc(deploy.detail) : (deploy.service ? esc(deploy.service) : ''));
        const stateKind = pr.problem ? 'skip' : (pr.state === 'merged' ? 'ok' : pr.state === 'closed' ? 'bad' : 'open');
        return `<div class="c4-rows"><div class="c4-row c4-row-flat"><span class="c4-row-dot c4-dot-${stateKind}" aria-hidden="true"></span><span class="c4-row-label">Pull request #${esc(pr.number || '')}</span><span class="c4-row-note">${esc(pr.title || `${pr.owner || ''}/${pr.name || ''}`)}</span>${pill(stateWord, stateKind)}</div>
<div class="c4-pr-actions"><a class="c4-opill c4-opill-primary" href="${esc(href)}" rel="noopener noreferrer">${icon('<path d="M14 3h7v7M21 3l-9 9"/><path d="M19 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h5"/>')}<span>Open on GitHub</span></a>${pr.branch ? `<span class="c4-chip">${esc(pr.branch)} to ${esc(pr.base || 'base')}</span>` : ''}</div>
${pr.problem ? `<p class="c4-hint">${esc(pr.problem.detail)}</p>` : `<dl class="c4-facts"><div><dt>CI</dt><dd>${pill(pr.ci || 'No checks reported', pr.ci === 'Passed' ? 'ok' : pr.ci === 'Failed' || pr.ci === 'Errored' ? 'bad' : 'skip')}</dd></div><div><dt>Merge</dt><dd>${pill(pr.merge || 'Open', pr.state === 'merged' ? 'ok' : pr.merge === 'Has conflicts' ? 'bad' : 'skip')}</dd></div><div><dt>Deploy</dt><dd>${pill(deployWord, deployKind)}${deployNote ? ` <span class="c4-hint">${deployNote}</span>` : ''}</dd></div><div><dt>Checked</dt><dd>${esc(age(pr.checked_at))}</dd></div></dl>`}</div>`;
    };

    // ── The conductor (C9b) ─────────────────────────────────────────────────────────────────────────────────────
    /** The price line a "who leads" choice carries: known plans and keys say what they use, never an invented number. */
    function priceLine(agentId, modelId) {
        const offer = (harnesses?.list?.() || []).find((a) => a.id === agentId);
        if (!offer) return 'uses your own account';
        const agent = (offer.agents || []).find((a) => a.model === modelId) || (offer.agents || [])[0];
        const out = agent && agent.price_per_1k_tokens ? Number(agent.price_per_1k_tokens.output_usd) : 0;
        if (out > 0) return `$${out.toFixed(out < 0.01 ? 4 : 2)} per 1k output tokens`;
        const amount = offer.price ? Number(offer.price.amount_usd) : 0;
        if (amount > 0) return `$${amount} per ${offer.price.unit || 'run'}`;
        return 'included in your plan';
    }
    /** The person's saved "Who leads your tasks" as `agent|model`, or '' for the default. */
    const savedLead = (settings) => (settings && settings.conductor_agent ? `${settings.conductor_agent}|${settings.conductor_model || ''}` : '');
    /** The saved lead's name, as the composer's first option says it ("Claude Code on Opus" for the default). */
    function savedLeadName(settings, catalog = null) {
        const chosen = savedLead(settings);
        const c = chosen && models.choices(harnesses, catalog).find((x) => x.value === chosen);
        return c ? c.label : 'Claude Code on Opus';
    }
    /**
     * Every harness and model a conductor may lead with, with what the person's machines say and its price.
     * `select` marks the saved choice (Settings); the composer passes false, because its first option already
     * means "my setting". Nothing is preselected for the default, so saving Settings untouched keeps following it.
     */
    function leadChoices(settings, aware, catalog = null, select = true) {
        const chosen = select ? savedLead(settings) : '';
        return models.choices(harnesses, catalog).slice(1).map((c) => {
            const info = aware.get(String(c.agent));
            const price = c.detail || priceLine(c.agent, c.model);
            const attrs = optionAttrs({ ...(info || {}), desc: [info && info.desc, price].filter(Boolean).join(' · ') });
            return `<option value="${esc(c.value)}"${chosen && chosen === c.value ? ' selected' : ''}${attrs}>${esc(`${c.label} — ${price}`)}</option>`;
        }).join('');
    }
    const conductorState = (row) => (['queued', 'placed', 'running'].includes(row.state)
        ? (row.state === 'queued' ? 'Getting ready' : 'Working')
        : row.outcome === 'stopped' ? 'Stopped' : row.outcome === 'unfinished' ? 'Needs you' : 'Waiting for you');
    const conductorKind = (row) => (row.outcome === 'stopped' ? 'bad' : row.outcome === 'unfinished' ? 'bad' : ['queued', 'placed', 'running'].includes(row.state) ? 'open' : 'ok');

    /** One stored session line, as the transcript shows it (the same shape public/js/c4.js draws live). */
    const lineText = (l) => {
        const b = l.body || {};
        if (typeof b === 'string') return b;
        if (b.t === 'tool') return `calls ${b.name || ''} ${String((b.input && (b.input.command || b.input.file_path)) || b.what || '')}`.trim();
        if (b.t === 'tool_result') return `  ${b.ok === false ? '✗' : '·'} ${String(b.output || '').split('\n')[0]}`;
        if (b.t === 'done') return `done${b.ok === false ? ' (failed)' : ''}: ${String(b.text || '').split('\n')[0].slice(0, 300)}`;
        return String(b.text || b.message || '').split('\n')[0].slice(0, 300);
    };

    /** One turn: what the person said, and what the turn answered. The first turn is the hand-over brief. */
    const turnRow = (m, taskId) => {
        const word = { queued: 'Waiting', running: 'Working', done: 'Answered', failed: "Didn't finish", stopped: 'Stopped' }[m.state] || m.state;
        const kind = m.state === 'done' ? 'ok' : m.state === 'failed' ? 'bad' : m.state === 'running' ? 'open' : 'skip';
        const files = (m.attachments || []).length
            ? `<p class="c4-turn-files">${m.attachments.map((a) => `<a class="c4-chip" href="/api/v1/tasks/${encodeURIComponent(taskId)}/messages/${encodeURIComponent(m.id)}/attachments/${m.attachments.indexOf(a)}" rel="noopener">${esc(a.name)}</a>`).join('')}</p>`
            : '';
        const answer = m.result && m.result.summary ? `<pre class="c4-turn-answer" tabindex="0">${esc(m.result.summary)}</pre>` : '';
        const error = m.error ? `<p class="c4-turn-error">${reasonWords(m.error, '')}</p>${reasonDetails(m.error)}` : '';
        // Which agent answered: said on every turn once the conversation has more than one (the failover).
        const ranOn = m.agent && (m.agent !== 'claude-code' || m.switch_note)
            ? `<span class="c4-chip c4-turn-agent">${esc(m.agent_name || m.agent)}${m.model ? ` · ${esc(modelLabel(m.model))}` : ''}</span>` : '';
        const switched = m.switch_note ? `<p class="c4-turn-switch">${icon('<path d="M4 8h13l-3-3M20 16H7l3 3"/>')}<span>${esc(m.switch_note)}</span></p>` : '';
        return `<li class="c4-turn c4-turn-${esc(m.state)}">${switched}<div class="c4-turn-head"><span class="c4-turn-who">${m.n === 1 ? 'Hand-over brief' : esc(`You · turn ${m.n}`)}</span><span class="c4-turn-tags">${ranOn}${pill(word, kind)}</span></div><div class="c4-turn-text">${esc(m.prompt)}</div>${files}${answer}${error}</li>`;
    };

    /** One waiting approval: the command the person reads, and the two answers. */
    const approvalCard = (a, action) => `<div class="c4-approval"><div class="c4-approval-head"><span class="c4-row-label">${esc(a.tool || 'a tool')}</span><span class="c4-muted">asked ${esc(age(a.created_at))}</span></div><code class="c4-approval-cmd" tabindex="0">${esc(a.summary || 'a tool wants to run')}</code>${a.task_prompt ? `<p class="c4-approval-task">on ${esc(String(a.task_prompt).split('\n')[0].slice(0, 120))}</p>` : ''}<form class="c4-approval-actions" method="post" action="${esc(action)}"><button class="c4-opill c4-opill-primary" name="decision" value="allow" type="submit">Allow</button><button class="c4-opill" name="decision" value="deny" type="submit">Deny</button></form></div>`;

    /** The conductor's page: its turns, what needs the person, and the box that writes the next turn. */
    async function conductorPage(req, res, row, machineLabel) {
        const view = await conductor.view(row);
        const last = await db.maybe('SELECT max(seq) AS seq FROM codes_session_lines WHERE task_id = $1', [row.id]);
        const lastSeq = last && last.seq != null ? Number(last.seq) : 0;
        const live = ['queued', 'placed', 'running'].includes(row.state);
        // Nothing is streaming between turns, so the last turn's lines are read here: the person can see what it did.
        const recent = live ? [] : await db.many('SELECT body FROM codes_session_lines WHERE task_id = $1 ORDER BY seq DESC LIMIT 60', [row.id]);
        const lastLines = recent.reverse().map(lineText).filter(Boolean).join('\n');
        const api = `/api/v1/tasks/${encodeURIComponent(row.id)}`;
        const pending = view.approvals || [];
        const turns = (view.messages || []).map((m) => turnRow(m, row.id)).join('');
        const approvals = pending.length
            ? `<section class="c4-card c4-approvals" id="approvals"><div class="c4-card-head"><h2>Needs you</h2><span class="c4-muted">Your orchestrator is waiting</span></div>${pending.map((a) => approvalCard(a, `/tasks/${encodeURIComponent(row.id)}/approvals/${encodeURIComponent(a.id)}`)).join('')}</section>`
            : '';
        // Usage (the failover): each agent of the chain, how full it is, and which one the next turn takes.
        const usage = view.usage;
        const chainRows = usage && usage.chain && usage.chain.length ? usage.chain.map((u, i) => {
            const [label, tone] = CHAIN_STATE[u.state] || CHAIN_STATE.unknown;
            const meter = u.pct != null ? usageMeter({ name: u.window, pct: u.pct, resets_at: u.resets_at }) : '';
            const next = usage.next && usage.next.agent === u.agent && (usage.next.model || null) === (u.model || null);
            return `<li class="c4-row c4-fleet-row${next ? ' c4-chain-next' : ''}"><span class="c4-row-dot${u.state === 'ok' ? ' c4-dot-ok' : ['full', 'login'].includes(u.state) ? ' c4-dot-bad' : ''}" aria-hidden="true"></span><span class="c4-row-label">${esc(u.name)}${u.model ? ` · ${esc(modelLabel(u.model))}` : ''}</span><span class="c4-row-note">${i === 0 ? 'its own agent' : `fallback ${i}`}${next ? ' · <b>takes the next turn</b>' : ''}</span>${pill(label, tone)}${meter ? `<div class="c4-fleet-windows">${meter}</div>` : ''}</li>`;
        }).join('') : '';
        const usageCard = chainRows ? `<section class="c4-card c4-conductor-usage" aria-labelledby="c4-usage-h"><div class="c4-card-head"><h2 id="c4-usage-h">Usage</h2><a href="/settings#conductor">${usage.fallbacks ? 'Fallbacks' : 'Add a fallback'}</a></div><ul class="c4-rows c4-fleet">${chainRows}</ul>${usage.note ? `<p class="c4-hint c4-usage-note">${esc(usage.note)}</p>` : ''}${usage.fallbacks ? `<p class="c4-hint">At ${esc(usage.switch_pct)}% of any window the next turn moves to the first fallback with room, and comes back once the window frees.</p>` : `<p class="c4-hint">No fallback yet. <a href="/settings#conductor">Pick one</a>, and when ${esc(usage.chain[0].name)} nears its limit your conductor carries on with it instead of stopping.</p>`}</section>` : '';
        const outcome = row.outcome === 'unfinished' || row.outcome === 'stopped'
            ? `<div class="c4-outcome"><span class="c4-obadge" aria-hidden="true">${icon('<path d="m18 6-12 12M6 6l12 12"/>')}</span><div class="c4-outcome-copy"><b>${row.outcome === 'stopped' ? 'Stopped' : 'The last turn did not finish'}</b><span>${esc(row.outcome_note || row.error || 'Write a message to carry on.')}</span></div></div>` : '';
        const transcript = `<section class="c4-card c4-transcript" data-c4-conductor-stream="${esc(`${api}/events?last_event_id=${lastSeq}`)}" data-task="${esc(row.id)}" data-started-at="${esc(row.started_at || row.created_at || '')}" data-c4-conductor="${live ? 'live' : 'idle'}"><div class="c4-card-head"><h2>${live ? 'This turn, live' : 'The last turn'}</h2><span class="c4-muted" data-live-label>${live ? 'Connecting…' : 'Nothing is running'}</span></div><pre class="c4-log" data-task-log aria-live="polite" tabindex="0">${esc(lastLines)}</pre></section>`;
        // The session's message box is the shared composer (openvibe-shared 4.215.0, preset agent): its model is the
        // mode chip, so the picker's who goes with the form and the JSON send, and the turn runs on the model chosen.
        const modelOptions = row.agent === 'claude-code'
            ? MODELS.map(([id, label]) => [`${row.agent}|${id}`, label])
            : [[`${row.agent}|${row.model || ''}`, row.model || 'its default model']];
        const whoValue = `${row.agent}|${row.model || ''}`;
        const composer = row.outcome === 'stopped' ? '' : `<section class="c4-card c4-conductor-composer"><form method="post" action="/tasks/${encodeURIComponent(row.id)}/messages" enctype="multipart/form-data" data-c4-conductor-form data-ovc-compose data-ovc-preset="agent" data-c4-model-options="${esc(JSON.stringify(modelOptions))}" data-c4-model-value="${esc(whoValue)}" data-conductor-api="/api/v1/conductor/${encodeURIComponent(row.id)}/messages"><label for="c4-message">${live ? 'Say something: it is the next turn' : 'What next?'}</label><textarea id="c4-message" name="text" rows="3" maxlength="16000" placeholder="Tell your orchestrator what to do next, or ask what it is doing"></textarea><div class="c4-conductor-actions"><div data-c4-upload></div><noscript><label class="c4-file">Attach files<input type="file" name="files" multiple></label></noscript><button class="c4-button" type="submit">Send</button></div><p class="c4-hint">Up to 10 files, 20 MB each, 50 MB together. Programs cannot be attached.</p><div data-c4-upload-progress></div><p class="c4-hint" data-c4-message-status role="status">${live ? 'A message waits until the current turn ends; it is not lost.' : ''}</p></form></section>`;
        const content = `${outcome}<section class="c4-card c4-conductor-head"><div class="c4-task-heading"><div class="c4-task-title-wrap"><h1>Orchestrator</h1></div><span class="c4-status c4-${esc(row.state)}">${esc(conductorState(row))}</span></div><div class="c4-chips" aria-label="Conductor details"><span class="c4-chip">${esc(row.folder || 'a folder')}</span><span class="c4-chip">${esc(row.agent === 'claude-code' ? modelLabel(row.model) : (row.model || 'its default model'))}</span><span class="c4-chip">safety: ${esc(row.safety || 'ask')}</span><span class="c4-chip">${esc(machineLabel || 'your machine')}</span></div><p class="c4-hint">One long session on your own machine, on the agent you chose and your own login. Each message is the next turn of the same conversation; it hands the work to your other agents through the Codes tools.</p></section>${approvals}${usageCard}<section class="c4-card c4-turns"><div class="c4-card-head"><h2>Turns</h2><span class="c4-muted">${(view.messages || []).length} so far</span></div>${turns ? `<ol class="c4-turn-list">${turns}</ol>` : '<div class="c4-emptyline">Its first turn is starting.</div>'}</section>${transcript}${composer}`;
        page(req, res, 'Orchestrator', wrap(content), { styles: ['ov-composer.css'], sharedScripts: ['agent-session.js', 'ov-composer.js'], scripts: ['js/composer.js'] });
    }

    // ── The front door (a visitor): what Codes is, shown rather than told ──
    // The owner, 10-31: the empty "Running" and "Recent tasks" panels made the site look unfinished. A visitor gets the
    // product: one conversation where an agent hands over to another, every agent in the catalogue, your own plans and
    // keys, your machine or ours, the conductor, and the questions people ask. The composer stays: it is the start.
    function visitorHome() {
        const agents = (harnesses?.list?.() || []);
        const thread = `<div class="c4-demo" aria-label="An example conversation">
<p class="c4-demo-you">Add a dark mode switch to the settings page, with a test.</p>
<div class="c4-demo-agent"><span class="c4-demo-face" aria-hidden="true">CC</span><div><b>Claude Code</b><span class="c4-demo-meta">Worked 3 min · 14 steps · read, edit, run</span><p>Added the switch to <code>settings.js</code>, saved the choice per person, and wrote <code>settings.test.js</code>. Two of three tests pass.</p></div></div>
<p class="c4-demo-hand" role="note">Codex took over: Claude Code hit its plan limit</p>
<div class="c4-demo-agent"><span class="c4-demo-face is-cx" aria-hidden="true">CX</span><div><b>Codex</b><span class="c4-demo-meta">Worked 1 min · 6 steps · picked up the diff</span><p>Fixed the failing case (the saved choice loaded after first paint).</p></div></div>
<div class="c4-demo-result"><b>PR #42</b><span>3 files · +84 −12</span><span class="c4-demo-ok">CI passed</span><span class="c4-demo-ok">Deployed</span></div>
</div>`;
        const composer = `<section class="c4-card c4-composer c4-composer-front"><form method="post" action="/start"><label for="c4-prompt">What should an agent do?</label><textarea id="c4-prompt" name="prompt" placeholder="Describe the change, question or fix" required></textarea><div class="c4-composer-foot"><span class="c4-muted">Free with your own plans and keys. Sign in to start.</span><button class="c4-button" type="submit">Start a task</button></div></form></section>`;
        return `${showcase.hero({
            eyebrow: 'OpenVibe.Codes · alpha',
            title: 'Run coding agents such as Claude Code and Codex', accent: 'in one conversation, using your existing account or API key.',
            lede: 'Claude Code, Codex, OpenCode, Command Code, Muse Code, DeepSeek and models you run yourself, in one conversation. Bring the plans and keys you already pay for, run on your computer or ours, and follow the work from your phone.',
            actions: [{ label: 'Start a task', href: '#c4-prompt', primary: true }, { label: 'How it works', href: '#how' }],
            note: 'Open source (AGPL-3.0). No fee on your own plans and keys.',
            aside: { html: thread },
        })}
${composer}
${showcase.steps({ id: 'how', title: 'How it works', items: [
            { title: 'Say what you want', text: 'A change, a question or a fix, in plain words, on any screen.' },
            { title: 'Pick who works on it', text: 'Auto, or any agent and its model, with how hard it should think on each turn.' },
            { title: 'It runs where you choose', text: 'Your own computer, paired with one command, with your tools and logins. A hosted sandbox is coming.' },
            { title: 'Watch, approve, ship', text: 'Every step as it happens, the diff, the tests, page shots, then the pull request with CI and the deploy.' },
        ] })}
${agents.length ? showcase.features({ id: 'agents', title: 'Every agent you use', lede: `${agents.length} agents in the catalogue. When one stops or hits its limit, the next picks up with the diff and a summary.`, items: agents.map((o) => ({ title: o.name, text: [o.provider, ...(o.capabilities ? Object.keys(o.capabilities).filter((k) => o.capabilities[k] === true).slice(0, 2) : [])].filter(Boolean).join(' · '), href: `/harnesses#${o.id}` })) }) : ''}
${showcase.features({ id: 'yours', title: 'Your plans, your keys, your machine', items: [
            { title: 'Your subscriptions', text: 'Sign in with the Claude, ChatGPT, OpenCode or Command Code plan you already have. No key of ours and no fee.' },
            { title: 'Your keys', text: 'Saved once in OpenVibe AI and used by every OpenVibe site. Never shown again, never sent anywhere else.' },
            { title: 'Your computer', text: 'Pair it once from openvibe.network. Tasks run there with your own tools, and your logins never leave it.', href: '/run' },
            { title: 'Costs you can follow', text: 'Every turn shows its tokens, what came from cache and who paid, on openvibe.report.' },
        ] })}
${showcase.features({ id: 'conductor', title: 'A conductor for the big jobs', lede: 'One long session on the agent you choose plans the work, hands the parts to other agents in parallel, reads what they did, and asks you before anything risky.', items: [
            { title: 'Plans, then delegates', text: 'Backend to one agent, tests to another, docs to a third, at the same time.' },
            { title: 'Asks before it acts', text: 'Pushing, deleting or spending waits for your Allow in the app.' },
            { title: 'Remembers the thread', text: 'One long conversation you can pick up from any device.' },
        ] })}
${showcase.faq({ items: [
            ['Do I need an OpenVibe key?', 'No. Codes runs on the plans and keys you already have. An OpenVibe key is there for people who want one bill, with a small fee.'],
            ['Where does my code run?', 'On a computer you pair, with your own tools. A hosted sandbox is coming for people without one.'],
            ['Can I switch agents in the middle?', 'Yes. Any turn can name another agent; it picks up the diff and a summary of the conversation so far.'],
            ['Is it open source?', 'Yes, AGPL-3.0, with the command-line harness you can run on its own.'],
        ] })}`;
    }

    // ── Home ────────────────────────────────────────────────────────────────────────────────────────────────────
    r.get('/', async (req, res) => {
        const rows = await ownTasks(req, 8);
        const signedIn = !!viewer(req);
        const settings = signedIn ? await userSettings.get(req.viewer.subject) : null;
        const waiting = signedIn ? await approvals.inbox(req.viewer.subject) : [];
        const conductors = rows.filter((x) => x.kind === 'conductor');
        const repos = signedIn ? await recentRepos(req) : [];
        const agentOptions = (harnesses?.list?.() || []).map((a) => `<option value="${esc(a.id)}"${settings && settings.default_agent === a.id ? ' selected' : ''}>${esc(a.name)}</option>`).join('');
        const saved = repos.map((repo) => `<a class="c4-chip" href="/?repo=${encodeURIComponent(repo.url)}#c4-prompt" data-c4-saved-repo="${esc(repo.url)}">${icon('<path d="M4 4h16v16l-8-4-8 4z"/>')}${esc(repo.full_name)}</a>`).join('');
        const content = `${header(signedIn ? 'Home' : 'Every coding agent. One place.', signedIn ? '' : 'Your keys, your machines. Tell an agent what to do and follow the work from your phone.')}
<section class="c4-card c4-composer"><form method="post" action="/start"><label for="c4-prompt">What should an agent do?</label><textarea id="c4-prompt" name="prompt" placeholder="Describe the change, question or fix" required></textarea><div class="c4-controls"><label class="c4-field-repo">Project<input type="url" name="repo" value="${esc(String(req.query.repo || ''))}" placeholder="Paste a repository URL" autocomplete="url" data-ov-combo="/api/v1/me/repos" data-ov-combo-create="/api/v1/repos"></label><label>Agent <select name="agent"><option value="">Auto</option>${agentOptions}</select></label><div data-ov-machines data-needs="worker" data-name="machine" data-auto-label="Auto" data-value="${esc(req.query.machine || settings?.default_machine || '')}"></div><label>Cost cap <select name="cap"><option>$1.00</option><option>$5.00</option></select></label><button class="c4-button" type="submit">Start a task</button></div><p class="c4-hint">Run places the task on one of your own machines; the machine and agent you pick are saved as your defaults.<span class="c4-hint-status" data-c4-repo-status role="status"></span></p>${saved ? `<div class="c4-chips c4-saved" aria-label="Saved repositories">${saved}</div>` : ''}</form></section>
<div class="c4-grid"><section class="c4-card"><div class="c4-card-head"><h2>Running</h2><a href="/tasks?state=running">All tasks</a></div>${rows.filter((x) => !['done', 'succeeded', 'failed', 'cancelled'].includes(x.state)).slice(0, 4).map(rowHtml).join('') || kit.empty({ icon: 'task', title: 'Nothing is running', text: 'Start a task above and follow it here.', action: { href: '/#c4-prompt', label: 'Start a task', icon: 'plus' } })}</section><section class="c4-card"><div class="c4-card-head"><h2>Needs you</h2>${waiting.length ? '<a href="/approvals">The inbox</a>' : ''}</div><p class="c4-sub">Approvals and questions</p>${waiting.length ? waiting.slice(0, 3).map((a) => `<a class="c4-task" href="/approvals"><span class="c4-status-dot c4-running" aria-label="Waiting"></span><span class="c4-task-title">${esc(a.tool || 'a tool')}</span><span class="c4-task-meta">${esc(String(a.summary || '').slice(0, 120))}</span></a>`).join('') : kit.empty({ icon: 'check', title: 'Nothing needs your attention', text: 'Approvals and questions from an agent appear here.', action: { href: '/tasks', label: 'View tasks', icon: 'list' } })}</section></div>
${signedIn ? `<section class="c4-card c4-conductor-cta"><div class="c4-card-head"><h2>Your orchestrator</h2><a href="/conductor">${conductors.length ? 'Open' : 'Set it up'}</a></div><p class="c4-muted">One long session on the agent you choose, on your own machine, carrying the plan forward and handing the work to your other agents. Each message you send is its next turn${conductors.length ? `: ${conductors.length} running or waiting` : ''}.</p><p><a class="c4-button" href="/conductor">${conductors.length ? 'Open your orchestrator' : 'Start your orchestrator'}</a></p></section>` : ''}
<section class="c4-card"><div class="c4-card-head"><h2>Recent tasks</h2><a href="/tasks">View all</a></div>${rows.slice(0, 5).map(rowHtml).join('') || kit.empty({ icon: 'task', title: 'No tasks yet', text: 'Tell an agent what to do above; its work shows up here.', action: { href: '/#c4-prompt', label: 'Start a task', icon: 'plus' } })}</section>
${signedIn ? '' : `<section class="c4-reasons"><h2>Built for the way you work</h2><div class="c4-grid">${[['Any agent', 'Bring a key or plan. Auto picks a good fit and can hand over when one gets stuck.'], ['Your computer or ours', 'Pair your computer with one command. A hosted sandbox is coming soon.'], ['Proof you can inspect', 'See the changes, tests, screenshots and review before you approve.'], ['A cost you can follow', 'Track task costs and plan limits. Set caps that stop with a wrap-up.']].map(([a, b]) => `<article><h3>${a}</h3><p>${b}</p></article>`).join('')}</div></section>`}`;
        if (!signedIn) return page(req, res, null, wrap(visitorHome()), { index: true, agent: true, styles: [showcase.STYLESHEET], jsonLd: homeJsonLd(config) });
        page(req, res, null, wrap(content), {});
    });

    /**
     * The composer's first step: the pickers are saved for this person, then Run's own form opens with the task
     * prefilled. Saving is best effort — a picker that cannot be saved must not stop the task.
     */
    r.post('/start', form, async (req, res) => {
        if (!sameOrigin(req)) return res.status(403).type('text/plain').send('Cross-site form posts are refused.\n');
        const b = req.body || {};
        if (viewer(req) && (b.machine || b.agent)) {
            try {
                await userSettings.save(req.viewer.subject, {
                    ...(b.machine ? { default_machine: b.machine } : {}),
                    ...(b.agent ? { default_agent: b.agent } : {}),
                });
            } catch (e) { /* a picker that cannot be saved does not stop the task */ }
        }
        const q = new URLSearchParams();
        for (const key of ['prompt', 'repo', 'agent']) if (b[key]) q.set(key, String(b[key]).slice(0, key === 'prompt' ? 16000 : 300));
        return res.redirect(303, `/run${q.toString() ? `?${q}` : ''}`);
    });

    r.get('/tasks', async (req, res) => {
        // ?archived=1: only the conversations the person archived out of the rail (server/http/chat.js), to open again.
        const archived = String(req.query.archived || '') === '1';
        // The words go to the database now: a NUL (?q=%00) is no text there and failed the page with a 500, so it is
        // dropped, and the search answers like any other word that matches nothing.
        const q = String(req.query.q || '').replace(/\u0000/g, '').trim().toLowerCase().slice(0, 200);
        const PAGE = 100;
        const filtered = await ownTasks(req, PAGE, { archived, q });
        // Every link of this page keeps the archived filter: clearing a search stays in the archive.
        const home = archived ? '/tasks?archived=1' : '/tasks';
        const isDone = (x) => ['done', 'succeeded', 'cancelled'].includes(x.state);
        const groups = [
            ['Running', filtered.filter((x) => !isDone(x) && x.state !== 'failed')],
            ['Needs you', []],
            ['Done', filtered.filter(isDone)],
            ["Didn't finish", filtered.filter((x) => x.state === 'failed')],
        ];
        const taskList = filtered.length ? groups.filter(([, items]) => items.length).map(([label, items]) => `<section class="c4-card"><div class="c4-card-head"><h2>${label}</h2></div>${items.map(rowHtml).join('')}</section>`).join('') : `<div class="c4-card">${kit.empty({ icon: q ? 'search' : 'task', title: q ? 'No matching tasks' : 'No tasks yet', text: q ? 'Try another word, or clear the search.' : 'Tell an agent what to do and its work appears here.', action: q ? { href: home, label: 'Clear search', icon: 'close' } : { href: '/#c4-prompt', label: 'Start a task', icon: 'plus' } })}</div>`;
        const more = filtered.length >= PAGE ? `<p class="c4-hint">The latest ${PAGE} are shown: search to find an older one.</p>` : '';
        const search = `<form class="c4-search" method="get">${archived ? '<input type="hidden" name="archived" value="1">' : ''}<label for="task-search">Search your ${archived ? 'archived ' : ''}tasks</label><input id="task-search" name="q" value="${esc(q)}" placeholder="Search by task, project or agent"><button class="c4-button c4-button-light">Search</button></form>`;
        const lede = archived ? '<p class="c4-hint">Out of your list, not deleted. Open one and choose Unarchive, or write to it, to bring it back.</p>' : '';
        const content = `${header(archived ? 'Archived' : 'Tasks')}${viewer(req) ? `${lede}${search}${archived && !filtered.length && !q ? `<div class="c4-card">${kit.empty({ icon: 'task', title: 'Nothing archived', text: 'Archive a conversation from its panel to take it out of your list.', action: { href: '/', label: 'Back to your conversations' } })}</div>` : `${taskList}${more}`}` : signIn(req)}`;
        // The rail's Archived row is where this page is (chat.js railHtml): its address carries the filter.
        page(req, res, archived ? 'Archived' : 'Tasks', wrap(content), archived ? { here: home } : {});
    });

    r.get('/tasks/:id', async (req, res) => {
        if (!viewer(req)) return page(req, res, 'Task', wrap(`${header('Task')}${signIn(req)}`));
        if (!safeId(req.params.id)) return res.status(404).send('Not found');
        const row = await db.maybe('SELECT * FROM run_tasks WHERE id = $1 AND subject = $2', [req.params.id, req.viewer.subject]);
        if (!row) return res.status(404).send('Not found');
        // A conductor is not a coding task: its page is its conversation, not a diff.
        if (row.kind === 'conductor') {
            let label = null;
            if (row.machine) {
                const known = await machinesOf(req, res);
                const hit = (known.machines || []).find((m) => m.id === row.machine || m.node_id === row.machine);
                label = hit ? (hit.name || hit.node_id) : (/^lnk_/.test(row.machine) ? 'your machine' : row.machine);
            }
            return await conductorPage(req, res, row, label);
        }
        const live = ['queued', 'placed', 'running'].includes(row.state);
        const attempts = tasks?.attempts ? await tasks.attempts.list(row.id) : [];
        const attemptItems = attempts.map((attempt) => {
            const item = tasks.attempts.present(attempt);
            return `<li class="c4-attempt" data-attempt-n="${Number(item.n)}">Attempt ${Number(item.n)} · ${esc(item.agent || 'Auto')} · ${esc(item.end_why || item.state || 'Queued')}</li>`;
        }).join('');
        // The machine the task ran on, in the person's own words when their list knows it: never a bare principal id.
        let machineName = attempts.map((a) => a.machine).filter(Boolean).at(-1) || null;
        if (machineName) {
            const known = await machinesOf(req, res);
            const hit = (known.machines || []).find((m) => m.id === machineName || m.node_id === machineName);
            machineName = hit ? (hit.name || hit.node_id || 'Your machine') : (/^lnk_/.test(machineName) ? 'Your machine' : machineName);
        }
        const taskApi = `/api/v1/tasks/${encodeURIComponent(row.id)}`;
        const events = `${taskApi}/events`;
        const prompt = encodeURIComponent(row.prompt || '');
        const retry = `/run?prompt=${prompt}&repo=${encodeURIComponent(row.repo || '')}&agent=${encodeURIComponent(row.agent || '')}`;
        const switchAgent = `/run?prompt=${prompt}&repo=${encodeURIComponent(row.repo || '')}`;
        const progress = live ? `<button class="c4-progress-toggle" type="button" aria-expanded="false" aria-controls="live-content"><span data-progress-title>Working on your task</span><span class="c4-progress-meta"><span data-progress-steps>0 steps</span> · <span data-progress-time>now</span></span><span aria-hidden="true">⌄</span></button>` : '';
        const proofItems = tasks?.proof ? tasks.proof.present(await tasks.proof.list(row.id)) : [];
        const resultNow = asObject(row.result) || {};
        const hasChanges = (Array.isArray(resultNow.files) && resultNow.files.length > 0) || typeof resultNow.patch === 'string' || !!pushedBranch(resultNow);
        // A finished task opens on what it proved; a running one opens on its live lines.
        const preferredTab = live ? 'live' : (proofItems.length ? 'proof' : (hasChanges ? 'changes' : 'live'));
        const proofPanel = proofItems.length
            ? `<ul class="c4-rows">${proofItems.map(proofRow).join('')}</ul><p class="c4-hint">Proof, not promises: the tests the change reached, the pages it touched, the diff, and a second model's opinion.</p>`
            : `<p class="c4-muted">${live ? 'The proof is collected when the task ends: its tests, its pages, its diff and a second opinion.' : 'This task has no proof: it ended before proof was collected.'}</p>`;
        const prPanel = await pullRequestPanel(row);
        const content = `<section class="c4-card c4-task-detail" data-task-api="${esc(taskApi)}" data-retry-url="${esc(retry)}" data-switch-url="${esc(switchAgent)}">${outcomeRow(row)}<div class="c4-task-heading"><div class="c4-task-title-wrap"><h1 class="c4-brief" data-brief>${esc(row.prompt || 'Task')}</h1><button class="c4-brief-expand" type="button" hidden>Show the whole brief</button></div>${row.outcome === 'unfinished' || row.error ? '' : stateChip(row.state)}</div>${taskChips(row, machineName)}${progress}<nav class="c4-tabs" aria-label="Task details" data-ov-scroll="strip">${[['live', 'Live'], ['changes', 'Changes'], ['proof', 'Proof'], ['pull-request', 'Pull request']].map(([id, label]) => `<a href="#${id}" role="tab" aria-selected="${id === preferredTab}" data-c4-tab="${id}">${label}</a>`).join('')}</nav><section id="live" class="c4-panel" role="tabpanel"><div id="live-content" class="c4-progress-content" data-c4-stream="${esc(events)}" data-task="${esc(row.id)}" data-started-at="${esc(row.started_at || row.created_at || '')}" data-live="${live ? 'true' : 'false'}"><div class="c4-progress-inner"><p data-live-label>${live ? 'Connecting to the live task…' : 'This task has finished.'}</p><ol class="c4-attempts" data-c4-attempts aria-live="polite">${attemptItems}</ol><pre class="c4-log" data-task-log aria-live="polite" hidden></pre></div></div></section><section id="changes" class="c4-panel" role="tabpanel">${changesPanel(row)}</section><section id="proof" class="c4-panel" role="tabpanel">${proofPanel}</section><section id="pull-request" class="c4-panel" role="tabpanel">${prPanel}</section>${live ? `<div class="c4-actions"><form method="post" action="/run/tasks/${encodeURIComponent(row.id)}/cancel"><button class="c4-button c4-button-light">Stop task</button></form></div>` : ''}</section>`;
        page(req, res, 'Task', wrap(content));
    });

    // ── The conductor's pages (C9b): start one, write to it, answer what it asks ────────────────────────────────
    r.get(['/conductor', '/orchestrator'], async (req, res) => {
        if (!viewer(req)) return page(req, res, 'Orchestrator', wrap(`${header('Orchestrator')}${signIn(req)}`));
        const settings = await userSettings.get(req.viewer.subject);
        const mine = await machinesOf(req, res);
        // The folders this person's machines have worked in, newest first: the choices beside the typed path.
        const folders = await db.many(
            `SELECT folder, machine, max(created_at) AS at, max(kind) AS last_kind FROM run_tasks
              WHERE subject = $1 AND folder IS NOT NULL
              GROUP BY folder, machine ORDER BY at DESC LIMIT 40`, [req.viewer.subject],
        );
        const machineName = new Map((mine.machines || []).map((m) => [m.id, m.name || m.node_id || m.id]));
        const folderChoices = folders.map((f) => `<option value="${esc(f.folder)}" data-machine="${esc(f.machine || '')}">${esc(f.folder)}${f.machine ? ` · ${esc(machineName.get(f.machine) || f.machine)}` : ''}</option>`).join('');
        const existing = await db.many("SELECT * FROM run_tasks WHERE subject = $1 AND kind = 'conductor' ORDER BY created_at DESC LIMIT 4", [req.viewer.subject]);
        const list = existing.map((row) => `<a class="c4-task" href="${taskHref(row)}"><span class="c4-status-dot c4-${esc(row.state)}" aria-label="${esc(conductorState(row))}"></span><span class="c4-task-title">${esc(row.folder || 'Conductor')}</span><span class="c4-task-meta">${esc([failoverNames[row.agent] || row.agent, modelLabel(row.model), conductorState(row), age(row.created_at)].join(' · '))}</span></a>`).join('');
        const fleetRows = fleet ? await fleet.agents(req.viewer.subject, harnesses).catch(() => []) : [];
        const aware = agentReadiness(fleetRows);
        // Sessions carried here with `openvibe-codes import` (plan §AD.22): one named in ?import= continues in this
        // conductor, resumed on the machine with its whole context.
        const imports = sessionImports ? await sessionImports.list(req.viewer.subject).catch(() => []) : [];
        const chosen = req.query.import ? imports.find((i) => i.id === String(req.query.import)) || null : null;
        const importCard = chosen ? `<p class="c4-import-pick"><strong>Continuing your imported session:</strong> ${esc(chosen.title)} <small>(${chosen.messages} messages${chosen.source_cwd ? `, from ${esc(chosen.source_cwd)}` : ''}; ${chosen.resumable ? 'Claude Code resumes it with its whole context' : 'the agent you choose reads the whole conversation first, then carries on'})</small></p><input type="hidden" name="import_id" value="${esc(chosen.id)}">` : '';
        const importList = imports.length ? `<section class="c4-card"><div class="c4-card-head"><h2>Your imported sessions</h2><a href="/import">Bring another</a></div>${imports.slice(0, 8).map((i) => `<a class="c4-task" href="/conductor?import=${encodeURIComponent(i.id)}"><span class="c4-task-title">${esc(i.title)}</span><span class="c4-task-meta">${esc(HARNESS_NAME[i.harness] || i.harness)} · ${i.messages} messages · continue it</span></a>`).join('')}</section>` : `<section class="c4-card"><div class="c4-card-head"><h2>Continue a session from another agent</h2><a href="/import">Bring a session</a></div><p class="c4-hint">Claude Code, Codex, Gemini CLI, OpenCode or any agent: bring its conversation here and carry on with it.</p></section>`;
        const content = `${header('Orchestrator', 'Your lead agent, on your own machine: it carries the plan forward and hands the work to the other agents.')}${flash(req)}
<section class="c4-card c4-composer"><form method="post" action="/conductor">${importCard}
<label for="c4-folder">Working folder</label><div class="c4-folder-row"><input id="c4-folder" name="folder" placeholder="/home/you/project" value="${esc(String(req.query.folder || ''))}" list="c4-folders" autocomplete="off" spellcheck="false"><select name="folder_pick" data-c4-folder-pick aria-label="Folders this machine has worked in"><option value="">A recent folder…</option>${folderChoices}</select></div><datalist id="c4-folders">${folders.map((f) => `<option value="${esc(f.folder)}"></option>`).join('')}</datalist>
<div class="c4-controls"><div data-ov-machines data-needs="worker" data-name="machine" data-auto-label="Your default" data-value="${esc(req.query.machine || '')}" data-c4-machine></div><label>Who leads this task <select name="who" data-c4-model><option value="">${esc(`Your setting: ${savedLeadName(settings)}`)}</option>${leadChoices(settings, aware, null, false)}</select></label><label>Safety <select name="safety">${[['ask', 'Ask me'], ['project', 'Auto in the project'], ['full', 'Full access']].map(([v, l]) => `<option value="${v}"${settings.safety === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label></div>
<label class="c4-note-field" for="c4-conductor-note">What should it pick up? <small>Optional. It starts from the hand-over note and the plan; say here what you want first.</small></label><textarea id="c4-conductor-note" name="note" rows="2" placeholder="e.g. carry on with the next piece of the plan"></textarea>
<p class="c4-hint">It opens that folder, so it loads that project's memory and AGENTS.md. It runs with your own login on that machine, and never with a key of ours.${mine.problem ? ` ${esc(mine.problem.detail || '')}` : ''}</p>
<div class="c4-conductor-actions"><span class="c4-hint">One orchestrator is enough: it hands the work to the other agents through the Codes tools.</span><button class="c4-button" type="submit">Start your orchestrator</button></div>
</form></section>
${list ? `<section class="c4-card"><div class="c4-card-head"><h2>Your orchestrators</h2><a href="/tasks">All tasks</a></div>${list}</section>` : ''}${importList}`;
        page(req, res, 'Orchestrator', wrap(content));
    });

    // ── Bring a session here (plan §AD.24; the owner, 11-18: "a prompt method they can just send their agent and a
    // manual method"): a one-time link for one upload, the message to send one's own agent, the command to run oneself,
    // a drop for a session file, and the sessions already here, each continued in a conductor. ─────────────────────
    const importKit = require('./import-kit');
    const HARNESS_NAME = { 'claude-code': 'Claude Code', codex: 'Codex', gemini: 'Gemini CLI', opencode: 'OpenCode', handover: 'Hand-over' };
    r.get(['/import.cjs', '/import.js'], (req, res) => {
        res.set('Content-Type', 'text/javascript; charset=utf-8');
        res.set('Cache-Control', 'public, max-age=300');
        res.set('X-Content-Type-Options', 'nosniff');
        res.send(importKit.importerScript(config.baseUrl));
    });
    async function importPage(req, res, { link = null, problem: oops = null } = {}) {
        if (!viewer(req)) return page(req, res, 'Bring a session', wrap(`${header('Bring a session here')}${signIn(req)}`));
        const mine = sessionImports ? await sessionImports.list(req.viewer.subject).catch(() => []) : [];
        const cmd = link ? importKit.commandFor(config.baseUrl, link.token) : null;
        const ask = link
            ? `<div class="c4-imp-made" data-imp-made><textarea class="c4-imp-text" id="c4-imp-prompt" rows="9" readonly aria-label="The message for your agent">${esc(importKit.promptFor(config.baseUrl, link.token, link.expires_at))}</textarea>
<div class="c4-imp-row"><button type="button" class="c4-button c4-imp-copy" data-imp-copy="#c4-imp-prompt" hidden><i data-ov-icon="copy" aria-hidden="true"></i>Copy the message</button><span class="c4-hint" data-imp-until>Works once, until ${esc(importKit.untilText(link.expires_at))}.</span></div></div>`
            : `<form method="post" action="/import/link" data-imp-link><button class="c4-button" type="submit"><i data-ov-icon="link" aria-hidden="true"></i>Make a link</button></form>`;
        const yourself = cmd
            ? `<label class="c4-imp-label" for="c4-imp-unix">macOS and Linux</label><div class="c4-imp-cmd"><input id="c4-imp-unix" class="c4-imp-line" readonly value="${esc(cmd.unix)}"><button type="button" class="c4-button c4-button-light" data-imp-copy="#c4-imp-unix" hidden>Copy</button></div>
<label class="c4-imp-label" for="c4-imp-win">Windows (PowerShell)</label><div class="c4-imp-cmd"><input id="c4-imp-win" class="c4-imp-line" readonly value="${esc(cmd.windows)}"><button type="button" class="c4-button c4-button-light" data-imp-copy="#c4-imp-win" hidden>Copy</button></div>`
            : '<p class="c4-hint">Make a link above, and its command shows here.</p>';
        const rows = mine.map((i) => `<li class="c4-imp-item"><div class="c4-imp-main"><strong>${esc(i.title)}</strong><span class="c4-hint">${esc(HARNESS_NAME[i.harness] || i.harness)} · ${Number(i.messages) || 0} messages${i.source_cwd ? ` · ${esc(i.source_cwd)}` : ''}</span></div>
<div class="c4-imp-actions"><a class="c4-button" href="/conductor?import=${esc(i.id)}">Continue</a><form method="post" action="/import/${esc(i.id)}/remove"><button class="c4-button c4-button-light" type="submit" aria-label="Remove ${esc(i.title)}">Remove</button></form></div></li>`).join('');
        const content = `${header('Bring a session here', 'Carry a conversation from Claude Code, Codex, Gemini CLI, OpenCode or any agent, and continue it on your own machine.')}${flash(req)}${oops ? `<div class="notice c4-notice c4-notice-bad" role="alert">${esc(oops)}</div>` : ''}
<div class="c4-imp-two"><section class="c4-card c4-imp-card" aria-labelledby="c4-imp-ask"><div class="c4-card-head"><h2 id="c4-imp-ask"><i data-ov-icon="chat" aria-hidden="true"></i>Ask your agent</h2></div>
<p class="c4-imp-lead">Send this message to the agent you are talking to now. It moves the conversation here and gives you the link to continue.</p>${ask}</section>
<section class="c4-card c4-imp-card" aria-labelledby="c4-imp-self"><div class="c4-card-head"><h2 id="c4-imp-self"><i data-ov-icon="terminal" aria-hidden="true"></i>Do it yourself</h2></div>
<p class="c4-imp-lead">Run this in the folder the session worked in: it finds the session on its own.</p>${yourself}
<div class="c4-imp-drop" data-imp-drop><input type="file" id="c4-imp-file" class="c4-imp-file" accept=".jsonl,.json,.md,.txt,.gz,.markdown"><label for="c4-imp-file" class="c4-imp-droplabel"><i data-ov-icon="upload" aria-hidden="true"></i><span><strong>Or drop a session file</strong><small>A big Claude Code file is read from its last compaction: only that part is sent.</small></span></label><p class="c4-hint" data-imp-status role="status"></p></div>
<details class="c4-imp-where"><summary>Where each agent keeps its sessions</summary><ul>
<li><strong>Claude Code</strong> <code class="c4-code-inline">~/.claude/projects/&lt;folder&gt;/&lt;id&gt;.jsonl</code></li>
<li><strong>Codex</strong> <code class="c4-code-inline">~/.codex/sessions/YYYY/MM/DD/rollout-….jsonl</code></li>
<li><strong>Gemini CLI</strong> <code class="c4-code-inline">~/.gemini/tmp/&lt;project&gt;/chats/session-….json</code></li>
<li><strong>OpenCode</strong> <code class="c4-code-inline">opencode export &lt;id&gt; &gt; session.json</code></li>
<li><strong>Any other agent</strong>: ask it to write the conversation to a Markdown file, under "## User" and "## Assistant".</li></ul></details></section></div>
<section class="c4-card" aria-labelledby="c4-imp-mine"><div class="c4-card-head"><h2 id="c4-imp-mine">Your sessions</h2></div>
${mine.length ? `<ul class="c4-imp-list" data-imp-list>${rows}</ul><p class="c4-hint">Claude Code sessions resume whole. The others start a new session that reads the whole conversation first.</p>` : '<p class="c4-hint" data-imp-list-empty>Nothing yet: the sessions you bring show here, ready to continue.</p>'}</section>`;
        res.set('Cache-Control', 'no-store');
        return page(req, res, 'Bring a session', wrap(content), { css: ['css/import.css'], scripts: ['js/import.js'] });
    }
    /** An import's whole conversation as a Markdown file for a conductor to read first: { name, buffer } or null. */
    async function handoverFile(subject, imp) {
        const data = sessionImports ? await sessionImports.data(subject, imp.id) : null;
        if (!data) return null;
        let doc;
        try { doc = JSON.parse(require('zlib').gunzipSync(data.gz, { maxOutputLength: 200 * 1024 * 1024 }).toString('utf8')); } catch { return null; }
        const turns = (Array.isArray(doc.transcript) && doc.transcript.length ? doc.transcript : Array.isArray(doc.messages) ? doc.messages : [])
            .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string');
        const lines = [`# ${String(doc.title || imp.title).replace(/\n/g, ' ')}`, '',
            `Carried from ${HARNESS_NAME[imp.harness] || imp.harness}${doc.source && doc.source.cwd ? `, where it ran in ${doc.source.cwd}` : ''}. ${turns.length} messages, oldest first.`, ''];
        for (const m of turns) lines.push(`## ${m.role === 'user' ? 'User' : 'Assistant'}${m.at ? ` (${String(m.at).slice(0, 19).replace('T', ' ')})` : ''}`, '', m.text, '');
        const safe = String(imp.session_id || 'session').replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 60);
        return { name: `handover-${imp.harness}-${safe}.md`, buffer: Buffer.from(lines.join('\n'), 'utf8').subarray(0, 19 * 1024 * 1024) };
    }
    r.get('/import', (req, res) => importPage(req, res));
    r.post('/import/link', form, async (req, res) => {
        if (!viewer(req)) return res.redirect(303, `/auth/login?next=${encodeURIComponent('/import')}`);
        if (!sameOrigin(req)) return res.status(403).type('text/plain').send('Cross-site form posts are refused.\n');
        try {
            const link = await sessionImports.createLink(req.viewer.subject);
            return importPage(req, res, { link });
        } catch (e) {
            return importPage(req, res, { problem: String((e && e.message) || 'no link could be made') });
        }
    });
    r.post('/import/:id/remove', form, async (req, res) => {
        if (!viewer(req)) return res.redirect(303, `/auth/login?next=${encodeURIComponent('/import')}`);
        if (!sameOrigin(req)) return res.status(403).type('text/plain').send('Cross-site form posts are refused.\n');
        await sessionImports.remove(req.viewer.subject, req.params.id);
        return res.redirect(303, `/import?ok=${encodeURIComponent('Removed.')}`);
    });

    r.post(['/conductor', '/orchestrator'], form, async (req, res) => {
        if (!viewer(req)) return res.redirect(303, `/auth/login?next=${encodeURIComponent('/conductor')}`);
        if (!sameOrigin(req)) return res.status(403).type('text/plain').send('Cross-site form posts are refused.\n');
        const b = req.body || {};
        try {
            const folder = String(b.folder || b.folder_pick || '').trim();
            const [agent, model = ''] = String(b.who || '').split('|');
            if (agent && !(harnesses?.list?.() || []).some((a) => a.id === agent)) throw Object.assign(new Error('choose who leads this task from the list'), { status: 400 });
            const project = await conductor.projectFor(req.viewer.token || null, req.viewer.subject);
            if (!project) throw Object.assign(new Error(`start one task at ${config.baseUrl}/run first: an orchestrator runs in your project, on your machine`), { status: 409 });
            let imported = null;
            if (b.import_id) {
                imported = sessionImports ? await sessionImports.get(req.viewer.subject, String(b.import_id)) : null;
                if (!imported) throw Object.assign(new Error('that imported session is not yours, or is gone'), { status: 404 });
            }
            // Only Claude Code's own --resume takes a carried session whole. Any other agent's conversation is handed
            // over: the whole of it as a file the conductor's first turn reads, and the agent chosen here leads.
            let handoverIds = [];
            let handoverNote = null;
            if (imported && !imported.resumable) {
                const file = await handoverFile(req.viewer.subject, imported);
                if (attachments && file) {
                    const saved = await attachments.save(req.viewer.subject, file);
                    handoverIds = [saved.id];
                }
                handoverNote = `You are continuing a conversation that started in ${HARNESS_NAME[imported.harness] || imported.harness} ("${imported.title}"). `
                    + `The attached ${file ? file.name : 'hand-over'} holds it, oldest first: read it whole before anything else, then carry on from where it stopped.`;
                imported = null;
            }
            const made = await conductor.create({
                subject: req.viewer.subject, project, imported,
                folder, machine: b.machine || null,
                ...(agent ? { agent, model } : {}),
                safety: b.safety || 'ask', note: [handoverNote, b.note].filter(Boolean).join('\n\n') || null,
                ...(handoverIds.length ? { attachmentIds: handoverIds } : {}),
            });
            await userSettings.save(req.viewer.subject, { safety: b.safety || 'ask', ...(b.machine ? { default_machine: b.machine } : {}) }).catch(() => {});
            return res.redirect(303, `/tasks/${encodeURIComponent(made.task.id)}`);
        } catch (e) {
            return res.redirect(303, `/conductor?error=${encodeURIComponent(String((e && e.message) || 'the orchestrator could not start').slice(0, 180))}`);
        }
    });

    /** A message from the task page: text only (an attached image goes through the JSON API, with this script). */
    r.post('/tasks/:id/messages', (req, res, next) => { req.askedAt = store.iso(); next(); }, form, async (req, res) => {
        if (!viewer(req)) return res.redirect(303, `/auth/login?next=${encodeURIComponent(req.originalUrl)}`);
        if (!sameOrigin(req)) return res.status(403).type('text/plain').send('Cross-site form posts are refused.\n');
        if (!safeId(req.params.id)) return res.status(404).send('Not found');
        const row = await db.maybe("SELECT * FROM run_tasks WHERE id = $1 AND subject = $2 AND kind = 'conductor'", [req.params.id, req.viewer.subject]);
        if (!row) return res.status(404).send('Not found');
        try {
            const body = req.body || {};
            const [agent, model = ''] = String(body.who || '').split('|');
            const named = Array.isArray(body.attachment_ids) ? body.attachment_ids : (body.attachment_ids ? [body.attachment_ids] : []);
            const saved = attachments && Array.isArray(req.files) && req.files.length ? await attachments.saveMany(req.viewer.subject, req.files) : [];
            const attachmentIds = [...saved.map((f) => f.id), ...named.map(String)].filter(Boolean);
            // askedAt: an archived conversation comes back when the message is taken (plan 273, conductor.message).
            await conductor.message(row, { text: body.text, token: req.viewer.token || null, attachmentIds, askedAt: req.askedAt, ...(agent ? { agent, model } : {}) });
            return res.redirect(303, `/tasks/${encodeURIComponent(row.id)}`);
        } catch (e) {
            return res.redirect(303, `/tasks/${encodeURIComponent(row.id)}?error=${encodeURIComponent(String((e && e.message) || 'the message could not be sent').slice(0, 180))}`);
        }
    });

    /** The decision on a task's page: allow or deny one waiting approval. */
    r.post('/tasks/:id/approvals/:aid', form, async (req, res) => {
        if (!viewer(req)) return res.redirect(303, `/auth/login?next=${encodeURIComponent(req.originalUrl)}`);
        if (!sameOrigin(req)) return res.status(403).type('text/plain').send('Cross-site form posts are refused.\n');
        if (!safeId(req.params.id)) return res.status(404).send('Not found');
        const row = await db.maybe('SELECT * FROM run_tasks WHERE id = $1 AND subject = $2', [req.params.id, req.viewer.subject]);
        if (!row) return res.status(404).send('Not found');
        const decision = (req.body || {}).decision === 'allow' ? 'allow' : 'deny';
        const out = await approvals.decide(row.id, req.params.aid, { decision, decidedBy: req.viewer.subject, decidedVia: 'task' });
        // The receipt reports the stored decision, not this click's: a repeat press answers the first
        // decision (first wins), and saying "Denied" over a stored Allow would lie on the person's own page.
        const word = !out ? 'that approval is gone' : out.decision === 'allow' ? 'Allowed' : 'Denied';
        return res.redirect(303, `/tasks/${encodeURIComponent(row.id)}?${out ? 'ok' : 'error'}=${encodeURIComponent(word)}`);
    });

    /** The approvals inbox: what the person's conductors are waiting on, from anywhere. */
    r.get('/approvals', async (req, res) => {
        if (!viewer(req)) return page(req, res, 'Approvals', wrap(`${header('Approvals')}${signIn(req)}`));
        const rows = await approvals.inbox(req.viewer.subject);
        const cards = rows.map((a) => `<li class="c4-approval-item">${approvalCard(a, `/approvals/${encodeURIComponent(a.id)}`)}<p class="c4-hint"><a href="/tasks/${encodeURIComponent(a.task_id)}">Open the conductor</a></p></li>`).join('');
        const content = `${header('Approvals', 'What your orchestrators are waiting on.')}${flash(req)}<section class="c4-card"><div class="c4-card-head"><h2>Waiting for you</h2><span class="c4-muted">${rows.length} decision${rows.length === 1 ? '' : 's'}</span></div>${cards ? `<ul class="c4-approval-list">${cards}</ul>` : kit.empty({ icon: 'check', title: 'Nothing needs your attention', text: 'When an orchestrator asks for a decision it appears here.', action: { href: '/conductor', label: 'Open your orchestrator', icon: 'task' } })}</section>`;
        page(req, res, 'Approvals', wrap(content), { notificationsRealtime: true });
    });

    r.post('/approvals/:id', form, async (req, res) => {
        if (!viewer(req)) return res.redirect(303, `/auth/login?next=${encodeURIComponent('/approvals')}`);
        if (!sameOrigin(req)) return res.status(403).type('text/plain').send('Cross-site form posts are refused.\n');
        const decision = (req.body || {}).decision === 'allow' ? 'allow' : 'deny';
        const out = await approvals.decideAny(req.viewer.subject, req.params.id, { decision });
        return res.redirect(303, `/approvals?${out ? 'ok' : 'error'}=${encodeURIComponent(out ? (out.decision === 'allow' ? 'Allowed' : 'Denied') : 'that approval is gone')}`);
    });

    // ── Agents: the fleet each machine reports, then the person's connections (keys live in OpenVibe.AI) ────────
    /**
     * One calm row per agent: its state, a meter for each limit window and when it frees. The fleet comes from the
     * machines' heartbeats through Bot (`fleet.refresh` writes it, `fleet.agents` reads it), so the page keeps the last
     * reading when Bot or a machine does not answer.
     */
    const fleetCard = async (req, res = null) => {
        let problem = null;
        let refreshed = null;
        if (fleet) {
            try {
                refreshed = await sso.asViewer(req, res, (token) => fleet.refresh(req.viewer.subject, token));
                if (refreshed && refreshed.problem) problem = refreshed.problem;
            } catch (e) {
                problem = { detail: String((e && e.message) || 'the fleet could not be read').slice(0, 240) };
            }
        }
        const rows = fleet ? await fleet.agents(req.viewer.subject, harnesses).catch(() => []) : [];
        const latest = fleet ? await fleet.latest(req.viewer.subject).catch(() => ({ at: null })) : { at: null };
        const meter = usageMeter;
        const list = rows.map((row) => {
            const [label, kind] = FLEET_STATE[row.state] || FLEET_STATE.unknown;
            const where = (row.machines || []).map((m) => m.name || m.machine).filter(Boolean).slice(0, 3).join(', ');
            const windows = row.windows && row.windows.length ? row.windows.map(meter).join('') : '';
            // A pay-per-token agent says what is left of the money, not of a plan window.
            const credit = row.balance_usd == null ? '' : ` · $${Number(row.balance_usd).toFixed(2)} left`;
            return `<li class="c4-row c4-fleet-row"><span class="c4-row-dot${row.state === 'ok' ? ' c4-dot-ok' : row.state === 'login' || row.state === 'limited' || row.state === 'empty' ? ' c4-dot-bad' : ''}" aria-hidden="true"></span><span class="c4-row-label">${esc(row.name)}</span><span class="c4-row-note">${esc(where || 'on your machine')}${row.signed_in ? '' : ' · not signed in'}${esc(credit)}${windows ? '' : ' · no limit reported'}</span>${pill(label, kind)}${windows ? `<div class="c4-fleet-windows">${windows}</div>` : ''}</li>`;
        }).join('');
        const at = latest && latest.at ? `Reported ${age(latest.at) === '0m ago' ? 'just now' : age(latest.at)}` : '';
        return `<section class="c4-card" id="fleet"><div class="c4-card-head"><h2>Your fleet</h2><span class="c4-muted">${esc(at)}</span></div>
<p class="c4-sub">What each agent on your machines has left. A machine reports it with its heartbeat; no key or account name leaves it.</p>
${problem ? note(`The fleet could not be refreshed: ${esc(problem.detail || 'Bot did not answer')}. ${latest && latest.at ? 'The last reading is below.' : ''}`, 'bad') : ''}
${list ? `<ul class="c4-rows c4-fleet">${list}</ul>` : kit.empty({ icon: 'computer', title: 'No machine has reported its agents yet', text: 'Pair a machine and its agents appear here while it is connected.', action: { href: 'https://openvibe.my/#machines', label: 'Pair a machine', icon: 'link' } })}
</section>`;
    };

    // ── Agents: the person's connections (keys live in OpenVibe.AI) ────────────────────────────────────────────
    const connectionsCard = async (req, res = null) => {
        let list = { keys: [], plans: [] };
        let mine = null;
        let problem = null;
        try { list = await connections.list(req.viewer.subject); } catch (e) {
            problem = { status: e && e.status, detail: (e && e.message) || 'the connections could not be read' };
        }
        try { mine = await sso.asViewer(req, res, (token) => connections.mine(token)); } catch (e) { mine = null; }
        const state = (k) => (k.status === 'ok' ? pill('Working', 'ok') : k.status === 'failing' ? pill('Not working', 'bad') : pill('Not tested', 'skip'));
        const own = ((mine && mine.credentials) || []).map((k) => `<li class="c4-row c4-row-flat"><span class="c4-row-dot${k.status === 'ok' ? ' c4-dot-ok' : k.status === 'failing' ? ' c4-dot-bad' : ''}" aria-hidden="true"></span><span class="c4-row-label">${esc(PROVIDER_NAMES[k.provider] || k.provider)}</span><span class="c4-row-note">\u2026${esc(k.hint || '????')}${k.checked_at ? ` · checked ${esc(age(k.checked_at))}` : ''}</span>${state(k)}</li>`).join('');
        const before = (list.keys || []).map((k) => `<li class="c4-row c4-row-flat"><span class="c4-row-dot c4-dot-skip" aria-hidden="true"></span><span class="c4-row-label">${esc(PROVIDER_NAMES[k.provider] || k.provider)}</span><span class="c4-row-note">${esc(k.hint || 'key stored')}${k.last_used_at ? ` · last used ${esc(age(k.last_used_at))}` : ''}</span><span class="c4-inline-actions"><form method="post" action="/agents/connections/${esc(k.provider)}/test"><button class="c4-opill" type="submit">Test</button></form><form method="post" action="/agents/connections/${esc(k.provider)}/remove"><button class="c4-opill c4-opill-quiet" type="submit">Remove</button></form></span></li>`).join('');
        const plans = (list.plans || []).map((p) => `<li class="c4-row c4-row-flat"><span class="c4-row-dot c4-dot-skip" aria-hidden="true"></span><span class="c4-row-label">${esc(p.label || p.provider || 'a plan')}</span><span class="c4-row-note">on ${esc(p.machine || 'your machine')}</span>${pill('On your machine', 'skip')}</li>`).join('');
        return `<section class="c4-card" id="connections"><div class="c4-card-head"><h2>Your AI keys</h2><a class="c4-button" href="${YOUR_AI}">Add or manage keys ${kit.icon('open')}</a></div>
<p class="c4-sub">One place for every OpenVibe site and agent: your tasks here use these first, with no fee.</p>
${own ? `<ul class="c4-rows">${own}</ul>` : mine ? kit.empty({ icon: 'key', title: 'No keys yet', text: 'Add one on Your AI: Anthropic, OpenAI, Google, DeepSeek and more.', action: { href: YOUR_AI, label: 'Add a key on Your AI', icon: 'key' } }) : kit.empty({ icon: 'key', title: 'Your keys could not be read just now', text: 'Try again in a minute, or open Your AI to check them.' })}
${plans ? `<h3 class="c4-subhead">Plans on your machines</h3><ul class="c4-rows">${plans}</ul>` : ''}
${problem ? note(`The keys saved in Codes could not be read: ${esc(problem.detail)}`, 'bad') : ''}
${before ? `<h3 class="c4-subhead">Saved in Codes before</h3><ul class="c4-rows">${before}</ul><p class="c4-hint">These still work for your tasks. Add them on <a href="${YOUR_AI}">Your AI</a> to use them on every site, then remove them here.</p>` : ''}
</section>`;
    };

    r.get('/agents', async (req, res) => {
        const content = `${header('Agents', 'The agents your tasks can run, what they have left, and the keys behind them.')}${viewer(req) ? `${flash(req)}${await fleetCard(req, res)}${await connectionsCard(req, res)}` : signIn(req)}`;
        page(req, res, 'Agents', wrap(content));
    });
    r.post('/agents/connections', form, async (req, res) => {
        if (!viewer(req)) return res.redirect(303, `/auth/login?next=${encodeURIComponent('/agents')}`);
        if (!sameOrigin(req)) return res.status(403).type('text/plain').send('Cross-site form posts are refused.\n');
        const b = req.body || {};
        try {
            const out = await connections.put(req.viewer.subject, b.provider, {
                key: b.key, ...(b.base_url ? { base_url: b.base_url } : {}),
                ...(b.budget_usd_per_day ? { budget_usd_per_day: b.budget_usd_per_day } : {}),
            });
            return res.redirect(303, `/agents?ok=${encodeURIComponent(`Saved the ${PROVIDER_NAMES[out.provider] || out.provider} key`)}`);
        } catch (e) {
            return res.redirect(303, `/agents?error=${encodeURIComponent(String((e && e.message) || 'the key was refused').slice(0, 180))}`);
        }
    });
    r.post('/agents/connections/:provider/test', form, async (req, res) => {
        if (!viewer(req)) return res.redirect(303, `/auth/login?next=${encodeURIComponent('/agents')}`);
        if (!sameOrigin(req)) return res.status(403).type('text/plain').send('Cross-site form posts are refused.\n');
        try {
            const out = await connections.test(req.viewer.subject, req.params.provider);
            const word = out.ok ? `The ${PROVIDER_NAMES[req.params.provider] || req.params.provider} key works` : `The key did not work: ${out.detail}`;
            return res.redirect(303, `/agents?${out.ok ? 'ok' : 'error'}=${encodeURIComponent(String(word).slice(0, 180))}`);
        } catch (e) {
            return res.redirect(303, `/agents?error=${encodeURIComponent(String((e && e.message) || 'the key could not be tested').slice(0, 180))}`);
        }
    });
    r.post('/agents/connections/:provider/remove', form, async (req, res) => {
        if (!viewer(req)) return res.redirect(303, `/auth/login?next=${encodeURIComponent('/agents')}`);
        if (!sameOrigin(req)) return res.status(403).type('text/plain').send('Cross-site form posts are refused.\n');
        try {
            const gone = await connections.remove(req.viewer.subject, req.params.provider);
            return res.redirect(303, `/agents?${gone ? 'ok' : 'error'}=${encodeURIComponent(gone ? `Forgot the ${PROVIDER_NAMES[req.params.provider] || req.params.provider} key` : 'There was no key for that provider')}`);
        } catch (e) {
            return res.redirect(303, `/agents?error=${encodeURIComponent(String((e && e.message) || 'the key could not be forgotten').slice(0, 180))}`);
        }
    });

    // Machine management lives on OpenVibe.my's machines section. Existing Codes bookmarks lead there.
    r.get('/machines', (_req, res) => res.redirect(301, 'https://openvibe.my/#machines'));

    // ── Usage: what Codes knows, and no prices it does not know ────────────────────────────────────────────────
    r.get('/usage', async (req, res) => {
        let report = { days: [], totals: { runs: 0, attempts: 0, minutes: 0, tokens: 0 }, window: 14 };
        if (viewer(req)) report = await usage.daily(req.viewer.subject, { days: 14 });
        const rows = report.days.map((d) => `<tr><td>${esc(d.day)}</td><td>${d.runs}</td><td>${d.attempts}</td><td>${d.minutes} min</td><td>${d.tokens.toLocaleString('en-US')}</td></tr>`).join('');
        const content = `${header('Usage', `The last ${report.window} days of your tasks.`)}${viewer(req) ? `<section class="c4-card"><div class="c4-card-head"><h2>Runs, minutes and tokens</h2></div><p class="c4-sub">Totals below</p>
${report.days.length ? `<div class="table-wrap" tabindex="0" role="region" aria-label="Usage by day"><table class="c4-table"><thead><tr><th scope="col">Day</th><th scope="col">Runs</th><th scope="col">Attempts</th><th scope="col">Minutes</th><th scope="col">Tokens</th></tr></thead><tbody>${rows}</tbody>
<tfoot><tr><th scope="row">Total</th><td>${report.totals.runs}</td><td>${report.totals.attempts}</td><td>${report.totals.minutes} min</td><td>${report.totals.tokens.toLocaleString('en-US')}</td></tr></tfoot></table></div>` : kit.empty({ icon: 'chart', title: 'No usage yet', text: 'Start a task and its runs, minutes and tokens appear here.', action: { href: '/#c4-prompt', label: 'Start a task', icon: 'plus' } })}
<p class="c4-hint">Runs are tasks, attempts are the tries inside them, minutes are the time an attempt was running, and tokens are what its session reported.</p>
</section>
<section class="c4-card"><div class="c4-card-head"><h2>Money</h2></div><p class="c4-muted">No prices are shown here. Money for model use belongs to OpenVibe.Billing, whose per-person usage read is not one Codes may make, so Codes shows what it knows — runs, minutes and tokens — and adds no ledger of its own.</p></section>` : signIn(req)}`;
        page(req, res, 'Usage', wrap(content));
    });

    // ── Settings: remembered per person ────────────────────────────────────────────────────────────────────────
    const SAFETY_OPTIONS = [
        ['ask', 'Ask me', 'Approve commands as they come up.'],
        ['project', 'Auto in the project', 'Run commands within the project automatically.'],
        ['full', 'Full access', 'Let the agent use the whole computer.'],
    ];
    /**
     * Settings → Issues as tasks (plan §AD.6 (2), domain/issue-tickets.js): the repositories the person watches for a
     * label. An issue that gets the label becomes one of their tasks, with a pull request that closes it.
     */
    const issuesCardOf = async (req) => {
        if (!viewer(req) || !ctx.issueTickets) return '';
        const watches = await ctx.issueTickets.list(req.viewer.subject);
        const row = (w) => `<li class="c4-issue-watch"><span><b>${esc(w.repo)}</b><small>label <code>${esc(w.label)}</code> · ${w.tickets === 1 ? '1 task' : `${w.tickets} tasks`}${w.last_error ? ` · <span class="c4-bad">${esc(w.last_error)}</span>` : (w.checked_at ? ' · checked' : ' · not checked yet')}</small></span><form method="post" action="/settings/issues/${encodeURIComponent(w.id)}/remove"><button class="ovk-btn ovk-btn--quiet" type="submit">Stop watching</button></form></li>`;
        return `<section class="c4-card" id="issues"><h2>Issues as tasks</h2>
<p class="c4-hint">Watch a repository for a label. When someone who can label issues there adds it, the issue becomes one of your tasks, and its pull request says "Fixes #" so merging it closes the issue. Issues labeled before you start watching are left alone.</p>
${watches.length ? `<ul class="c4-issue-watches">${watches.map(row).join('')}</ul>` : ''}
<form method="post" action="/settings/issues" class="c4-form-grid"><label>Repository <input name="repo" placeholder="owner/name" required autocomplete="off" spellcheck="false"></label><label>Label <input name="label" value="codes" required autocomplete="off" spellcheck="false" maxlength="50"></label><button class="c4-button" type="submit">Watch</button></form></section>`;
    };
    r.post('/settings/issues', form, async (req, res) => {
        if (!viewer(req)) return res.redirect(303, `/auth/login?next=${encodeURIComponent('/settings#issues')}`);
        if (!sameOrigin(req)) return res.status(403).type('text/plain').send('Cross-site form posts are refused.\n');
        try {
            const w = await ctx.issueTickets.add(req.viewer.subject, { repo: req.body && req.body.repo, label: req.body && req.body.label });
            return res.redirect(303, `/settings?ok=${encodeURIComponent(`Watching ${w.repo} for ${w.label}`)}#issues`);
        } catch (e) {
            return res.redirect(303, `/settings?error=${encodeURIComponent(String((e && e.status && e.message) || 'The repository could not be watched').slice(0, 180))}#issues`);
        }
    });
    r.post('/settings/issues/:id/remove', form, async (req, res) => {
        if (!viewer(req)) return res.redirect(303, `/auth/login?next=${encodeURIComponent('/settings#issues')}`);
        if (!sameOrigin(req)) return res.status(403).type('text/plain').send('Cross-site form posts are refused.\n');
        const gone = await ctx.issueTickets.remove(req.viewer.subject, req.params.id);
        return res.redirect(303, `/settings?${gone ? 'ok=Stopped%20watching' : 'error=No%20such%20repository'}#issues`);
    });

    r.get('/settings', async (req, res) => {
        const settings = viewer(req) ? await userSettings.get(req.viewer.subject) : null;
        const issuesCard = await issuesCardOf(req);
        // Each agent says what it is ready for (domain/readiness.js), drawn by Shared's select as a badge and a line.
        const fleetRows = viewer(req) && fleet ? await fleet.agents(req.viewer.subject, harnesses).catch(() => []) : [];
        const aware = agentReadiness(fleetRows);
        const agentOptions = (harnesses?.list?.() || []).map((a) => `<option value="${esc(a.id)}"${settings && settings.default_agent === a.id ? ' selected' : ''}${optionAttrs(aware.get(a.id))}>${esc(a.name)}</option>`).join('');
        // The same order the Home picker shows: the machines their work ran on last come first.
        // Settings → Limits (C9a): steps and minutes per task, for every agent at once; No limit means none.
        const limitSelect = (name, value, presets, unit) => {
            const choices = [[null, 'No limit'], ...presets];
            if (value != null && !choices.some(([v]) => v === Number(value))) choices.push([Number(value), Number(value).toLocaleString('en-US')]);
            return `<select name="${name}">${choices.map(([v, label]) => `<option value="${v == null ? '' : v}"${(v == null ? value == null : Number(value) === v) ? ' selected' : ''}>${esc(label)}${v == null ? '' : ` ${unit}`}</option>`).join('')}</select>`;
        };
        // Settings → Conductor (the failover): the agents a conductor can fall back to, each said with what the person's
        // machines report about it (ready, how full, signed out), so a pick that cannot run is visible before it is made.
        const fallbacks = (settings && settings.conductor_fallbacks) || [];
        const fallbackRow = (i) => {
            const f = fallbacks[i] || { agent: '', model: '' };
            const options = CONDUCTOR_FALLBACKS.map((a) => `<option value="${a}"${f.agent === a ? ' selected' : ''}${optionAttrs(aware.get(a))}>${esc(failoverNames[a])}</option>`).join('');
            return `<div class="c4-fallback"><span class="c4-fallback-n" aria-hidden="true">${i + 1}</span><label>Fallback ${i + 1} <select name="fallback_agent_${i + 1}"><option value="">None</option>${options}</select></label><label>Model <input name="fallback_model_${i + 1}" value="${esc(f.model || '')}" placeholder="its default" autocomplete="off" spellcheck="false" maxlength="100"></label></div>`;
        };
        const switchPct = (settings && settings.conductor_switch_pct) || 90;
        const conductorSection = viewer(req) ? `<h3 class="c4-subhead" id="conductor">Orchestrator</h3>
<p class="c4-hint">When your orchestrator's agent nears a usage limit (its 5-hour or weekly window), the next turn runs on the first fallback below that has room, and returns once the window frees. Each agent keeps its own session; the one taking over is told what happened while it was away.</p>
<div class="c4-fallbacks">${[0, 1, 2].map(fallbackRow).join('')}</div>
<div class="c4-form-grid"><label>Switch at <select name="conductor_switch_pct">${[70, 80, 85, 90, 95].map((v) => `<option value="${v}"${switchPct === v ? ' selected' : ''}>${v}% of a window</option>`).join('')}</select></label></div>
<p class="c4-hint">Codex and OpenCode have no approval prompt: on "Ask first" they work with edits in the folder only. Your machine needs OpenVibe Link with Codes 0.7 or newer to switch.</p>` : '';
        const content = `${header('Settings', 'Your choices, remembered for your account.')}${viewer(req) ? `${flash(req)}<p class="c4-hint c4-setup-link">New here, or something not working? <a href="/setup">The guided setup</a> checks your machine, agents and keys step by step.</p><section class="c4-card"><form class="c4-form" method="post" action="/settings">
<div class="c4-form-grid">
<label>Default agent <select name="default_agent"><option value="">Auto</option>${agentOptions}</select></label>
<div data-ov-machines data-needs="worker" data-name="default_machine" data-auto-label="Auto" data-value="${esc(req.query.machine || settings.default_machine || '')}"></div>
</div>
<h3 class="c4-subhead" id="lead">Who leads your tasks</h3>
<p class="c4-hint">The agent that plans each task and hands its parts to the others. Each choice shows what your machines report about it and what it costs. One task can still pick another lead in its composer.</p>
<div class="c4-form-grid"><label>Lead <select name="conductor_who"><option value="">The default (Claude Code on Opus today)</option>${leadChoices(settings, aware)}</select></label></div>
<h3 class="c4-subhead">Limits</h3>
<div class="c4-form-grid">
<label>Steps per task ${limitSelect('steps', settings.steps, [[200, '200'], [350, '350'], [500, '500'], [1000, '1,000']], 'steps')}</label>
<label>Time per task ${limitSelect('minutes', settings.minutes, [[45, '45'], [90, '90'], [180, '180'], [360, '360']], 'min')}</label>
</div>
<p class="c4-hint">For every agent. The harness's own turn cap and timer follow these; No limit means none. A task that reaches a limit lands its work in one last turn and carries on with a fresh budget.</p>
<h3 class="c4-subhead">Placement</h3>
<div class="c4-checks">
  <label class="c4-check"><input type="checkbox" name="no_cloud" value="1"${settings.no_cloud ? ' checked' : ''}><span><b>Never send my code to the cloud</b><small>Keep every task on your own machine. With no machine of yours available, nothing can run it.</small></span></label>
  <label class="c4-check"><input type="checkbox" name="only_free" value="1"${settings.only_free ? ' checked' : ''}><span><b>Only free</b><small>Use free allowances and your own machine; never a paid option.</small></span></label>
  <label class="c4-check"><input type="checkbox" name="code_mode" value="1"${settings.code_mode ? ' checked' : ''}><span><b>Code mode for every coding agent</b><small>Each agent works in scripts its own way: one step reads, searches, edits and tests many files, so a task takes fewer turns, inside the task's folder and permission. <a href="/settings/agents">Set each agent up</a>.</small></span></label>
</div>
<h3 class="c4-subhead">Notifications</h3>
<div class="c4-checks">
  <label class="c4-check"><input type="checkbox" name="notify_done" value="1"${settings.notify_done ? ' checked' : ''}><span><b>A task finishes</b><small>Tell me when it ends, with its outcome.</small></span></label>
  <label class="c4-check"><input type="checkbox" name="notify_needs" value="1"${settings.notify_needs ? ' checked' : ''}><span><b>A task needs me</b><small>Approvals, questions and a task that stopped.</small></span></label>
</div>
<h3 class="c4-subhead">Safety</h3>
<div class="c4-safety" role="group" aria-label="Safety level">${SAFETY_OPTIONS.map(([value, title, desc]) => `<label class="c4-safety-card"><input type="radio" name="safety" value="${value}"${settings.safety === value ? ' checked' : ''}><span><b>${title}</b><small>${desc}</small></span></label>`).join('')}</div>
${conductorSection}
<button class="c4-button" type="submit">Save settings</button>
</form></section><section class="c4-card"><h2>Coding agents</h2><p>Each agent's code mode, the model and reasoning it starts on, and standing instructions.</p><a class="ovk-btn ovk-btn--quiet" href="/settings/agents">Set up agents</a></section><section class="c4-card"><h2>Model plan</h2><p>Set a default for planning, building and checking tasks.</p><a class="ovk-btn ovk-btn--quiet" href="/settings/model-plan">Edit model plan</a></section>${issuesCard}` : signIn(req)}`;
        page(req, res, 'Settings', wrap(content));
    });
    r.post('/settings', form, async (req, res) => {
        if (!viewer(req)) return res.redirect(303, `/auth/login?next=${encodeURIComponent('/settings')}`);
        if (!sameOrigin(req)) return res.status(403).type('text/plain').send('Cross-site form posts are refused.\n');
        const b = req.body || {};
        try {
            await userSettings.save(req.viewer.subject, {
                default_agent: b.default_agent === undefined ? undefined : b.default_agent,
                default_machine: b.default_machine === undefined ? undefined : b.default_machine,
                notify_done: b.notify_done === '1',
                notify_needs: b.notify_needs === '1',
                no_cloud: b.no_cloud === '1',
                only_free: b.only_free === '1',
                code_mode: b.code_mode === '1',
                ...(b.safety ? { safety: b.safety } : {}),
                ...(b.conductor_who !== undefined ? (() => { const [agent, model = ''] = String(b.conductor_who || '').split('|'); return { conductor_agent: agent, conductor_model: model }; })() : {}),
                steps: b.steps === undefined ? undefined : b.steps,
                minutes: b.minutes === undefined ? undefined : b.minutes,
                // The conductor's fallbacks, in the order of the form's rows; an empty row is none.
                ...(b.fallback_agent_1 !== undefined ? {
                    conductor_fallbacks: [1, 2, 3].map((n) => ({ agent: b[`fallback_agent_${n}`] || '', model: b[`fallback_model_${n}`] || '' })).filter((f) => f.agent),
                } : {}),
                ...(b.conductor_switch_pct !== undefined ? { conductor_switch_pct: b.conductor_switch_pct } : {}),
            });
            return res.redirect(303, '/settings?ok=Settings%20saved');
        } catch (e) {
            return res.redirect(303, `/settings?error=${encodeURIComponent(String((e && e.message) || 'the settings could not be saved').slice(0, 180))}`);
        }
    });
    r.use(require('./model-plan-settings').createModelPlanSettings(ctx, { page, wrap, header, flash, sameOrigin, viewer, form, signIn }));
    // Settings → Coding agents (2026-11-18): each agent's code mode, model, reasoning and standing instructions.
    r.use(require('./agent-settings').createAgentSettings(ctx, { page, wrap, header, flash, sameOrigin, viewer, form, signIn }));
    r.use(require('./spare-page').createSparePage(ctx, { page, wrap, header, flash, sameOrigin, viewer, form, signIn }));
    r.use(require('./loops-page').createLoopsPage(ctx, { page, wrap, header, flash, viewer }));
    // Mission Control (/mission, plan new 189): the person's orchestration at a glance, behind CODES_MISSION_CONTROL.
    if (config.missionControl && config.missionControl.enabled) r.use(require('./mission-page').createMissionPage(ctx, { page, wrap, header, pill, viewer, signIn, age, conductorState }));
    // The task bridge's queue (/bridge, plan new 268): the owner's view, blocked and unverified on their own; off with the bridge.
    if (require('./bridge-page').bridgePageOn(ctx)) r.use(require('./bridge-page').createBridgePage(ctx, { page, wrap, header, pill, viewer, signIn, age }));

    // The Memory page (OpenVibe Memory M2b): the person's own notes, in Codes' own kit. The routes live in their own
    // module and borrow this one's kit (the page, the frame, the card, the pill, the flash and the same-origin check).
    r.use(require('./memory').createMemoryRoutes(ctx, { page, wrap, header, pill, flash, sameOrigin, viewer, form, signIn, note }));

    // The Knowledge page (Know K5): the lessons and facts the person's own runs taught, with the run each came from.
    r.use(require('./knowledge').createKnowledgeRoutes(ctx, { page, wrap, header, pill, flash, sameOrigin, viewer, form, signIn, note }));

    // The guided setup (/setup): machine, agents, keys, accounts and choices, each step read live. Its home-page card
    // reads the database only, through ctx.setupProgress (the chat app's home asks it).
    const setupRoutes = require('./setup').createSetupRoutes(ctx, {
        page: (req, res, title, body) => page(req, res, title, body, { css: ['css/setup.css'], scripts: ['js/setup.js'] }),
        wrap, header, pill, flash, sameOrigin, viewer, form, signIn, note, machinesOf, computeOf, usageMeter, SAFETY_OPTIONS, YOUR_AI, PROVIDER_NAMES,
    });
    r.use(setupRoutes);
    ctx.setupProgress = setupRoutes.setupProgress;

    // The front door a visitor gets at /, as a page for the layout: the Markdown twin of / is this page
    // (server/agent-pages.js), so the twin says what a visitor reads (SEO-1; it was the old marketing home).
    r.visitorHome = () => ({ css: ['css/c4.css'], scripts: ['js/c4.js'], body: raw(wrap(visitorHome())), index: true, agent: true, styles: [showcase.STYLESHEET], jsonLd: homeJsonLd(config) });
    return r;
}

module.exports = { createC4Routes };
