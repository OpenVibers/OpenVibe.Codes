'use strict';
/**
 * Run locally (plan T16): a coding task started from any browser that runs on the person's own machine.
 *
 *   GET  /run                    the form, the person's projects and their recent tasks (a sign-in prompt for a guest)
 *   POST /run                    start one: a run_tasks row and an OpenVibe Run job for the person (server/domain/run-client.js)
 *   POST /run/project            create a project for the runs when the person has none they may run jobs in
 *   GET  /run/tasks/:id          one task: its attempts (the timeline), live while it runs, then the agents' summary,
 *                                the changed files and the patch
 *   GET  /run/tasks/:id/events   its live lines, proxied from Run's job stream (server-sent events)
 *   POST /run/tasks/:id/cancel   stop it
 *
 * Every task is its owner's alone (another person's is 404). Forms post only from this site. The job runs where Run
 * places it: on a machine the person paired at openvibe.my (openvibe.my/#machines), never anyone else's (contracts 0.161.0).
 */
const { readiness: agentReadiness, optionAttrs } = require('../domain/readiness');
const express = require('express');
const { serviceAuth, capabilities, http } = require('openvibe-contracts');
const { asyncRouter } = require('./router');
const { send } = require('../render/layout');
const kit = require('openvibe-shared/kit');
const { html, raw, esc } = require('../render/html');

const { parseArgs } = require('../../harness/job');
const models = require('../data/models');
const { pushedBranch } = require('./pushed-branch');
const { createRunTasks, TERMINAL, STATE_LABEL } = require('../domain/run-tasks');
const { createSessionLines } = require('../domain/session-lines');

const DELEGABLE = new Set(['owner', 'admin']);
const MACHINES_URL = 'https://openvibe.my/#machines';
const USER = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;

/** The task's outcome in the words a person reads. */
const OUTCOME_TEXT = { done: 'Done', unfinished: "Didn't finish", stopped: 'Stopped by you' };
/** AL1's honest end states, in the same words. A task without a goal keeps the outcome above. */
const END_STATE_TEXT = {
    ready: 'Ready', waiting: 'Waiting', blocked: 'Blocked', failed: 'Failed', dropped: 'Dropped by you', stopped_by_budget: 'Stopped by budget',
};
const asObject = (v) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    if (typeof v === 'string') { try { const p = JSON.parse(v); return p && typeof p === 'object' && !Array.isArray(p) ? p : null; } catch { return null; } }
    return null;
};

/** A repository URL as a heading: the host small, then owner/name, which may break after a slash but never mid-word. */
function repoName(url) {
    const [host, ...path] = String(url).replace(/^https:\/\//, '').split('/');
    if (!path.length) return host;
    return html`<small class="run-host">${host}/</small>${path.map((part, i) => html`${i ? raw('/<wbr>') : ''}${part}`)}`;
}

function guestRunPage() {
    return {
                title: 'Run AI Coding Tasks on Your Own Machine', index: true, agent: true,
                description: 'Start a coding task from any browser and your own computer runs it with the agents and keys you have: watch live, get a patch, a branch or a pull request.',
                body: html`<h1>Run AI Coding Tasks on Your Own Machine</h1>
<p class="lead">Start a task from any browser, your phone included, and your own computer does the work: the agents and keys you already have, in a sandbox, with nothing to host. You watch it live here and get the changes back as a patch, a branch or a pull request.</p>
<ol class="run-steps"><li>Add your computer on <a href="${MACHINES_URL}">openvibe.my</a>: one command, which installs OpenVibe Link with its job worker.</li><li>Sign in here and describe the task.</li><li>Your machine clones the repository, runs the agent and sends the result back.</li></ol>
<p><a class="run-btn run-btn-primary" href="/auth/login?next=%2Frun">Sign in to start</a></p>`,
            };
}

function createRunRoutes({ config, store, sso, harnesses, run, fetchImpl = globalThis.fetch, log = console, tasks = null, sessions = null, keys = null, sharing = null, races = null, fleet = null, aiCatalog = null }) {
    const r = asyncRouter();
    const db = store.db;
    const form = express.urlencoded({ extended: false, limit: '32kb' });
    const page = (req, res, o, status = 200) => send(res, status, { viewer: req.viewer, config, path: req.originalUrl, scripts: ['js/run.js'], css: ['css/run.css'], styles: ['kit.css'], ...o });
    const signedIn = (req) => req.viewer && req.viewer.kind === 'user' && req.viewer.subject;
    const sameOrigin = (req) => {
        const origin = req.get('origin');
        if (!origin) return true;
        try { return new URL(origin).origin === new URL(config.baseUrl).origin; } catch { return false; }
    };

    /** The person's projects they may run jobs in (owner or admin, not archived), from Network with their own token. */
    async function projectsOf(req, res) {
        const list = await sso.asViewer(req, res, async (token) => {
            const out = await fetchImpl(`${config.networkInternalUrl}/api/v1/projects`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
            if (out.status === 401) { const e = new Error('expired'); e.status = 401; throw e; }
            if (!out.ok) throw new Error(`Network answered ${out.status} for the projects`);
            return (await out.json()).projects || [];
        });
        return list.filter((p) => DELEGABLE.has(p.role) && !p.archived_at).map((p) => ({ id: p.id, name: p.name }));
    }

    const own = async (req, id) => {
        if (!/^tsk_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(id))) return null;
        const row = await db.maybe('SELECT * FROM run_tasks WHERE id = $1', [id]);
        return row && row.subject === req.viewer.subject ? row : null;
    };
    /** A task by its id, owner not applied: the sharing check decides who may read it. */
    const anyTask = async (id) => (/^tsk_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(id))
        ? await db.maybe('SELECT * FROM run_tasks WHERE id = $1', [id]) : null);
    /** May this reader open the task? Only me is its owner; the other audiences are the sharing system's. */
    const mayView = async (req, id) => {
        if (!sharing) return false;
        try { return await sharing.canView(req.viewer, String(id)); } catch { return false; }
    };
    const shareHead = `<link rel="stylesheet" href="${require('openvibe-shared/serve').url('ov-share.css')}"><script src="${require('openvibe-shared/serve').url('ov-share.js')}" defer></script>`;
    const shareButton = (row) => html`<button type="button" class="run-btn" data-ov-share-sheet data-kind="task" data-id="${row.id}" data-title="${String(row.prompt || 'A task').split('\n')[0].slice(0, 90)}">Share</button>`;
    /** Specific people, and this reader is not on the list: the audience, never the task's text. */
    const gatePage = (req, res, id) => {
        const signedInAs = signedIn(req) ? (req.viewer.username || '') : '';
        const signInUrl = `/auth/login?next=${encodeURIComponent(req.originalUrl)}`;
        return page(req, res, {
            title: 'Shared with specific people', index: false, head: shareHead,
            // The gate draws itself from this markup (openvibe-shared 4.123.0's [data-ov-share-gate]): no inline
            // script, so a strict CSP needs nothing, and every value is escaped like any other attribute.
            body: html`<h1>This task is shared with specific people</h1>
<div id="share-gate" data-ov-share-gate data-kind="task" data-id="${String(id)}" data-signed-in-as="${signedInAs}" data-sign-in-url="${signInUrl}">This is shared with specific people. Sign in with the OpenVibe account it was shared with, or ask its owner for access.</div>`,
        }, 404);
    };
    // A task reads Run only as the 10-minute fallback; its state now arrives from run.job.* events.
    const taskStore = tasks || createRunTasks({ store, run, config, log });
    const sessionStore = sessions || createSessionLines({ store, config, log, media: require('../media').createMedia({ config, log }) });
    const { who, refresh } = taskStore;

    const AUDIENCE_TEXT = { private: 'Only me', people: 'Specific people', link: 'Anyone with the link', public: 'Everyone' };
    /**
     * "New tasks: Only me", with "Apply to all my existing tasks" (design rule 1 and 2). The Share sheet on a task
     * changes just that one; this is only what the next one starts as.
     */
    async function defaultsHtml(subject, { hasTasks = true } = {}) {
        const current = await sharing.defaultOf(subject).catch(() => 'private');
        const options = ['private', 'people', 'link', 'public']
            .map((a) => html`<option value="${a}"${a === current ? raw(' selected') : ''}>${AUDIENCE_TEXT[a]}</option>`);
        return html`<form class="run-card run-share-defaults" method="post" action="/run/defaults">
<label class="run-field"><span>New tasks</span><select name="audience">${options}</select></label>
${hasTasks ? html`<label class="run-check"><input type="checkbox" name="apply_all" value="1"> Apply to all my existing tasks</label>` : ''}
<button class="run-btn" type="submit">Save</button>
<p class="muted">Only me unless you choose otherwise. A task's Share button changes just that task.</p>
</form>`;
    }

    // OpenVibe.AI's models and their prices, like the composer's picker (server/http/chat.js): 1.5 s at most, none when
    // AI is slow or the catalog is off.
    const aiModels = async () => {
        if (!aiCatalog) return [];
        let timer;
        const late = new Promise((resolve) => { timer = setTimeout(resolve, 1500, []); if (timer.unref) timer.unref(); });
        try { return await Promise.race([aiCatalog.choices().catch(() => []), late]); } finally { clearTimeout(timer); }
    };
    const aiCatalogOn = () => !!(config.aiCatalog && config.aiCatalog.enabled);

    /**
     * The model (plan 3.6, 12-09): every agent's models in a group of its own, and OpenVibe.AI's with their price and
     * availability (data-desc/-state/-badge, which Shared's select draws); the price of the chosen one is said under it
     * before Start. Nothing chosen keeps today's run: the agent's own default.
     */
    function modelPicker(catalog, chosen) {
        const all = models.choices(harnesses, catalog).slice(1).filter((c) => c.model);
        const unavailable = (Array.isArray(catalog) ? catalog : (catalog && catalog.entries) || []).filter((m) => m && m.state === 'bad').length;
        const groups = new Map();
        for (const c of all) { if (!groups.has(c.group)) groups.set(c.group, []); groups.get(c.group).push(c); }
        // An exact model's words are its price; a dynamic one (Auto, Economy…) says how it picks (Codex 12-09: "Price: The
        // lowest cost per successful answer" read as a price).
        const said = (c) => { const d = c && (c.detail || c.note); return d ? (c.dynamic ? d : `Price: ${d}`) : ''; };
        // A model AI says cannot answer is shown, never chosen (12-09: a free run was refused at Start).
        const opt = (c) => html`<option value="${c.value}"${chosen === c.value ? raw(' selected') : ''}${c.state === 'bad' && chosen !== c.value ? raw(' disabled') : ''}${raw(optionAttrs({ desc: c.detail || c.note || null, state: c.state || null, badge: c.badge || null }))}${said(c) ? html` data-run-line="${said(c)}"` : ''}>${c.label}</option>`;
        const picked = all.find((c) => c.value === chosen);
        const price = said(picked);
        return html`<label class="run-field"><span>Model</span><select name="model" data-run-model>${html`<option value=""${chosen ? '' : raw(' selected')}>The agent's own default</option>`}${[...groups].map(([g, list]) => html`<optgroup label="${g}">${list.map(opt)}</optgroup>`)}</select></label>
<p class="muted run-price" data-run-price aria-live="polite">${price || 'OpenVibe.AI models say their price here; the other agents run on your machine with its own sign-in and keys.'}</p>${unavailable ? html`<p class="muted run-unavailable" data-run-unavailable>${unavailable} more ${unavailable === 1 ? 'model' : 'models'} OpenVibe.AI lists cannot answer yet, so ${unavailable === 1 ? 'it is' : 'they are'} not offered.</p>` : ''}`;
    }

    function formHtml({ projects, values = {}, error = null, aware = new Map(), catalog = [] }) {
        const agents = harnesses.list();
        const opt = (v, label, sel, attrs = '') => html`<option value="${v}"${sel ? raw(' selected') : ''}${raw(attrs)}>${label}</option>`;
        // Each agent says whether it is ready on your machine (12-08 walk: "does not indicate which agent is signed in"),
        // from the fleet like Settings' picker: the badge in the words, and data-* for Shared's select.
        const agentLabel = (a) => { const i = aware.get(a.id); return i && i.badge ? `${a.name} · ${i.badge}` : a.name; };
        return html`<form class="run-card run-form" id="run-form" method="post" action="/run">
${error ? html`<p class="run-notice run-notice-error" role="alert">${error}</p>` : ''}
<label class="run-field"><span>Repository</span><input name="repo" type="url" required placeholder="https://github.com/you/project" value="${values.repo || ''}" autocomplete="off" spellcheck="false"></label>
<label class="run-field"><span>Branch <small>(optional: the default branch)</small></span><input name="ref" value="${values.ref || ''}" autocomplete="off" spellcheck="false" placeholder="main"></label>
<label class="run-field"><span>What should the agent do?</span><textarea name="prompt" rows="5" required maxlength="16000" placeholder="Add a test for the date parser and fix what it finds">${values.prompt || ''}</textarea></label>
<div class="run-field-row">
<label class="run-field"><span>Agent</span><select name="agent">${opt('', 'Any: best fit', !values.agent)}${agents.map((a) => opt(a.id, agentLabel(a), values.agent === a.id, optionAttrs(aware.get(a.id))))}</select></label>
<label class="run-field"><span>It may</span><select name="permission">${opt('edit', 'Edit files', values.permission !== 'full')}${opt('full', 'Run anything (tests, installs)', values.permission === 'full')}</select></label>
<label class="run-field"><span>Project</span><select name="project">${projects.map((p) => opt(p.id, p.name, values.project === p.id))}</select></label>
</div>
${modelPicker(catalog, values.model || '')}
<label class="run-check"><input type="checkbox" name="push" value="1"${values.push ? raw(' checked') : ''}> Push the change to a new branch <small>(GitHub; needs GITHUB_TOKEN on your machine; never the branch it started from)</small></label>
<label class="run-check"><input type="checkbox" name="pull_request" value="1"${values.pull_request ? raw(' checked') : ''}> and open a pull request</label>
<button class="run-btn run-btn-primary" type="submit">Start on my machine</button>
</form>`;
    }

    // An empty list says the order (UI note #242, 12-08: a new account was told "Start one above" and Start a task went to
    // a form that only made a project): a project, a computer of yours with OpenVibe Link, then the task; the action is
    // the step that comes next.
    function tasksHtml(rows, { hasProject = true } = {}) {
        if (!rows.length) {
            const text = hasProject
                ? `A task runs on a computer of yours with OpenVibe Link (add one at ${MACHINES_URL.replace(/^https:\/\//, '')}). Start one above and it appears here with its progress.`
                : `Three steps: a project (above), a computer of yours with OpenVibe Link (${MACHINES_URL.replace(/^https:\/\//, '')}), then the task.`;
            const action = hasProject ? { href: '#run-form', label: 'Start a task', icon: 'plus' } : { href: '#run-project', label: 'Make the project', icon: 'plus' };
            return html`${raw(kit.empty({ icon: 'task', title: 'No tasks yet', text, action }))}`;
        }
        return html`<ul class="run-tasks">${rows.map((t) => html`<li><a href="/run/tasks/${t.id}"><span class="run-pill run-pill-${t.state}">${STATE_LABEL[t.state] || t.state}</span> <b>${repoName(t.repo)}</b> <span class="muted">${t.prompt.split('\n')[0].slice(0, 90)}</span></a></li>`)}</ul>`;
    }

    async function runPage(req, res, { values, error, status = 200 } = {}) {
        if (!signedIn(req)) {
            return page(req, res, guestRunPage());
        }
        const [projects, recent] = await Promise.all([
            projectsOf(req, res),
            db.many('SELECT id, repo, prompt, state, created_at FROM run_tasks WHERE subject = $1 ORDER BY created_at DESC LIMIT 20', [req.viewer.subject]),
        ]);
        const defaults = sharing ? await defaultsHtml(req.viewer.subject, { hasTasks: recent.length > 0 }) : '';
        // The fleet's latest reading first (Bot, through the person's own sign-in; the kept one when Bot is away).
        if (fleet) { try { await sso.asViewer(req, res, (token) => fleet.refresh(req.viewer.subject, token)); } catch { /* the kept reading answers */ } }
        const aware = fleet ? agentReadiness(await fleet.agents(req.viewer.subject, harnesses).catch(() => [])) : new Map();
        const body = html`<h1>Run locally</h1>
<p class="lead">The task runs on a machine you added on <a href="${MACHINES_URL}">openvibe.my</a>, in its job sandbox, with the agents and keys installed there. Nobody else's machine ever gets it.</p>
${projects.length ? formHtml({ projects, values, error, aware, catalog: await aiModels() }) : html`<form class="run-card" id="run-project" method="post" action="/run/project">
${error ? html`<p class="run-notice run-notice-error" role="alert">${error}</p>` : ''}
<h2>One thing first: a project</h2><p class="muted">Runs belong to a project on OpenVibe (that is where their usage is counted). You have none you can run jobs in yet.</p>
<input type="hidden" name="prompt" value="${values && values.prompt || ''}">
<input type="hidden" name="repo" value="${values && values.repo || ''}">
<label class="run-field"><span>Project name</span><input name="name" value="My code" maxlength="80" required></label>
<button class="run-btn run-btn-primary" type="submit">Create the project</button></form>`}
<h2>Your tasks</h2>
${tasksHtml(recent, { hasProject: projects.length > 0 })}
${defaults}`;
        // The task (or, first, its project) leads; who can open new tasks is a setting below the list (12-09, UI note #272:
        // a new account met the privacy card first and the project it needed near the bottom on a phone).
        return page(req, res, { title: 'Run AI Coding Tasks on Your Own Machine', body }, status);
    }

    r.get('/run', (req, res) => runPage(req, res, { values: { prompt: String(req.query.prompt || '').slice(0, 16000), repo: String(req.query.repo || '').slice(0, 2000), agent: String(req.query.agent || '').slice(0, 100) } }));

    r.post('/run/defaults', form, async (req, res) => {
        if (!signedIn(req)) return res.redirect(303, '/auth/login?next=%2Frun');
        if (!sameOrigin(req)) return res.status(403).type('text/plain').send('Cross-site form posts are refused.\n');
        if (!sharing) return res.redirect(303, '/run');
        const body = req.body || {};
        const audience = ['private', 'people', 'link', 'public'].includes(body.audience) ? body.audience : 'private';
        await sharing.setDefault(req.viewer.subject, audience, { applyAll: String(body.apply_all || '') === '1' })
            .catch((e) => log.warn('[Codes] the task default was not saved:', e.message));
        return res.redirect(303, '/run');
    });

    r.post('/run/project', form, async (req, res) => {
        if (!signedIn(req)) return res.redirect(303, '/auth/login?next=%2Frun');
        if (!sameOrigin(req)) return res.status(403).type('text/plain').send('Cross-site form posts are refused.\n');
        const name = String((req.body && req.body.name) || '').trim().slice(0, 80) || 'My code';
        try {
            await sso.asViewer(req, res, async (token) => {
                const out = await fetchImpl(`${config.networkInternalUrl}/api/v1/projects`, {
                    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
                    body: JSON.stringify({ name }), signal: AbortSignal.timeout(8000),
                });
                if (out.status === 401) { const e = new Error('expired'); e.status = 401; throw e; }
                if (!out.ok) throw new Error(`Network answered ${out.status}`);
            });
        } catch (e) {
            return runPage(req, res, { values: { prompt: String(req.body && req.body.prompt || '').slice(0, 16000), repo: String(req.body && req.body.repo || '').slice(0, 2000) }, error: `The project could not be created (${e.message}). Try again.`, status: 502 });
        }
        const prompt = String(req.body && req.body.prompt || '').slice(0, 16000);
        const repo = String(req.body && req.body.repo || '').slice(0, 2000);
        const query = new URLSearchParams();
        if (prompt) query.set('prompt', prompt);
        if (repo) query.set('repo', repo);
        const suffix = query.toString();
        return res.redirect(303, `/run${suffix ? `?${suffix}` : ''}`);
    });

    r.post('/run', form, async (req, res) => {
        if (!signedIn(req)) return res.redirect(303, '/auth/login?next=%2Frun');
        if (!sameOrigin(req)) return res.status(403).type('text/plain').send('Cross-site form posts are refused.\n');
        const b = req.body || {};
        const values = {
            repo: String(b.repo || '').trim(), ref: String(b.ref || '').trim(), prompt: String(b.prompt || ''),
            agent: String(b.agent || '').trim(), permission: b.permission === 'full' ? 'full' : 'edit', project: String(b.project || ''),
            push: b.push === '1', pull_request: b.push === '1' && b.pull_request === '1',
            model: String(b.model || '').trim(),
        };
        let args;
        try {
            if (values.agent && !harnesses.list().some((a) => a.id === values.agent)) throw new Error('choose an agent from the list');
            // A model is "<agent>|<model id>" from the picker: with Any it chooses the agent too; with another agent it is refused.
            let model = null;
            if (values.model) {
                const who = models.parse(values.model, harnesses, { aiCatalog: aiCatalogOn() });
                if (!who || !who.agent || !who.model) throw new Error('choose a model from the list');
                if (values.agent && values.agent !== who.agent) {
                    const name = (harnesses.list().find((a) => a.id === who.agent) || {}).name || who.agent;
                    throw new Error(`that model is one of ${name}'s: choose ${name} as the agent, or Any`);
                }
                values.agent = who.agent;
                model = who.model;
            }
            args = parseArgs(JSON.stringify({
                repo: values.repo, ref: values.ref || null, prompt: values.prompt, agent: values.agent || null, permission: values.permission,
                ...(model ? { model } : {}),
                ...(values.push ? { push: { pull_request: values.pull_request } } : {}),
            }));
        } catch (e) {
            return runPage(req, res, { values, error: `Check the form: ${e.message}.`, status: 422 });
        }
        const projects = await projectsOf(req, res);
        if (!projects.some((p) => p.id === values.project)) return runPage(req, res, { values, error: 'Choose one of your projects.', status: 422 });
        const row = await taskStore.start({ subject: req.viewer.subject, project: values.project, args });
        return res.redirect(303, `/run/tasks/${row.id}`);
    });

    /** The end of a task: the verdict, what the agents said, the files and the patch. With the session on the page (`session`),
     *  its closing card already says how it ended and the agents' last words, so only a failure keeps its notice. */
    function resultHtml(row, { session = false } = {}) {
        // A result stored as JSON text reads the same as the object it holds: every field below comes from it.
        const d = asObject(row.result) || {};
        // Only a row that names its file counts, as in the chat card and C4: a null or pathless row is skipped, not read.
        const files = Array.isArray(d.files) ? d.files.filter((f) => f && f.path) : [];
        const push = asObject(d.push);
        const pushed = pushedBranch(d);
        const verdict = row.state !== 'succeeded'
            ? html`<p class="run-notice run-notice-error">${row.state === 'expired' ? 'No machine of yours took the task in time. Is it online at openvibe.my/#machines, with the Codes job runner?' : row.error || STATE_LABEL[row.state]}</p>`
            : d.ok ? html`<p class="run-notice run-notice-ok">The agents finished the task${d.agents && d.agents.length ? ` (${d.agents.join(', then ')})` : ''}.</p>`
                : html`<p class="run-notice run-notice-error">The task ended without success${d.error ? `: ${d.error}` : ''}.</p>`;
        const ended = !(session && row.state === 'succeeded' && d.ok);
        return html`<section class="run-result">${ended ? verdict : ''}
${d.summary && !session ? html`<h2>What the agent said</h2><pre tabindex="0" class="run-summary">${d.summary}</pre>` : ''}
${push ? (push.pushed ? html`<p>Pushed ${pushed && pushed.href ? html`<a href="${pushed.href}">${pushed.branch}</a>` : String(push.branch || 'a branch')}${push.pull_request ? html` · <a href="${push.pull_request}">pull request</a>` : ''}${push.pull_request_error ? html` · the pull request was not opened (${push.pull_request_error})${pushed && pushed.open ? html` · <a href="${pushed.open}">open it from the branch</a>` : ''}` : ''}</p>` : html`<p class="muted">Not pushed: ${push.reason}</p>`) : ''}
${files.length ? html`<h2>Changed files</h2><table class="run-files"><tbody>${files.map((f) => html`<tr><td><code>${f.path}</code></td><td class="add">+${f.added == null ? '·' : f.added}</td><td class="del">−${f.removed == null ? '·' : f.removed}</td></tr>`)}</tbody></table>` : (pushed ? html`<p class="muted">The changes are on ${pushed.branch}${pushed.compare ? html`: <a href="${pushed.compare}">see the patch</a>` : ''}.</p>` : row.state === 'succeeded' && !d.patch ? html`<p class="muted">No files changed.</p>` : '')}
${d.patch ? html`<h2>The patch${d.patch_truncated ? ' (cut)' : ''}</h2><pre tabindex="0" class="run-patch" data-patch>${d.patch}</pre>` : ''}
${typeof d.duration_ms === 'number' ? html`<p class="muted">${Math.round(d.duration_ms / 1000)} s on your machine${d.cost_usd ? ` · about $${Number(d.cost_usd).toFixed(4)} of model use on your own keys` : ''}</p>` : ''}
</section>`;
    }

    /** A goal task's own record (AL1): the condition, its typed check, the check's output and the verifier's verdict. */
    function goalHtml(row) {
        const goal = asObject(row.goal);
        if (!goal) return '';
        const verdict = asObject(row.goal_verdict) || asObject(goal.verdict);
        return html`<section class="run-goal" data-goal>
<h2>The goal and its check</h2>
<p data-goal-text>${goal.goal || ''}</p>
<p class="muted">Check (${goal.check && goal.check.kind}): <code>${goal.check && goal.check.value}</code></p>
${verdict ? html`<p data-goal-verdict data-status="${verdict.status}"><b>${verdict.status}</b>${verdict.reason ? ` · ${verdict.reason}` : ''}${verdict.model ? html` <span class="muted">(${verdict.model})</span>` : ''}</p>` : html`<p class="muted">No independent verdict yet.</p>`}
${verdict && verdict.check_output ? html`<h3>The check's output</h3><pre tabindex="0" class="run-goal-output" data-goal-check-output>${verdict.check_output}</pre>` : ''}
</section>`;
    }

    /** The task's timeline: every attempt and why it happened. The data-* hooks are for the design of stage C4. */
    async function timelineHtml(row) {
        const attempts = await taskStore.attempts.list(row.id);
        if (!attempts.length) return '';
        // The outcome in plain words: the label, and the note beside it — unless the note already says it
        // ("Done with proof: …" says "Done" already, so it is not said twice).
        const note = row.outcome_note || '';
        const endState = row.end_state || null;
        const label = endState ? (END_STATE_TEXT[endState] || endState) : (row.outcome ? (OUTCOME_TEXT[row.outcome] || row.outcome) : '');
        const says = !!label && note.toLowerCase().startsWith(label.toLowerCase());
        const outcome = (endState || row.outcome)
            ? html`<p class="run-outcome" data-outcome="${endState || row.outcome}"${endState ? raw(' data-end-state') : ''}><b>${says ? note : [label, note].filter(Boolean).join(' ')}</b></p>`
            : '';
        return html`<section class="run-timeline" data-timeline data-attempts="${attempts.length}">
<h2>The attempts</h2>
${row.placement_line ? html`<p class="run-placed" data-placement>Placed: ${row.placement_line}</p>` : ''}
<ol class="run-attempts">${attempts.map((a) => html`<li class="run-attempt" data-attempt="${a.n}" data-attempt-id="${a.id}" data-state="${a.state}" data-reason="${a.reason || ''}" data-kind="${a.kind || 'first'}" data-agent="${a.agent || ''}">
<p class="run-attempt-head"><b>Attempt ${a.n}</b>${a.agent ? html` · ${a.agent}` : ''} <span class="run-pill run-pill-${a.state}">${a.state}</span></p>
<p class="run-attempt-why" data-why>${a.why || ''}</p>
${a.reason ? html`<p class="run-attempt-end" data-end-why>${taskStore.attempts.wordsOf(a.reason)}</p>` : ''}
${a.reason === 'allowance' || a.reason === 'cap' ? html`<p class="run-attempt-pay" data-pay-switch>${a.reason === 'cap' ? 'Raise the cap' : 'Let your Vibes pay for Codes'} on <a href="https://openvibe.exchange/privacy/spending">your spending switches</a>, then start it again.</p>` : ''}
</li>`)}</ol>
${outcome}
</section>`;
    }

    /**
     * The task's proof (stage C8): the tests, the pages, the diff and the second model's opinion, each with what it
     * found. The outcome in plain words sits above it, so a person reads what was proved before the detail.
     */
    async function proofHtml(row) {
        const items = await taskStore.proof.list(row.id);
        if (!items.length) return '';
        const shown = taskStore.proof.present(items);
        return html`<section class="run-proof" data-proof data-items="${shown.length}">
<h2>The proof</h2>
<ul class="run-proof-items">${shown.map((i) => html`<li class="run-proof-item" data-proof-kind="${i.kind}" data-ok="${i.ok}" data-skipped="${i.skipped}">
<p class="run-proof-head"><b>${i.label}</b>${i.skipped ? html` <span class="run-pill">skipped</span>` : (i.ok ? html` <span class="run-pill run-pill-succeeded">passed</span>` : html` <span class="run-pill run-pill-failed">failed</span>`)}${i.family ? html` · ${i.family}` : ''}</p>
${i.summary ? html`<p class="run-proof-summary" data-proof-summary>${i.summary}</p>` : ''}
</li>`)}</ul>
</section>`;
    }

    /** "Race this task": the person picks two harnesses (or leaves them to Codes), then sees both sides together. */
    function raceForm(row) {
        const opt = (v, label, sel) => html`<option value="${v}"${sel ? raw(' selected') : ''}>${label}</option>`;
        return html`<section class="run-race-start" data-race-start>
<h2>Race this task</h2>
<p class="muted">Run the same brief and repository on two harnesses, with the same budget each. The repository's own check runs on both results, and the pull request you merge wins the match.</p>
<form method="post" action="/run/tasks/${row.id}/race">
<div class="run-field-row">
<label class="run-field"><span>First harness</span><select name="agent_a">${opt('', 'Codes suggests one', true)}${harnesses.list().map((a) => opt(a.id, a.name, false))}</select></label>
<label class="run-field"><span>Second harness</span><select name="agent_b">${opt('', 'Codes suggests one', true)}${harnesses.list().map((a) => opt(a.id, a.name, false))}</select></label>
</div>
<button class="run-btn run-btn-primary" type="submit">Race two harnesses</button>
</form></section>`;
    }

    /** A task that is one side of a race says so, and links to both sides. */
    function raceLink(race, row) {
        if (!race) return '';
        const side = (race.sides || []).find((x) => x.task_id === row.id);
        return html`<p class="run-race-link" data-race="${race.id}"><a href="/run/races/${race.id}">This task is side ${side ? side.slot.toUpperCase() : '?'} of a race</a>: both sides, their checks and the match are on one page.</p>`;
    }

    /** One side of the race as a card: the harness, its state, the receipts and the check's share. */
    async function raceSideHtml(race, side, row) {
        const check = side.check || {};
        const receipts = side.receipts || {};
        const bits = [];
        if (receipts.cost_usd != null) bits.push(`$${Number(receipts.cost_usd).toFixed(4)}`);
        if (receipts.tokens_in != null || receipts.tokens_out != null) bits.push(`${(receipts.tokens_in || 0) + (receipts.tokens_out || 0)} tokens`);
        if (receipts.wall_ms != null) bits.push(`${Math.round(receipts.wall_ms / 1000)} s`);
        if (receipts.tool_calls != null) bits.push(`${receipts.tool_calls} tool calls`);
        const score = check.score == null ? null : `${Math.round(Number(check.score) * 100)}% of checks passed`;
        return html`<article class="run-race-side" data-slot="${side.slot}" data-task="${side.task_id || ''}">
<h2>Side ${side.slot.toUpperCase()} · ${side.agent || 'not started'}${side.model ? html` <small>${side.model}</small>` : ''}</h2>
<p><span class="run-pill run-pill-${row ? row.state : 'queued'}" data-state>${row ? (STATE_LABEL[row.state] || row.state) : 'Queued'}</span>
<span class="run-pill" data-check-state="${check.state || 'pending'}">check: ${check.state || 'pending'}</span>
${score ? html`<span class="run-pill">${score}</span>` : ''}</p>
<p class="muted">Entrant <code>${side.entrant}</code>${row && row.state !== 'succeeded' && row.error ? html` · ${row.error}` : ''}</p>
${bits.length ? html`<p class="run-race-receipts" data-receipts>${bits.join(' · ')}</p>` : ''}
${check.reason ? html`<p class="muted">${check.reason}</p>` : ''}
${row ? await timelineHtml(row) : html`<p class="muted">This side has not started yet.</p>`}
${row && TERMINAL.has(row.state) ? resultHtml(row) : ''}
${row && !TERMINAL.has(row.state) ? html`<p><a href="/run/tasks/${row.id}">Watch this side live</a></p>` : ''}
</article>`;
    }

    /** The two sides side by side (one column on a phone, in the order the match showed them). */
    r.get('/run/races/:id', async (req, res) => {
        if (!races || !/^rce_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(req.params.id))) {
            return page(req, res, { title: 'Not found', body: html`<h1>Not found</h1><p>No such race. <a href="/run">Your tasks</a></p>` }, 404);
        }
        let race = await races.byId(req.params.id);
        if (!race || !signedIn(req) || race.subject !== req.viewer.subject) {
            return page(req, res, { title: 'Not found', index: false, body: html`<h1>Not found</h1><p>No such race. <a href="/run">Run locally</a></p>` }, 404);
        }
        // The two sides are ordinary tasks: the page reads each one (the 10-minute fallback, never a poll), then the
        // race's own merge fallback. A race whose task events were missed still moves on from here.
        const rowsBySlot = new Map();
        for (const side of race.sides || []) {
            if (!side.task_id) continue;
            let row = await anyTask(side.task_id);
            if (row) row = await refresh(row);
            rowsBySlot.set(side.slot, row);
        }
        if (race.state === 'running') {
            const rows = [...rowsBySlot.values()].filter(Boolean);
            if (rows.length === 2 && rows.every((row) => TERMINAL.has(row.state))) {
                try { await races.onTaskEnded(rows[0]); } catch (e) { log.warn(`[Codes] race ${race.id}: ${e.message}`); }
                race = (await races.byId(race.id)) || race;
            }
        }
        race = (await races.checkMerges(race)) || race;
        const sideRows = new Map();
        for (const side of race.sides || []) sideRows.set(side.slot, rowsBySlot.get(side.slot) || (side.task_id ? await anyTask(side.task_id) : null));
        const order = (race.shown && race.shown.length ? race.shown : race.sides.map((x) => x.slot))
            .map((slot) => (race.sides || []).find((x) => x.slot === slot)).filter(Boolean);
        const cards = [];
        for (const side of order) cards.push(await raceSideHtml(race, side, sideRows.get(side.slot)));
        const match = race.match_recorded
            ? html`<p class="run-race-match" data-match="${race.match_id}"><b>Bench match</b> <code>${race.match_id}</code> · recorded with the tests${race.merged_slot ? ' and the merge' : ''}.</p>`
            : html`<p class="run-race-match" data-match="${race.match_id}"><b>Bench match</b> <code>${race.match_id}</code> · ${race.state === 'skipped' ? `not recorded: ${race.error || 'Codes has no bench.judgement.cast grant'}` : 'not recorded yet'}.</p>`;
        const title = `Race: ${String(race.prompt || '').split('\n')[0].slice(0, 80)}`;
        const body = html`<p class="crumbs"><a href="/run">Run locally</a></p>
<h1>Race: two harnesses, one task</h1>
<p class="lead">The same brief, repository and budget on two harnesses. The repository's own check runs on each pushed branch; the pull request a person merges is the implicit winner.</p>
<p class="run-repo">${repoName(race.repo)}${race.ref ? html` <small>${race.ref}</small>` : ''}</p>
<pre tabindex="0" class="run-prompt">${race.prompt}</pre>
${match}
<div class="run-race-sides">${cards}</div>`;
        return page(req, res, { title, body });
    });

    /** "Race this task" pressed: two new jobs from this task's brief, on the harnesses the person named. */
    r.post('/run/tasks/:id/race', form, async (req, res) => {
        if (!signedIn(req)) return res.redirect(303, '/auth/login?next=%2Frun');
        if (!sameOrigin(req)) return res.status(403).type('text/plain').send('Cross-site form posts are refused.\n');
        if (!races) return res.status(503).type('text/plain').send('Race mode is not configured here.\n');
        const row = await own(req, req.params.id);
        if (!row) return res.status(404).type('text/plain').send('No such task of yours.\n');
        const existing = await races.ofTask(row);
        if (existing) return res.redirect(303, `/run/races/${existing.id}`);
        const agents = [String(req.body.agent_a || '').trim(), String(req.body.agent_b || '').trim()].filter(Boolean);
        if (agents.length > 2 || new Set(agents).size !== agents.length) return res.status(422).type('text/plain').send('Pick two different harnesses, or leave one to Codes.\n');
        try {
            const race = await races.startFromTask(row, { agents });
            return res.redirect(303, `/run/races/${race.id}`);
        } catch (e) {
            log.warn(`[Codes] race on task ${row.id} did not start: ${e.message}`);
            return res.status(e.status || 422).type('text/plain').send(`${e.message}\n`);
        }
    });

    /**
     * A task is its owner's. Someone it was shared with reads the same page without Cancel; anybody else gets the
     * gate for Specific people, or "not found" when it is Only me (the task is never named to them).
     */
    // A task that does not exist and one that is not yours to open answer the same page (UI note #243, 12-08: a signed-out
    // visitor had no way in to a task shared with them); it never says which it is.
    const noTask = (req, res) => page(req, res, { title: 'Not found', index: false, body: signedIn(req)
        ? html`<h1>No task here for you</h1><p>It does not exist, or it is not shared with you. <a href="/run">Your tasks</a></p>`
        : html`<h1>No task here for you</h1><p>If someone shared this task with you, sign in to open it.</p><p><a class="run-btn run-btn-primary" href="/auth/login?next=${encodeURIComponent(req.originalUrl)}">Sign in</a> <a class="run-btn" href="/run">Run locally</a></p>` }, 404);
    r.get('/run/tasks/:id', async (req, res) => {
        const base = await anyTask(req.params.id);
        if (!base) return noTask(req, res);
        const mine = signedIn(req) && base.subject === req.viewer.subject;
        if (!mine) {
            const allowed = await mayView(req, base.id);
            if (!allowed) {
                const audience = sharing ? await sharing.audienceOf(base.id).catch(() => null) : null;
                if (audience === 'people') return gatePage(req, res, base.id);
                return noTask(req, res);
            }
        }
        let row = base;
        if (mine) row = await refresh(row);
        const live = !TERMINAL.has(row.state);
        const race = races ? await races.ofTask(row) : null;
        // The agents' session (openvibe-shared/agent-session.js, js/run.js mounts it): live from the job's stream, and
        // after the end from codes_session_lines; a task from before this change falls back to the result's old log.
        const lines = live ? null : await sessionStore.linesForRow(row);
        const title = String(row.prompt || '').split('\n')[0].slice(0, 90);
        const session = lines && lines.length ? html`<section class="run-session" data-session data-run-id="${row.id}" data-owner="${mine ? '1' : '0'}" data-title="${title}" data-state="${row.state}"><h2>The session</h2><div data-session-view></div><script type="application/json" data-session-log>${raw(JSON.stringify(lines).replace(/</g, '\\u003c'))}</script></section>` : '';
        // A message sent while the attempt runs waits for the next one (ask 354): say so under Live.
        const waiting = live && mine ? await taskStore.pendingMessages(row.id) : [];
        const waitingLine = waiting.length ? html`<p class="run-pending" data-pending>${waiting.length === 1 ? 'A message waits' : `${waiting.length} messages wait`} for the next attempt</p>` : '';
        const body = html`${shareHead ? raw(shareHead) : ''}<p class="crumbs"><a href="/run">Run locally</a></p>
<h1 class="run-repo">${repoName(row.repo)}${row.ref ? html` <small>${row.ref}</small>` : ''}</h1>
<p><span class="run-pill run-pill-${row.state}" data-state>${STATE_LABEL[row.state] || row.state}</span>${row.agent ? html` <span class="run-pill">${row.agent}</span>` : ''}</p>
${mine ? shareButton(row) : html`<p class="muted">This task was shared with you. Only its owner can change it.</p>`}
${raceLink(race, row)}
<pre tabindex="0" class="run-prompt">${row.prompt}</pre>
${await timelineHtml(row)}
${goalHtml(row)}
${await proofHtml(row)}
${live ? html`<section class="run-live" data-events="/run/tasks/${row.id}/events" data-run-id="${row.id}" data-owner="${mine ? '1' : '0'}" data-title="${title}" aria-live="polite"><h2>Live</h2>${waitingLine}<ol class="run-log" data-log></ol></section>
${mine ? html`<form method="post" action="/run/tasks/${row.id}/cancel"><button class="run-btn" type="submit">Cancel</button></form>` : ''}` : html`${session}${resultHtml(row, { session: !!(lines && lines.length) })}`}
${!race && mine ? raceForm(row) : ''}`;
        return page(req, res, { title: 'Task', body, sharedScripts: ['agent-session.js'] });
    });

    /**
     * The service half of session.json: a Network service token holding codes.task.read, acting for the person named
     * in X-OV-Subject. Unlike the task API's writes, a read here is not limited to the service that started the task:
     * the capability and the person are the grant.
     */
    async function serviceOwn(req, id) {
        if (!keys) return { status: 503, code: 'identity.unavailable', detail: 'the Network signing key is not available' };
        const header = String(req.headers.authorization || '');
        if (!header.startsWith('Bearer ')) return { status: 401, code: 'token.required', detail: 'codes.task.read needs a Network service token or a signed-in owner' };
        if (!keys.loaded()) await keys.ensure();
        const publicKey = keys.get();
        if (!publicKey) return { status: 503, code: 'identity.unavailable', detail: 'the Network signing key is not loaded yet' };
        const v = serviceAuth.verifyServiceToken(header.slice(7).trim(), { publicKey, issuer: config.networkIssuer, audience: config.serviceAudience });
        if (!v.ok) return { status: 401, code: v.code || 'token.invalid', detail: v.reason || 'the service token is invalid' };
        const sub = String(v.claims.sub || '');
        if (!sub.startsWith('svc:')) return { status: 403, code: 'capability.denied', detail: 'codes.task.read is for first-party services' };
        const decision = capabilities.check(v.claims, 'codes.task.read');
        if (!decision.allowed) return { status: 403, code: decision.code || 'capability.denied', detail: decision.reason || 'codes.task.read not granted' };
        const subject = String(req.get('X-OV-Subject') || '').trim();
        if (!USER.test(subject)) return { status: 422, code: 'subject.required', detail: 'name the person in X-OV-Subject (usr_…)' };
        if (!/^tsk_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(id))) return { status: 404, code: 'codes.task_not_found', detail: 'no such task for this person' };
        const row = await db.maybe('SELECT * FROM run_tasks WHERE id = $1 AND subject = $2', [id, subject]);
        return row ? { row } : { status: 404, code: 'codes.task_not_found', detail: 'no such task for this person' };
    }

    r.get('/run/tasks/:id/events', async (req, res) => {
        const row = signedIn(req) ? (await own(req, req.params.id) || ((await mayView(req, req.params.id)) ? await anyTask(req.params.id) : null))
            : ((await mayView(req, req.params.id)) ? await anyTask(req.params.id) : null);
        if (!row || !row.job_id) return res.status(404).end();
        let url;
        try { url = await run.streamUrl(row.job_id, who(row)); } catch (e) { return res.status(e.status === 404 ? 404 : 503).end(); }
        const upstream = new AbortController();
        req.on('close', () => upstream.abort());
        let resp;
        try {
            resp = await fetchImpl(url, { headers: { Accept: 'text/event-stream' }, signal: upstream.signal });
        } catch { return res.status(503).end(); }
        if (!resp.ok || !resp.body) return res.status(resp.status === 404 ? 404 : 503).end();
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' });
        // The bytes go to the browser unchanged, and the same frames become codes_session_lines as they stream.
        const attempts = await taskStore.attempts.list(row.id);
        const attemptN = attempts.length ? Number(attempts[attempts.length - 1].n) : null;
        const recorder = sessionStore.recorder(row.id, { attemptN, subject: row.subject });
        const decoder = new TextDecoder();
        try {
            for await (const chunk of resp.body) {
                if (!res.write(chunk)) await new Promise((ok) => res.once('drain', ok));
                try { await recorder.push(decoder.decode(chunk, { stream: true })); } catch (e) { log.warn(`[Codes] session ${row.id}: ${e.message}`); }
            }
        } catch { /* the browser left, or Run closed the stream */ }
        try { await recorder.push(decoder.decode()); await recorder.flush(); } catch (e) { log.warn(`[Codes] session ${row.id}: ${e.message}`); }
        // The stream's end is the machine's result arriving: fetch it once, finalize the row and back-fill the log.
        if (recorder.ended()) {
            try {
                const fresh = await db.maybe('SELECT * FROM run_tasks WHERE id = $1', [row.id]);
                if (fresh) await taskStore.refresh(fresh, { force: true });
            } catch (e) { log.warn(`[Codes] task ${row.id}: ${e.message}`); }
        }
        res.end();
        return undefined;
    });

    /** Session replay: the same page's lines, after a seq, for the owner or a service with codes.task.read. */
    r.get('/run/tasks/:id/session.json', async (req, res) => {
        let row = null;
        if (signedIn(req)) {
            row = await own(req, req.params.id);
            // Somebody the task was shared with reads the same replay: canView is the grant.
            if (!row && await mayView(req, req.params.id)) row = await anyTask(req.params.id);
        } else {
            const out = await serviceOwn(req, req.params.id);
            if (out.row) row = out.row;
            else if (await mayView(req, req.params.id)) row = await anyTask(req.params.id);
            else return http.sendProblem(res, out.status, out.code, { detail: out.detail, ctx: req.ov });
        }
        if (!row) return http.sendProblem(res, 404, 'codes.task_not_found', { detail: 'no such task of yours', ctx: req.ov });
        const raw = String(req.query.after == null ? '0' : req.query.after);
        const after = /^\d+$/.test(raw) ? Number(raw) : NaN;
        if (!Number.isSafeInteger(after)) return http.sendProblem(res, 422, 'codes.after_invalid', { detail: 'after is a line sequence number (0 or more)', ctx: req.ov });
        const replay = await sessionStore.replay(row, { after, limit: 500 });
        res.set('Cache-Control', 'no-store');
        return res.json(replay);
    });

    r.post('/run/tasks/:id/cancel', form, async (req, res) => {
        if (!signedIn(req)) return res.redirect(303, '/auth/login?next=%2Frun');
        if (!sameOrigin(req)) return res.status(403).type('text/plain').send('Cross-site form posts are refused.\n');
        const row = await own(req, req.params.id);
        if (!row) return res.status(404).type('text/plain').send('No such task of yours.\n');
        const out = await taskStore.stopTask(row);
        if (out.error) return res.status(409).type('text/plain').send(out.error);
        return res.redirect(303, `/run/tasks/${row.id}`);
    });

    return r;
}

module.exports = { createRunRoutes, guestRunPage, STATE_LABEL, TERMINAL, esc };
