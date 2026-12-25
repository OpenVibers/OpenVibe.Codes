'use strict';
/**
 * The task bridge's queue (/bridge; plan new 268, "Explicit blocked/unverified views"): the signed-in owner's own
 * bridge tasks on one read-only page.
 *
 *   Blocked         the worker stopped and said why: each with its summary and run evidence (model, effort, run, revision)
 *   Needs a check   the worker finished but could not prove it (unverified): the same evidence
 *   Waiting and working   every open task: queued, or claimed with its lease and last progress note
 *   Done            the newest completed ones, with their evidence
 *
 * Blocked and unverified tasks each have a list of their own, so a page of history never hides one. The page shows the
 * owner's role label for a task, never its instruction or paths (a worker reads those only with a live claim), and
 * never a claim. It is the session's only (a Bearer token is not read here) and off with the bridge: unless
 * CODES_TASK_BRIDGE_ENABLED=1, /bridge is not found, and the rail has no link to it (bridgePageOn below: the one
 * check both the route and the rail's link use, so neither shows without the other).
 */
const { asyncRouter } = require('./router');
const { esc } = require('../render/html');

const utc = (iso) => {
    const ms = Date.parse(String(iso || ''));
    return Number.isFinite(ms) ? `${new Date(ms).toISOString().slice(11, 16)} UTC` : '';
};

/** Whether /bridge is served: the bridge's switch is on and the app built the bridge. */
const bridgePageOn = (ctx) => Boolean(ctx && ctx.config && ctx.config.taskBridge && ctx.config.taskBridge.enabled && ctx.taskBridge);

function createBridgePage(ctx, { page, wrap, header, pill, viewer, signIn, age }) {
    const r = asyncRouter();
    const bridge = ctx.taskBridge;
    const ago = (v) => { const a = age(v); return a === '0m ago' ? 'just now' : a; };

    const evidence = (t) => {
        const res = t.result || {};
        const e = res.evidence || {};
        const item = (label, value, code) => (value ? `<div><dt>${esc(label)}</dt><dd>${code ? `<code>${esc(value)}</code>` : esc(value)}</dd></div>` : '');
        const rows = `${item('Model', e.model)}${item('Effort', e.effort)}${item('Run', e.run_ref, true)}${item('Revision', res.revision != null ? String(res.revision) : '')}${item('Reported', res.at ? ago(res.at) : '')}`;
        return `${res.summary ? `<p class="br-summary">${esc(res.summary)}</p>` : ''}${rows ? `<dl class="br-evidence">${rows}</dl>` : '<p class="c4-sub">No evidence was sent.</p>'}`;
    };
    const task = (t, word, tone, extra) => `<li class="br-task" id="${esc(t.id)}"><div class="br-head"><span class="br-role">${esc(t.role)}</span>${pill(word, tone)}</div><p class="br-meta">${esc(t.kind)} · queued ${esc(ago(t.created_at))}</p>${extra}</li>`;
    const open = (t) => (t.state === 'claimed'
        ? task(t, 'Working', 'open', `<p class="br-meta">Revision ${esc(t.revision)} · lease until ${esc(utc(t.lease_expires_at))}</p>${t.progress ? `<p class="br-summary">${esc(t.progress)}</p>` : ''}`)
        : task(t, 'Waiting', 'skip', ''));
    const more = (count, shown) => (count > shown ? `<p class="c4-hint">Showing the newest ${shown} of ${count}.</p>` : '');
    const card = (id, title, sub, items, empty, foot = '') => `<section class="c4-card br-card" aria-labelledby="${id}"><div class="c4-card-head"><h2 id="${id}">${esc(title)}</h2></div>${sub ? `<p class="c4-sub">${esc(sub)}</p>` : ''}${items.length ? `<ul class="br-list">${items.join('')}</ul>` : `<p class="c4-empty">${esc(empty)}</p>`}${foot}</section>`;

    r.get('/bridge', async (req, res) => {
        const title = 'Task bridge';
        res.set('Cache-Control', 'no-store');
        if (!viewer(req)) return page(req, res, title, wrap(`${header(title)}${signIn(req)}`));
        const b = await bridge.board(req.viewer.subject);
        const c = b.counts;
        const stat = (label, value, tone) => `<div class="br-stat${tone ? ` br-${tone}` : ''}"><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`;
        const content = `${header(title, 'The tasks you queued for your own worker, and what it reported. Only you see this page.')}
<dl class="br-stats" aria-label="Your tasks">${stat('Blocked', c.blocked, c.blocked ? 'bad' : '')}${stat('Needs a check', c.unverified, c.unverified ? 'bad' : '')}${stat('Waiting', c.queued)}${stat('Working', `${c.claimed} of ${b.max_leases}`)}${stat('Done', c.completed)}</dl>
${card('br-blocked-h', 'Blocked', 'The worker stopped and said why.', b.blocked.map((t) => task(t, 'Blocked', 'bad', evidence(t))), 'Nothing is blocked.', more(c.blocked, b.shown))}
${card('br-unverified-h', 'Needs a check', 'The worker finished but could not prove it works. Check it before you rely on it.', b.unverified.map((t) => task(t, 'Needs a check', 'bad', evidence(t))), 'Nothing needs a check.', more(c.unverified, b.shown))}
${card('br-open-h', 'Waiting and working', '', b.pending.map(open), 'Nothing is waiting.')}
${card('br-done-h', 'Done', '', b.completed.map((t) => task(t, 'Done', 'ok', evidence(t))), 'Nothing is done yet.', more(c.completed, b.shown))}
<p class="c4-hint">Read only. Nothing here starts, stops or changes a task.</p>`;
        return page(req, res, title, wrap(content), { css: ['css/bridge.css'] });
    });
    return r;
}

module.exports = { createBridgePage, bridgePageOn };
