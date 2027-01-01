'use strict';

/**
 * Codes as a chat app (plan L31, CH1; the owner, 2026-10-30: "the conversation system in ChatGPT or Claude Code:
 * sessions on the left, jump between them, each has its own conversation… you change the agent in the corner").
 *
 * For a signed-in person, `/` and `/tasks/:id` are one app: the rail of conversations on the left (the conductor
 * pinned, the rest by when they last moved), the conversation in the middle with the composer under it, and what the
 * work produced at the side (who worked on it, the changes, the proof, the pull request). Everything is rendered
 * here and works without JavaScript (every action is a form post); public/js/chat.js streams a running turn into the
 * thread, grows the composer and opens the rail and the side on a phone.
 *
 * A conversation is a run_tasks row: a coding task (its first message is the brief, each "carry on" is a turn, a
 * hand-over to another agent is a divider) or the conductor (each message is a turn of one long agent session).
 * A visitor who is not signed in falls through to the product's own home (server/http/c4.js).
 */
const express = require('express');
const { send } = require('../render/layout');
const { raw, esc } = require('../render/html');
const md = require('../../public/js/md.js');
const { asyncRouter } = require('./router');
const { sessionLogOf } = require('../domain/run-tasks');
const models = require('../data/models');
const kit = require('openvibe-shared/kit');
const thread = require('openvibe-shared/thread');
const { readiness, optionAttrs } = require('../domain/readiness');
const start = require('./start');
const machineChoice = require('../domain/machine-choice');
const { officialReadiness } = require('./official-readiness');
const { formBody } = require('./upload');
const { bridgePageOn } = require('./bridge-page');
const { pushedBranch } = require('./pushed-branch');

const LIVE = ['queued', 'placed', 'running'];
const safeId = (s) => /^tsk_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(s || ''));

// Icons: one stroke family (24 grid, 1.8 stroke, round), drawn here so the page needs no icon font.
const P = {
    new: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
    conductor: '<circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="6" r="2.5"/><circle cx="12" cy="18" r="2.5"/><path d="M7.7 7.8 10.6 16M16.3 7.8 13.4 16M8.5 6h7"/>',
    agents: '<rect x="4" y="7" width="16" height="12" rx="4"/><path d="M12 3v4M9 12h.01M15 12h.01M9.5 16h5"/>',
    machines: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
    memory: '<path d="M9 4a3 3 0 0 0-3 3 3 3 0 0 0-2 5 3 3 0 0 0 2 5 3 3 0 0 0 3 3h0a3 3 0 0 0 3-3V7a3 3 0 0 0-3-3Z"/><path d="M15 4a3 3 0 0 1 3 3 3 3 0 0 1 2 5 3 3 0 0 1-2 5 3 3 0 0 1-3 3h0a3 3 0 0 1-3-3"/>',
    mission: '<path d="M3.5 17a9 9 0 1 1 17 0"/><path d="m12 14 4-5"/><circle cx="12" cy="14" r="1.2"/>',
    usage: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
    bridge: '<path d="M3 17h18M5 17v-4a7 7 0 0 1 14 0v4M12 6v11M8.5 8.5 9 17M15.5 8.5 15 17"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z"/>',
    send: '<path d="M12 19V5M5 12l7-7 7 7"/>',
    stop: '<rect x="7" y="7" width="10" height="10" rx="2"/>',
    rail: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M9 4v16"/>',
    side: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M15 4v16"/>',
    read: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
    edit: '<path d="M4 20h4L19 9l-4-4L4 16Z"/><path d="m13.5 6.5 4 4"/>',
    run: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3M13 15h4"/>',
    web: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
    find: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
    tool: '<path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18v3h3l6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.4-.6-.6-2.4Z"/>',
    sub: '<path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M18 6l-2.5 2.5M8.5 15.5 6 18"/>',
    handover: '<path d="M4 8h13l-3-3M20 16H7l3 3"/>',
    ok: '<circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/>',
    bad: '<circle cx="12" cy="12" r="9"/><path d="m9 9 6 6M15 9l-6 6"/>',
    files: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z"/><path d="M14 3v5h5M10 13h4M12 11v4M10 18h4"/>',
    proof: '<path d="M12 3 5 6v6c0 4.5 3 7.5 7 9 4-1.5 7-4.5 7-9V6Z"/><path d="m9 12 2 2 4-4"/>',
    pr: '<circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M6 8.5v7M18 15.5V9a3 3 0 0 0-3-3h-4m0 0 2-2m-2 2 2 2"/>',
    attach: '<path d="m21 11-8.6 8.6a5 5 0 0 1-7-7L14 4a3.3 3.3 0 0 1 4.7 4.7L10 17.4a1.7 1.7 0 0 1-2.4-2.4L15.5 7"/>',
    folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>',
    repo: '<path d="M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3Z"/><path d="M5 17a3 3 0 0 1 3-3h11"/>',
    chevron: '<path d="m6 9 6 6 6-6"/>',
    spark: '<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9Z"/><path d="M19 15v4M17 17h4"/>',
    ov: '<circle cx="8.5" cy="12" r="5"/><path d="m14 7 3.5 10L21 7"/>',
    game: '<rect x="2.5" y="7" width="19" height="11" rx="5.5"/><path d="M7 11v3M5.5 12.5h3M15.5 12h.01M18 13.5h.01"/>',
    app: '<rect x="4" y="4" width="7" height="7" rx="2"/><rect x="13" y="4" width="7" height="7" rx="2"/><rect x="4" y="13" width="7" height="7" rx="2"/><rect x="13" y="13" width="7" height="7" rx="2"/>',
    pause: '<path d="M9 6v12M15 6v12"/>',
    play: '<path d="M8 5.5v13l10-6.5Z"/>',
    close: '<path d="m6 6 12 12M18 6 6 18"/>',
    pin: '<path d="M9 4h6l-1 6 3 3v2H7v-2l3-3Z"/><path d="M12 15v5"/>',
    archive: '<rect x="3" y="4" width="18" height="5" rx="1.5"/><path d="M5 9v9a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9M10 13h4"/>',
};
const ico = (name, cls = '') => `<svg class="ch-i${cls ? ` ${cls}` : ''}" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${P[name] || P.tool}</svg>`;

// Each agent's face: its initials in its own colour, so a hand-over in the thread is visible at a glance.
const AGENTS = {
    'claude-code': ['Claude Code', 'C', '#d97757'], codex: ['Codex', 'Cx', '#10a37f'], opencode: ['OpenCode', 'O', '#7c6cff'],
    'command-code': ['Command Code', 'Cc', '#f59e0b'], aider: ['Aider', 'A', '#14b8a6'], deepseek: ['DeepSeek', 'D', '#4f7cff'],
    'minimax-code': ['MiniMax Code', 'M', '#ec4899'], muse: ['Muse Code', 'Mu', '#0081fb'], minimax: ['MiniMax', 'M', '#ec4899'],
    'openvibe-ai': ['OpenVibe.AI', 'AI', '#64748b'], 'openai-compatible': ['Your model', 'Y', '#64748b'],
    'claude-other': ['Claude Code (another provider)', 'C', '#d97757'],
};
const agentOf = (id, names) => {
    const known = AGENTS[String(id || '').split(':')[0]];
    const name = (names && names.get(id)) || (known && known[0]) || (id ? String(id) : 'Auto');
    return { name, initials: known ? known[1] : name.slice(0, 1).toUpperCase(), color: known ? known[2] : '#64748b' };
};
// The face is the conversation kit's (thread.face): the same in the rail, the thread and the panel.
const avatar = (a) => thread.face(a);

// A tool call's kind, by the names the agents give their tools.
function stepKind(name) {
    const n = String(name || '').toLowerCase();
    if (/^(read|view|cat|ls|glob|list|open)|read_file|list_dir/.test(n)) return 'read';
    if (/(grep|search|find|rg)/.test(n) && !/web/.test(n)) return 'find';
    if (/(edit|write|patch|apply|create|replace|multiedit|str_replace)/.test(n)) return 'edit';
    if (/(bash|shell|exec|run|command|terminal)/.test(n)) return 'run';
    if (/(web|fetch|browse|http|url)/.test(n)) return 'web';
    if (/(task|agent|delegate|subagent)/.test(n)) return 'sub';
    return 'tool';
}

const when = (value) => {
    // run_tasks keeps epoch milliseconds (bigint, read as a string); the attempts and lines keep timestamps.
    const ms = value instanceof Date ? value.getTime() : /^\d{10,}$/.test(String(value)) ? Number(value) : Date.parse(String(value || ''));
    return Number.isFinite(ms) ? ms : 0;
};
const ago = (value) => {
    const ms = when(value);
    if (!ms) return '';
    const mins = Math.max(0, Math.floor((Date.now() - ms) / 60000));
    return mins < 1 ? 'now' : mins < 60 ? `${mins}m` : mins < 1440 ? `${Math.floor(mins / 60)}h` : `${Math.floor(mins / 1440)}d`;
};
const minutes = (ms) => (ms < 60000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.round(ms / 60000)} min`);
const firstLine = (s, n = 64) => {
    const line = String(s || '').split('\n').map((l) => l.replace(/^#+\s*/, '').trim()).find(Boolean) || '';
    return line.length > n ? `${line.slice(0, n - 1)}…` : line;
};
const folderName = (f) => String(f || '').replace(/\/+$/, '').split('/').pop() || 'a folder';
const titleOf = (row) => (row.kind === 'conductor' ? `Orchestrator · ${folderName(row.folder)}` : (row.title || firstLine(row.prompt) || 'New task'));
const stateOf = (row) => {
    if (LIVE.includes(row.state)) return row.state === 'queued' ? ['Getting ready', 'busy'] : ['Working', 'busy'];
    if (row.outcome === 'stopped' || row.state === 'cancelled') return ['Stopped', 'idle'];
    if (row.outcome === 'unfinished' || row.state === 'failed' || row.error) return ["Didn't finish", 'bad'];
    if (row.kind === 'conductor') return ['Waiting for you', 'ok'];
    return ['Done', 'ok'];
};
const asObject = (v) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    if (typeof v === 'string') { try { const p = JSON.parse(v); return p && typeof p === 'object' && !Array.isArray(p) ? p : null; } catch { return null; } }
    return null;
};
const repoLabel = (repo) => { try { return new URL(String(repo)).pathname.split('/').filter(Boolean).slice(-2).join('/').replace(/\.git$/i, ''); } catch { return ''; } };

function createChatRoutes(ctx) {
    const r = asyncRouter();
    const { config, store, harnesses, tasks, conductor, approvals, userSettings, attachments, github, machines, fleet, aiCatalog } = ctx;
    /** What each agent is ready for on the person's machines (the stored fleet: no call out), for the pickers. */
    const readyFor = async (req) => (fleet && viewer(req) ? readiness(await fleet.agents(req.viewer.subject, harnesses).catch(() => [])) : new Map());
    /** OpenVibe.AI's catalog for the pickers, or [] (flag off, AI down, or the legacy single model): never an error,
     *  and never more than 1.5 s of a page (the read keeps going and the next page has it cached). */
    const aiModels = async () => {
        if (!aiCatalog) return [];
        let timer;
        const late = new Promise((resolve) => { timer = setTimeout(resolve, 1500, []); if (timer.unref) timer.unref(); });
        try { return await Promise.race([aiCatalog.choices().catch(() => []), late]); } finally { clearTimeout(timer); }
    };
    const db = store.db;
    const form = formBody({ maxBytes: attachments ? attachments.MAX_MESSAGE_BYTES : 50 * 1024 * 1024 });
    /** When the owner sent this, before any upload: a write reopens an archived conversation only if it came later. */
    const askedAt = (req, res, next) => { req.askedAt = store.iso(); next(); };
    const viewer = (req) => req.viewer && req.viewer.kind === 'user' && req.viewer.subject;
    const sameOrigin = (req) => {
        const origin = req.get('origin');
        if (!origin) return true;
        try { return new URL(origin).origin === new URL(config.baseUrl).origin; } catch { return false; }
    };
    const agentNames = () => new Map((harnesses?.list?.() || []).map((a) => [a.id, a.name]));
    /** The ids a message names: what the script uploaded before submit, or what a multipart form sent now. */
    async function attachmentIds(req) {
        if (!attachments) return [];
        const body = (req && req.body) || {};
        const named = Array.isArray(body.attachment_ids) ? body.attachment_ids : (body.attachment_ids ? [body.attachment_ids] : []);
        const files = Array.isArray(req && req.files) ? req.files : [];
        if (!named.length && !files.length) return [];
        const saved = files.length ? await attachments.saveMany(req.viewer.subject, files) : [];
        return [...saved.map((f) => f.id), ...named.map(String)].filter(Boolean);
    }
    /** One turn's files, as the kit's turn lists them (a link each, an image one drawn as a picture). */
    async function filesFor(taskId, n) {
        if (!attachments) return [];
        const rows = await attachments.forTask(taskId, n).catch(() => []);
        return rows.map((f) => ({ href: `/api/v1/attachments/${encodeURIComponent(f.id)}`, name: f.name, size: f.size, image: f.image }));
    }

    // ── The rail ─────────────────────────────────────────────────────────────────────────────────────────────────
    // An archived conversation leaves the rail (it still opens by its address and is listed at /tasks?archived=1);
    // the rail says how many there are, so none is lost from view. A pinned one comes first, so a pin older than the
    // rail's 120 latest still shows at the top; the rest keep their order by when they last moved.
    async function conversations(subject) {
        const rows = await db.many(
            `SELECT id, kind, state, outcome, error, prompt, title, folder, agent, model, repo, pinned_at, created_at, updated_at, finished_at
               FROM run_tasks WHERE subject = $1 AND archived_at IS NULL
              ORDER BY (pinned_at IS NULL), COALESCE(updated_at, created_at) DESC LIMIT 120`, [subject],
        );
        const gone = await db.maybe('SELECT count(*)::int AS n FROM run_tasks WHERE subject = $1 AND archived_at IS NOT NULL', [subject]);
        rows.archived = Number(gone && gone.n) || 0;
        return rows;
    }
    function railHtml(rows, currentId, waitingIds, here = '') {
        // The network's one sidebar (openvibe-shared kit.sidebar, plan L35): New chat and search on top, Codes' places as
        // vertical rows, then the conversations by when they last moved. A drawer on a phone (kit-web.js opens it).
        const now = new Date();
        const day0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
        const bucket = (row) => {
            const t = when(row.updated_at || row.created_at);
            return t >= day0 ? 'Today' : t >= day0 - 86400000 ? 'Yesterday' : t >= day0 - 6 * 86400000 ? 'This week' : 'Earlier';
        };
        const names = agentNames();
        const item = (row) => {
            const [, tone] = stateOf(row);
            const dot = waitingIds.has(row.id) ? 'needs' : tone === 'busy' ? 'busy' : tone === 'bad' ? 'bad' : null;
            const mark = row.kind === 'conductor' ? thread.face({ name: 'Orchestrator', mark: ico('conductor'), color: 'var(--accent)' }) : avatar(agentOf(row.agent, names));
            return { href: `/tasks/${encodeURIComponent(row.id)}`, label: titleOf(row), mark, meta: dot ? '' : ago(row.updated_at || row.created_at), here: row.id === currentId, dot };
        };
        // Pinned: the running conductors, then what the person pinned, the latest pin first.
        const pinTime = (x) => when(x.pinned_at);
        const pinned = [
            ...rows.filter((x) => x.kind === 'conductor' && x.outcome !== 'stopped' && !x.pinned_at).slice(0, 2),
            ...rows.filter((x) => x.pinned_at).sort((a, b) => pinTime(b) - pinTime(a)),
        ];
        const groups = [];
        for (const row of rows.filter((x) => !pinned.includes(x))) {
            const b = bucket(row);
            if (!groups.length || groups[groups.length - 1].title !== b) groups.push({ title: b, items: [] });
            groups[groups.length - 1].items.push(item(row));
        }
        const place = (label, href, icon, extra = {}) => ({ href, label, iconHtml: ico(icon), here: here === href, ...extra });
        return kit.sidebar({
            id: 'ch-rail', label: 'Codes',
            action: { href: '/', label: 'New chat', icon: 'pencil' },
            find: { action: '/tasks', name: 'q', placeholder: 'Search conversations', label: 'Search your conversations' },
            nav: [
                place('Orchestrator', '/orchestrator', 'conductor'),
                place('Agents', '/agents', 'agents'),
                place('Machines', 'https://openvibe.link/machines', 'machines'),
                place('OpenVibe Git', '/git', 'repo'),
                place('Memory', '/memory', 'memory'),
                place('Knowledge', '/knowledge', 'proof'),
                place('Usage', '/usage', 'usage'),
                // The task bridge's queue (plan new 268): only while /bridge is served, by the same check as its route.
                ...(bridgePageOn(ctx) ? [place('Task bridge', '/bridge', 'bridge')] : []),
                // Mission Control (plan new 189): only with CODES_MISSION_CONTROL on, the same switch as the page.
                ...(config.missionControl && config.missionControl.enabled ? [place('Mission Control', '/mission', 'mission')] : []),
                ...(waitingIds.size ? [{ href: '/approvals', label: 'Approvals', icon: 'hand', here: here === '/approvals', count: waitingIds.size }] : []),
                place('Settings', '/settings', 'settings'),
            ],
            sections: [
                ...(pinned.length ? [{ title: 'Pinned', items: pinned.map(item) }] : []),
                ...groups,
                ...(rows.length || rows.archived ? [] : [{ title: '', items: [], empty: 'Your conversations appear here.' }]),
                ...(rows.archived ? [{ title: 'Archived', items: [{ href: '/tasks?archived=1', label: `${rows.archived} archived`, mark: ico('archive'), here: here === '/tasks?archived=1' }] }] : []),
            ],
        });
    }

    // ── The thread (openvibe-shared/thread, plan L55 C4: one conversation UI for the network) ─────────────────────
    // A conversation is a list of turns: what the person said, and the agent's reply under its face and name. A
    // hand-over to another agent, or a wait, is a line across the thread. How a task ended is a card in its last reply.
    const STEP_ICON = { read: 'read', find: 'find', edit: 'edit', run: 'run', web: 'web', sub: 'sub', tool: 'tool' };
    // The live line says what the agent is doing, in words: "Editing server/app.js".
    const STEP_VERB = { read: 'Reading', find: 'Searching', edit: 'Editing', run: 'Running', web: 'Browsing', sub: 'Handing over', tool: 'Using' };
    /** What a tool call was given: its one line, whatever shape the agent wrote it in. */
    function toolWhat(b) {
        if (b.what) return String(b.what);
        const i = b.input;
        if (!i) return '';
        if (typeof i === 'string') return i;
        return String(i.file_path || i.path || i.command || i.pattern || i.query || i.url || '');
    }
    const errorRow = (msg) => thread.turn({ avatar: false, reply: thread.card({ tone: 'bad', text: msg }), attrs: { role: 'alert' } });
    /** One tool as a row of the kit's work list: its name, the one line it was given, and how it ended. */
    function workRow(s) {
        const st = s.ok == null ? (s.running ? 'is-run' : 'is-done') : (s.ok ? 'is-ok' : 'is-bad');
        const mark = st === 'is-run' ? '<span class="ovt-dot" aria-hidden="true"></span>' : st === 'is-done' ? '' : thread.icon(st === 'is-ok' ? 'ok' : 'bad');
        const what = s.what ? `<span class="ovt-w-in">${esc(md.clip(s.what, 90))}</span>` : '';
        const head = `${thread.icon(STEP_ICON[s.kind] || 'tool')}<b>${esc(s.name || 'Tool')}</b>${what}`;
        if (s.output == null && st !== 'is-run') return `<li class="ovt-w-tool ${st}"><div class="ovt-w-row">${head}<span class="ovt-w-st">${mark}</span></div></li>`;
        // Long output folds, and the fold says how much is in it: never hidden without a count.
        const count = s.output != null ? `<span class="ovt-w-in ovt-w-fold">${esc(md.outputLabel(s.output))}</span>` : '';
        const body = s.output != null ? md.outputBody(s.output) : '<p class="ovt-w-out ovt-muted">Running…</p>';
        return `<li class="ovt-w-tool ${st}"><details><summary>${head}${count}<span class="ovt-w-st">${mark}</span></summary>${body}</details></li>`;
    }
    /** The steps an agent took, as the kit's work rows: what it said along the way is a note, each tool a row. */
    function workHtml(steps, ms, { live = false, liveText = '' } = {}) {
        if (!steps.length && !live) return '';
        const rows = steps.map((s, i) => (s.said
            ? `<li class="ovt-w-note">${thread.icon('note')}<p>${esc(s.what)}</p></li>`
            : workRow(s.ok == null && live && i === steps.length - 1 ? { ...s, running: true } : s))).join('');
        const tools = steps.filter((s) => !s.said).length;
        const line = live
            ? `<span class="ovt-w-live" data-ovt-live>${esc(liveText || 'Starting')}…</span>`
            : `<span>${ms ? `Worked for ${esc(minutes(ms))}` : 'Worked'}${tools ? ` · ${tools} tool${tools === 1 ? '' : 's'}` : ''}</span>`;
        return `<details class="ovt-work"${live ? ' open data-open' : ''}><summary>${line}${thread.icon('chev', 'ovt-chev')}</summary><ol class="ovt-w-list" data-ovt-work>${rows}</ol></details>`;
    }
    /** One agent's reply from its session lines: the steps it took, then what it said last (its answer). */
    function agentReply(a, lines, { live = false, attempt = null } = {}) {
        const steps = [];
        const said = [];
        let done = null;
        for (const l of lines) {
            const b = asObject(l.body) || { t: 'text', text: String(l.body || '') };
            const t = b.t || l.kind;
            if (t === 'tool') steps.push({ id: b.id, name: b.name || 'tool', what: toolWhat(b), kind: stepKind(b.name), ok: null, output: null });
            else if (t === 'tool_result') { const s = steps.slice().reverse().find((x) => x.id && x.id === b.id) || steps[steps.length - 1]; if (s) { s.ok = b.ok !== false; if (b.output != null) s.output = String(b.output); } }
            else if (t === 'text' && b.text) said.push(String(b.text));
            else if (t === 'done') done = b;
            else if (t === 'note' && b.text) said.push(`> ${String(b.text)}`);
        }
        const first = lines[0] && when(lines[0].at), last = lines.length && when(lines[lines.length - 1].at);
        const ms = first && last ? last - first : 0;
        // The last thing it said is its answer; what it said along the way folds into the steps.
        const answer = (done && done.text) || said[said.length - 1] || '';
        const along = said.slice(0, answer && said[said.length - 1] === answer ? -1 : undefined);
        const all = [...along.map((text) => ({ said: true, what: firstLine(text, 140) })), ...steps];
        const ran = attempt ? [attempt.model, attempt.effort ? effortWord(attempt.effort) : null].filter(Boolean).join(' · ') : '';
        const lastStep = steps[steps.length - 1];
        const liveText = lastStep ? `${STEP_VERB[lastStep.kind] || 'Using'} ${lastStep.what || ''}`.trim() : '';
        const body = answer ? thread.answer({ html: md.markdown(answer) })
            : live ? '' : `<p class="ovt-muted">${esc(attempt && attempt.end_why ? attempt.end_why : 'It ended without a word.')}</p>`;
        return { who: { ...a, sub: ran }, reply: workHtml(all, ms, { live, liveText }) + body };
    }
    /**
     * What one turn changed by itself (plan §AD.6, Codes next (4); the attempt's turn_files): a fold at the end of that
     * turn's reply, when the task took more than one. A file the turn's own tools did not write (a patch, an install, a
     * formatter) is marked as from elsewhere.
     */
    function turnChanges(a) {
        // The attempt row's own column (migration 0043): codes.task@1's attempts do not carry it.
        const tf = require('../domain/turn-files').read(a && a.turn_files);
        const files = tf && Array.isArray(tf.files) ? tf.files.filter((f) => f && f.path) : [];
        if (!files.length) return '';
        const added = files.reduce((n, f) => n + (Number(f.added) || 0), 0), removed = files.reduce((n, f) => n + (Number(f.removed) || 0), 0);
        const elsewhere = files.filter((f) => f.authored === false).length;
        const word = { A: 'new', D: 'deleted', R: 'renamed', 'put back': 'put back' };
        const row = (f) => `<li><code>${esc(f.path)}</code>${word[f.status] ? `<span>${esc(word[f.status])}</span>` : ''}${f.authored === false ? '<span>from elsewhere</span>' : ''}<span class="ch-add">+${esc(f.added ?? '·')}</span><span class="ch-del">−${esc(f.removed ?? '·')}</span></li>`;
        const hint = tf.source === 'files' ? 'Measured file by file against the turn before.' : (elsewhere ? 'From elsewhere: the turn\'s own tools did not write it (a patch, an install or a formatter).' : '');
        return `<div class="ch-result ch-turn-files"><details class="ch-res-fold"><summary>${ico('files')}<b>This turn: ${files.length}${tf.truncated ? '+' : ''} file${files.length === 1 ? '' : 's'}</b><span class="ch-add">+${added}</span><span class="ch-del">−${removed}</span>${elsewhere ? `<span class="ch-muted">${elsewhere} from elsewhere</span>` : ''}${ico('chevron', 'ch-caret')}</summary><ul>${files.map(row).join('')}</ul>${hint ? `<p class="ch-res-line ch-muted">${esc(hint)}</p>` : ''}</details></div>`;
    }

    async function taskThread(row) {
        const names = agentNames();
        const attempts = tasks?.attempts ? (await tasks.attempts.list(row.id)).map((a) => ({ ...a, ...(tasks.attempts.present ? tasks.attempts.present(a) : {}) })) : [];
        let lines = await db.many('SELECT seq, at, kind, body, attempt_n FROM codes_session_lines WHERE task_id = $1 ORDER BY seq ASC LIMIT 4000', [row.id]);
        if (!lines.length) lines = (sessionLogOf(row) || []).map((body, i) => ({ seq: i + 1, at: null, kind: body && body.t, body, attempt_n: 1 }));
        const byAttempt = new Map();
        for (const l of lines) { const n = Number(l.attempt_n || 1); if (!byAttempt.has(n)) byAttempt.set(n, []); byAttempt.get(n).push(l); }
        const live = LIVE.includes(row.state);
        // Each attempt is a turn; the brief (or a note to carry on) is its person's side, a hand-over a line before it.
        const parts = [];
        let mine = { text: row.prompt || '', caption: 'The brief', files: await filesFor(row.id, 1) };
        let prev = null;
        for (const a of attempts) {
            const n = Number(a.n);
            const files = n === 1 ? mine.files : await filesFor(row.id, n);
            if (prev) {
                const note = /^carried on by the owner: /.exec(a.why || '') ? String(a.why).replace(/^carried on by the owner: /, '') : null;
                if (note) mine = { text: note, files };
                else if (a.agent && prev.agent && a.agent !== prev.agent) parts.push({ divider: `${agentOf(a.agent, names).name} took over${prev.end_why ? `: ${agentOf(prev.agent, names).name} ${prev.end_why}` : ''}` });
                else if (a.why) parts.push({ divider: String(a.why) });
            }
            const isLive = live && n === Number(attempts[attempts.length - 1].n);
            const reply = agentReply(agentOf(a.agent || row.agent, names), byAttempt.get(n) || [], { live: isLive, attempt: a });
            if (!isLive && attempts.length > 1) reply.reply += turnChanges(a);
            parts.push({ n, open: isLive, you: mine, ...reply });
            mine = null;
            prev = a;
        }
        if (!attempts.length) parts.push({ n: 1, open: live, you: mine, ...agentReply(agentOf(row.agent, names), lines, { live }) });
        // How it ended goes in the last reply.
        const lastTurn = parts.filter((p) => !p.divider).pop();
        if (!live && lastTurn) lastTurn.reply += await resultCard(row);
        return parts.map((p) => (p.divider ? thread.divider({ text: p.divider })
            : thread.turn({ id: `a${p.n}`, open: p.open, state: p.open ? 'running' : null, you: p.you || {}, who: p.who, reply: p.reply, attrs: { 'data-attempt': p.n } })));
    }
    async function conductorThread(row, view) {
        const out = [];
        const names = agentNames();
        const live = LIVE.includes(row.state);
        const msgs = view.messages || [];
        let previous = null;
        for (const m of msgs) {
            // The agent that answered this turn (the failover may have moved it), and a line where it changed.
            const a = agentOf(m.agent || 'claude-code', names);
            const who = { ...a, sub: m.model || (m.agent && m.agent !== 'claude-code' ? '' : row.model) || '' };
            if (m.switch_note) out.push(thread.divider({ text: m.switch_note }));
            else if (previous && m.agent && m.agent !== previous) out.push(thread.divider({ text: `${a.name} carries on` }));
            if (m.agent) previous = m.agent;
            const files = (m.attachments || []).map((f, i) => ({ href: `/api/v1/tasks/${encodeURIComponent(row.id)}/messages/${encodeURIComponent(m.id)}/attachments/${i}`, name: f.name, size: f.size, image: /^image\//.test(String(f.mime || '')) }));
            const mine = { text: m.n === 1 ? (m.prompt || 'Pick up the plan') : m.prompt, caption: m.n === 1 ? 'Hand-over brief' : '', files };
            const id = `m${Number(m.n) || out.length + 1}`;
            if (m.state === 'running' || (live && m === msgs[msgs.length - 1] && m.state !== 'done')) {
                const lines = await db.many('SELECT seq, at, kind, body FROM codes_session_lines WHERE task_id = $1 ORDER BY seq DESC LIMIT 300', [row.id]);
                const r = agentReply(a, lines.reverse(), { live: true, attempt: { model: m.model || row.model } });
                out.push(thread.turn({ id, open: true, state: 'running', you: mine, who: r.who, reply: r.reply }));
            } else if (m.result && m.result.summary) {
                out.push(thread.turn({ id, you: mine, who, reply: thread.answer({ html: md.markdown(m.result.summary) }) }));
            } else if (m.error) {
                out.push(thread.turn({ id, you: mine, who, reply: `<p class="ovt-muted">${esc(m.error)}</p>` }));
            } else if (m.state === 'queued') {
                out.push(thread.turn({ id, you: mine, reply: null }));
                out.push(thread.divider({ text: 'Waiting for the turn before it to end', icon: 'wait' }));
            } else out.push(thread.turn({ id, you: mine, reply: null }));
        }
        // What waits for a yes, as a reply of its own at the end of the thread.
        const asks = (view.approvals || []).map((ap) => approvalCard(row, ap)).join('');
        if (asks) out.push(thread.turn({ id: 'asks', who: { ...agentOf('claude-code', names), sub: row.model || '' }, reply: asks }));
        return out;
    }
    const approvalCard = (row, ap) => thread.card({
        tone: 'wait', icon: 'shield', title: ap.tool || 'A tool', text: 'wants to run', code: ap.summary || '',
        form: { action: `/tasks/${encodeURIComponent(row.id)}/approvals/${encodeURIComponent(ap.id)}`, buttons: [{ name: 'decision', value: 'allow', label: 'Allow' }, { name: 'decision', value: 'deny', label: 'Deny', quiet: true }] },
    });

    /** A pushed branch by name, linked to its page when the result gave an https one. */
    const branchLink = (p) => (p.href ? `<a href="${esc(p.href)}" rel="noopener noreferrer"><code>${esc(p.branch)}</code></a>` : `<code>${esc(p.branch)}</code>`);

    /** How the task ended, as one card: the files and the diff, the proof item by item, and the pull request or why none. */
    async function resultCard(row) {
        const result = asObject(row.result) || {};
        const files = Array.isArray(result.files) ? result.files.filter((f) => f && f.path) : [];
        const patch = typeof result.patch === 'string' ? result.patch : '';
        const push = asObject(result.push) || {};
        const pushed = pushedBranch(result);
        const proof = tasks?.proof ? tasks.proof.present(await tasks.proof.list(row.id)) : [];
        const [word, tone] = stateOf(row);
        const fold = (icon, head, body) => `<details class="ch-res-fold"><summary>${ico(icon)}${head}${ico('chevron', 'ch-caret')}</summary>${body}</details>`;
        const parts = [];
        if (tone === 'bad') {
            const note = row.outcome_note || row.error || '';
            const words = require('./outcome-words');
            parts.push(`<p class="ch-res-line is-bad">${ico('bad')}<span><b>${esc(word)}</b> ${esc(words.peopleNote(word, note))}</span></p>`);
            // An AI refusal in words above; its status and code here, folded (UI note #824).
            if (words.aiReason(note)) parts.push(`<details class="ch-why"><summary>Details</summary><pre tabindex="0">${esc(String(note).trim())}</pre></details>`);
        }
        // The count comes from the file list alone, and the diff stands on its own: a result with a patch but no list
        // says where the work is and shows the diff, never "0 files changed" above a real edit.
        const diff = patch ? `<details class="ch-diff"><summary>The diff${result.patch_truncated ? ' (cut to fit)' : ` · ${patch.split('\n').length} lines`}</summary><pre tabindex="0">${esc(patch)}</pre></details>` : '';
        if (files.length) {
            const added = files.reduce((n, f) => n + (Number(f.added) || 0), 0), removed = files.reduce((n, f) => n + (Number(f.removed) || 0), 0);
            parts.push(fold('files', `<b>${files.length} file${files.length === 1 ? '' : 's'} changed</b><span class="ch-add">+${added}</span><span class="ch-del">−${removed}</span>`,
                `<ul>${files.map((f) => `<li><code>${esc(f.path)}</code><span class="ch-add">+${esc(f.added ?? '·')}</span><span class="ch-del">−${esc(f.removed ?? '·')}</span></li>`).join('')}</ul>${diff}`));
        } else {
            // The branch holds the work even when this result kept no file list: never a silent "nothing changed".
            if (pushed) parts.push(`<p class="ch-res-line">${ico('files')}<span>The changes are on ${branchLink(pushed)}.${pushed.compare ? ` <a href="${esc(pushed.compare)}" rel="noopener noreferrer">See the patch</a>` : ''}</span></p>`);
            if (diff) parts.push(diff);
        }
        if (proof.length) {
            const passed = proof.filter((p) => p.ok && !p.skipped).length;
            const item = (p) => {
                const state = p.skipped ? 'Skipped' : p.ok ? 'Passed' : 'Failed';
                const detail = asObject(p.detail) || {};
                const shots = p.kind === 'screenshots' && Array.isArray(detail.shots)
                    ? `<ul class="ch-shots">${detail.shots.map((x) => `<li class="${x.ok === false ? 'is-bad' : ''}">${esc(`${x.route || '/'} at ${Number(x.width) || 0} px`)}${x.summary ? `: ${esc(x.summary)}` : ''}</li>`).join('')}</ul>` : '';
                return `<li class="${p.skipped ? '' : p.ok ? 'is-ok' : 'is-bad'}">${ico(p.skipped ? 'tool' : p.ok ? 'ok' : 'bad')}<b>${esc(p.label || p.kind)}</b><em>${state}</em><span>${esc(p.summary || '')}</span>${shots}</li>`;
            };
            parts.push(fold('proof', `<b>Proof</b><span class="ch-muted">${passed} of ${proof.length} passed</span>`, `<ul class="ch-proof">${proof.map(item).join('')}</ul>`));
        } else parts.push(`<p class="ch-res-line ch-muted">${ico('proof')}<span>This task has no proof: it ended before proof was collected.</span></p>`);
        if (push.pull_request) parts.push(`<p class="ch-res-line">${ico('pr')}<a href="${esc(push.pull_request)}" rel="noopener noreferrer">The pull request</a>${push.branch ? `<span class="ch-muted">${esc(push.branch)}</span>` : ''}</p>`);
        else {
            const why = push.pull_request_error ? `The pull request was not opened: ${push.pull_request_error}`
                : push.pushed ? 'The branch was pushed, but no pull request was asked for.' : 'This task did not ask for a pull request.';
            const own = push.pull_request_error && pushed && pushed.open ? ` <a href="${esc(pushed.open)}" rel="noopener noreferrer">Open it from the branch</a>` : '';
            parts.push(`<p class="ch-res-line ch-muted">${ico('pr')}<span>${esc(why)}${pushed ? ` ${branchLink(pushed)}` : ''}${own}</span></p>`);
        }
        return thread.card({ tone: tone === 'bad' ? 'bad' : 'info', html: `<div class="ch-result">${parts.join('')}</div>` });
    }

    // ── The composer ─────────────────────────────────────────────────────────────────────────────────────────────
    function whoPicker(selected, { label = 'Who works on it', auto = null, cls = '', ready = null, catalog = null } = {}) {
        const all = models.choices(harnesses, catalog);
        const groups = new Map();
        for (const c of all.slice(1)) { if (!groups.has(c.group)) groups.set(c.group, []); groups.get(c.group).push(c); }
        // A saved default agent ("openvibe-ai|") keeps its selection while its models come from AI's catalog: the
        // picker shows that agent's own default (legacy `openvibe`, else its first catalog entry) instead of falling
        // back to Auto.
        let chosen = selected;
        if (selected && selected.endsWith('|') && !all.some((c) => c.value === selected)) {
            const agent = selected.slice(0, -1);
            const preferred = all.find((c) => c.value === `${agent}|openvibe`) || all.find((c) => String(c.value).startsWith(`${agent}|`));
            if (preferred) chosen = preferred.value;
        }
        // Each agent and model says what it is ready for on the person's machines (Shared's select draws it); an
        // OpenVibe.AI model says its own retail price and availability instead (AI Exchange P9).
        const opt = (c) => {
            const own = c.detail != null || c.state != null || c.badge != null;
            const attrs = own ? optionAttrs({ desc: c.detail, state: c.state, badge: c.badge }) : (ready ? optionAttrs(ready.get(String(c.value).split('|')[0])) : '');
            // A model AI says cannot answer is shown, never chosen (12-09).
            return `<option value="${esc(c.value)}"${chosen === c.value ? ' selected' : ''}${c.state === 'bad' && chosen !== c.value ? ' disabled' : ''}${c.note ? ` title="${esc(c.note)}"` : ''}${attrs}>${esc(c.label)}</option>`;
        };
        const first = auto ? `<option value="">${esc(auto)}</option>` : opt(all[0]);
        // What the page opened with: a different pick shows as a chip beside the composer's Options (thread.js).
        const opened = chosen && all.some((c) => c.value === chosen) ? chosen : auto ? '' : String(all[0].value);
        return `<label class="ch-pick${cls ? ` ${cls}` : ''}" title="${esc(label)}"><span class="ch-sr">${esc(label)}</span>${ico('agents')}<select name="who" data-ch-who data-ov-select="bare" data-ov-title="${esc(label)}" data-ovt-default="${esc(opened)}">${first}${[...groups].map(([g, list]) => list.length > 1 ? `<optgroup label="${esc(g)}">${list.map(opt).join('')}</optgroup>` : opt(list[0])).join('')}</select>${ico('chevron', 'ch-caret')}</label>`;
    }
    // The effort in plain words (the shared ladder underneath; each agent gets the nearest level it accepts).
    const EFFORT = [['', 'Effort: auto'], ['low', 'Quick'], ['medium', 'Balanced'], ['high', 'Thorough'], ['max', 'Deepest']];
    const effortWord = (v) => (EFFORT.find(([k]) => k === v) || [null, v])[1];
    function effortPicker(selected = '', cls = '') {
        return `<label class="ch-pick${cls ? ` ${cls}` : ''}" title="How hard it thinks"><span class="ch-sr">Effort</span>${ico('sub')}<select name="effort" data-ch-effort data-ov-select="bare" data-ov-title="Effort" data-ovt-default="${esc(selected)}">${EFFORT.map(([v, l]) => `<option value="${v}"${selected === v ? ' selected' : ''}>${l}</option>`).join('')}</select>${ico('chevron', 'ch-caret')}</label>`;
    }
    // The composer's files: the kit's own attach menu (thread.composer) draws one + button whose menu holds Files,
    // Photos and videos, Take a photo and From your OpenVibe files. The limits are the + button's title now
    // (the owner, 11-14: the note repeated them on every page); they show in the note only when a file is
    // refused. The server keeps the rules themselves (server/domain/attachments.js).
    const ATTACH_ACCEPT = 'image/*,text/*,application/pdf,application/zip,.pdf,.zip,.md,.markdown,.json,.js,.ts,.jsx,.tsx,.py,.css,.html,.xml,.yml,.yaml,.toml,.sql,.csv,.log,.txt';
    const MEDIA_LIBRARY = (() => { try { const m = require('openvibe-contracts').services.get('media'); return (m && m.publicOrigin) || null; } catch { return null; } })();
    const ATTACH_LIMITS = 'Files: up to 10, 20 MB each, 50 MB a message. Programs can\u2019t be attached.';
    /** The kit's composer with Codes' pickers in its tools, where the work runs under the bar, and its JSON route. */
    function composer({ action, api = '', placeholder, pickers = '', options = '', examples = [], live = false, stopAction = '', note = '', id = null, where = '', files = false, value = '' }) {
        return thread.composer({
            action, id, placeholder, label: placeholder, tools: pickers,
            // One + button with the kit's menu: the files ride with the message, and the page's own script sends them.
            attach: files ? { accept: ATTACH_ACCEPT, menu: true, library: MEDIA_LIBRARY, name: 'files' } : null,
            options: options ? { html: options, label: 'Options' } : null, examples, value,
            foot: `${files ? `<noscript><label>Attach files<input type="file" name="files" accept="${esc(ATTACH_ACCEPT)}" multiple></label></noscript>` : ''}${where}`,
            note,
            attrs: {
                ...(api ? { 'data-ch-api': api } : {}),
                // The limits ride with the box (the + button's title); the ids of the files ride with the message.
                // No kit "more" sheet (the + is the attach menu) and no AI caption on a picture: Codes is not a photo site.
                ...(files ? { 'data-ch-files': ATTACH_LIMITS, 'data-ovc-ids': 'attachment_ids', 'data-ovc-no-more': true, 'data-ovc-caption': 'off' } : {}),
            },
            busy: live, stopAction: live && stopAction ? stopAction : null, maxlength: 16000,
        });
    }

    // ── Pages ────────────────────────────────────────────────────────────────────────────────────────────────────
    /** The frame every signed-in page shares: the rail, the conversation (or a page) and, for a task, the panel. */
    async function frame(req, res, { currentId = null, status = 200, title, heading = null, state = '', turns = [], empty = '', composerHtml = '', panel = '', streamUrl = '', start = false, page = null, here = '', css = [], scripts = [], styles = [], sharedScripts = [] }) {
        const rows = await conversations(req.viewer.subject);
        const waiting = approvals ? await approvals.inbox(req.viewer.subject).catch(() => []) : [];
        const waitingIds = new Set(waiting.map((a) => a.task_id));
        const view = thread.page({
            sidebar: railHtml(rows, currentId, waitingIds, here),
            head: thread.head({ title: heading == null ? '' : heading, sidebar: 'ch-rail', sidebarLabel: 'Your conversations', actions: state, panel: panel ? 'ch-side' : null, panelLabel: 'What it did' }),
            turns, empty, composer: composerHtml, panel, main: page, center: start, label: page != null ? title : 'Conversation',
            cls: page != null ? 'is-page' : '',
        });
        const body = `<div class="ch" data-chat${streamUrl ? ` data-ch-stream="${esc(streamUrl)}"` : ''}>${view}</div>`;
        // The kit's composer (ov-composer.js) is here, not fetched by the thread's script at runtime: Codes' own
        // script joins it (the files' transport) before a person can pick anything.
        const shared = [...new Set(['kit-web.js', 'ov-thread.js', 'ov-composer.js', 'ov-upload.js', ...sharedScripts])];
        return send(res, status, { viewer: req.viewer, config, path: req.originalUrl, title: `${title} · Codes`, css: [...css, 'css/chat.css'], styles: ['kit.css', 'thread.css', 'ov-upload.css', ...styles], sharedScripts: shared, scripts: [...scripts, 'js/md.js', 'js/chat.js'], body: raw(body) });
    }

    /** The panel: who worked on it, and where the work is. */
    /**
     * The conductor's usage (the failover): each agent of its chain, how full its fullest window is and when it frees,
     * and which one takes the next turn. Fallbacks are chosen in Settings.
     */
    function usageSection(usage) {
        if (!usage || !usage.chain || !usage.chain.length) return null;
        const words = { ok: 'has room', near: 'nearly full', full: 'full', login: 'not signed in', absent: 'not installed', unknown: 'no reading yet' };
        const rows = usage.chain.map((u, i) => {
            const next = usage.next && usage.next.agent === u.agent && (usage.next.model || null) === (u.model || null);
            const pct = u.pct == null ? null : Math.max(0, Math.min(100, Number(u.pct)));
            const meter = pct == null ? '' : `<span class="ch-usage-meter${u.state === 'full' ? ' is-full' : u.state === 'near' ? ' is-near' : ''}" role="img" aria-label="${esc(`${u.window || 'window'}: ${pct}% used`)}"><span style="width:${pct}%"></span></span>`;
            const sub = [i === 0 ? 'its own agent' : `fallback ${i}`, u.pct != null ? `${u.pct}% of ${u.window || 'a window'}` : words[u.state] || u.state, u.resets].filter(Boolean).join(' · ');
            return { who: agentOf(u.agent, agentNames()), html: `<b>${esc(u.name)}${u.model ? ` · ${esc(u.model)}` : ''}${next ? ' <em class="ch-usage-next">next turn</em>' : ''}</b><small>${esc(sub)}</small>${meter}` };
        });
        const foot = usage.fallbacks
            ? `<p class="ch-usage-foot">At ${esc(usage.switch_pct)}% of a window the next turn moves to the first fallback with room. <a href="/settings#conductor">Change</a></p>`
            : `<p class="ch-usage-foot">No fallback yet: when ${esc(usage.chain[0].name)} runs out, the conductor waits. <a href="/settings#conductor">Add a fallback</a></p>`;
        return { title: 'Usage', rows, html: `${usage.note ? `<p class="ch-usage-note">${esc(usage.note)}</p>` : ''}${foot}` };
    }

    async function sideHtml(row, view = null) {
        const names = agentNames();
        const attempts = tasks?.attempts ? await tasks.attempts.list(row.id) : [];
        const result = asObject(row.result) || {};
        const repo = repoLabel(row.repo);
        const where = [
            row.repo ? { iconHtml: ico('repo'), html: `<a href="${esc(row.repo)}" rel="noopener noreferrer">${esc(repo || 'The repository')}</a>` } : null,
            row.folder ? { iconHtml: ico('folder'), html: `<code>${esc(row.folder)}</code>` } : null,
            Number.isFinite(Number(result.cost_usd)) && Number(result.cost_usd) > 0 ? { iconHtml: ico('usage'), html: `about $${Number(result.cost_usd).toFixed(2)} of model use` } : null,
        ].filter(Boolean);
        const people = attempts.map((a) => { const g = agentOf(a.agent, names); return { who: g, title: g.name, sub: [a.model, tasks.attempts.wordsOf && a.reason ? tasks.attempts.wordsOf(a.reason) : a.state].filter(Boolean).join(' · ') }; });
        return thread.panel({ id: 'ch-side', title: 'What it did', sections: [
            view && view.usage ? usageSection(view.usage) : null,
            people.length ? { title: 'Agents', rows: people } : null,
            where.length ? { title: 'Where', rows: where } : null,
            view ? null : await replaySection(row),
            keepSection(row),
        ] });
    }

    /**
     * The one assignment receipt of a task handed to a machine the person picked (plan 307): the machine, the agent
     * and whether the machine took it, read from the task as it is now. A task left to Auto (and every task from
     * before machines were picked) has no pin, so no receipt: its panel says where it ran.
     */
    async function handoffReceipt(req, row) {
        if (!row.pin) return null;
        const compute = await computeFor(req);
        const hit = ((compute && compute.ok && compute.candidates) || []).find((m) => m && m.id === row.pin);
        const where = hit && hit.name ? String(hit.name).slice(0, 80) : 'your machine';
        const first = tasks?.attempts ? (await tasks.attempts.list(row.id))[0] : null;
        const agent = agentOf((first && first.agent) || row.agent, agentNames()).name;
        const model = (first && first.model) || row.model || '';
        const took = !!row.started_at || ['running', 'succeeded'].includes(row.state);
        const outcome = took ? `${where} took it`
            : row.state === 'queued' ? `waiting for ${where}`
                : row.state === 'placed' ? `sent to ${where}`
                    : row.state === 'expired' ? `${where} did not take it in time` : `${where} did not start it`;
        return thread.divider({ text: `Handed to ${where} for ${agent}${model ? ` \u00b7 ${model}` : ''} \u00b7 ${outcome}` });
    }

    /** Pin it to the top of the rail, or archive it out of the rail: the person's own choice, never automatic. */
    const keepButton = (row, action, on, label, icon) => `<form method="post" action="/tasks/${encodeURIComponent(row.id)}/${action}"><input type="hidden" name="${action}" value="${on ? '1' : '0'}">`
        + `<button class="ovk-btn ovk-btn--quiet" type="submit">${ico(icon)}<span>${esc(label)}</span></button></form>`;
    function keepSection(row) {
        const note = row.archived_at
            ? '<p>Archived: it is not in your list. Nothing was deleted; writing to it brings it back.</p>'
            : row.pinned_at ? '<p>Pinned to the top of your list.</p>' : '';
        // Without JavaScript a phone opens this drawer by its address (#keep, chat.css); a link away closes it.
        const html = `<div class="ch-keep" id="keep">${note}<div class="ch-keep-acts">`
            + (row.archived_at ? '' : keepButton(row, 'pin', !row.pinned_at, row.pinned_at ? 'Unpin' : 'Pin', 'pin'))
            + keepButton(row, 'archive', !row.archived_at, row.archived_at ? 'Unarchive' : 'Archive', 'archive')
            + '</div><noscript><a class="ch-keep-close" href="#">Close</a></noscript></div>';
        return { title: 'Your list', html };
    }
    /** Without JavaScript the panel's button does nothing: this link opens the drawer at Pin and Archive (chat.css). */
    const keepLink = () => `<noscript><a class="ovt-btn ch-keep-go" href="#keep" aria-label="Pin or archive" title="Pin or archive">${ico('pin')}</a></noscript>`;
    /** What a Pin or Archive press did, in the conversation where any screen sees it, with the way back. */
    const KEPT = {
        pinned: ['Pinned to the top of your list.', 'pin', '0', 'Unpin'],
        unpinned: ['Unpinned: it is back in your list by when it last moved.', 'pin', '1', 'Pin again'],
        archived: ['Archived: it is out of your list, nothing was deleted. Writing to it brings it back.', 'archive', '0', 'Unarchive'],
        unarchived: ['Back in your list.', 'archive', '1', 'Archive again'],
    };
    function keptTurn(req, row) {
        // Only the four answers: ?kept=toString (any name an object inherits) is not one, and must not break the page.
        const key = String(req.query.kept || '');
        const said = Object.hasOwn(KEPT, key) ? KEPT[key] : null;
        if (!said) return [];
        const [text, action, value, label] = said;
        return [thread.turn({ avatar: false, attrs: { id: 'kept', role: 'status' }, reply: thread.card({ tone: 'ok', text, form: { action: `/tasks/${encodeURIComponent(row.id)}/${action}`, buttons: [{ name: action, value, label, quiet: true }] } }) })];
    }

    ctx.chatShell = (req, res, { title, body, status = 200, css = [], scripts = [], styles = [], sharedScripts = [], here = '' }) => frame(req, res, {
        title, status, page: body, here, css, scripts, styles, sharedScripts,
    });

    /** The person's machines, for the line that says where the work runs: never more than 1.5 s, never fatal. */
    async function machinesFor(req) {
        // The current token only: a refresh here would rotate the session with no response to save it on.
        const token = req.token || (req.viewer && req.viewer.token) || null;
        if (!token || !machines || !machines.list) return null;
        let timer;
        const late = new Promise((resolve) => { timer = setTimeout(resolve, 1500, null); if (timer.unref) timer.unref(); });
        const read = Promise.resolve().then(() => machines.list(token)).catch(() => null);
        const out = await Promise.race([read, late]).finally(() => clearTimeout(timer));
        return out && out.ok ? (out.machines || []).filter((m) => m && m.state !== 'revoked') : null;
    }
    async function computeFor(req) {
        const token = req.token || (req.viewer && req.viewer.token) || null;
        if (!token || !machines?.compute) return null;
        let timer;
        const late = new Promise((resolve) => { timer = setTimeout(resolve, 1500, null); if (timer.unref) timer.unref(); });
        const read = Promise.resolve().then(() => machines.compute(token)).catch(() => null);
        const out = await Promise.race([read, late]).finally(() => clearTimeout(timer));
        // An answer with no list of machines in it was not read: the form and the task's receipt say so, never a 500.
        return out && Array.isArray(out.candidates) ? { ...out, sources: Array.isArray(out.sources) ? out.sources : [] } : null;
    }
    /**
     * What became of the machine a "Run here" link named (?machine=, a device id from openvibe.my or Link's window):
     * picked when Link says it is ready now, else why not, and Auto stays picked. A list that could not be read is
     * said as such, never as "not yours".
     */
    function runHere(id, compute) {
        if (!id) return null;
        if (!compute || !compute.ok || !Array.isArray(compute.candidates)) return { note: 'Codes could not check that machine just now, so Auto picks one of your ready machines' };
        const m = compute.candidates.find((c) => c && c.id === id);
        if (!m) return { note: 'That machine is not one of your Link machines, so Auto picks one of your ready machines' };
        if (m.status !== 'ready') return { note: `${String(m.name || 'That machine').slice(0, 80)} can\u2019t take a task now${m.reason ? ` (${String(m.reason).replace(/[.\s]+$/, '').slice(0, 160)})` : ''}, so Auto picks one of your ready machines` };
        return { ready: m };
    }
    /** Where an agent's work runs, in one line: the person's own computer (which one, or how to pair one). */
    function whereAgents(list, here = null, agent = null) {
        const tail = '<span class="ch-where-tail">in a fresh copy of the code, with a pull request at the end</span>';
        if (here && here.ready) return `${ico('machines')}<span>Runs on <b>${esc(String(here.ready.name || 'your computer').slice(0, 80))}</b>${agent ? ` with <b>${esc(agent)}</b>` : ''} <em class="ch-on">online</em> ${tail}</span>`;
        if (here && here.note) return `${ico('machines')}<span>${esc(here.note)}.</span>`;
        if (list == null) return `${ico('machines')}<span>Runs on your computer ${tail}</span>`;
        if (!list.length) return `${ico('machines')}<span>Runs on your computer. <a href="https://openvibe.link/machines#pair">Pair it first</a>: it takes a minute, and the task waits for it.</span>`;
        const on = list.find((m) => m.state === 'online');
        const m = on || list[0];
        const name = esc(m.name || m.node_id || 'your computer');
        return `${ico('machines')}<span>Runs on <b>${name}</b>${on ? ' <em class="ch-on">online</em>' : ' when it is on'} ${tail}</span>`;
    }

    // A new conversation: what you are making (something new, an OpenVibe project or your own code), the ideas rail,
    // and the composer. Every choice is a form field, so it all works without JavaScript; public/js/chat.js only makes
    // the rail move, fills the box from an idea and swaps the placeholder.
    r.get('/', async (req, res, next) => {
        if (!viewer(req)) return next();
        const settings = await userSettings.get(req.viewer.subject).catch(() => ({}));
        const [repos, mine, compute, reported, officialNodes] = await Promise.all([
            github ? github.recent(req.viewer.subject, 6).catch(() => []) : [],
            machinesFor(req),
            computeFor(req),
            fleet ? fleet.latest(req.viewer.subject).catch(() => null) : null,
            fleet?.publicNodes ? fleet.publicNodes() : null,
        ]);
        const asked = String(req.query.repo || '');
        // A repository shows by its name (owner/name), not a cut-off URL; the server reads either.
        const repo = asked || (repos[0] && (repos[0].full_name || repos[0].url)) || '';
        // The Dock's Code tab names the ways create|openvibe|repo; the site's own are new|openvibe|code.
        const askedMode = { create: 'new', openvibe: 'openvibe', repo: 'code', new: 'new', code: 'code' }[String(req.query.mode || '')];
        // "Run here" (plan 307): a link that names one of the person's machines, and maybe the agent, opens this form
        // with them picked, for their own code: something new is built online, not on a machine.
        const askedMachine = String(req.query.machine || '').slice(0, 128);
        const askedAgent = String(req.query.agent || '').slice(0, 100);
        const agentKnown = !!askedAgent && (harnesses?.list?.() || []).some((a) => a.id === askedAgent);
        let here = runHere(askedMachine, compute);
        const mode = askedMode || (asked || askedMachine ? 'code' : repos.length ? 'code' : 'new');
        // The Dock's fallback when the tasks API is unreachable: its link carries the words here.
        const prompt = String(req.query.prompt || '').slice(0, 4000);
        const kind = start.KINDS[req.query.kind] ? req.query.kind : 'website';
        const chosenProject = start.project(req.query.project) ? String(req.query.project) : 'auto';
        const error = String(req.query.error || '').slice(0, 200);
        const name = String(req.viewer.displayName || req.viewer.username || '').split(' ')[0];

        // The three ways to start: radio cards above the composer (they belong to its form by id).
        // One switch (the owner, 11-07: the three tall cards "rework these"): a short name each; what it means is the line
        // under the composer, which changes with the choice.
        const MODE_CARDS = [
            // 11-09, the owner: "project makes it sound a little scary… something cooler, that knows you can do different
            // things"; and "instead of OpenVibe site, just OpenVibe: people work on OpenVibe, which lets you do any platform".
            ['new', 'spark', 'Create', 'A website, game or app, built online: nothing to install'],
            ['openvibe', 'ov', 'OpenVibe', `Improve Live, Chat, Games or any of ${start.PROJECTS.length} OpenVibe projects`],
            ['code', 'repo', 'My code', 'Any Git repository, private ones too; agents work on your computer'],
        ];
        const modes = `<div class="ch-modes" role="radiogroup" aria-label="What are you making?">${MODE_CARDS.map(([v, icon, title, line]) => `<label class="ch-mode" title="${esc(line)}"><input type="radio" name="mode" value="${v}" form="ch-start"${mode === v ? ' checked' : ''} data-ch-mode><span class="ch-mode-i">${ico(icon)}</span><b>${esc(title)}</b></label>`).join('')}</div>`;

        // The pickers: each shows for the way it belongs to (CSS reads the checked card).
        // What it is: icon chips from the design system's icons (the owner, 11-07: "switching from website to game should
        // be easy … 2D or 3D … more icons"); a game asks 2D or 3D right beside it.
        const dim = start.DIMS[req.query.dim] ? String(req.query.dim) : '2d';
        const kindPick = `<div class="ch-kinds ch-for-new" role="radiogroup" aria-label="What it is" data-ovt-default="${esc(kind)}"><span class="ch-sr">What it is</span>${Object.entries(start.KINDS).map(([v, k]) => `<label class="ch-kind"><input type="radio" name="kind" value="${v}" form="ch-start"${kind === v ? ' checked' : ''} data-ch-kind><span class="ov-icon" data-icon="${esc(k.icon || 'ov')}" data-size="22" aria-hidden="true"></span><span>${esc(k.label)}</span></label>`).join('')}<span class="ch-dims" role="radiogroup" aria-label="2D or 3D" data-ovt-default="${esc(dim)}">${Object.keys(start.DIMS).map((d) => `<label class="ch-dim"><input type="radio" name="dim" value="${d}" form="ch-start"${dim === d ? ' checked' : ''}><span>${d.toUpperCase()}</span></label>`).join('')}</span></div>`;
        const groups = [...new Set(start.PROJECTS.map((p) => p.group))];
        const projectPick = `<label class="ch-pick ch-for-openvibe" title="Which OpenVibe project"><span class="ch-sr">Which OpenVibe project</span>${ico('ov')}<select name="project" data-ch-project data-ov-select="bare" data-ov-title="Which OpenVibe project" data-ovt-default="${esc(chosenProject)}"><option value="auto"${chosenProject === 'auto' ? ' selected' : ''}>Codes picks for you</option>${groups.map((g) => `<optgroup label="${esc(g)}">${start.PROJECTS.filter((p) => p.group === g).map((p) => `<option value="${esc(p.repository)}"${chosenProject === p.repository ? ' selected' : ''}${p.line ? ` title="${esc(p.line)}"` : ''}>${esc(p.name)}${p.domain ? ` · ${esc(p.domain)}` : ''}</option>`).join('')}</optgroup>`).join('')}</select>${ico('chevron', 'ch-caret')}</label>`;
        const repoPick = `<label class="ch-pick ch-pick-repo ch-for-code" title="Repository"><span class="ch-sr">Repository: owner/name or any Git URL</span>${ico('repo')}<input name="repo" type="text" inputmode="url" spellcheck="false" autocapitalize="off" value="${esc(repo)}" placeholder="owner/name or any Git URL" autocomplete="off" data-ch-repo data-ov-combo="/api/v1/me/repos" data-ov-combo-create="/api/v1/repos"></label>`;
        const ready = await readyFor(req);
        const catalog = await aiModels();
        // Runs on (plan new 49): with Auto or an agent that does not sign in on a machine, Link's word on each machine;
        // for an agent that does, each machine says whether it is installed AND signed in there, or why not. OpenVibe's
        // and shared machines are listed with Link's status and price, never picked. public/js/chat.js shows the
        // chosen agent's rows; without it every row shows, and POST /chat checks the pair again.
        const machineOpt = (m, attrs, picked = false) => `<option value="${esc(m.id)}"${m.ready ? (picked ? ' selected' : '') : ' disabled'}${attrs}${optionAttrs({ state: m.ready ? 'ok' : 'off', badge: m.ready ? 'Ready' : 'Not ready', desc: m.price || 'No rental fee' })}>${esc(m.name)} · ${m.ready ? 'Ready' : esc(m.reason)}</option>`;
        const agentList = models.list(harnesses, { cap: 24 }).map((a) => ({ id: a.agent, name: a.name }));
        const own = machineChoice.ownChoices({ agents: agentList, compute, machines: (reported && reported.machines) || [] });
        // "Run here" (plan 307) under the per-agent rule: when the agent the form opens with signs in on a machine, the
        // named machine is picked in that agent's own rows and only where it is Ready for it, else Auto stays and says why.
        const formAgent = agentKnown ? askedAgent : String(settings.default_agent || '');
        const agentRows = !!formAgent && own.some((m) => m.agent === formAgent);
        if (here && here.ready && agentRows) {
            const row = own.find((m) => m.agent === formAgent && m.id === String(here.ready.id));
            if (!row || !row.ready) {
                const who = (agentList.find((a) => a.id === formAgent) || {}).name || formAgent;
                const why = String((row && row.reason) || 'Unavailable').replace(/[.\s]+$/, '').slice(0, 160);
                here = { note: `${String(here.ready.name || 'That machine').slice(0, 80)} can\u2019t take ${who} now (${why}), so Auto picks one of your ready machines` };
            }
        }
        const pickedId = here && here.ready ? String(here.ready.id) : null;
        const anyAgent = (compute?.candidates || []).map((m) => machineOpt({ id: m.id, name: m.name || m.id, ready: m.status === 'ready', reason: m.reason || 'Unavailable', price: machineChoice.priceWord(m.price) }, ' data-ch-for=""', !agentRows && pickedId === String(m.id))).join('');
        const perAgent = agentList.filter((a) => own.some((m) => m.agent === a.id)).map((a) => `<optgroup label="${esc(`${a.name} · your machines`)}">${own.filter((m) => m.agent === a.id).map((m) => machineOpt(m, ` data-ch-for="${esc(a.id)}"`, agentRows && a.id === formAgent && pickedId === m.id)).join('')}</optgroup>`).join('');
        const placeGroup = (place, label) => { const rows = machineChoice.places(compute).filter((x) => x.place === place); return rows.length ? `<optgroup label="${esc(label)}">${rows.map((x) => `<option value="" disabled${optionAttrs({ state: 'off', badge: 'Not ready' })}>${esc(x.name)} · ${esc(x.reason)}${x.price ? ` · ${esc(x.price)}` : ''}</option>`).join('')}</optgroup>` : ''; };
        const runsOnPicker = `<label class="ch-pick ch-for-agents" title="Runs on"><span class="ch-sr">Runs on</span>${ico('machines')}<select name="machine" data-ch-machine data-ch-agents="${esc(own.map((m) => m.agent).filter((v, k, all) => all.indexOf(v) === k).join(' '))}" data-ov-select="bare" data-ov-title="Runs on"><option value="">Auto · a ready machine of yours</option>${anyAgent ? `<optgroup label="Your Link machines">${anyAgent}</optgroup>` : ''}${perAgent}${placeGroup('openvibe', 'OpenVibe\u2019s machines')}${placeGroup('shared', 'Shared machines')}</select>${ico('chevron', 'ch-caret')}</label>`;

        // In the bar: the clip and, for your own code, the repository (the one choice that cannot be guessed). Everything
        // else is behind Options (11-09, the owner: "too many options… hidden under a cog"), and a changed one shows as a chip.
        const pickers = repoPick;
        const options = kindPick + projectPick + whoPicker(agentKnown ? `${askedAgent}|` : settings.default_agent ? `${settings.default_agent}|` : '', { cls: 'ch-for-agents', ready, catalog }) + effortPicker('', 'ch-for-agents') + runsOnPicker + officialReadiness(agentList, officialNodes);
        // The repositories a person used last are a tap away (the box also searches every one they can reach).
        const newRepo = `<a class="ch-chip ch-chip-new" href="/git">${ico('new')}New on OpenVibe Git</a>`;
        const recent = `<div class="ch-recent ch-for-code" role="group" aria-label="Your repositories">${newRepo}${repos.length > 1 ? repos.map((x) => `<button class="ch-chip" type="button" data-ch-saved-repo="${esc(x.url)}">${ico('repo')}${esc(x.full_name)}</button>`).join('') : ''}</div>`;
        const picked = `<p class="ch-picked ch-for-openvibe" data-ch-picked data-ch-match-url="/chat/match" aria-live="polite">${ico('ov')}<span data-ch-picked-text>Say what you want changed and which site, in your own words: Codes works out which projects to change.</span></p>`;
        const where = `${recent}${picked}<p class="ch-where"><span class="ch-for-new">${ico('web')}<span>Built online at <b>openvibe.space</b><span class="ch-where-tail">: you see it before it is built</span></span></span><span class="ch-for-agents">${whereAgents(mine, here, agentKnown ? agentOf(askedAgent, agentNames()).name : null)}</span></p>`;

        // The ideas rail: it drifts sideways, stops under a pointer or the keyboard, and has its own pause. A press fills
        // the box (and picks the way it belongs to), ready to be changed. The second copy is only there for the loop.
        const sets = Object.fromEntries(start.MODES.map((m) => [m, start.ideasFor(m)]));
        const kindIcon = (i) => (i.kind === 'game' ? 'game' : i.kind === 'app' ? 'app' : i.kind === 'website' ? 'web' : i.mode === 'openvibe' ? 'ov' : 'spark');
        const card = (i, copy) => `<li><button class="ch-idea" type="button"${copy ? ' tabindex="-1"' : ''} data-ch-idea="${esc(i.text)}" data-ch-idea-mode="${esc(i.mode)}"${i.kind ? ` data-ch-idea-kind="${esc(i.kind)}"` : ''}>${ico(kindIcon(i))}<span>${esc(i.text)}</span></button></li>`;
        const rail = (list) => `<ul class="ch-spark-list">${list.map((i) => card(i, false)).join('')}</ul><ul class="ch-spark-list" aria-hidden="true">${list.map((i) => card(i, true)).join('')}</ul>`;
        const ideas = `<section class="ch-spark" aria-label="Ideas to start from" data-ch-ideas data-ch-ideasets="${esc(JSON.stringify(sets))}"><div class="ch-spark-view"><div class="ch-spark-track" data-ch-ideas-track>${rail(sets[mode])}</div></div><template data-ch-idea-icons>${['web', 'game', 'app', 'ov', 'spark'].map((n) => ico(n).replace('<svg ', `<svg data-icon="${n}" `)).join('')}</template><button class="ch-icon-btn ch-spark-pause" type="button" data-ch-ideas-pause aria-pressed="false" aria-label="Pause the ideas" title="Pause the ideas">${ico('pause', 'ch-i-pause')}${ico('play', 'ch-i-play')}</button></section>`;

        // Not set up yet: one line to the guided setup, saying how far along the person is (database reads only).
        const progress = ctx.setupProgress ? await ctx.setupProgress(req).catch(() => null) : null;
        // Setup, under the composer (the owner, 11-07: the centred bar that wrapped mid-phrase was "ugly"): a ring with the
        // count, what it is, and the next step on its own line.
        const pct = progress ? Math.round((progress.done / Math.max(1, progress.of)) * 100) : 0;
        const nudge = progress ? `<a class="ch-setup-nudge" href="/setup"><span class="ch-setup-ring" style="--p:${pct}" aria-hidden="true"><b>${progress.done}/${progress.of}</b></span><span class="ch-setup-text"><b>Finish setting up Codes</b><small>Next: ${esc(progress.next)}</small></span>${ico('chevron', 'ch-setup-nudge-go')}</a>` : '';
        // The greeting is one short line: the composer, the page's one action, stays on the first screen of a phone.
        // The question follows the way you start (11-09, the owner); the mark and the line under it fold away while the
        // keyboard is up (thread.css, data-ovt-fold), so the box stays in view.
        const you = name ? `, ${esc(name)}` : '';
        const ask = `<span class="ch-for-new">What should we make${you}?</span><span class="ch-for-openvibe">What should we improve on OpenVibe${you}?</span><span class="ch-for-code">What should we work on${you}?</span>`;
        const hello = `<div class="ch-hello"><span class="ov-mark" data-size="40" aria-hidden="true" data-ovt-fold></span><h1>${ask}</h1><p data-ovt-fold>Say it the way you would to a friend.</p>${error ? `<p class="ch-error" role="alert">${esc(error)}</p>` : ''}${modes}</div>`;
        return frame(req, res, {
            title: 'New chat', heading: 'New chat', start: true, empty: hello,
            // 4.250.0 (plan §AB.8/47): the network's messenger full-page swaps in over this page once the site's Shared has
            // OpenVibeRun.page and the navbar has the person's token (public/js/messenger.js); until then this page works.
            scripts: ['js/messenger.js'],
            composerHtml: composer({ action: '/chat', id: 'ch-start', placeholder: mode === 'new' ? 'Describe your website, game or app' : 'What should change?', pickers, options, examples: (sets[mode] || []).slice(0, 12).map((i) => i.text), where, files: true, value: prompt }) + nudge + ideas,
        });
    });

    /** Which OpenVibe projects a request is about (start.matchProjects), for the composer as the person types. */
    r.get('/chat/match', (req, res) => {
        if (!viewer(req)) return res.status(401).json({ projects: [] });
        const projects = start.matchProjects(String(req.query.text || '').slice(0, 4000)).map((p) => ({ name: p.name, repository: p.repository }));
        return res.set('Cache-Control', 'no-store').json({ projects });
    });

    /** Start a conversation: the brief becomes a task on the person's project, and the page is its conversation. */
    r.post('/chat', form, async (req, res) => {
        if (!viewer(req)) return res.redirect(303, '/auth/login?next=%2F');
        if (!sameOrigin(req)) return res.status(403).type('text/plain').send('Cross-site form posts are refused.\n');
        const b = req.body || {};
        // The way it starts: a form from before the three cards (or the API's shape) names only a repo or a project.
        const mode = start.MODES.includes(b.mode) ? b.mode : (b.project && !b.repo ? 'openvibe' : 'code');
        // A typed address that carries a password never goes back into a URL (logs keep URLs).
        const typed = String(b.repo || '');
        const keep = [['mode', mode], ['repo', /:\/\/[^/]*@|^[^/]*:[^/]*@/.test(typed) ? '' : typed], ['project', b.project], ['kind', b.kind], ['dim', b.dim]].filter(([, v]) => v).map(([k, v]) => `&${k}=${encodeURIComponent(String(v).slice(0, 300))}`).join('');
        const back = (msg) => res.redirect(303, `/?error=${encodeURIComponent(msg)}${keep}`);
        const text = String(b.text || '').trim().slice(0, 16000);
        if (!text) return back('Write what you want made or changed first.');
        // Something new: OpenVibe AI builds it on openvibe.space. The words go there in the box; nothing is built
        // until the person presses Build, so a handed-over description is never spent behind their back.
        if (mode === 'new') {
            const carrying = (Array.isArray(req.files) && req.files.length) || b.attachment_ids;
            if (carrying) return back('Files go with a task on your code or an OpenVibe site. Something new starts in OpenVibe AI, where you can add them there.');
            return res.redirect(303, start.spaceHref({ kind: b.kind, dim: b.dim, text }));
        }
        // The files this message carries: uploaded before submit by the page's script, or posted with the form now
        // (no JavaScript). A limit or a program is refused before any task is started.
        let ids = [];
        try {
            ids = await attachmentIds(req);
            // Check the whole message now, so an over-limit upload is a sentence in the composer, not a 500.
            if (ids.length && attachments) await attachments.pending(req.viewer.subject, ids);
        } catch (e) { return back(String((e && e.message) || 'the files could not be attached').slice(0, 300)); }
        let repoUrl = '';
        let targets = null;   // several OpenVibe projects for one request: one task each, the first one opens
        if (mode === 'openvibe') {
            if (!b.project || b.project === 'auto') {
                const found = start.matchProjects(text);
                if (!found.length) return back('Say which OpenVibe site this is for, in your own words (like Live, Chat or Games, or "the navbar"), or pick it from the list.');
                targets = found;
                repoUrl = found[0].url;
            } else {
                const p = start.project(b.project);
                if (!p) return back('Pick one of the OpenVibe projects from the list.');
                repoUrl = p.url;
            }
        } else {
            repoUrl = start.normalizeRepo(b.repo);
            if (!repoUrl) return back(String(b.repo || '').trim() ? 'That is not a Git address Codes can clone: use https://…, git@host:owner/name or owner/name, with no password in it.' : 'Pick a repository (owner/name or any Git URL), choose an OpenVibe site, or start something new.');
        }
        const who = models.parse(b.who !== undefined ? b.who : (b.agent ? `${String(b.agent).trim()}|` : ''), harnesses, { aiCatalog: !!(config.aiCatalog && config.aiCatalog.enabled) });
        if (!who) return back('Choose who works on it from the list.');
        const agent = who.agent || '';
        let args;
        const { parseArgs } = require('../../harness/job');
        // A pull request at the end, as the line under the box promises (12-10: Codex's first Run test made its change
        // and left it uncommitted, because the composer never asked for the push).
        const jobInput = (repo, prompt, briefText = null) => JSON.stringify({ repo, prompt, ...(briefText ? { brief_text: briefText } : {}), agent: agent || null, ...(who.model ? { model: who.model } : {}), permission: 'edit', ...(b.effort ? { effort: String(b.effort) } : {}), push: { pull_request: true } });
        try {
            args = parseArgs(jobInput(repoUrl, text));
        } catch (e) { return back(`Check the repository: ${e.message}.`); }
        let project = null;
        try { project = (await tasks.latestProject?.(req.viewer.subject)) || await conductor.projectFor(req.viewer.token || null, req.viewer.subject); } catch { project = null; }
        if (!project) return back('Codes could not find or make a project for you on OpenVibe.Services: sign in again and retry.');
        if (agent) await userSettings.save(req.viewer.subject, { default_agent: agent }).catch(() => {});
        let pin = null;
        if (b.machine) {
            const token = req.token || (req.viewer && req.viewer.token) || null;
            const chosen = await machines.pick(token, String(b.machine)).catch(() => null);
            if (!chosen?.ok || !chosen.choice?.id) return back((chosen?.problem && chosen.problem.detail) || 'Link could not check that machine.');
            pin = chosen.choice.id;
            // The agent must be signed in there now, not only installed (plan new 49): read again right before the start.
            // The agent the task runs, that is: a model plan runs openvibe-ai whatever the form named (run-tasks.js agentOf).
            const runs = typeof tasks.agentOf === 'function' ? tasks.agentOf(args) : agent;
            const ok = await machineChoice.check({ fleet, subject: req.viewer.subject, token, pin, agent: runs, name: agentNames().get(runs) || runs });
            if (!ok.ok) return back(ok.detail);
        }
        if (targets && targets.length > 1) {
            // One request across several projects: a task for each, each told what the others are, so the parts agree.
            const names = targets.map((x) => x.repository.replace(/^OpenVibers\//, ''));
            let first = null;
            for (const [i, x] of targets.entries()) {
                const note = `\n\n(This request spans ${names.join(', ')}. This task is the ${names[i]} part; the others are separate tasks. Change only what this repository needs, and keep the names and behaviour consistent with the other parts.)`;
                // The span note is Codes' own text: the person's words travel beside it for the skills brief.
                const each = parseArgs(jobInput(x.url, `${text}${note}`.slice(0, 16000), text));
                let row;
                try {
                    row = await tasks.start({ subject: req.viewer.subject, project: project.id || project, args: each, attachmentIds: i === 0 ? ids : [], pin, mode: 'openvibe' });
                } catch (e) {
                    // The day's free minutes on shared nodes ran out part way (plan new 269): the person lands on the part
                    // that runs and is told which did not start, and why.
                    if (!first || !e || e.code !== 'codes.free_minutes_used') throw e;
                    const why = `${names.slice(i).join(', ')} did not start: ${e.message}`.slice(0, 200);
                    return res.redirect(303, `/tasks/${encodeURIComponent(first.id)}?error=${encodeURIComponent(why)}`);
                }
                if (!first) first = row;
            }
            return res.redirect(303, `/tasks/${encodeURIComponent(first.id)}`);
        }
        const row = await tasks.start({ subject: req.viewer.subject, project: project.id || project, args, attachmentIds: ids, pin, mode: mode === 'openvibe' ? 'openvibe' : 'repo' });
        return res.redirect(303, `/tasks/${encodeURIComponent(row.id)}`);
    });

    // One conversation.
    r.get('/tasks/:id', async (req, res, next) => {
        if (!viewer(req)) return next();
        if (!safeId(req.params.id)) return next();
        const row = await db.maybe('SELECT * FROM run_tasks WHERE id = $1 AND subject = $2', [req.params.id, req.viewer.subject]);
        if (!row) return next();
        const [word, tone] = stateOf(row);
        const live = LIVE.includes(row.state);
        const error = String(req.query.error || '').slice(0, 200);
        const state = `<span class="ch-state is-${tone}" data-ch-state>${tone === 'busy' ? '<span class="ch-dot is-busy"></span>' : ''}${esc(word)}</span>${keepLink()}`;
        const errorTurns = error ? [errorRow(error)] : [];
        const kept = keptTurn(req, row);
        if (row.kind === 'conductor') {
            const view = await conductor.view(row);
            const last = await db.maybe('SELECT max(seq) AS seq FROM codes_session_lines WHERE task_id = $1', [row.id]);
            // The agent the next turn runs on: the conductor's own, or the fallback its usage moves it to.
            const next = (view.usage && view.usage.next) || { agent: row.agent || 'claude-code', model: row.model };
            const nextAgent = agentOf(next.agent);
            // The row keeps what the person must see (who leads); the rest waits behind the sliders.
            const pickers = `<span class="ch-chip ch-chip-static" title="${esc(`The next turn runs ${nextAgent.name} on your machine`)}">${avatar(nextAgent)}${esc(String(next.model || 'its default model'))}</span>`;
            const options = whoPicker(`${next.agent}|${next.model || ''}`, { label: 'Who leads this task', ready: await readyFor(req), catalog: await aiModels() });
            return frame(req, res, {
                currentId: row.id, title: 'Orchestrator', heading: titleOf(row), state, panel: await sideHtml(row, view),
                turns: [...errorTurns, ...await conductorThread(row, view), ...kept],
                streamUrl: `/api/v1/tasks/${encodeURIComponent(row.id)}/events?last_event_id=${last && last.seq != null ? Number(last.seq) : 0}`,
                composerHtml: row.outcome === 'stopped' ? '' : composer({ action: `/tasks/${encodeURIComponent(row.id)}/messages`, api: `/api/v1/conductor/${encodeURIComponent(row.id)}/messages`, placeholder: live ? 'Say something: it is the next turn' : 'What next?', pickers, options, files: true, note: live ? 'A message waits until the current turn ends; it is not lost.' : '' }),
            });
        }
        // The stream starts after the last line this page already shows.
        const seqRow = live ? await db.maybe('SELECT max(seq) AS seq FROM codes_session_lines WHERE task_id = $1', [row.id]) : null;
        const lastSeq = seqRow && seqRow.seq != null ? Number(seqRow.seq) : 0;
        // The row keeps who carries on; the effort waits behind the sliders with the rest.
        const pickers = whoPicker('', { label: 'Who carries on', auto: `Same agent (${agentOf(row.agent, agentNames()).name})`, ready: await readyFor(req), catalog: await aiModels() });
        const options = effortPicker('');
        return frame(req, res, {
            currentId: row.id, title: titleOf(row), heading: titleOf(row), state, panel: await sideHtml(row),
            turns: [...errorTurns, ...[await handoffReceipt(req, row)].filter(Boolean), ...await taskThread(row), ...kept],
            streamUrl: live ? `/api/v1/tasks/${encodeURIComponent(row.id)}/events?last_event_id=${lastSeq}` : '',
            composerHtml: row.outcome === 'stopped' ? '' : composer({
                action: `/tasks/${encodeURIComponent(row.id)}/continue`, api: `/api/v1/tasks/${encodeURIComponent(row.id)}/continue`, live,
                stopAction: `/tasks/${encodeURIComponent(row.id)}/stop`,
                placeholder: live ? 'Wait for this turn, or stop it' : 'Ask for a change, or tell it what to do next', pickers, options, files: true,
            }),
        });
    });

    /** The next turn of a coding task: the same agent carries on with the note, or another one takes over. */
    r.post('/tasks/:id/continue', askedAt, form, async (req, res) => {
        if (!viewer(req)) return res.redirect(303, `/auth/login?next=${encodeURIComponent(req.originalUrl)}`);
        if (!sameOrigin(req)) return res.status(403).type('text/plain').send('Cross-site form posts are refused.\n');
        if (!safeId(req.params.id)) return res.status(404).send('Not found');
        const row = await db.maybe("SELECT * FROM run_tasks WHERE id = $1 AND subject = $2 AND kind <> 'conductor'", [req.params.id, req.viewer.subject]);
        if (!row) return res.status(404).send('Not found');
        const b = req.body || {};
        const who = models.parse(b.who !== undefined ? b.who : (b.agent ? `${String(b.agent).trim()}|` : ''), harnesses, { aiCatalog: !!(config.aiCatalog && config.aiCatalog.enabled) });
        if (!who) return res.redirect(303, `/tasks/${encodeURIComponent(row.id)}?error=${encodeURIComponent('Choose who carries on from the list.')}`);
        // The same agent with another model carries on; another agent takes over.
        const agent = who.agent && who.agent !== row.agent ? who.agent : null;
        const effort = ['auto', 'low', 'medium', 'high', 'xhigh', 'max'].includes(b.effort) ? b.effort : null;
        let ids = [];
        try {
            ids = await attachmentIds(req);
            if (ids.length && attachments) await attachments.pending(req.viewer.subject, ids);
        } catch (e) {
            return res.redirect(303, `/tasks/${encodeURIComponent(row.id)}?error=${encodeURIComponent(String((e && e.message) || 'the files could not be attached').slice(0, 300))}`);
        }
        // Writing to an archived conversation brings it back to the list: only when the next attempt is taken, and not
        // when the owner archived it again while this press was on its way (run-tasks.js reopenFor).
        const out = await tasks.continueTask(row, { note: String(b.text || '').slice(0, 4000), agent, model: who.model, effort, attachmentIds: ids, askedAt: req.askedAt });
        return res.redirect(303, `/tasks/${encodeURIComponent(row.id)}${out.error ? `?error=${encodeURIComponent(out.error)}` : ''}`);
    });

    /**
     * Pin or unpin, archive or unarchive one of the person's own conversations (a coding task or a conductor). The
     * latest press wins, whatever an older tab still shows: Pin puts it at the top of the list (out of the archive, and
     * as the latest pin), Archive takes it out of the list (and off the pins). Each keeps the time it was pressed, so a
     * write sent before an Archive does not bring the conversation back (run-tasks.js reopenFor).
     */
    async function keep(req, res, field) {
        if (!viewer(req)) return res.redirect(303, `/auth/login?next=${encodeURIComponent(req.originalUrl)}`);
        if (!sameOrigin(req)) return res.status(403).type('text/plain').send('Cross-site form posts are refused.\n');
        if (!safeId(req.params.id)) return res.status(404).send('Not found');
        const on = String((req.body || {})[field === 'pinned_at' ? 'pin' : 'archive'] || '') !== '0';
        const sql = field === 'pinned_at'
            ? 'UPDATE run_tasks SET pinned_at = CASE WHEN $3::boolean THEN $4::timestamptz ELSE NULL END, archived_at = CASE WHEN $3::boolean THEN NULL ELSE archived_at END WHERE id = $1 AND subject = $2 RETURNING id'
            : 'UPDATE run_tasks SET archived_at = CASE WHEN $3::boolean THEN $4::timestamptz ELSE NULL END, pinned_at = CASE WHEN $3::boolean THEN NULL ELSE pinned_at END WHERE id = $1 AND subject = $2 RETURNING id';
        const row = await db.maybe(sql, [req.params.id, req.viewer.subject, on, req.askedAt || store.iso()]);
        if (!row) return res.status(404).send('Not found');
        // The answer is said in the conversation itself (keptTurn), where a phone without JavaScript sees it: the panel
        // with the buttons is a closed drawer there.
        const kept = field === 'pinned_at' ? (on ? 'pinned' : 'unpinned') : (on ? 'archived' : 'unarchived');
        return res.redirect(303, `/tasks/${encodeURIComponent(row.id)}?kept=${kept}#kept`);
    }
    r.post('/tasks/:id/pin', askedAt, form, (req, res) => keep(req, res, 'pinned_at'));
    r.post('/tasks/:id/archive', askedAt, form, (req, res) => keep(req, res, 'archived_at'));

    /** Stop the running turn. */
    r.post('/tasks/:id/stop', form, async (req, res) => {
        if (!viewer(req)) return res.redirect(303, `/auth/login?next=${encodeURIComponent(req.originalUrl)}`);
        if (!sameOrigin(req)) return res.status(403).type('text/plain').send('Cross-site form posts are refused.\n');
        if (!safeId(req.params.id)) return res.status(404).send('Not found');
        const row = await db.maybe('SELECT * FROM run_tasks WHERE id = $1 AND subject = $2', [req.params.id, req.viewer.subject]);
        if (!row) return res.status(404).send('Not found');
        const out = await tasks.stopTask(row);
        return res.redirect(303, `/tasks/${encodeURIComponent(row.id)}${out.error ? `?error=${encodeURIComponent(out.error)}` : ''}`);
    });

    // ── Replays (plan §AD.6, Codes next (6)): a link anyone can open to read a task as it happened ──
    // One live link a task (codes_task_shares). The owner makes it and stops it; a stopped link never comes back.
    const SHARE_TOKEN = /^[A-Za-z0-9_-]{32}$/;
    const liveShare = (taskId) => db.maybe('SELECT token, created_at FROM codes_task_shares WHERE task_id = $1 AND revoked_at IS NULL', [taskId]);
    const replayUrl = (token) => `${String(config.baseUrl || '').replace(/\/+$/, '')}/r/${token}`;
    async function replaySection(row) {
        const s = await liveShare(row.id).catch(() => null);
        const id = encodeURIComponent(row.id);
        const html = s
            ? `<div class="ch-replay" id="replay"><label class="ch-replay-link"><span>Anyone with this link can read it</span><input type="text" readonly value="${esc(replayUrl(s.token))}" data-ch-copy-src aria-label="The replay's link"></label>`
                + `<div class="ch-replay-acts"><button type="button" class="ovk-btn ovk-btn--quiet" data-ch-copy>Copy</button><a class="ovk-btn ovk-btn--quiet" href="/r/${esc(s.token)}" target="_blank" rel="noopener">Open</a>`
                + `<form method="post" action="/tasks/${id}/unshare"><button class="ovk-btn ovk-btn--quiet" type="submit">Stop sharing</button></form></div></div>`
            : `<div class="ch-replay" id="replay"><p>A link anyone can open to read this task as it happened: the brief, every turn, the steps and the answers. No sign-in, not in search.</p>`
                + `<form method="post" action="/tasks/${id}/share"><button class="ovk-btn" type="submit">Share a replay</button></form></div>`;
        return { title: 'Replay', html };
    }
    async function ownTask(req, res) {
        if (!viewer(req)) { res.redirect(303, `/auth/login?next=${encodeURIComponent(req.originalUrl)}`); return null; }
        if (!sameOrigin(req)) { res.status(403).type('text/plain').send('Cross-site form posts are refused.\n'); return null; }
        if (!safeId(req.params.id)) { res.status(404).send('Not found'); return null; }
        const row = await db.maybe("SELECT * FROM run_tasks WHERE id = $1 AND subject = $2 AND kind <> 'conductor'", [req.params.id, req.viewer.subject]);
        if (!row) { res.status(404).send('Not found'); return null; }
        return row;
    }
    r.post('/tasks/:id/share', form, async (req, res) => {
        const row = await ownTask(req, res);
        if (!row) return;
        if (!(await liveShare(row.id))) {
            const token = require('crypto').randomBytes(24).toString('base64url');
            await db.query('INSERT INTO codes_task_shares (token, task_id, subject) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [token, row.id, req.viewer.subject]);
        }
        return res.redirect(303, `/tasks/${encodeURIComponent(row.id)}#replay`);
    });
    r.post('/tasks/:id/unshare', form, async (req, res) => {
        const row = await ownTask(req, res);
        if (!row) return;
        await db.query('UPDATE codes_task_shares SET revoked_at = now() WHERE task_id = $1 AND subject = $2 AND revoked_at IS NULL', [row.id, req.viewer.subject]);
        return res.redirect(303, `/tasks/${encodeURIComponent(row.id)}#replay`);
    });
    /** The replay: the task's thread, read only, for anyone with the link (no sign-in, noindex, no composer). */
    r.get('/r/:token', async (req, res) => {
        const gone = () => send(res, 404, { viewer: req.viewer, config, path: req.originalUrl, title: 'Replay · Codes', styles: ['kit.css'],
            body: raw(`<div class="ovk-wrap">${kit.empty({ icon: 'code', title: 'This replay is not shared', text: 'Its owner stopped sharing it, or the link is not whole.', action: { href: '/', label: 'Codes' } })}</div>`) });
        if (!SHARE_TOKEN.test(String(req.params.token || ''))) return gone();
        const s = await db.maybe('SELECT task_id, subject FROM codes_task_shares WHERE token = $1 AND revoked_at IS NULL', [req.params.token]);
        if (!s) return gone();
        const row = await db.maybe("SELECT * FROM run_tasks WHERE id = $1 AND subject = $2 AND kind <> 'conductor'", [s.task_id, s.subject]);
        if (!row) return gone();
        const [word, tone] = stateOf(row);
        const head = thread.head({ title: titleOf(row), actions: `<span class="ch-state is-${esc(tone)}">${esc(word)}</span>` });
        const note = '<p class="ch-replay-note">A replay its owner shared: the brief, every turn and the answers, as it happened. <a href="/">Make your own on Codes</a></p>';
        const view = thread.page({ head: head + note, turns: await taskThread(row), label: 'Replay', cls: 'is-replay' });
        res.set('Cache-Control', 'private, no-store');
        return send(res, 200, { viewer: req.viewer, config, path: req.originalUrl, title: `${titleOf(row)} · Replay · Codes`,
            description: 'A coding task on OpenVibe.Codes, shared as a replay.', css: ['css/chat.css'], styles: ['kit.css', 'thread.css'],
            sharedScripts: ['kit-web.js', 'ov-thread.js'], scripts: ['js/md.js'], body: raw(`<div class="ch ch-is-replay">${view}</div>`) });
    });

    return r;
}

module.exports = { createChatRoutes, stepKind, titleOf, stateOf };
