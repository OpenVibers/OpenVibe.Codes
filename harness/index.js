'use strict';

/**
 * The OpenVibe.Codes harness: every coding agent behind one interface, routed by what the task needs, with hand-offs.
 *
 *   const harness = createHarness({ env, fetch, store });
 *   harness.agents()                       the catalog with what is available on this machine, and why not
 *   harness.route({ task, requirements })  the placement decision (openvibe-sdk/placement over the catalog's offers)
 *   const run = harness.run({ prompt, task, agent?, model?, cwd, permission, resume?, handoff, maxAttempts })
 *   for await (const event of run) …       the shared events (harness/events.js), every attempt in turn
 *   run.summary()                          { run_id, attempts: [{ agent, ok, session_id, … }], result }
 *
 * Routing is the site's own (server/domain/harness-placement.js over server/data/harness-offers.json): capability
 * first, then cost; an agent that is not installed or has no key here is offered to the planner as down, so the
 * decision names it and says why. A hand-off happens when an attempt ends in error or goes quiet for `stallMs`: the
 * next agent the planner picks (the ones that already failed are left out) gets the task with a note on what the
 * previous one did and what the working tree looks like now.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { createHarnesses } = require('../server/domain/harnesses');
const placement = require('../server/domain/harness-placement');
const cli = require('./adapters/cli');
const { apiAgent } = require('./adapters/api');
const acp = require('./adapters/acp');
const ev = require('./events');
const skillsLib = require('../engine/skills');
const { createStore } = require('./sessions');
const { onIteratorClose, within, cleanupError, CLEANUP_TIMEOUT_MS } = require('./process');

/**
 * OpenVibe.AI's token: a five-minute Network token for your app (client credentials, audience openvibe.ai), fetched when
 * missing or within 30 s of expiring. OPENVIBE_AI_TOKEN, when set, is used as it is instead.
 */
function networkToken() {
    let cached = null;
    return async (env, doFetch, signal) => {
        if (env.OPENVIBE_AI_TOKEN) return env.OPENVIBE_AI_TOKEN;
        if (cached && cached.until > Date.now()) return cached.token;
        const network = String(env.OPENVIBE_NETWORK_URL || 'https://openvibe.network').replace(/\/+$/, '');
        const res = await doFetch(`${network}/oauth/token`, {
            method: 'POST', signal, headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ grant_type: 'client_credentials', client_id: env.OPENVIBE_APP_ID || '', client_secret: env.OPENVIBE_APP_SECRET || '', audience: 'openvibe.ai' }).toString(),
        });
        const body = await res.json().catch(() => null);
        if (!res.ok || !body || !body.access_token) throw new Error(`OpenVibe.Network refused the app's token (HTTP ${res.status}${body && body.error ? `: ${body.error}` : ''})`);
        cached = { token: body.access_token, until: Date.now() + Math.max(30, Number(body.expires_in) || 300) * 1000 - 30000 };
        return cached.token;
    };
}

/** x_openvibe.provider for OpenVibe.AI when OPENVIBE_AI_SECRET names the project's own provider key, else nothing. */
function projectProvider(env) {
    if (!env.OPENVIBE_AI_SECRET) return {};
    return { x_openvibe: { provider: { base_url: env.OPENVIBE_AI_PROVIDER_URL || 'https://api.openai.com/v1', model: env.OPENVIBE_AI_PROVIDER_MODEL || 'gpt-5-mini', secret: env.OPENVIBE_AI_SECRET } } };
}

/** How many of the newest kept runs are read to find the agent a session to continue belongs to. */
const OWNER_RUNS = 500;

/** The Exchange's compatible API. The SDK's Exchange client adds /v1/chat/completions to this origin. */
const EXCHANGE_URL = 'https://api.openvibe.exchange';

const trimSlash = (s) => String(s || '').replace(/\/+$/, '');
const yes = (v) => /^(1|true|yes|on)$/i.test(String(v == null ? '' : v).trim());

/** Is this address OpenVibe's own (the Exchange, or OpenVibe.AI behind it)? The direct DeepSeek path never names it. */
function platformHost(value) {
    try {
        const host = new URL(String(value)).hostname.toLowerCase();
        return ['openvibe.ai', 'openvibe.services', 'openvibe.exchange'].some((name) => host === name || host.endsWith(`.${name}`));
    } catch { return false; }
}

/**
 * The Exchange key the deepseek agent sends with: the person's own Exchange key first, then the service's, then a
 * Network token minted from the app's client credentials (the way the openvibe-ai harness gets its bearer). A hosted
 * run's older environment (a Codes run token at AI as DEEPSEEK_BASE_URL/DEEPSEEK_API_KEY) is accepted as the person's
 * key too, unless the request names one of their own provider keys with OPENVIBE_CODES_HEADERS (that key rides a
 * header the SDK's Exchange client cannot add, so that run keeps the AI path).
 */
function exchangeKeyOf(env) {
    if (env.OPENVIBE_EXCHANGE_KEY) return { key: env.OPENVIBE_EXCHANGE_KEY };
    if (env.OPENVIBE_EXCHANGE_SERVICE_KEY) return { key: env.OPENVIBE_EXCHANGE_SERVICE_KEY };
    if (env.OPENVIBE_APP_ID && env.OPENVIBE_APP_SECRET) return { token: networkToken() };
    if (env.DEEPSEEK_API_KEY && platformHost(env.DEEPSEEK_BASE_URL) && !env.OPENVIBE_CODES_HEADERS) return { key: env.DEEPSEEK_API_KEY };
    return null;
}

/**
 * The deepseek harness: OpenVibe.Exchange's compatible API by default, through the SDK's Exchange client, with the
 * same model id and tool loop. The direct DeepSeek API stays only for an operator's own key on a self-hosted run:
 *
 *   - OPENVIBE_CODES_DEEPSEEK_DIRECT=1 with DEEPSEEK_API_KEY → always direct (their own key, their own endpoint);
 *   - DEEPSEEK_API_KEY with no Exchange key and no DEEPSEEK_BASE_URL (or a non-OpenVibe one) → direct, the old
 *     behaviour for a machine that runs DeepSeek with its own key;
 *   - a request naming the person's own provider key (OPENVIBE_CODES_HEADERS) → direct to the platform address,
 *     because that credential header cannot ride the Exchange client.
 * A bare hosted run token at OpenVibe.AI (DEEPSEEK_BASE_URL there, DEEPSEEK_API_KEY = run token) goes through
 * Exchange: api.openvibe.exchange speaks the same compatible API and takes the same person's token.
 */
/**
 * The model the Exchange should run: the agent's own id (deepseek-chat), or an Exchange catalog id when
 * OPENVIBE_EXCHANGE_MODEL names one. The id is sent as it is, the same model id the agent asked for; the Exchange's
 * router chooses the offer that can run the request (today its DeepSeek offer does not declare tools, so a tool loop
 * is answered by a tool-capable offer and the result names the model that ran).
 */
function exchangeModelOf(model, env) {
    return String((env && env.OPENVIBE_EXCHANGE_MODEL) || model || 'deepseek-chat').trim();
}

function deepseekAdapter(env) {
    const ownKey = env.DEEPSEEK_API_KEY;
    const ownBase = trimSlash(env.DEEPSEEK_BASE_URL);
    const forced = yes(env.OPENVIBE_CODES_DEEPSEEK_DIRECT);
    const ownCredential = Boolean(env.OPENVIBE_CODES_HEADERS);
    const exchange = ownCredential && !env.OPENVIBE_EXCHANGE_KEY && !env.OPENVIBE_EXCHANGE_SERVICE_KEY ? null : exchangeKeyOf(env);
    const direct = ownKey && (forced || ownCredential || (!exchange && (ownBase ? !platformHost(ownBase) : true)));
    if (direct) {
        return apiAgent({ id: 'deepseek', name: 'DeepSeek', baseUrl: ownBase || 'https://api.deepseek.com', keyEnv: 'DEEPSEEK_API_KEY', model: 'deepseek-chat', priceIn: 0.00027, priceOut: 0.0011 });
    }
    if (exchange) {
        const baseUrl = trimSlash(env.OPENVIBE_EXCHANGE_URL) || EXCHANGE_URL;
        return apiAgent({
            id: 'deepseek', name: 'DeepSeek', model: 'deepseek-chat',
            exchange: { baseUrl, ...exchange },
            // The agent's model id is sent as it is; OPENVIBE_EXCHANGE_MODEL names an Exchange catalog id instead.
            mapModel: exchangeModelOf,
            priceIn: 0.00027, priceOut: 0.0011,
            available: () => ({ available: true, where: baseUrl }),
        });
    }
    return apiAgent({
        id: 'deepseek', name: 'DeepSeek', model: 'deepseek-chat', priceIn: 0.00027, priceOut: 0.0011,
        available: () => ({ available: false, reason: 'set OPENVIBE_EXCHANGE_KEY (an Exchange key from openvibe.exchange) for the default path, or DEEPSEEK_API_KEY and OPENVIBE_CODES_DEEPSEEK_DIRECT=1 for your own DeepSeek key' }),
    });
}

/** The adapter for each catalog harness (the catalog row's id). */
function adaptersFor(env) {
    return {
        'claude-code': cli.claudeCode,
        // Claude Code on the person's own endpoint: the same CLI, the connection's environment (Codes C3).
        'claude-other': cli.claudeOther,
        // MiniMax Code: the person's own MiniMax sign-in on this machine.
        'minimax-code': cli.minimaxCode,
        muse: cli.muse,
        // Antigravity CLI: the person's own Google sign-in on this machine (engine/adapters/antigravity.js).
        antigravity: cli.antigravity,
        codex: cli.codex,
        opencode: cli.opencode,
        'command-code': cli.commandCode,
        aider: cli.aider,
        deepseek: deepseekAdapter(env),
        // OpenVibe.AI's OpenAI-compatible endpoint: its router picks the model, each answer reports its cost.
        // OPENVIBE_AI_SECRET names a project secret granted to ai (ADR-056): AI sends each request to the project's own
        // provider (OPENVIBE_AI_PROVIDER_URL, OPENVIBE_AI_PROVIDER_MODEL) with that key, revealed per request by Network.
        'openvibe-ai': apiAgent({ id: 'openvibe-ai', name: 'OpenVibe.AI', baseUrl: env.OPENVIBE_AI_URL || 'https://ai.openvibe.services/v1', token: networkToken(), model: 'openvibe', extra: projectProvider, advisorEndpoint: true }),
        'openai-compatible': apiAgent({ id: 'openai-compatible', name: 'Your own model', baseUrl: env.OPENVIBE_CODES_BASE_URL || 'http://127.0.0.1:8080/v1', keyEnv: 'OPENVIBE_CODES_API_KEY', model: env.OPENVIBE_CODES_MODEL || 'local' }),
        // The Agent Client Protocol's agents (harness/acp-agents.json, pinned from the public ACP registry): Gemini CLI,
        // Qwen Code, Kimi Code, Grok, Copilot, Cline, Kilo, deepagents, Claude and Codex through their ACP bridges, …,
        // all through one client (harness/adapters/acp.js), each with the person's own sign-in on the machine.
        ...acpAdapters(env),
    };
}

/** One ACP adapter per pinned agent: npx or uvx at its exact version, or one the person installed (on PATH). */
function acpAdapters(env = process.env) {
    const out = {};
    for (const a of require('./acp-agents.json').agents) {
        const launch = acp.launchOf(a, { which: (bin) => onPath(bin, env) });
        if (launch) out[a.id] = acp.acpAgent({ id: a.id, name: a.name, cmd: launch.cmd, args: launch.args, env: launch.env });
    }
    return out;
}

/** Is the executable on PATH? (No shell, no `which`.) */
function onPath(bin, env) {
    for (const dir of String(env.PATH || '').split(path.delimiter).filter(Boolean)) {
        try { fs.accessSync(path.join(dir, bin), fs.constants.X_OK); return path.join(dir, bin); } catch { /* next */ }
    }
    return null;
}

// A binary's version, asked once per binary and kept by its path and modification time (`agents` asked every CLI on every
// call: about 1 s on a machine with six of them).
let versionCache = null;
function cachedVersion(bin, ask, env) {
    let key = null;
    try { const st = fs.statSync(bin); key = `${bin}|${st.mtimeMs}|${st.size}`; } catch { return ask(); }
    const file = path.join(env.OPENVIBE_CODES_HOME || path.join(env.HOME || require('os').homedir(), '.openvibe-codes'), 'cache', 'versions.json');
    if (!versionCache) { try { versionCache = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { versionCache = {}; } }
    if (Object.prototype.hasOwnProperty.call(versionCache, key)) return versionCache[key];
    const v = ask() || null;
    versionCache[key] = v;
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(versionCache)); } catch { /* a read-only home: ask next time */ }
    return v;
}

const checkCache = new Map();
function cachedCheck(adapter, env) {
    const file = path.join(env.OPENVIBE_CODES_HOME || path.join(env.HOME || require('os').homedir(), '.openvibe-codes'), 'cache', 'checks.json');
    const key = `${adapter.id}|${env.OPENVIBE_CODES_PROFILE || ''}`;
    if (!checkCache.size) { try { for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(file, 'utf8')))) checkCache.set(k, v); } catch { /* none yet */ } }
    const hit = checkCache.get(key);
    if (hit && Date.now() - hit.at < adapter.checkTtlMs) return hit.value;
    const value = adapter.check(env);
    checkCache.set(key, { at: Date.now(), value });
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(Object.fromEntries(checkCache))); } catch { /* read-only: check next time */ }
    return value;
}

function availability(adapter, env) {
    if (!adapter) return { available: false, reason: 'no adapter for this harness yet' };
    if (adapter.kind === 'cli') {
        const where = onPath(adapter.bin, env);
        if (!where) return { available: false, reason: `\`${adapter.bin}\` is not on PATH (install ${adapter.name})` };
        // A harness that needs something else besides the binary (Claude Code on another provider needs its endpoint
        // and its token) says so in its own words.
        if (adapter.check) {
            // A check may ask a server (Muse asks Meta for its usage: 0.35 s): its answer holds for two minutes.
            const c = (adapter.checkTtlMs ? cachedCheck(adapter, env) : adapter.check(env)) || {};
            if (!c.available) return { available: false, reason: c.reason || `${adapter.name} is not set up here` };
        }
        const out = { available: true, where };
        // The version the binary reports about itself, when it answers.
        if (adapter.version) { const v = cachedVersion(where, () => adapter.version(env), env); if (v) out.version = v; }
        return out;
    }
    if (typeof adapter.available === 'function') return adapter.available(env);
    if (adapter.id === 'openvibe-ai') return env.OPENVIBE_AI_TOKEN || (env.OPENVIBE_APP_ID && env.OPENVIBE_APP_SECRET) ? { available: true, where: adapter.baseUrl } : { available: false, reason: 'set OPENVIBE_APP_ID and OPENVIBE_APP_SECRET (an app of your project on openvibe.services with ai.app.run)' };
    if (adapter.id === 'openai-compatible') return env.OPENVIBE_CODES_BASE_URL ? { available: true, where: env.OPENVIBE_CODES_BASE_URL } : { available: false, reason: 'set OPENVIBE_CODES_BASE_URL (and OPENVIBE_CODES_MODEL) to your server' };
    return env[adapter.keyEnv] ? { available: true, where: adapter.baseUrl } : { available: false, reason: `set ${adapter.keyEnv}` };
}

/** What changed in the working tree, for a hand-off note (empty outside a git checkout). */
function treeState(cwd) {
    try {
        const git = (args) => execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        const status = git(['status', '--short']);
        const stat = git(['diff', '--stat']);
        return [status && `git status --short:\n${status.split('\n').slice(0, 40).join('\n')}`, stat && `git diff --stat:\n${stat.split('\n').slice(-20).join('\n')}`].filter(Boolean).join('\n\n');
    } catch { return ''; }
}

function handoffNote({ prompt, from, why, tally, cwd }) {
    const t = tally;
    const files = [...t.files].slice(0, 30);
    return [
        `You are taking over a coding task that ${from} started and could not finish (${why}).`,
        '',
        'The task:',
        prompt,
        '',
        `What ${from} did: ${t.tools} tool call(s)${files.length ? `, files it edited: ${files.join(', ')}` : ''}.`,
        t.lastText ? `Its last message:\n${ev.clip(t.lastText, 2000)}` : '',
        treeState(cwd) ? `The working tree now:\n${treeState(cwd)}` : '',
        '',
        'Look at the current state before you change anything, finish the task, and end with a short summary of what you did.',
    ].filter((l) => l !== '').join('\n');
}

/**
 * Why an agent cannot take a run at this permission, or null. An agent with no edits-only mode (OpenCode, Command Code:
 * their unattended flag approves the shell too) takes an "edit" run only inside a sandbox; on the person's own
 * computer it takes "full" (they asked for anything) or nothing.
 */
function unfitFor(adapter, { permission, sandboxed }) {
    if (!adapter || adapter.editsOnly !== false || permission !== 'edit' || sandboxed) return null;
    return `${adapter.name || adapter.id} has no edits-only mode: outside a sandbox it would run any command. Use --permission full, or run it on a paired machine`;
}

function createHarness({ env = process.env, fetch: fetchImpl = globalThis.fetch, store = createStore({ env }), catalog = createHarnesses(),
    stallTimers = { setTimeout, clearTimeout } } = {}) {
    const adapters = adaptersFor(env);

    function agents() {
        return catalog.list().map((h) => ({ ...h, agents: catalog.agents(h.id), adapter: adapters[h.id] ? adapters[h.id].kind : null, ...availability(adapters[h.id], env) }));
    }

    /** The placement decision among the agents available here; `exclude` leaves harnesses out (a hand-off's earlier attempts). */
    function route({ task = 'edit', requirements = {}, exclude = [], permission = null, sandboxed = false } = {}) {
        const opts = {};
        const why = {};
        for (const h of catalog.list()) {
            const a = availability(adapters[h.id], env);
            const unfit = unfitFor(adapters[h.id], { permission, sandboxed });
            const down = !a.available || exclude.includes(h.id) || !!unfit;
            for (const agent of catalog.agents(h.id)) {
                const id = `${h.id}:${agent.id || agent.model}`;
                if (down) { opts[id] = { health: 'down' }; why[id] = exclude.includes(h.id) ? 'already tried in this run' : unfit || a.reason; }
            }
        }
        const decision = placement.route({ task, extra: requirements, harnesses: catalog, opts });
        decision.candidates = (decision.candidates || []).map((c) => (why[c.id] ? { ...c, included: false, reason: why[c.id] } : c));
        return decision;
    }

    /**
     * The agents this machine's own records say made a session: each kept run's attempts (agent and session), the journal
     * of a run cut off before its summary, and an API agent's saved conversation. A record that cannot be read names no one; it never vouches for an agent.
     */
    function sessionOwners(id) {
        const owners = new Set();
        try {
            for (const r of typeof store.listRuns === 'function' ? store.listRuns(OWNER_RUNS) : []) {
                for (const a of Array.isArray(r && r.attempts) ? r.attempts : []) {
                    if (a && a.session_id === id && typeof a.agent === 'string') owners.add(a.agent);
                }
            }
        } catch { /* unreadable: no one */ }
        // A run cut off before its summary was written (the job killed at its time limit, the machine restarted) is the
        // one the server carries on in the same session: its journal tags every event with the agent that made it.
        try {
            for (const events of typeof store.unsummarized === 'function' ? store.unsummarized(OWNER_RUNS) : []) {
                for (const e of Array.isArray(events) ? events : []) {
                    if (e && e.session_id === id && typeof e._agent === 'string') owners.add(e._agent);
                }
            }
        } catch { /* unreadable: no one */ }
        try {
            const saved = typeof store.load === 'function' ? store.load(id) : null;
            if (saved && typeof saved.agent === 'string') owners.add(saved.agent);
        } catch { /* unreadable: no one */ }
        return owners;
    }

    /**
     * Who continues a session (plan 145): only the agent that made it. A named agent another agent's session belongs to
     * is refused; with no agent named, the one these records name takes it if placement would let it take this run (the
     * task, the caller's trust and capability requirements), and a session they do not tie to exactly one such agent here
     * is not handed to whichever agent routing picks: the run starts a new session and says so.
     */
    function resumePlan({ resume, agent, permission, sandboxed, task, requirements }) {
        if (resume == null || resume === '') return { resume: null, agent };
        const id = String(resume);
        const owners = [...sessionOwners(id)];
        const nameOf = (h) => (adapters[h] && adapters[h].name) || h;
        if (agent) {
            if (owners.length && !owners.includes(agent)) return { refused: `${nameOf(agent)} cannot continue that session: ${owners.map(nameOf).join(' or ')} made it` };
            return { resume: id, agent };
        }
        if (owners.length !== 1) {
            const why = owners.length ? `more than one agent here (${owners.map(nameOf).join(', ')}) has a session by that id` : 'no run kept on this machine made that session';
            return { resume: null, agent: null, note: `The earlier session was not continued: ${why}. This run starts a new session.` };
        }
        const owner = owners[0];
        const a = availability(adapters[owner], env);
        const unfit = a.available ? unfitFor(adapters[owner], { permission, sandboxed }) : null;
        if (!a.available || unfit) {
            return { resume: null, agent: null, note: `The earlier session was not continued: ${nameOf(owner)} made it and cannot take this run here (${unfit || a.reason}). This run starts a new session.` };
        }
        // The owner is inferred, not named: it takes the run only where placement would let it (the task, the caller's
        // trust and capability requirements), as routing does for any agent no one named. Otherwise the session stays
        // unopened and routing places a new one, which may find no agent at all.
        let misfit = null;
        try {
            const decision = route({ task, requirements, exclude: catalog.list().map((h) => h.id).filter((h) => h !== owner), permission, sandboxed });
            if (!decision.selected || decision.selected.split(':')[0] !== owner) {
                const own = (decision.candidates || []).filter((c) => String(c.id).split(':')[0] === owner && c.reason).map((c) => c.reason);
                misfit = own.length ? [...new Set(own)].join('; ') : 'no offer of it fits this run';
            }
        } catch (err) { misfit = err.message || 'placement could not place it'; }
        if (misfit) {
            return { resume: null, agent: null, note: `The earlier session was not continued: ${nameOf(owner)} made it and does not meet this run's requirements (${misfit}). This run starts a new session.` };
        }
        return { resume: id, agent: owner };
    }

    function run({ prompt, task = 'edit', agent = null, model = null, effort = null, advisor = null, cwd = process.cwd(), permission = 'edit', resume = null, handoff = true, maxAttempts = 3, stallMs = 10 * 60_000, timeoutMs, maxTurns, requirements = {}, signal, adapterOptions = null, sandboxed = false, skills = null, briefApplied = false, briefText = null } = {}) {
        if (!prompt || !String(prompt).trim()) throw new Error('a run needs a prompt');
        if (!['read', 'edit', 'full'].includes(permission)) throw new Error('permission is read, edit or full');
        const resuming = resumePlan({ resume, agent, permission, sandboxed, task, requirements });
        const runId = store.newRunId();
        const attempts = [];
        const controller = new AbortController();
        const cancel = () => controller.abort();
        if (signal?.aborted) cancel();
        else signal?.addEventListener('abort', cancel, { once: true });
        const stopResult = () => ev.result({ ok: false, text: 'The run was stopped' });
        const failedCleanup = () => ev.result({ ok: false, text: cleanupError().message, tree_stopped: false });
        let final = null;
        const summary = () => ({ run_id: runId, prompt: ev.clip(prompt, 500), cwd, task, permission, attempts, result: final, started_at: attempts[0] ? attempts[0].started_at : null });

        // The repository's own skills (the server job path's agentPrompt, harness/job.js): metadata always in
        // the prompt, a triggered body in full — for local runs too, so a harness gets the same brief either way.
        // Off unless the run asks (skills: true) or CODES_SKILLS_LOADER is on; an unreadable folder never fails the run.
        // Structured skills state, never inferred from prompt text: explicit skills:false always wins over the
        // environment; briefApplied marks a prompt a caller already briefed (the server job path); briefText is
        // the person's original words to match against when the prompt also carries generated text (transcripts,
        // handoffs). Applied once here, then carried in firstPrompt across attempts and fallbacks.
        const skillsOn = !briefApplied && (skills === true || (skills == null && /^(1|true|on|yes)$/i.test(String(env.CODES_SKILLS_LOADER || ''))));
        let firstPrompt = String(prompt);
        if (skillsOn) {
            try {
                const loaded = skillsLib.brief(skillsLib.index(cwd).skills, { prompt: briefText != null ? String(briefText) : firstPrompt, root: cwd });
                if (loaded.block) firstPrompt = `${firstPrompt}\n\n${loaded.block}`;
            } catch { /* an unreadable skills folder never fails the task */ }
        }
        const iterator = (async function* events() {
            try {
                if (resuming.refused) {
                    final = ev.result({ ok: false, text: resuming.refused });
                    store.appendEvent(runId, final);
                    yield final;
                    return;
                }
                if (resuming.note) {
                    const note = ev.warning(resuming.note);
                    store.appendEvent(runId, note);
                    yield note;
                }
                const tried = [];
                let nextPrompt = firstPrompt;
                for (let attempt = 1; attempt <= Math.max(1, maxAttempts); attempt++) {
                    if (controller.signal.aborted) { final = stopResult(); yield final; break; }
                    let harnessId;
                    let modelFor = model;
                    if (attempt === 1 && resuming.agent) {
                        const agent = resuming.agent;
                        harnessId = agent;
                        const a = availability(adapters[agent], env);
                        if (!adapters[agent] || !a.available) {
                            final = ev.result({ ok: false, text: `${agent} is not available here: ${a.reason || 'unknown agent'}` });
                            yield final; break;
                        }
                        const unfit = unfitFor(adapters[agent], { permission, sandboxed });
                        if (unfit) { final = ev.result({ ok: false, text: unfit }); yield final; break; }
                    } else {
                        const decision = route({ task, requirements, exclude: tried, permission, sandboxed });
                        if (!decision.selected) {
                            const reason = attempt === 1 ? 'no available agent can take this task' : 'no other agent is available to take over';
                            const text = `${reason}: ${(decision.candidates || []).map((c) => `${c.id} (${c.reason || 'excluded'})`).join('; ')}`;
                            yield ev.error(text);
                            if (attempt === 1) final = ev.result({ ok: false, text });
                            yield final;
                            break;
                        }
                        harnessId = decision.selected.split(':')[0];
                        if (attempt > 1) modelFor = null;
                    }
                    if (controller.signal.aborted) { final = stopResult(); yield final; break; }
                    tried.push(harnessId);
                    const adapter = adapters[harnessId];
                    const started = Date.now();
                    const rec = { attempt, agent: harnessId, started_at: new Date(started).toISOString(), ok: false, session_id: null };
                    attempts.push(rec);
                    const tally = ev.createTally();
                    const attemptController = new AbortController();
                    let current, settled = false, stopAt, stalled = false, res = null;
                    let wakeStop;
                    const stopped = new Promise((resolve) => { wakeStop = resolve; });
                    const stop = () => {
                        if (stopAt != null) return;
                        stopAt = performance.now() + CLEANUP_TIMEOUT_MS;
                        attemptController.abort();
                        current?.cancel?.();
                        wakeStop(null);
                    };
                    controller.signal.addEventListener('abort', stop, { once: true });
                    try {
                        if (controller.signal.aborted) { final = stopResult(); yield final; break; }
                        current = adapter.start({
                            prompt: nextPrompt, cwd, model: modelFor, effort, advisor, resume: attempt === 1 ? resuming.resume : null, permission,
                            sandboxed: sandboxed === true, maxTurns, timeoutMs, signal: attemptController.signal,
                            ...(adapterOptions && typeof adapterOptions === 'object' ? { options: adapterOptions } : {}),
                        }, { env, fetch: fetchImpl, sessions: store });
                        while (true) {
                            const pending = current.next();
                            let next;
                            if (stopAt == null) {
                                let timer;
                                try {
                                    const quiet = new Promise((resolve) => { timer = stallTimers.setTimeout(() => resolve(null), stallMs); });
                                    next = await Promise.race([pending, quiet, stopped]);
                                } finally { stallTimers.clearTimeout(timer); }
                                if (next == null) { stalled = !controller.signal.aborted; stop(); }
                            }
                            if (next == null) next = await within(pending, Math.max(1, stopAt - performance.now()));
                            if (next.done) { settled = true; break; }
                            const e = { ...next.value, _attempt: attempt, _agent: harnessId };
                            tally.add(next.value);
                            if (next.value.type === 'result') { res = next.value; continue; }
                            store.appendEvent(runId, e);
                            yield e;
                        }
                    } catch (err) {
                        if (err.code !== 'harness.cleanup_unconfirmed') throw err;
                        res = failedCleanup();
                    } finally {
                        controller.signal.removeEventListener('abort', stop);
                        if (current && !settled) {
                            stop();
                            try {
                                await within(current.return?.(), Math.max(1, stopAt - performance.now()));
                            } catch (err) {
                                // Preserve an explicit indeterminate state even when a disconnected reader cannot
                                // receive another event. A hand-off must not start beside this attempt.
                                rec.error = cleanupError().message;
                                final = failedCleanup();
                                if (!res) throw err;
                            }
                            if (!res && final?.tree_stopped !== false) final = stopResult();
                        }
                    }
                    const t = tally.get();
                    rec.session_id = t.sessionId;
                    rec.duration_ms = Date.now() - started;
                    rec.cost_usd = res ? res.total_cost_usd : 0;
                    if (res?.tree_stopped !== false && controller.signal.aborted && (!res || !res.is_error)) {
                        res = { ...res, ...stopResult(), session_id: res?.session_id ?? t.sessionId, total_cost_usd: rec.cost_usd };
                    } else if (res?.tree_stopped !== false && stalled) {
                        const quietFor = stallMs >= 60_000 ? `${Math.round(stallMs / 60_000)} min` : `${Math.round(stallMs / 1000)} s`;
                        res = { ...(res || ev.result({ ok: false })), subtype: 'error', is_error: true, result: `went quiet for ${quietFor} and was stopped` };
                    }
                    rec.ok = !!(res && !res.is_error);
                    rec.error = rec.ok ? null : (res ? ev.clip(res.result, 300) : 'no result');
                    final = { ...(res || ev.result({ ok: false, text: 'the agent ended without a result' })), _attempt: attempt, _agent: harnessId };
                    store.appendEvent(runId, final);
                    if (rec.ok || !handoff || controller.signal.aborted || final.tree_stopped === false || attempt >= maxAttempts) { yield final; break; }
                    const why = rec.error || 'it failed';
                    // The handoff carries the briefed first prompt, so a fallback keeps the skills block (once).
                    nextPrompt = handoffNote({ prompt: firstPrompt, from: adapter.name, why, tally: t, cwd });
                    const note = { type: 'system', subtype: 'handoff', from: harnessId, reason: why, attempt: attempt + 1 };
                    store.appendEvent(runId, note);
                    yield note;
                }
            } finally {
                signal?.removeEventListener('abort', cancel);
                store.saveRun(runId, summary());
            }
        }());
        iterator.runId = runId;
        iterator.summary = summary;
        iterator.cancel = cancel;
        return onIteratorClose(iterator, () => {
            cancel();
            signal?.removeEventListener('abort', cancel);
        }, () => { if (final?.tree_stopped === false) throw cleanupError(); });
    }

    return { agents, route, run, store, adapters };
}

module.exports = { createHarness, adaptersFor, availability, handoffNote, onPath, exchangeKeyOf, deepseekAdapter, exchangeModelOf, platformHost, networkToken };
