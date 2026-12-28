'use strict';

/**
 * `openvibe-codes job`: one coding task as an OpenVibe Run job on the person's own machine (plan T16; the Link's job
 * worker runs it in its sandbox as artifact `openvibe-codes@1.0.0`, JOB_PROTOCOL below). The job's input is one JSON
 * line on stdin:
 *
 *   { repo, ref?, prompt, agent?, model?, permission?: 'edit'|'full', push?: { branch?, pull_request?, update? } }
 *
 * It clones `repo` (https only) into a scratch directory, runs the harness there with hand-offs, and prints one compact
 * JSON line per event on stdout (what the page shows live). The result goes to fd 3 (the Link's result channel), or as
 * a last `{ t: 'result_doc' }` line when fd 3 is not open: what the agents said, the changed files and the patch, the
 * per-turn checkpoints (refs and the authored/imported turn diff, `checkpoints` in the document), and, when `push` is
 * asked and the machine holds GITHUB_TOKEN, the new branch it pushed (never the base branch) and its pull request.
 * A follow-up (AL5) sets push.update with branch === ref: the checked-out PR branch is committed and pushed again
 * (never forced, no new PR) so the same pull request turns green. Nothing here ever prints a token.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { collectProof } = require('../engine/proof');
const { createCheckpoints, toolPaths, restoreReceipt, privateStore, safeName } = require('./checkpoints');
const { runCheck, ending } = require('./goal-check');
const { boundedEvidence } = require('../engine/goal');
const { validatePlan } = require('../engine/model-plan');
const { repositoryPlan, selectPlan, resolveRepositoryPlan, runModelPlan } = require('./model-plan');
const skills = require('../engine/skills');
const codeMode = require('./code-mode');
/** A job's code mode: true (strict where the harness can), 'strict', 'beside' (its own tools stay), or none. */
function codeModeArg(a) {
    const v = a.code_mode !== undefined ? a.code_mode : a.codeMode;
    return v === true ? true : v === 'strict' || v === 'beside' ? v : null;
}
/** A harness's kind for code mode's plan: one of the CLIs, an ACP agent, or an API harness (Codes' own loop). */
function harnessKind(agent) {
    if (!agent) return null;
    const cli = require('./adapters/cli');
    if (Object.values(cli).some((x) => x && typeof x === 'object' && x.id === agent)) return 'cli';
    try { if (require('./acp-agents.json').agents.some((a) => a.id === agent)) return 'acp'; } catch { /* no registry */ }
    return 'api';
}

const JOB_PROTOCOL = '1.0.0';
/** The agents a conductor's turn may run on: every harness Codes offers. */
// Every harness can lead a conductor; the three that resume a session and take the Codes MCP tools are
// the failover chain's own (server/domain/conductor-failover.js). The job's contract with the Link (stdin, stdout
// lines, fd 3) is unchanged by 1.1's lines.
const CONDUCTOR_AGENTS = ['claude-code', 'claude-other', 'codex', 'opencode', 'command-code', 'minimax-code', 'aider', 'deepseek', 'openvibe-ai', 'openai-compatible'];
const LINES = '1.1';            // 1.1: lines carry step ids, inputs, results, progress, helpers; the result keeps `log`
const MAX_PROMPT = 16_000;
const MAX_PATCH = 180_000;
const MAX_TEXT = 2_000;
const MAX_OUTPUT = 4_000;    // a step's output on a line (live)
const MAX_LOG = 240_000;     // the session log kept in the result (its outputs cut shorter when it would not fit)
// The pictures a run carries back: Run's JSON body is 768 KB, so each image is capped and the run as a whole is too.
// What does not fit is left out — the picture stays on the person's machine and the session shows its name.
const MAX_IMAGE_BYTES = 160 * 1024;
const MAX_RESULT_BYTES = 320 * 1024;
const IMAGE_MIME = /^image\/(png|jpeg|gif|webp)$/i;
const BRANCH = /^[A-Za-z0-9._/-]{1,100}$/;

/**
 * git with no prompt and no credential helper; rejects with the command's stderr (tokens scrubbed). Its output is text
 * (UTF-8), or with `raw` the bytes git wrote, for output that may hold bytes UTF-8 cannot carry.
 */
function git(args, { cwd, env = {}, timeout = 120_000, raw = false } = {}) {
    return new Promise((resolve, reject) => {
        execFile('git', args, {
            cwd, timeout, maxBuffer: 32 * 1024 * 1024, encoding: raw ? 'buffer' : 'utf8',
            env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo', ...env },
        }, (err, stdout, stderr) => {
            if (err) reject(new Error(scrub(String(stderr || err.message)).trim().split('\n').slice(-3).join(' ')));
            else resolve(raw ? stdout : String(stdout));
        });
    });
}

// Branches a task never pushes to, whatever it names (plan §9 gate: Codes never writes a protected branch directly). The
// check that matters is that the branch does not exist yet (pushBranch asks GitHub); these names are refused before
// anything is asked.
const PROTECTED = /^(main|master|trunk|dev|develop|development|staging|stage|production|prod|stable|live|gh-pages|release|releases|hotfix)([/-].*)?$/i;

/**
 * The branch a task may push: a new one. → { branch } or { refused }. `exists` is GitHub's answer for that name (true
 * when it already exists, null when GitHub could not be asked: refused too, never assumed new). A follow-up (AL5)
 * passes update with branch === ref: the PR branch already exists and is pushed again, never forced.
 */
function pushTarget(requested, base, { exists = false, now = Date.now(), update = false } = {}) {
    const branch = requested || `openvibe-codes/${now.toString(36)}`;
    if (branch === base && !update) return { refused: 'a task never pushes to the branch it started from' };
    if (PROTECTED.test(branch)) return { refused: `a task pushes only a new branch of its own, never ${branch}` };
    if (exists === null) return { refused: 'GitHub could not say whether the branch exists, so nothing was pushed' };
    if (exists && !update) return { refused: `${branch} already exists: a task pushes only a new branch` };
    if (update && !exists) return { refused: `${branch} is gone: nothing to update` };
    return { branch };
}

/** Any credential an URL or a message might carry, replaced. */
/**
 * A private repository clones with a token the machine holds (the owner, 2026-11-01: "some people might have private
 * Gits"). The tokens are the person's, in their Node's config for this runner (docs/worker.md): they never pass through
 * OpenVibe. Inside the job's sandbox nothing else of theirs is reachable, so these are the only way in:
 *
 *   GITHUB_TOKEN                  github.com (the same token that pushes the branch)
 *   GITLAB_TOKEN                  gitlab.com
 *   OPENVIBE_GIT_CREDENTIALS      any host, one per line in git's credential-store form: https://user:token@host
 *
 * The token goes to git as an Authorization header for that origin only, through GIT_CONFIG_* variables: never in the
 * command line, never in the clone's remote URL, never in .git/config the agent can read.
 * → { env } to add to git's environment, or {} when no token is for this host.
 */
function credentialFor(repo, env = process.env) {
    let u;
    try { u = new URL(String(repo || '')); } catch { return null; }
    if (u.protocol !== 'https:') return null;
    const host = u.host.toLowerCase();
    const creds = new Map();
    if (env.GITHUB_TOKEN) creds.set('github.com', { user: 'x-access-token', token: String(env.GITHUB_TOKEN) });
    if (env.GITLAB_TOKEN) creds.set('gitlab.com', { user: 'oauth2', token: String(env.GITLAB_TOKEN) });
    String(env.OPENVIBE_GIT_CREDENTIALS || '').split(/[\n,]+/).map((l) => l.trim()).filter(Boolean).forEach((line) => {
        try {
            const c = new URL(line);
            if (c.protocol === 'https:' && c.password) creds.set(c.host.toLowerCase(), { user: decodeURIComponent(c.username || 'git'), token: decodeURIComponent(c.password) });
        } catch { /* a line that is not https://user:token@host is skipped */ }
    });
    const c = creds.get(host);
    if (!c || !c.token || /[\r\n]/.test(c.token + c.user)) return null;
    return { ...c, host };
}
function gitAuthFor(repo, env = process.env) {
    const c = credentialFor(repo, env);
    if (!c) return {};
    const host = c.host;
    const basic = Buffer.from(`${c.user}:${c.token}`).toString('base64');
    return { env: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `http.https://${host}/.extraheader`, GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}` } };
}

/** Why a clone failed, in words a person can act on (a private repository with no token for its host). */
function cloneProblem(message, repo) {
    const m = String(message || '');
    if (!/could not read Username|Authentication failed|terminal prompts disabled|403|401|not found/i.test(m)) return m;
    let host = 'its host';
    try { host = new URL(String(repo)).host; } catch { /* keep the words */ }
    return `${m} — if the repository is private, give this machine's Codes runner a token for ${host} (GITHUB_TOKEN, GITLAB_TOKEN, or an OPENVIBE_GIT_CREDENTIALS line https://you:token@${host}) in the Link's config.json env, then restart the Node`;
}

function scrub(s) {
    return String(s).replace(/(https?:\/\/)[^@/\s]+@/g, '$1***@').replace(/gh[pousr]_[A-Za-z0-9]{20,}/g, '***');
}

/**
 * The environment a job may set for the harness (Codes C3): the model APIs' own names, nothing else. A run token
 * travels this way (the job's input carries it, the harness's process gets it), so only these names are read from
 * the job's input: everything else in it is ignored.
 */
const ENV_NAMES = new Set([
    'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_CUSTOM_HEADERS', 'ANTHROPIC_MODEL',
    'OPENAI_BASE_URL', 'OPENAI_API_KEY', 'OPENAI_CUSTOM_HEADERS',
    'DEEPSEEK_BASE_URL', 'DEEPSEEK_API_KEY',
    'OPENVIBE_AI_URL', 'OPENVIBE_AI_TOKEN',
    // The Exchange's compatible API (Codes C3's run token, or a person's Exchange key): the deepseek harness's default.
    'OPENVIBE_EXCHANGE_URL', 'OPENVIBE_EXCHANGE_KEY', 'OPENVIBE_EXCHANGE_SERVICE_KEY', 'OPENVIBE_EXCHANGE_MODEL',
    'OPENVIBE_CODES_BASE_URL', 'OPENVIBE_CODES_API_KEY',
    'OPENVIBE_CODES_MODEL', 'OPENVIBE_CODES_HEADERS',
    // A repository on OpenVibe Git: the person's credential line for its host. The local root lets a session on the
    // same host clone from the disk (G3) instead of the network. For git only: bin/openvibe-codes.js keeps them out
    // of the agent's environment.
    'OPENVIBE_GIT_CREDENTIALS', 'OPENVIBE_GIT_LOCAL_ROOT',
]);

/** The environment a job's input asks for: the allowlisted names only, each a short string. */
function jobEnv(input) {
    const out = {};
    const a = input && typeof input === 'object' && !Array.isArray(input) ? input.env : null;
    if (!a || typeof a !== 'object' || Array.isArray(a)) return out;
    for (const [k, v] of Object.entries(a)) {
        if (!ENV_NAMES.has(k)) continue;
        if (typeof v !== 'string' || !v || v.length > 4000) continue;
        out[k] = v;
    }
    return out;
}

/**
 * The owner's files, as the job may fetch them: a name that is one file, an https URL on Codes, a MIME hint, and the
 * message folder they belong under. Ten at most, as a message is; the bytes themselves stay in the server's database.
 */
function jobAttachments(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const f of list.slice(0, 10)) {
        if (!f || typeof f !== 'object') continue;
        if (typeof f.url !== 'string' || !/^https?:\/\//.test(f.url) || f.url.length > 2000) continue;
        const dir = String(f.dir || 'message');
        out.push({
            // The server already made the name one safe file; a space is part of a name, not a path separator.
            name: String(f.name || 'file').replace(/[^A-Za-z0-9._ -]/g, '_').replace(/\s+/g, ' ').trim().replace(/^\.+/, '').slice(0, 120) || 'file',
            mime: typeof f.mime === 'string' ? f.mime.slice(0, 100) : 'application/octet-stream',
            ...(Number.isFinite(Number(f.size)) && Number(f.size) > 0 ? { size: Number(f.size) } : {}),
            url: f.url,
            dir: /^[A-Za-z0-9._-]{1,80}$/.test(dir) ? dir : 'message',
        });
    }
    return out;
}

/** The job's input checked: a public https repository (file:// only when OPENVIBE_CODES_ALLOW_FILE_REPO=1, for tests). */
function parseArgs(raw, env = process.env) {
    let a;
    try { a = JSON.parse(String(raw || '').trim() || '{}'); } catch { throw new Error('the job input is not JSON'); }
    if (!a || typeof a !== 'object' || Array.isArray(a)) throw new Error('the job input must be an object');
    const EFFORTS = ['auto', 'low', 'medium', 'high', 'xhigh', 'max'];
    const effort = EFFORTS.includes(a.effort) ? a.effort : null;
    // AL3: a job may ask the OpenVibe.AI agent for an advisor; the caps and the model choice belong to AI.
    const advisor = a.advisor === true ? true
        : a.advisor && typeof a.advisor === 'object' && !Array.isArray(a.advisor) && (a.advisor.model == null || /^[A-Za-z0-9][A-Za-z0-9._:-]*\/[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/.test(String(a.advisor.model)))
            ? (a.advisor.model ? { model: String(a.advisor.model) } : {}) : null;
    const kind = a.kind === 'bench' ? 'bench' : a.kind === 'conductor' ? 'conductor' : 'code';
    const prompt = typeof a.prompt === 'string' ? a.prompt.trim() : '';
    if (!prompt || prompt.length > MAX_PROMPT) throw new Error(`prompt must be 1-${MAX_PROMPT} characters`);
    // A conductor's turn (Codes C9b): one agent session in the owner's own folder, with the Codes MCP tools. No
    // repository is cloned and nothing is pushed; the folder is the one the person chose, and it must exist. The agent
    // is Claude Code, or the fallback the server chose when Claude Code is near its usage limit (Codex or OpenCode).
    if (kind === 'conductor') {
        const folder = String(a.folder || '').trim();
        if (!folder.startsWith('/') || folder.length > 4096 || /[\0-\x1f\x7f]/.test(folder)) throw new Error('folder must be an absolute path');
        const safety = ['ask', 'project', 'full'].includes(a.safety) ? a.safety : 'ask';
        const files = jobAttachments(a.attachments);
        const codesUrl = typeof a.codes_url === 'string' && /^https?:\/\//.test(a.codes_url) && a.codes_url.length <= 300 ? a.codes_url.replace(/\/+$/, '') : null;
        const resumeIn = a.resume == null || a.resume === '' ? env.RESUME : a.resume;
        const resume = typeof resumeIn === 'string' && /^[A-Za-z0-9._:-]{1,200}$/.test(resumeIn) ? resumeIn : null;
        const wanted = jobEnv(a);
        const agent = CONDUCTOR_AGENTS.includes(a.agent) ? a.agent : 'claude-code';
        // A session carried to openvibe.codes (plan §AD.22): where to read it (the person's server, https or this
        // machine's own) and the session it is, which this turn resumes.
        const imported = a.import && typeof a.import === 'object' && typeof a.import.url === 'string' && /^https?:\/\/[^\s]{1,500}$/.test(a.import.url)
            && typeof a.import.session === 'string' && /^[A-Za-z0-9-]{8,80}$/.test(a.import.session) ? { url: a.import.url, session: a.import.session } : null;
        // Claude Code asks the owner through its permission prompt tool; Codex and OpenCode have none, so "ask" and
        // "project" run them with edits only (their own sandbox), and "full" with the whole computer.
        const permission = agent !== 'claude-code' && safety === 'full' ? 'full' : 'edit';
        return {
            kind, repo: null, ref: null, prompt, permission, push: null,
            folder, safety, mcp: a.mcp === true, codesUrl,
            ...(codeModeArg(a) ? { codeMode: codeModeArg(a) } : {}),
            taskId: typeof a.task_id === 'string' && /^tsk_[0-9A-HJKMNP-TV-Z]{26}$/.test(a.task_id) ? a.task_id : null,
            model: typeof a.model === 'string' && a.model.length <= 100 ? a.model : null,
            ...(effort ? { effort } : {}),
            // The same skills tri-state as a code job (the server's applyPrefs puts the person's per-agent
            // preference here): explicit true/false stands; only unset inherits CODES_SKILLS_LOADER. Without
            // carrying it, a conductor turn dropped the preference the dispatch had applied.
            ...(a.skills === false ? { skills: false } : a.skills === true || /^(1|true|on|yes)$/i.test(String(env.CODES_SKILLS_LOADER || '')) ? { skills: true } : {}),
            ...(typeof a.message_prompt === 'string' && a.message_prompt.trim() ? { message_prompt: a.message_prompt.trim().slice(0, 16000) } : {}),
            agent,
            ...(files.length ? { attachments: files } : {}),
            ...(resume ? { resume } : {}),
            ...(imported ? { import: imported } : {}),
            ...(Object.keys(wanted).length ? { env: wanted } : {}),
        };
    }
    const attached = jobAttachments(a.attachments);
    let repo = null;
    if (kind === 'code') {
        try { repo = new URL(String(a.repo || '')); } catch { throw new Error('repo must be a repository URL'); }
        const fileOk = env.OPENVIBE_CODES_ALLOW_FILE_REPO === '1' && repo.protocol === 'file:';
        if (!fileOk && repo.protocol !== 'https:') throw new Error('repo must be an https URL');
        if (repo.username || repo.password) throw new Error('repo must not carry credentials');
    }
    const ref = a.ref == null || a.ref === '' ? null : String(a.ref);
    if (ref && !BRANCH.test(ref)) throw new Error('ref must be a branch or tag name');
    // review is a read-only task (research, an audit, a review): the harness's own `read` level.
    const asked = a.permission === 'review' || a.permission === 'read' ? 'read' : a.permission;
    const permission = asked === 'full' ? 'full' : asked === 'read' ? 'read' : 'edit';
    const push = a.push && typeof a.push === 'object' ? {
        branch: a.push.branch == null ? null : String(a.push.branch),
        pull_request: a.push.pull_request === true,
        // Only a follow-up (AL5) sets update; a normal task's args keep their old shape.
        ...(a.push.update === true ? { update: true } : {}),
    } : null;
    if (push && push.branch && (!BRANCH.test(push.branch) || push.branch.startsWith('-'))) throw new Error('push.branch must be a branch name');
    if (push && push.branch && PROTECTED.test(push.branch)) throw new Error(`push.branch must be a new branch of the task's own, never ${push.branch}`);
    // A follow-up (AL5) pushes the checked-out PR branch again: it names the branch it cloned (branch === ref),
    // never asks for a new pull request, and is never forced. Anything else with update is rejected.
    if (push && push.update && push.pull_request) throw new Error('push.update never opens a new pull request');
    if (push && push.update && (!push.branch || push.branch !== ref)) throw new Error('push.update needs branch === ref: a follow-up pushes the branch it cloned');
    // The session a resume continues: the job's own input, or RESUME in the environment (a task carried on in the
    // same conversation). It is a harness's session id, never a path and never a credential.
    const resumeIn = a.resume == null || a.resume === '' ? env.RESUME : a.resume;
    const resume = typeof resumeIn === 'string' && /^[A-Za-z0-9._:-]{1,200}$/.test(resumeIn) ? resumeIn : null;
    const wanted = jobEnv(a);
    // A task's own budget (benchmark cells and race sides carry one): the same clamps whatever the kind.
    const limits = a.limits && typeof a.limits === 'object' ? {
        ms: Number.isFinite(Number(a.limits.ms)) && Number(a.limits.ms) > 0 ? Math.min(300000, Number(a.limits.ms)) : null,
        tokens: Number.isFinite(Number(a.limits.tokens)) && Number(a.limits.tokens) > 0 ? Math.min(1000000, Number(a.limits.tokens)) : null,
        usd: Number.isFinite(Number(a.limits.usd)) && Number(a.limits.usd) > 0 ? Math.min(100, Number(a.limits.usd)) : null,
    } : null;
    // AL1: a task's goal and its typed check. The harness runs the check itself, in the clone, after the worker's
    // turn; the model never supplies the exit code. Unknown or malformed goals are dropped, never guessed at.
    const rawGoal = a.goal && typeof a.goal === 'object' && !Array.isArray(a.goal) ? a.goal : null;
    const goalCheck = rawGoal && rawGoal.check && typeof rawGoal.check === 'object' ? rawGoal.check : null;
    const goal = rawGoal && typeof rawGoal.goal === 'string' && rawGoal.goal.trim()
        && goalCheck && ['command', 'url', 'rubric'].includes(goalCheck.kind) && typeof goalCheck.value === 'string' && goalCheck.value.trim()
        ? {
            goal: rawGoal.goal.trim().slice(0, 4000),
            check: { kind: goalCheck.kind, value: goalCheck.value.trim().slice(0, 4000) },
            budget: rawGoal.budget && typeof rawGoal.budget === 'object' && !Array.isArray(rawGoal.budget) ? rawGoal.budget : {},
            no_progress_limit: Number.isInteger(rawGoal.no_progress_limit) ? rawGoal.no_progress_limit : 3,
        } : null;
    const plan = a.plan == null ? null : validatePlan(a.plan);
    // The person's own words, when the server's prompt also carries text it wrote (a hand-over, the conversation so
    // far, a goal line, the attached files' paths): the skills brief is matched against these alone.
    const briefText = typeof a.brief_text === 'string' && a.brief_text.trim() ? a.brief_text.trim().slice(0, MAX_PROMPT) : null;
    const planSource = ['task', 'project', 'account'].includes(a.plan_source) ? a.plan_source : 'task';
    return {
        kind, repo: repo ? repo.toString() : null, ref, prompt, permission, push,
        ...(briefText ? { brief_text: briefText } : {}),
        // Code mode (2026-11-18, harness/code-mode.js): the agent may run one script for many steps.
        ...(codeModeArg(a) ? { codeMode: codeModeArg(a) } : {}),
        // The task this job is an attempt of, when the server names it: the checkpoint refs carry it.
        ...(typeof a.task_id === 'string' && /^tsk_[0-9A-HJKMNP-TV-Z]{26}$/.test(a.task_id) ? { taskId: a.task_id } : {}),
        ...(attached.length ? { attachments: attached } : {}),
        ...(limits ? { limits } : {}),
        ...(resume ? { resume } : {}),
        ...(Object.keys(wanted).length ? { env: wanted } : {}),
        agent: typeof a.agent === 'string' && /^[a-z0-9-]{1,40}$/.test(a.agent) ? a.agent : null,
        model: typeof a.model === 'string' && a.model.length <= 100 ? a.model : null,
        ...(effort ? { effort } : {}),
        ...(advisor ? { advisor } : {}),
        // Know K5: the lessons and facts earlier runs learned, from the server's own store and already a short block.
        // It is prepended to the prompt in runJob, so every harness (CLI or API) gets it the same way.
        ...(typeof a.knowledge === 'string' && a.knowledge.trim() ? { knowledge: a.knowledge.trim().slice(0, 4000) } : {}),
        // The repository's own skills (Release 2, feat 9): metadata in the prompt, a body only when the task matches.
        // Tri-state: an explicit true/false (the job's own ask, or the person's saved switch carried by
        // applyPrefs) stands over the runner default; only unset inherits CODES_SKILLS_LOADER=1.
        ...(a.skills === false ? { skills: false } : a.skills === true || /^(1|true|on|yes)$/i.test(String(env.CODES_SKILLS_LOADER || '')) ? { skills: true } : {}),
        // The conversation's work so far (Codes L31 CH4): applied to the clone before the agent starts.
        ...(typeof a.base_patch === 'string' && a.base_patch.trim() && a.base_patch.length <= MAX_PATCH ? { base_patch: a.base_patch } : {}),
        // W1-R01: the receipt an earlier, unfinished attempt of the same task left (restored only if it verifies).
        ...(a.recovery && typeof a.recovery === 'object' && !Array.isArray(a.recovery) ? { recovery: a.recovery } : {}),
        ...(goal ? { goal } : {}),
        ...(plan ? { plan, planSource, preset: typeof a.preset === 'string' ? a.preset : null,
            modelFallbacks: Array.isArray(a.model_fallbacks) ? a.model_fallbacks.slice(0, 8).filter((item) => item && typeof item.role === 'string' && typeof item.requested === 'string' && typeof item.model === 'string') : [] } : {}),
    };
}

/** A step's input as a reader needs it: what it ran or touched, an edit's change, the plan; every string cut and
 *  scrubbed of credentials, everything else left out. */
function stepInput(input) {
    const i = input && typeof input === 'object' ? input : {};
    const str = (v, n) => (typeof v === 'string' ? clean(cutTo(v, n)) : undefined);
    const out = {};
    const put = (k, v) => { if (v !== undefined && v !== '') out[k] = v; };
    put('command', str(i.command || i.cmd, 2000));
    put('description', str(i.description, 300));
    put('file_path', str(i.file_path || i.path || i.notebook_path, 300));
    put('pattern', str(i.pattern, 300));
    put('glob', str(i.glob, 200));
    put('query', str(i.query, 300));
    put('url', str(i.url, 500));
    put('old_string', str(i.old_string, MAX_OUTPUT));
    put('new_string', str(i.new_string, MAX_OUTPUT));
    put('content', str(i.content, MAX_OUTPUT));
    put('prompt', str(i.prompt, 1600));
    put('subagent_type', str(i.subagent_type, 60));
    if (Array.isArray(i.edits)) out.edits = i.edits.slice(0, 20).map((e) => ({ old_string: str(e && e.old_string, 2000) || '', new_string: str(e && e.new_string, 2000) || '' }));
    if (Array.isArray(i.todos)) out.todos = i.todos.slice(0, 30).map((t) => ({ content: str(t && t.content, 200) || '', status: str(t && t.status, 20) || 'pending', activeForm: str(t && t.activeForm, 200) }));
    return out;
}
// Every string a line carries goes through both scrubbers: the events one (provider keys, tokens, JWTs, private keys,
// key=… pairs) and this file's (credentials in URLs, GitHub tokens): CLI agents' output reaches here unscrubbed.
const clean = (s) => scrub(require('./events').scrub(s));
const cutTo = (s, n) => { const t = String(s == null ? '' : s); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const resultText = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => (x && typeof x.text === 'string' ? x.text : '')).join('\n') : c == null ? '' : String(c));

/**
 * One harness event as the lines a reader shows (job protocol 1.1, openvibe-shared/agent-session.js reads them):
 * agent, text, tool (with its id and input), tool_progress, tool_result (with its output), handoff, note, usage, done.
 * A line from a helper agent carries `parent`, the id of the Task step that started it. 1.0 readers keep working: the
 * fields they read are where they were.
 */
/**
 * The pictures a tool answered with: a Read of an image comes back as an image block, and the session shows it as a
 * rich embed. The bytes travel as a data URL, so the page needs no other request to draw them.
 */
function imageAttachments(content, budget) {
    const out = [];
    for (const c of Array.isArray(content) ? content : []) {
        if (!c || c.type !== 'image') continue;
        const src = c.source && typeof c.source === 'object' ? c.source : {};
        const mime = String(src.media_type || c.media_type || 'image/png');
        const data = String(src.data || '');
        if (!data || !IMAGE_MIME.test(mime)) continue;
        const bytes = Math.ceil(data.length * 3 / 4);
        if (bytes > MAX_IMAGE_BYTES) continue;
        if (!budget || budget.left < bytes) continue;
        if (budget) budget.left -= bytes;
        out.push({ url: `data:${mime};base64,${data}`, name: String(c.name || c.file_name || ''), mime, kind: 'image', role: 'read' });
    }
    return out;
}

/**
 * A proof screenshot with its bytes, when they fit: the page shows the picture, not a name for it. The picture itself
 * stays in the clone; only these bytes travel.
 */
function shotWithBytes(shot, budget) {
    if (!shot || typeof shot !== 'object') return shot;
    const file = String(shot.path || '');
    if (!file) return shot;
    try {
        const bytes = fs.readFileSync(file);
        if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) return shot;
        if (budget && budget.left < bytes.length) return shot;
        if (budget) budget.left -= bytes.length;
        return { ...shot, name: shot.name || path.basename(file), mime: shot.mime || 'image/jpeg', data: bytes.toString('base64') };
    } catch {
        return shot;   // the picture stays on the machine; the session shows its name
    }
}

function compact(e, ctx) {
    const cut = (s) => cutTo(s, MAX_TEXT);
    const parent = e.parent_tool_use_id ? { parent: String(e.parent_tool_use_id) } : {};
    if (e.type === 'system' && e.subtype === 'init') return { t: 'agent', agent: e.agent, model: e.model || null, session: e.session_id || null, ...(e.resolved_model ? { resolved_model: String(e.resolved_model).slice(0, 300) } : {}) };
    if (e.type === 'system' && e.subtype === 'handoff') return { t: 'handoff', from: e.from, ...(e.to ? { to: e.to } : {}), reason: cut(e.reason) };
    if (e.type === 'system' && (e.subtype === 'error' || e.subtype === 'warning')) return { t: 'note', level: e.subtype, text: cut(e.text) };
    if (e.type === 'system' && e.subtype === 'tool_progress') return { t: 'tool_progress', id: String(e.tool_use_id || ''), chunk: clean(cutTo(e.text, MAX_OUTPUT)) };
    if (e.type === 'system' && e.subtype === 'usage' && e.usage) return { t: 'usage', input_tokens: e.usage.input_tokens || 0, output_tokens: e.usage.output_tokens || 0 };
    if (e.type === 'assistant') {
        const out = [];
        for (const c of (e.message && e.message.content) || []) {
            if ((c.type === 'thinking' || c.type === 'reasoning') && (c.thinking || c.text)) out.push({ t: 'think', text: clean(c.thinking || c.text), ...parent });
            if (c.type === 'text' && c.text) out.push({ t: 'text', text: clean(cut(c.text)), ...parent });
            if (c.type === 'tool_use') {
                const i = c.input || {};
                const what = i.command || i.file_path || i.path || i.pattern || i.query || i.description || '';
                out.push({ t: 'tool', id: String(c.id || ''), name: String(c.name || ''), what: clean(cut(String(what).split('\n')[0]).slice(0, 200)), input: stepInput(i), ...parent });
            }
        }
        return out;
    }
    if (e.type === 'user' && e.message && Array.isArray(e.message.content)) {
        return e.message.content.filter((c) => c && c.type === 'tool_result')
            .map((c) => {
                const line = { t: 'tool_result', id: String(c.tool_use_id || ''), ok: !c.is_error, output: clean(cutTo(resultText(c.content), MAX_OUTPUT)), ...(resultText(c.full_output == null ? c.content : c.full_output).length > MAX_OUTPUT ? { full_output: clean(resultText(c.full_output == null ? c.content : c.full_output)) } : {}), ...parent };
                const pictures = imageAttachments(c.content, ctx && ctx.pictures);
                if (pictures.length) line.attachments = pictures;
                return line;
            });
    }
    if (e.type === 'result') {
        return {
            t: 'done', ok: !e.is_error, text: cut(e.result), duration_ms: e.duration_ms || 0, cost_usd: e.total_cost_usd || 0, turns: e.num_turns || 0,
            ...(e.model ? { model: String(e.model).slice(0, 300) } : {}),
            ...(e.resolved_model ? { resolved_model: String(e.resolved_model).slice(0, 300) } : {}),
            ...(e.reported_model ? { reported_model: String(e.reported_model).slice(0, 300) } : {}),
            ...(e.session_id ? { session: String(e.session_id).slice(0, 200) } : {}),
            ...(e.receipt_id ? { receipt_id: String(e.receipt_id).slice(0, 200) } : {}),
            ...(e.disclosure && typeof e.disclosure === 'object' ? { disclosure: e.disclosure } : {}),
        };
    }
    return null;
}

/**
 * The session log a result keeps: every line, in order, up to MAX_LOG bytes. When it would not fit, outputs and
 * progress are cut shorter first (progress is dropped where its step's result has the output), so the steps and what
 * the agents said survive whole.
 */
function sessionLog(lines) {
    const size = (l) => JSON.stringify(l).length + 1;
    let list = lines.map(({ full_output, ...line }) => line);
    let total = list.reduce((n, l) => n + size(l), 0);
    if (total <= MAX_LOG) return list;
    // The pictures go before the words: a session keeps what was said before it keeps what was shown.
    list = list.map((l) => (l.attachments && l.attachments.length)
        ? { ...l, attachments: l.attachments.map((x) => (x && typeof x.url === 'string' && x.url.startsWith('data:')) ? { ...x, url: undefined } : x) }
        : l);
    total = list.reduce((n, l) => n + size(l), 0);
    if (total <= MAX_LOG) return list;
    const ended = new Set(list.filter((l) => l.t === 'tool_result').map((l) => l.id));
    list = list.filter((l) => !(l.t === 'tool_progress' && ended.has(l.id)));
    for (const n of [1500, 600, 200]) {
        total = list.reduce((m, l) => m + size(l), 0);
        if (total <= MAX_LOG) return list;
        list = list.map((l) => (l.t === 'tool_result' || l.t === 'tool_progress') ? { ...l, [l.t === 'tool_result' ? 'output' : 'chunk']: cutTo(l.output || l.chunk, n) } : l.t === 'tool' && l.input && (l.input.content || l.input.old_string) ? { ...l, input: { ...l.input, content: l.input.content && cutTo(l.input.content, n), old_string: l.input.old_string && cutTo(l.input.old_string, n), new_string: l.input.new_string && cutTo(l.input.new_string, n) } } : l);
    }
    const kept = [];
    total = 0;
    for (const l of list) { total += size(l); if (total > MAX_LOG) break; kept.push(l); }
    kept.push({ t: 'note', level: 'warning', text: 'The rest of this session was too long to keep.' });
    return kept;
}

/**
 * What changed: per-file counts and the patch (new files included), cut to fit the result channel. Measured against
 * since, the commit the agent started from, when there is one (12-13, ov-node-01: the agent committed its own work, the
 * index then matched HEAD, and the task said "No files changed", so nothing was reviewed or pushed).
 */
async function changes(dir, since = null) {
    await git(['add', '-A'], { cwd: dir });
    const from = since ? [since] : [];
    const numstat = await git(['diff', '--cached', '--numstat', ...from], { cwd: dir });
    const files = numstat.split('\n').filter(Boolean).slice(0, 500).map((line) => {
        const [added, removed, ...p] = line.split('\t');
        return { path: p.join('\t'), added: added === '-' ? null : Number(added), removed: removed === '-' ? null : Number(removed) };
    });
    const bytes = files.length ? await git(['diff', '--cached', '--no-color', ...from], { cwd: dir, raw: true }) : Buffer.alloc(0);
    const patch = bytes.toString('utf8');
    // W1-R01: git diffs a file as text when it holds no NUL, whatever its encoding, but the result is JSON text: a byte
    // UTF-8 cannot carry (Latin-1 `café`) comes back as U+FFFD. Such a patch is said to be lossy, and it never stands
    // in for those bytes (reconstructible), nor is it applied for a later turn (server/domain/run-tasks.js).
    const lossy = !Buffer.from(patch, 'utf8').equals(bytes);
    return { files, patch: patch.length > MAX_PATCH ? patch.slice(0, MAX_PATCH) : patch, patch_truncated: patch.length > MAX_PATCH, ...(lossy ? { patch_lossy: true } : {}) };
}

/**
 * W1-R01: the name an unfinished attempt's clone is held under when no receipt could be saved for it, in the recovery
 * store's `held/` folder: `codes-held-<task>-<run>`. The name says which task it belongs to; it is never a path.
 */
const heldPrefix = (taskId) => `codes-held-${safeName(taskId)}-`;
const heldNameOf = (taskId, value) => (taskId && typeof value === 'string' && /^[A-Za-z0-9._-]{1,200}$/.test(value)
    && value.startsWith(heldPrefix(taskId)) && value.length > heldPrefix(taskId).length ? value : null);
/** The ref a held clone keeps the commit its first attempt started from in, so a later receipt still sits on it. */
const HELD_BASE = 'refs/codes/held/base';

/** A path as the file system resolves it (symlinks followed), for a folder that may not exist yet. */
function realPath(p) {
    const rest = [];
    let head = path.resolve(p);
    for (;;) {
        try { return path.join(fs.realpathSync(head), ...rest); } catch {
            const up = path.dirname(head);
            if (up === head) return path.resolve(p);
            rest.unshift(path.basename(head));
            head = up;
        }
    }
}
const within = (root, p) => {
    const rel = path.relative(root, p);
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};

/**
 * W1-R01: the recovery store (OPENVIBE_CODES_RECOVERY_DIR), only where unfinished work outlives the job and stays its
 * owner's alone. Anything else turns recovery off for the job (`{ store: null, reason }`), so no result ever says work
 * is kept where it is not:
 * - never in the job's temporary folder, which goes with the job;
 * - in a Link job (OPENVIBE_JOB_ID), only inside the person's persistent sandbox (OPENVIBE_SANDBOX): the Link removes
 *   the job's /tmp, home and working folder when it ends and its root is read-only, so the sandbox is the one place
 *   that outlives it, and it is that person's alone (made 0700 for them by the Link);
 * - a plain folder of this user's, owner-only before anything goes into it (privateStore); a symlink is refused.
 * Unset, recovery is off as it always was, and nothing is said (`{ store: null, reason: null }`).
 */
function recoveryStore(env, tmp) {
    const set = env.OPENVIBE_CODES_RECOVERY_DIR;
    if (!set) return { store: null, reason: null };
    const off = (reason) => ({ store: null, reason });
    if (!path.isAbsolute(set)) return off('the recovery folder is not an absolute path');
    const store = path.resolve(set);
    const real = realPath(store);
    if (within(realPath(tmp), real)) return off('the recovery folder is in the job\'s temporary folder, which goes when the job ends');
    if (env.OPENVIBE_JOB_ID) {
        if (!env.OPENVIBE_SANDBOX || !path.isAbsolute(env.OPENVIBE_SANDBOX)) return off('this job has no persistent sandbox that outlives it');
        const box = realPath(env.OPENVIBE_SANDBOX);
        if (real === box || !within(box, real)) return off('the recovery folder is not in the person\'s persistent sandbox');
    }
    try {
        privateStore(store);
    } catch (e) {
        return off(e && e.code === 'checkpoint.receipt' ? String(e.message).replace(/^checkpoint: /, '') : 'the recovery folder could not be made');
    }
    return { store, reason: null };
}

/**
 * A copy of a clone (its .git, tracked, untracked and ignored files), checked before it counts: the same commit and the
 * same changes as the original. A Link job's /tmp is a file system of its own, so a clone moves to the store by copy.
 */
async function copyClone(from, to) {
    fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false, preserveTimestamps: true });
    const state = async (cwd) => `${await headOf(cwd)}\n${await git(['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd })}`;
    if (await state(from) !== await state(to)) throw new Error('the copy of the clone does not match it');
}

/**
 * W1-R01: hold a clone no receipt could be written for in the recovery store (`held/<name>/repo`), so the next attempt
 * of its task works in it. It is written under a hidden name and renamed into place only once the copy checks out.
 */
async function holdClone(work, store, name) {
    const root = privateStore(path.join(store, 'held'));
    const target = path.join(root, name);
    if (fs.existsSync(target)) throw new Error('already held');
    const part = path.join(root, `.${name}.part`);
    fs.rmSync(part, { recursive: true, force: true });
    fs.mkdirSync(part, { mode: 0o700 });
    try {
        await copyClone(work, path.join(part, 'repo'));
        fs.renameSync(part, target);
    } finally {
        fs.rmSync(part, { recursive: true, force: true });
    }
}

/**
 * W1-R01: a held clone an attempt takes over is claimed as `taken/<name>.<id>`, and the attempt listens on a Unix
 * socket `taken/<id>.sock` for as long as it runs. The kernel closes that socket when the process ends, however it ends
 * (a Link job killed at its ttl never reaches its `finally`), so a claim whose socket answers is an attempt still at
 * work, and one whose socket refuses or is gone was abandoned: its clone is still whole (attempts work in a copy) and
 * the next attempt takes it over. Liveness is the kernel's, not a clock's: a slow attempt is never taken for a dead one,
 * and it works across the Link's per-job PID and network namespaces, where a process id says nothing.
 */
const CLAIM_ID = /^[0-9a-f]{12}$/;
const claimsOf = (root, name) => {
    let entries = [];
    try { entries = fs.readdirSync(root); } catch { return []; }
    return entries.filter((e) => e.startsWith(`${name}.`) && CLAIM_ID.test(e.slice(name.length + 1)))
        .map((e) => ({ id: e.slice(name.length + 1), path: path.join(root, e) }));
};
/**
 * The socket's path, reached through a link in the job's own temporary folder: a socket path is limited to about 100
 * bytes, and the recovery store may sit deeper than that.
 */
function claimSocket(dir, root, id) {
    const link = path.join(dir, 'claims');
    if (!fs.existsSync(link)) fs.symlinkSync(root, link, 'dir');
    return path.join(link, `${id}.sock`);
}
async function listenClaim(dir, root, id) {
    if (process.platform === 'win32') throw new Error('no claim socket on Windows');
    const where = claimSocket(dir, root, id);
    fs.rmSync(path.join(root, `${id}.sock`), { force: true });
    const server = net.createServer((socket) => socket.destroy());
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(where, () => { server.off('error', reject); resolve(); });
    });
    server.unref();
    return {
        close() {
            try { server.close(); } catch { /* already closed */ }
            fs.rmSync(path.join(root, `${id}.sock`), { force: true });
        },
    };
}
/** Whether the attempt that made a claim still runs: only a refused or missing socket says it ended. */
function claimAlive(dir, root, id) {
    let where;
    try { where = claimSocket(dir, root, id); } catch { return Promise.resolve(true); }
    return new Promise((resolve) => {
        const socket = net.connect(where);
        const timer = setTimeout(() => { socket.destroy(); resolve(true); }, 5000);
        timer.unref();
        socket.once('connect', () => { clearTimeout(timer); socket.destroy(); resolve(true); });
        socket.once('error', (e) => { clearTimeout(timer); resolve(!(e && (e.code === 'ECONNREFUSED' || e.code === 'ENOENT'))); });
    });
}
/** A claim's clone goes in one rename first, so what is left under a claim's name is always whole. */
function dropClaim(root, claimed) {
    const gone = path.join(root, `.gone-${path.basename(claimed)}`);
    try { fs.renameSync(claimed, gone); } catch { return; }
    fs.rmSync(gone, { recursive: true, force: true });
}

/**
 * W1-R01: whether a finished attempt's result alone can carry its work on: a patch that is whole, holds no binary
 * file (`git diff` without --binary only says "Binary files … differ") and no byte its text lost (`patch_lossy`), or no
 * change at all. Anything else exists only in the clone until it is published.
 */
function reconstructible(result) {
    if (!Array.isArray(result.files) || typeof result.patch !== 'string') return false;
    if (!result.files.length) return true;
    if (result.patch_truncated || result.patch_lossy || !result.patch) return false;
    if (result.files.some((f) => f.added === null || f.removed === null)) return false;
    return !/^Binary files .* differ$/m.test(result.patch) && !/^GIT binary patch$/m.test(result.patch);
}

/** The commit a folder is at, or null (not a repository, or no commit yet). */
async function headOf(dir) {
    try { return (await git(['rev-parse', '--verify', 'HEAD'], { cwd: dir })).trim() || null; } catch { return null; }
}

/** Commit what is left uncommitted; an agent may have committed its work already, and then there is nothing to add. */
async function commitLeft(dir, message, who) {
    if (!(await git(['status', '--porcelain'], { cwd: dir })).trim()) return false;
    await git(['add', '-A'], { cwd: dir });
    await git(['commit', '-m', message], { cwd: dir, env: who });
    return true;
}

/** github.com/<owner>/<name> of an https URL, or null. */
function githubRepo(url) {
    const m = /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(url);
    return m ? { owner: m[1], name: m[2] } : null;
}

/**
 * The person's Codes token, for the two things a conductor turn needs from the server: the images the owner attached
 * and the MCP tools. OPENVIBE_TOKEN when the worker set it, else the file `openvibe-codes task` writes
 * (~/.config/openvibe/token, mode 600). Never printed, never in a line.
 */
function codesToken(env = process.env) {
    const fromEnv = String(env.OPENVIBE_TOKEN || '').trim();
    if (fromEnv) return fromEnv;
    const file = String(env.OPENVIBE_TOKEN_FILE || '') || path.join(os.homedir(), '.config', 'openvibe', 'token');
    try {
        const st = fs.statSync(file);
        if (st.mode & 0o077) return null;             // another account may read it: not ours to use
        return fs.readFileSync(file, 'utf8').trim() || null;
    } catch { return null; }
}

/**
 * The MCP config a conductor's Claude Code session starts with: one stdio server, `openvibe-codes mcp`, in this
 * package. The token and the server's address travel in its environment; the task id names the conductor whose
 * approvals the server asks about.
 */
function conductorMcpConfig(file, job, env) {
    const token = codesToken(env);
    const bin = path.join(__dirname, '..', 'bin', 'openvibe-codes.js');
    const config = {
        mcpServers: {
            codes: {
                command: process.execPath,
                args: [bin, 'mcp'],
                env: {
                    ...(job.codesUrl ? { OPENVIBE_CODES_URL: job.codesUrl } : {}),
                    ...(job.taskId ? { OPENVIBE_CONDUCTOR_TASK: job.taskId } : {}),
                    ...(token ? { OPENVIBE_TOKEN: token } : {}),
                },
            },
        },
    };
    fs.writeFileSync(file, JSON.stringify(config, null, 2), { mode: 0o600 });
    return file;
}

/**
 * The Codes MCP server for an agent that takes no MCP config file (Codex, OpenCode): a small shell script in the job's
 * own folder (0700) that sets the same three variables and starts `openvibe-codes mcp`. The token stays in that file,
 * never on a command line (this machine's process list is readable). → the command and its arguments.
 */
function conductorMcpLauncher(file, job, env) {
    const token = codesToken(env);
    const bin = path.join(__dirname, '..', 'bin', 'openvibe-codes.js');
    const q = (v) => `'${String(v).replace(/'/g, "'\\''")}'`;
    const lines = ['#!/bin/sh'];
    if (job.codesUrl) lines.push(`export OPENVIBE_CODES_URL=${q(job.codesUrl)}`);
    if (job.taskId) lines.push(`export OPENVIBE_CONDUCTOR_TASK=${q(job.taskId)}`);
    if (token) lines.push(`export OPENVIBE_TOKEN=${q(token)}`);
    lines.push(`exec ${q(process.execPath)} ${q(bin)} mcp`);
    fs.writeFileSync(file, `${lines.join('\n')}\n`, { mode: 0o700 });
    return { name: 'codes', command: '/bin/sh', args: [file] };
}

/** OpenCode's own config file for one turn (OPENCODE_CONFIG, merged over the person's): the Codes MCP server. */
function opencodeConfig(file, server) {
    const config = { $schema: 'https://opencode.ai/config.json', mcp: { [server.name]: { type: 'local', command: [server.command, ...server.args], enabled: true } } };
    fs.writeFileSync(file, JSON.stringify(config, null, 2), { mode: 0o600 });
    return file;
}

/**
 * A session carried to openvibe.codes (plan §AD.22), placed where this machine's Claude Code finds it, before the turn
 * resumes it: `<CLAUDE_CONFIG_DIR>/projects/<folder slug>/<session>.jsonl`, every record's folder moved to this one.
 * Once there it is the agent's own and grows with each turn, so a later turn leaves it alone. → the file, or null.
 */
async function placeImport(job, { work, env, fetchImpl, say }) {
    if (!job.import) return null;
    const portable = require('../engine/portable');
    const configDir = env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), '.claude');
    const target = path.join(configDir, 'projects', portable.slug(work), `${job.import.session}.jsonl`);
    if (fs.existsSync(target)) return target;
    const token = codesToken(env);
    say({ t: 'step', text: 'Bringing your imported session to this machine' });
    const response = await fetchImpl(job.import.url, {
        headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), Accept: 'application/gzip' },
        signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) throw new Error(`the imported session could not be read (the server answered ${response.status})`);
    const gz = Buffer.from(await response.arrayBuffer());
    const doc = JSON.parse(require('zlib').gunzipSync(gz, { maxOutputLength: 200 * 1024 * 1024 }).toString('utf8'));
    if (doc.session_id !== job.import.session) throw new Error('the imported session is not the one this turn resumes');
    const file = portable.placeClaude(doc, { configDir, cwd: work });
    say({ t: 'step', text: `Your session is here: ${doc.counts ? doc.counts.messages : '?'} messages, resumed in ${work}` });
    return file;
}

/**
 * The owner's attached files, written where the agent can read them: `<root>/.openvibe/attachments/<dir>/<name>`. For a
 * coding task root is the clone (and .openvibe/ is kept out of the diff); for a conductor it is the person's folder.
 * Returns [{ path, rel, name, mime, size }] for the ones that arrived.
 */
async function writeAttachments(job, { dir, env, fetchImpl, say, root = null }) {
    const out = [];
    if (!Array.isArray(job.attachments) || !job.attachments.length) return out;
    const token = codesToken(env);
    const base = root || dir;
    fs.mkdirSync(path.join(base, '.openvibe', 'attachments'), { recursive: true });
    for (const file of job.attachments) {
        try {
            const response = await fetchImpl(file.url, {
                headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), Accept: file.mime },
                signal: AbortSignal.timeout(60_000),
            });
            if (!response.ok) throw new Error(`the server answered ${response.status}`);
            const bytes = Buffer.from(await response.arrayBuffer());
            if (!bytes.length || bytes.length > 20 * 1024 * 1024) throw new Error('the file is empty or larger than 20 MB');
            const folder = /^[A-Za-z0-9._-]{1,80}$/.test(String(file.dir || '')) ? String(file.dir) : 'message';
            const at = path.join(base, '.openvibe', 'attachments', folder);
            fs.mkdirSync(at, { recursive: true });
            // Two uploads with one name stay two files: the second says which copy it is, rather than overwriting.
            let name = file.name || 'file';
            let target = path.join(at, name);
            for (let n = 2; fs.existsSync(target) && n < 100; n++) {
                const dot = name.lastIndexOf('.');
                target = path.join(at, dot > 0 ? `${name.slice(0, dot)}-${n}${name.slice(dot)}` : `${name}-${n}`);
            }
            fs.writeFileSync(target, bytes);
            out.push({ path: target, rel: `.openvibe/attachments/${folder}/${path.basename(target)}`, name: file.name, mime: file.mime, size: bytes.length });
        } catch (e) {
            say({ t: 'note', level: 'warning', text: `An attached file could not be read (${file.name}): ${scrub(e.message)}` });
        }
    }
    return out;
}

/**
 * The map of the network for an OpenVibe repository's task (2026-11-16; the owner: agents should know "all the
 * different repositories and how they're interconnected … which repositories it needs"): openvibe-contracts' system
 * map writes the repositories this task likely needs, how the network fits and every service into
 * .openvibe/OPENVIBE.md, kept out of git like the attachments. Another repository's task gets nothing; an older
 * openvibe-contracts without the map, nothing either.
 */
function loadSystemMap() {
    // Only the map, not the whole package: the runner loads contracts on first use (0.10.0, the 5x faster start).
    try { return require('openvibe-contracts/lib/system-map'); } catch { return null; }
}
function systemBrief(job, work, env = process.env, map = loadSystemMap()) {
    if (env.OPENVIBE_CODES_SYSTEM_MAP === '0') return null;
    const ours = /(^|[/:])OpenVibers\//i.test(String(job.repo || '')) || /git\.openvibe\.codes\//i.test(String(job.repo || ''));
    if (!ours && env.OPENVIBE_CODES_SYSTEM_MAP !== '1') return null;
    if (!map || typeof map.markdown !== 'function') return null;
    try {
        const dir = path.join(work, '.openvibe');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'OPENVIBE.md'), map.markdown(job.prompt || ''));
        try { fs.appendFileSync(path.join(work, '.git', 'info', 'exclude'), '\n.openvibe/\n'); } catch { /* not a git checkout */ }
        const picks = map.reposFor(job.prompt || '', { limit: 4 }).picks.map((p) => p.name);
        return { rel: '.openvibe/OPENVIBE.md', picks };
    } catch { return null; }
}

/** The line a turn's prompt gets for the map. */
function briefPrompt(brief) {
    if (!brief) return '';
    return `\n\n---\nThis repository is part of OpenVibe, a network of services that work together. Before you start, read \`${brief.rel}\`: the repositories this task likely needs${brief.picks.length ? ` (${brief.picks.join(', ')})` : ''}, how they connect, and every service. A fix often belongs in a shared library (openvibe-shared, openvibe-sdk, openvibe-contracts) rather than in this repository: say so in your summary when it does.`;
}

/** The lines a turn's prompt gets for its files: exactly where they are in the workspace. */
function attachmentPrompt(files) {
    const list = Array.isArray(files) ? files.filter((f) => f && f.rel) : [];
    if (!list.length) return '';
    return `\n\n---\n## Files the owner attached\n\n${list.map((f) => `- \`${f.rel}\`${f.mime ? ` (${f.mime}${f.size ? `, ${f.size} bytes` : ''})` : ''}`).join('\n')}\n\nThey are files in this workspace; read them.`;
}

/**
 * Commit on a new branch and push it with GITHUB_TOKEN; a pull request when asked. Only ever a branch that does not
 * exist yet: never the base, never a protected name, never someone's existing branch (GitHub is asked first, and a push
 * is never forced, so a branch made meanwhile is not overwritten either).
 */
// The forges that answer Gitea's API (Gitea and its descendants): any the machine names in OPENVIBE_GITEA_HOSTS.
// OpenVibe Git itself is ours now (git.openvibe.codes): its push works with the person's Git token, and opening a
// change request there arrives with G2, so the request below answers until then.
function giteaHosts(env = process.env) {
    return new Set(['git.openvibe.codes', ...String(env.OPENVIBE_GITEA_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean)]);
}

/** Push the branch to a Gitea-compatible forge with the machine's credential for it, and open the pull request there. */
/** The request that proposes a pushed branch: OpenVibe.Git's change, or a Gitea-shaped forge's pull request. */
function changeRequest({ host, owner, name, branch, base, prompt, token }) {
    const own = host === 'git.openvibe.codes';
    const title = String(prompt || '').split('\n')[0].slice(0, 120) || 'OpenVibe.Codes task';
    const description = `Made with OpenVibe.Codes on the requester's own machine.\n\n${String(prompt || '').slice(0, 4000)}`;
    const api = `https://${host}/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
    return {
        url: own ? `${api}/changes` : `${api}/pulls`,
        init: {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'openvibe-codes' },
            body: JSON.stringify(own ? { title, body: description, base_ref: base, head_ref: branch } : { title, head: branch, base, body: description }),
        },
    };
}
/** The page of a proposed change: the forge's own address, or OpenVibe.Git's /owner/name/changes/<number>. */
function changeUrl(doc, { host, owner, name }) {
    if (!doc || typeof doc !== 'object') return null;
    if (doc.html_url) return doc.html_url;
    return host === 'git.openvibe.codes' && doc.number != null ? `https://${host}/${owner}/${name}/changes/${doc.number}` : null;
}

async function pushForge(dir, job, { env, fetchImpl, base }) {
    const cred = credentialFor(job.repo, env);
    let u;
    try { u = new URL(job.repo); } catch { return { pushed: false, reason: 'the repository address is not a URL' }; }
    const host = u.host.toLowerCase();
    if (!cred) return { pushed: false, reason: `this machine has no token for ${host}` };
    const [owner, name, ...rest] = u.pathname.replace(/\.git$/i, '').split('/').filter(Boolean);
    if (!owner || !name || rest.length) return { pushed: false, reason: 'push is for owner/name repositories' };
    const auth = gitAuthFor(job.repo, env).env;
    const first = pushTarget(job.push.branch, base);
    if (first.refused) return { pushed: false, reason: first.refused };
    const branch = first.branch;
    let exists = null;
    try { exists = (await git(['ls-remote', '--heads', job.repo, `refs/heads/${branch}`], { cwd: dir, timeout: 60_000, env: auth })).trim() !== ''; } catch { exists = null; }
    const checked = pushTarget(branch, base, { exists });
    if (checked.refused) return { pushed: false, reason: checked.refused.replace('GitHub could not say', `${host} could not say`) };
    const who = {
        GIT_AUTHOR_NAME: env.GIT_AUTHOR_NAME || 'OpenVibe.Codes', GIT_AUTHOR_EMAIL: env.GIT_AUTHOR_EMAIL || 'codes@openvibe.codes',
        GIT_COMMITTER_NAME: env.GIT_AUTHOR_NAME || 'OpenVibe.Codes', GIT_COMMITTER_EMAIL: env.GIT_AUTHOR_EMAIL || 'codes@openvibe.codes',
    };
    await git(['checkout', '-b', branch], { cwd: dir });
    await commitLeft(dir, job.prompt.split('\n')[0].slice(0, 72) || 'OpenVibe.Codes task', who);
    await git(['push', job.repo, `HEAD:refs/heads/${branch}`], { cwd: dir, timeout: 180_000, env: auth });
    const own = host === 'git.openvibe.codes';
    const out = { pushed: true, branch, branch_url: own
        ? `https://${host}/${owner}/${name}/tree?ref=${encodeURIComponent(branch)}`
        : `https://${host}/${owner}/${name}/src/branch/${encodeURIComponent(branch)}` };
    if (job.push.pull_request) {
        // OpenVibe.Git calls a pull request a change (POST …/changes { base_ref, head_ref }) and reads Basic or Bearer
        // only (12-11: the runner asked for /pulls with "token …", Git saw nobody, and a private repository answered 404);
        // other forges keep the Gitea shape, which takes Bearer too.
        const req = changeRequest({ host, owner, name, branch, base, prompt: job.prompt, token: cred.token });
        const r = await fetchImpl(req.url, { ...req.init, signal: AbortSignal.timeout(30_000) }).catch(() => null);
        const doc = r ? await r.json().catch(() => null) : null;
        const url = changeUrl(doc, { host, owner, name });
        if (r && r.ok && url) out.pull_request = url;
        else out.pull_request_error = r ? `${host} answered ${r.status}` : `${host} did not answer`;
    }
    return out;
}

async function pushBranch(dir, job, { env, fetchImpl, base }) {
    const token = env.GITHUB_TOKEN;
    const gh = githubRepo(job.repo);
    if (!gh) {
        let host = '';
        try { host = new URL(job.repo).host.toLowerCase(); } catch { host = ''; }
        if (host && giteaHosts(env).has(host)) return pushForge(dir, job, { env, fetchImpl, base });
    }
    if (!token || !gh) return { pushed: false, reason: !gh ? 'push is for github.com repositories' : 'this machine has no GITHUB_TOKEN' };
    const update = job.push.update === true;
    const first = pushTarget(job.push.branch, base, { update });
    if (first.refused) return { pushed: false, reason: first.refused };
    const branch = first.branch;
    const remoteUrl = `https://x-access-token:${token}@github.com/${gh.owner}/${gh.name}.git`;
    let exists = null;
    try { exists = (await git(['ls-remote', '--heads', remoteUrl, `refs/heads/${branch}`], { cwd: dir, timeout: 60_000 })).trim() !== ''; } catch { exists = null; }
    const checked = pushTarget(branch, base, { exists, update });
    if (checked.refused) return { pushed: false, reason: checked.refused };
    const who = {
        GIT_AUTHOR_NAME: env.GIT_AUTHOR_NAME || 'OpenVibe.Codes', GIT_AUTHOR_EMAIL: env.GIT_AUTHOR_EMAIL || 'codes@openvibe.codes',
        GIT_COMMITTER_NAME: env.GIT_AUTHOR_NAME || 'OpenVibe.Codes', GIT_COMMITTER_EMAIL: env.GIT_AUTHOR_EMAIL || 'codes@openvibe.codes',
    };
    // A follow-up is already on the PR branch it cloned (branch === ref === base): committing there and pushing
    // (never forced, so a branch someone rewrote meanwhile is rejected, not overwritten).
    if (branch !== base) await git(['checkout', '-b', branch], { cwd: dir });
    await commitLeft(dir, job.prompt.split('\n')[0].slice(0, 72) || 'OpenVibe.Codes task', who);
    await git(['push', remoteUrl, `HEAD:refs/heads/${branch}`], { cwd: dir, timeout: 180_000 });
    const out = { pushed: true, branch, branch_url: `https://github.com/${gh.owner}/${gh.name}/tree/${encodeURIComponent(branch)}` };
    if (job.push.pull_request) {
        const r = await fetchImpl(`https://api.github.com/repos/${gh.owner}/${gh.name}/pulls`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'openvibe-codes' },
            body: JSON.stringify({ title: job.prompt.split('\n')[0].slice(0, 120), head: branch, base, body: `Made with OpenVibe.Codes on the requester's own machine.\n\n${job.prompt.slice(0, 4000)}` }),
            signal: AbortSignal.timeout(30_000),
        }).catch(() => null);
        const doc = r ? await r.json().catch(() => null) : null;
        if (r && r.ok && doc && doc.html_url) out.pull_request = doc.html_url;
        else out.pull_request_error = r ? `GitHub answered ${r.status}` : 'GitHub did not answer';
    }
    return out;
}

/** The text a job's skills are matched against: the person's own words, never what was appended to them. */
function personText(job) {
    return typeof job.brief_text === 'string' && job.brief_text ? job.brief_text : String(job.prompt || '');
}

/**
 * What a job's skills are selected from. A conductor's prompt is generated (the catch-up, the setup), so only this
 * turn's verified owner text counts, and a conductor turn without it selects nothing; any other job uses personText.
 */
function skillsText(job) {
    if (job.kind === 'conductor') return typeof job.message_prompt === 'string' ? job.message_prompt : '';
    return personText(job);
}

/**
 * The prompt the agent gets: the knowledge block the server recalled (when there is one), the person's brief, and — for
 * a code task — the one line that lets the next run learn from this one. Every adapter takes the prompt as its brief,
 * so this is the same for a CLI harness and an API model.
 */
function agentPrompt(job, cwd = null, { skipSkills = false } = {}) {
    const parts = [];
    if (job.knowledge) parts.push(job.knowledge);
    parts.push(job.prompt);
    // Skills live in the checkout; discovery runs after the clone. A skill body is loaded only when the task names
    // the skill or matches its when-to-use words, and references stay files the agent opens itself. This is the one
    // place a server job's prompt gets the brief, matched against the person's own words (skillsText: a conductor's
    // verified owner text of this turn, otherwise the server's brief_text or the prompt as the job received it, before
    // runJob appended the map and the attached files); plan jobs defer it to their build/repair steps (skipSkills +
    // runModelPlan's briefBlock).
    const matchPrompt = skillsText(job);
    if (job.skills && cwd && !skipSkills && matchPrompt.trim()) {
        try {
            const loaded = skills.brief(skills.index(cwd).skills, { prompt: matchPrompt, root: cwd });
            if (loaded.block) parts.push(loaded.block);
        } catch { /* an unreadable skills folder never fails the task */ }
    }
    if (job.kind === 'code') {
        parts.push('---\n## Before you finish (OpenVibe.Codes Knowledge)\n\nEnd with a `Learned:` block of at most three lines: one fact the next agent on this repository should know, each with the file, command or URL that shows it. Leave it out when nothing was new.');
    }
    return parts.join('\n\n');
}

/**
 * The bare repository on this machine, when the job is for OpenVibe Git and its disk is here (G3: a Codes session
 * on the same host as git.openvibe.codes clones from the disk, no network). The HTTPS address stays the origin, so
 * the branch is pushed back over HTTPS with the person's token.
 */
const OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
function localGitSource(repoUrl, env = process.env) {
    const root = String(env.OPENVIBE_GIT_LOCAL_ROOT || '').trim();
    if (!root) return null;
    let u;
    try { u = new URL(String(repoUrl)); } catch { return null; }
    if (u.protocol !== 'https:') return null;
    const line = String(env.OPENVIBE_GIT_CREDENTIALS || '').split(/[\n,]+/).map((l) => l.trim()).filter(Boolean)[0];
    let host = null;
    try { host = line ? new URL(line).host.toLowerCase() : null; } catch { host = null; }
    if (!host || u.host.toLowerCase() !== host) return null;
    const parts = u.pathname.replace(/\.git$/i, '').split('/').filter(Boolean);
    if (parts.length !== 2 || !OWNER_RE.test(parts[0]) || !NAME_RE.test(parts[1])) return null;
    const bare = path.join(root, 'repos', parts[0], `${parts[1]}.git`);
    try { return fs.statSync(bare).isDirectory() ? bare : null; } catch { return null; }
}

/**
 * One job. `harness` is createHarness(); `emit(line)` prints a line; `writeResult(doc)` hands the result over.
 * → the result document.
 */
async function runJob({ input, harness, emit, writeResult, env = process.env, tmp = os.tmpdir(), fetchImpl = globalThis.fetch, proof = null }) {
    const started = Date.now();
    const log = [];
    const say = (doc) => { if (doc && doc.t && doc.t !== 'result_doc') log.push(doc); emit(JSON.stringify(doc)); };
    // A check is one more kind of Codes job (harness/check.js): no agent and no task workspace; act runs one workflow
    // job in host mode. It has its own input and result, so it is handed over before the task path parses anything.
    let requested = null;
    try { requested = typeof input === 'string' ? JSON.parse(String(input || '').trim() || '{}') : input; } catch { /* parseArgs answers a bad task input */ }
    if (requested && typeof requested === 'object' && !Array.isArray(requested) && requested.kind === 'check') {
        const { runCheck } = require('./check');
        return runCheck({ input, emit, writeResult, env, tmp, fetchImpl });
    }
    let job;
    try {
        job = parseArgs(input, env);
        // The person's words are fixed here, before the map, the attached files' list or anything else is appended
        // to job.prompt: the skills brief (ordinary, resumed and planned jobs alike) is matched against them only.
        job = { ...job, brief_text: personText(job) };
    } catch (e) {
        const doc = { protocol: JOB_PROTOCOL, ok: false, error: e.message };
        say({ t: 'note', text: e.message });
        writeResult(doc);
        return doc;
    }
    const dir = fs.mkdtempSync(path.join(tmp, 'codes-'));
    let work = path.join(dir, 'repo');
    const result = { protocol: JOB_PROTOCOL, ok: false, kind: job.kind, repo: job.repo ? scrub(job.repo) : null, ref: job.ref, agents: [], summary: '' };
    let base = null;
    // Code mode's project files (opencode.json, .mcp.json) go back as they were when the agent is done (runner 0.14.0).
    let codeModeRun = null;
    const conductorRestores = [];
    const putBack = () => { if (codeModeRun) codeModeRun.cleanup(); while (conductorRestores.length) { try { conductorRestores.pop()(); } catch { /* best effort */ } } };
    // W1-R01: unfinished work outlives the scratch clone only through a verified receipt, or the clone held, in a
    // recovery store that outlives the job and is its owner's alone (recoveryStore). Off unless
    // OPENVIBE_CODES_RECOVERY_DIR is set, and off for a job where that folder would not outlive it; nothing is pushed or
    // sent anywhere.
    const recovery = job.kind === 'code' ? recoveryStore(env, tmp) : { store: null, reason: null };
    const store = recovery.store;
    let checkpoints = null;
    // The commit the agent started from and the checkpoints' run name, for a receipt taken after the checkpoints failed.
    let startHead = null;
    let checkpointRun = null;
    // An earlier attempt of this task whose work is held in the recovery store (no receipt could be saved): this
    // attempt works in a copy of that clone, or waits. It never starts over in a fresh one while that work is elsewhere.
    const held = job.kind === 'code' && job.recovery && job.recovery.state === 'held' ? job.recovery : null;
    let heldBase = null;
    // The commit a restored receipt's work sits on (its `base`): the earlier attempts' commits on top of it are the work.
    let restoredBase = null;
    // The held clone this attempt took over: claimed (moved to the store's `taken/`), and removed only once this
    // attempt's work is accounted for; otherwise put back under its name. The claim's socket says it is still at work.
    let taken = null;
    let claimLive = null;
    const recoveredWork = () => !!(result.recovered && (result.recovered.state === 'restored' || result.recovered.state === 'reused'));
    try {
        let adapterOptions = null;
        if (job.kind === 'code' && held) {
            const name = heldNameOf(job.taskId, held.clone);
            const wait = (reason) => {
                result.recovered = { state: 'pending', reason };
                throw new Error(`The earlier attempt's work is not on this machine (${reason}); this attempt waits`);
            };
            if (!job.taskId) wait('no task');
            if (!name) wait('nothing names the clone the work is held in');
            if (!store) wait('recovery is off on this machine');
            let heldRoot = null;
            let takenRoot = null;
            try {
                heldRoot = privateStore(path.join(store, 'held'));
                takenRoot = privateStore(path.join(store, 'taken'));
            } catch { wait('the held clone is not on this machine'); }
            const from = path.join(heldRoot, name);
            // This attempt's claim is live before it exists: its socket listens first, so no other attempt ever finds
            // the claim without an answer while this one runs.
            const id = crypto.randomBytes(6).toString('hex');
            try { claimLive = await listenClaim(dir, takenRoot, id); } catch { wait('this machine cannot mark the held clone as taken'); }
            // The held clone, or else one an earlier attempt took over and abandoned (it ended without putting it back
            // or finishing: killed, say). One still at work is never taken from it: this attempt waits.
            let src = fs.existsSync(path.join(from, 'repo', '.git')) ? from : null;
            let abandoned = null;
            if (!src) {
                let busy = false;
                for (const c of claimsOf(takenRoot, name)) {
                    if (c.id === id) continue;
                    if (await claimAlive(dir, takenRoot, c.id)) { busy = true; continue; }
                    if (fs.existsSync(path.join(c.path, 'repo', '.git'))) { src = c.path; abandoned = c; break; }
                }
                if (!src) wait(busy ? 'another attempt of this task is working in the held clone' : 'the held clone is not on this machine');
            }
            // The task's own repository, as the clone was made for it: another one's clone is never worked in.
            const origin = (await git(['remote', 'get-url', 'origin'], { cwd: path.join(src, 'repo') }).catch(() => '')).trim();
            if (origin !== job.repo) wait('the held clone is of another repository');
            // Where the task's work started: everything since it (the earlier attempts' commits too) is the work.
            heldBase = (await git(['rev-parse', '--verify', '-q', HELD_BASE], { cwd: path.join(src, 'repo') }).catch(() => '')).trim() || null;
            if (!heldBase) wait('the held clone does not say where its work started');
            // Claimed in one rename, so two attempts can never both take it; then worked in as a copy, so the held
            // clone stays whole until this attempt's work is saved, held or finished.
            const claimed = path.join(takenRoot, `${name}.${id}`);
            try { fs.renameSync(src, claimed); } catch { wait('the held clone could not be taken over'); }
            if (abandoned) {
                fs.rmSync(path.join(takenRoot, `${abandoned.id}.sock`), { force: true });
                say({ t: 'note', level: 'info', text: 'An earlier attempt took the held clone over and ended without putting it back; its work is picked up from it' });
            }
            try {
                await copyClone(path.join(claimed, 'repo'), work);
            } catch {
                fs.rmSync(work, { recursive: true, force: true });
                try { fs.renameSync(claimed, from); } catch { /* it stays claimed, still whole, and abandoned once this attempt ends */ }
                wait('the held clone could not be taken over');
            }
            taken = { name, from, claimed, root: takenRoot };
            // From here the work is measured, saved and held from where the task's work started, even if this attempt
            // fails before its agent starts: a receipt on the earlier attempt's commit would need a commit no fresh
            // clone has, and the held clone goes once that receipt is saved.
            startHead = heldBase;
            result.recovered = { state: 'reused' };
            say({ t: 'step', text: 'Picked up the earlier attempt\'s clone, held on this machine' });
        }
        if (job.kind === 'code') {
            if (!held) {
                say({ t: 'step', text: `Cloning ${scrub(job.repo)}${job.ref ? ` (${job.ref})` : ''}` });
                const auth = gitAuthFor(job.repo, env);
                const local = localGitSource(job.repo, env);
                try {
                    await git(['clone', '--depth', '50', ...(job.ref ? ['--branch', job.ref] : []), '--', local || job.repo, work], { timeout: 300_000, ...(auth.env ? { env: auth.env } : {}) });
                    if (local) {
                        await git(['remote', 'set-url', 'origin', job.repo], { cwd: work });
                        say({ t: 'step', text: 'Cloned from the disk on this host; the branch is pushed over HTTPS' });
                    }
                } catch (e) { throw new Error(cloneProblem(e.message, job.repo)); }
                if (auth.env) say({ t: 'step', text: 'Cloned with this machine\'s token for a private repository' });
            }
            base = (await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: work })).trim();
            result.base = base;
            say({ t: 'step', text: `Working on ${base}` });
            // A turn of a conversation starts from the work of the turns before it. A diff that no longer applies
            // (the branch moved under it) is said, and the turn starts from the branch as it is. Beside a recovery (a
            // receipt or a held clone, which already hold those turns), the diff is only for job runners that know no
            // recovery: it is never applied here, where it would dirty the clone the receipt is restored into.
            if (job.base_patch && !job.recovery) {
                const file = path.join(dir, 'conversation.patch');
                fs.writeFileSync(file, job.base_patch.endsWith('\n') ? job.base_patch : `${job.base_patch}\n`);
                try {
                    await git(['apply', '--3way', '--whitespace=nowarn', file], { cwd: work });
                    result.base_patch = 'applied';
                    say({ t: 'step', text: 'Picked up the changes from the earlier turns' });
                } catch (e) {
                    result.base_patch = 'failed';
                    say({ t: 'note', level: 'warning', text: 'The earlier turns\' changes no longer apply to the branch; this turn starts from the branch as it is.' });
                }
            }
            if (job.recovery && !held) {
                result.recovered = store && job.taskId
                    ? restoreReceipt({ cwd: work, store, receipt: job.recovery, task: job.taskId })
                    : { state: 'pending', reason: 'recovery is off on this machine' };
                // Work that cannot be proven recoverable is waited for, never redone over or guessed at.
                if (result.recovered.state !== 'restored') throw new Error(`The earlier attempt's work is not restored yet (${result.recovered.reason}); this attempt waits`);
                // The work is measured, saved and held from where the task's work started, even if this attempt fails
                // before its agent starts: the branch may now be on the earlier attempt's own commits, which are part of
                // that work, and no fresh clone has them.
                restoredBase = job.recovery.base;
                startHead = restoredBase;
                say({ t: 'step', text: `Picked up the earlier attempt's work (checkpoint ${result.recovered.n})` });
            }
            const brief = systemBrief(job, work, env);
            if (brief) {
                job = { ...job, prompt: job.prompt + briefPrompt(brief) };
                say({ t: 'step', text: `The map of OpenVibe for this task${brief.picks.length ? `: ${brief.picks.join(', ')}` : ''}` });
            }
            // The owner's files are part of the workspace, not of the change: .openvibe/ stays out of git.
            const files = await writeAttachments(job, { dir, env, fetchImpl, say, root: work });
            if (files.length) {
                try { fs.appendFileSync(path.join(work, '.git', 'info', 'exclude'), '\n.openvibe/\n'); } catch { /* not a git checkout: nothing to keep out */ }
                job = { ...job, prompt: job.prompt + attachmentPrompt(files) };
                say({ t: 'step', text: `${files.length} file${files.length === 1 ? '' : 's'} attached` });
            }
            if (job.plan) {
                for (const fallback of job.modelFallbacks || []) say({ t: 'note', text: `${fallback.role} model ${fallback.requested} unavailable; using ${fallback.model} from the plan ladder` });
                const projectPlan = repositoryPlan(work);
                job.plan = selectPlan({ saved: job.plan, repository: projectPlan, task: job.planSource === 'task' ? job.plan : null });
                if (projectPlan && job.planSource !== 'task') {
                    const resolved = await resolveRepositoryPlan(job.plan, { env, fetchImpl });
                    job.plan = resolved.plan;
                    for (const fallback of resolved.fallbacks) say({ t: 'note', text: `${fallback.role} model ${fallback.requested} unavailable; using ${fallback.model} from the plan ladder` });
                    result.model_fallbacks = resolved.fallbacks;
                }
                result.model_plan = job.plan;
                if (job.preset) result.preset = job.preset;
                say({ t: 'step', text: `Model plan: ${job.plan.mode}${projectPlan && job.planSource !== 'task' ? ' from .openvibe/codes.yml' : ''}` });
            }
        } else if (job.kind === 'conductor') {
            // The owner's own folder: never a clone, never touched by git. Claude Code opens it, so it loads that
            // project's memory and AGENTS.md.
            work = job.folder;
            let st = null;
            try { st = fs.statSync(work); } catch { st = null; }
            if (!st || !st.isDirectory()) throw new Error(`the working folder does not exist on this machine: ${work}`);
            fs.chmodSync(dir, 0o700);
            result.folder = work;
            say({ t: 'step', text: `Opening ${work}` });
            const files = await writeAttachments(job, { dir, env, fetchImpl, say, root: work });
            if (files.length) {
                job = { ...job, prompt: job.prompt + attachmentPrompt(files) };
                say({ t: 'step', text: `${files.length} file${files.length === 1 ? '' : 's'} attached` });
            }
            if (job.import && (job.agent === 'claude-code' || job.agent === 'claude-other')) {
                await placeImport(job, { work, env, fetchImpl, say });
                job = { ...job, resume: job.import.session };
            }
            if (job.agent === 'claude-code' || job.agent === 'claude-other') {
                adapterOptions = {
                    // "ask" is Claude Code's own default mode, where every risky call goes to the permission prompt tool
                    // (the MCP tool that asks the owner through Codes' approvals inbox).
                    permissionMode: { ask: 'default', project: 'acceptEdits', full: 'bypassPermissions' }[job.safety] || 'default',
                    ...(job.mcp ? { mcpConfig: conductorMcpConfig(path.join(dir, 'mcp.json'), job, env), allowedTools: ['mcp__codes'] } : {}),
                    ...(job.mcp && job.safety === 'ask' ? { permissionPromptTool: 'mcp__codes__approve' } : {}),
                };
            } else if (job.agent === 'codex' || job.agent === 'opencode') {
                // The same Codes tools, started by a launcher script for an agent that takes no MCP config argument.
                const server = job.mcp ? conductorMcpLauncher(path.join(dir, 'codes-mcp.sh'), job, env) : null;
                adapterOptions = server
                    ? (job.agent === 'codex' ? { mcpServer: server } : { mcpServers: [server], restores: conductorRestores })
                    : {};
                say({ t: 'step', text: `This turn runs on ${job.agent === 'codex' ? 'Codex' : 'OpenCode'}` });
            } else {
                // Another harness leading the conversation (the setting or a per-task pick): its own CLI/API takes the
                // turn. It has no Codes MCP tools, so it plans and works in the folder itself.
                adapterOptions = {};
                say({ t: 'step', text: `This turn runs on ${job.agent}` });
            }
        } else {
            fs.mkdirSync(work, { recursive: true });
            say({ t: 'step', text: 'Preparing an empty benchmark workspace' });
        }
        // Code mode (2026-11-18): Claude Code's own works only in an interactive terminal, so a job that asks for it
        // gets Codes' ov_code server beside the agent (harness/code-mode.js): one script for many reads, searches and
        // edits, within the job's own permission.
        const plan = job.codeMode ? (job.agent ? codeMode.planFor(job.agent, harnessKind(job.agent)) : { via: 'any', strict: true }) : null;
        if (plan && !plan.via) say({ t: 'note', text: `Code mode does not apply to ${job.agent}: ${plan.note}` });
        else if (plan && plan.via === 'own') say({ t: 'step', text: `Code mode: ${plan.note}` });
        if (plan && plan.via && plan.via !== 'own') {
            const why = codeMode.ready();
            if (why) say({ t: 'note', level: 'warning', text: `Code mode is off for this run: ${why}` });
            else {
                const permission = job.kind === 'conductor'
                    ? ({ ask: 'read', project: 'files', full: 'full' }[job.safety] || 'read')
                    : ({ read: 'read', edit: 'edit', full: 'full' }[job.permission] || 'read');
                // Strict on a cloned repository and at "full" (nothing asks the owner there): the agent's own file and
                // shell tools are off and the work goes through scripts. A conductor at "ask" or "project" keeps its
                // own tools, whose risky calls ask the owner, and has code mode beside them.
                // job.codeMode 'beside' never turns the agent's own tools off; true or 'strict' does where the harness
                // can (PLANS) and nothing asks the owner (a repository task, or a conductor at "full").
                const strict = job.codeMode !== 'beside' && plan.strict && (job.kind !== 'conductor' || job.safety === 'full');
                const cm = codeMode.mcpOptions({ file: path.join(dir, 'mcp-code.json'), root: work, permission, existing: adapterOptions && adapterOptions.mcpConfig });
                codeModeRun = codeMode.descriptor({ root: work, permission, strict });
                codeModeRun.hintText = codeMode.hintFor({ strict, permission });
                adapterOptions = {
                    ...(adapterOptions || {}),
                    // Claude Code: a config file and the allow list; every other harness reads codeMode.server its own way.
                    mcpConfig: cm.mcpConfig,
                    allowedTools: [...((adapterOptions && adapterOptions.allowedTools) || []), cm.tool],
                    codeMode: { ...codeModeRun, hint: codeModeRun.hint, strict, claudeHint: codeModeRun.hintText },
                };
                result.code_mode = { permission, strict, via: plan.via };
                say({ t: 'step', text: `Code mode: the agent works in scripts${strict ? '' : ' beside its own tools'} (${permission})` });
            }
        }
        // The commit the agent starts from: what it changes is measured from here, committed by it or not. In a held
        // clone taken over, that is where the task's first attempt started: the earlier attempts' commits are part of
        // the work, reported, published and saved with it, never taken for the branch it started from.
        const startedAt = job.kind === 'code' ? (heldBase || restoredBase || await headOf(work)) : null;
        startHead = startedAt;
        const run = job.plan ? {
            runId: job.taskId || 'plan',
            async *[Symbol.asyncIterator]() {
                // Plans: the brief is matched once against the person's original text and handed to the plan
                // runner, which adds it to build/repair steps only — verifier and review steps never receive it,
                // and no step re-matches it against text that already contains the block.
                let briefBlock = '';
                if (job.skills && skillsText(job).trim()) {
                    try { briefBlock = skills.brief(skills.index(work).skills, { prompt: skillsText(job), root: work }).block || ''; } catch { briefBlock = ''; }
                }
                yield await runModelPlan({
                    plan: job.plan, task: agentPrompt(job, work, { skipSkills: true }), briefBlock, harness, cwd: work,
                    diff: async () => (await changes(work, startedAt)).patch,
                    say, compact, permission: job.permission, sandboxed: !!env.OPENVIBE_JOB_ID,
                });
            },
        } : harness.run({
            prompt: agentPrompt(job, work), task: 'edit', agent: job.agent, model: job.model, effort: job.effort || null,
            advisor: job.advisor || null, cwd: work,
            permission: job.permission, handoff: !job.agent, maxAttempts: job.kind === 'conductor' ? 1 : 3,
            // A job on the person's Node runs in its sandbox (own namespaces, a read-only root, no home folder, only
            // what the job was given); the Link sets OPENVIBE_JOB_ID there. Only inside it may an agent with no
            // edits-only mode take an "edit" task unattended (harness/index.js unfitFor).
            sandboxed: !!env.OPENVIBE_JOB_ID,
            // A task carried on in the same conversation resumes its session (RESUME in the environment, or the job's
            // own resume field). skills stays off here: agentPrompt already applied the brief when the job opted
            // in, so conductor/verification jobs reach run() with exactly their own prompt — never a second brief.
            skills: false,
            resume: job.resume || null,
            ...(adapterOptions ? { adapterOptions } : {}),
        });
        // Per-turn checkpoints (Release 1, feat 11): the clone as the agent found it, then one ref per tool batch. They
        // live in this clone only and are never pushed; the result carries the refs and the turn diffs so a review can
        // see the agent's own work apart from what came from elsewhere. A checkpoint failure never fails the run.
        if (job.kind === 'code') {
            try {
                checkpointRun = env.OPENVIBE_JOB_ID || run.runId;
                checkpoints = createCheckpoints({ cwd: work, task: job.taskId || 'task', run: checkpointRun, ...(startHead ? { base: startHead } : {}) });
                checkpoints.capture('start');
            } catch (e) {
                say({ t: 'note', level: 'warning', text: `Checkpoints are off for this run: ${scrub(e.message)}` });
                checkpoints = null;
            }
        }
        let last = null;
        const stepsByAttempt = new Map();
        // What the pictures may take of the result's room.
        const pictures = { left: MAX_RESULT_BYTES };
        for await (const e of run) {
            last = e;
            // Before the tool batch the model just called runs, pin the tree: this is the checkpoint a failed repair
            // returns to. The paths the batch names become the authored set of the next checkpoint's diff.
            if (checkpoints && e.type === 'assistant' && ((e.message && e.message.content) || []).some((c) => c && c.type === 'tool_use')) {
                try {
                    checkpoints.authored(toolPaths(e));
                    checkpoints.capture(`turn ${e._attempt || 1}`);
                } catch (err) {
                    say({ t: 'note', level: 'warning', text: `A checkpoint could not be written: ${scrub(err.message)}` });
                }
            }
            const c = compact(e, { pictures });
            for (const line of Array.isArray(c) ? c : c ? [c] : []) {
                if (line.t === 'tool') stepsByAttempt.set(e._attempt, (stepsByAttempt.get(e._attempt) || 0) + 1);
                say(line);
            }
            if (e.type === 'system' && e.subtype === 'init' && e.agent && !result.agents.includes(e.agent)) result.agents.push(e.agent);
        }
        // The agent is done: code mode's project files go back before the diff and the push see the tree.
        putBack();
        result.ok = !!(last && last.type === 'result' && !last.is_error);
        const answer = last && typeof last.result === 'string' ? last.result : '';
        result.summary = answer.slice(0, 4000);
        if (job.kind === 'bench') result.output = answer.slice(0, 200000);
        result.cost_usd = last && last.total_cost_usd ? last.total_cost_usd : 0;
        if (job.plan && last && Array.isArray(last.role_runs)) {
            result.role_runs = last.role_runs;
            result.escalation_reasons = last.escalation_reasons || [];
        }
        // Store terminal attribution separately from the bounded history, which can end before
        // a handoff. All of these fields describe the result that supplied the answer and cost.
        if (last && last.type === 'result') {
            if (last.model) result.model = String(last.model).slice(0, 300);
            if (last.session_id) result.session = String(last.session_id).slice(0, 200);
            if (last.resolved_model) result.resolved_model = String(last.resolved_model).slice(0, 300);
            if (last.reported_model) result.reported_model = String(last.reported_model).slice(0, 300);
            if (last.receipt_id) result.receipt_id = String(last.receipt_id).slice(0, 200);
            if (last.disclosure && typeof last.disclosure === 'object') result.disclosure = last.disclosure;
            const usage = last.usage && typeof last.usage === 'object' ? last.usage : {};
            const total = last.total_tokens ?? last.tokens;
            result.tokens = total != null && Number.isFinite(Number(total)) ? Number(total)
                : (Number(usage.input_tokens) || 0) + (Number(usage.output_tokens) || 0);
            const turns = last.num_turns ?? last.turns;
            if (turns != null && Number.isFinite(Number(turns))) result.turns = Number(turns);
            result.steps = job.plan ? log.filter((line) => line.t === 'tool').length : stepsByAttempt.get(last._attempt) || 0;
        }
        // A conductor works in the owner's own folder: its changes are theirs, not a patch for a pull request.
        Object.assign(result, job.kind === 'code' ? await changes(work, startedAt) : { files: [], patch: '', patch_truncated: false });
        if (checkpoints) {
            try {
                checkpoints.capture('final');
                const turns = checkpoints.turns();
                const baseline = checkpoints.entries[0];
                const final = checkpoints.last();
                result.checkpoints = {
                    root: checkpoints.root,
                    count: checkpoints.list().length,
                    refs: checkpoints.list().slice(-20),
                    // The turn diff: one row per turn, with the files the turn wrote split into authored and imported.
                    turns: turns.slice(-20).map((t) => ({ ...t, files: t.files.slice(0, 20), truncated: t.files_total > 20 })),
                    ...(baseline && final ? { turn_diff: checkpoints.diff(baseline, final) } : {}),
                };
            } catch (e) {
                say({ t: 'note', level: 'warning', text: `The checkpoints could not be read back: ${scrub(e.message)}` });
            }
        }
        say({ t: 'step', text: result.files.length ? `${result.files.length} file${result.files.length === 1 ? '' : 's'} changed` : (job.kind === 'conductor' ? 'Turn done' : 'No files changed') });
        // The proof of the change: the tests it reaches, the pages it touched, the diff, and a second model's opinion.
        // It is collected here, in the clone the agent worked in, so the evidence is about this machine's work.
        if (proof && job.kind === 'code') {
            say({ t: 'step', text: 'Collecting the proof' });
            try {
                const collected = await collectProof({
                    cwd: work,
                    files: result.files.map((f) => f.path),
                    adapters: proof,
                    author: { agent: job.agent, model: job.model },
                    spec: job.goal && job.goal.goal ? job.goal.goal : job.prompt,
                    emit: (item) => say({ t: 'proof', kind: item.kind, label: item.label, ok: item.ok, skipped: !!item.skipped, summary: item.summary, family: item.family || null, model: item.model || null }),
                });
                result.proof = { items: collected.items.map((i) => ({ kind: i.kind, label: i.label, ok: i.ok, skipped: !!i.skipped, summary: i.summary, family: i.family || null, model: i.model || null, requested_model: i.requested_model || null, detail: i.shots ? { shots: i.shots.map((s) => shotWithBytes(s, pictures)) } : (i.kind === 'diff' ? { files: i.files, stats: i.stats } : null) })), outcome: collected.outcome, review: collected.review || null };
            } catch (e) {
                say({ t: 'note', level: 'warning', text: `The proof could not be collected: ${scrub(e.message)}` });
                result.proof = { items: [], outcome: null };
            }
        }
        // The goal's own check (AL1): the machine runs it in the clone, after the worker's turn, and the result carries
        // the output as evidence. It never decides alone: the independent verifier reads the evidence server-side.
        if (job.goal && job.kind === 'code') {
            say({ t: 'step', text: 'Running the goal check' });
            try {
                const checked = await runCheck(job.goal.check, { cwd: work, fetchImpl });
                const evidence = boundedEvidence(JSON.stringify({
                    check: { kind: checked.kind, value: checked.value, ok: checked.ok, exit_code: checked.exit_code, status: checked.status, ...ending(checked), output: checked.output },
                    summary: answer.slice(0, 4000),
                    files: result.files.slice(0, 200).map((f) => ({ path: f.path, added: f.added, removed: f.removed })),
                    proof: result.proof ? result.proof.items.map((i) => ({ kind: i.kind, label: i.label, ok: i.ok, skipped: !!i.skipped, summary: i.summary })) : null,
                }));
                result.goal = {
                    goal: job.goal.goal,
                    check: job.goal.check,
                    proposal: answer.slice(0, 4000),
                    check_output: checked.output,
                    evidence,
                    checked: { ok: checked.ok, exit_code: checked.exit_code == null ? null : checked.exit_code, status: checked.status == null ? null : checked.status, ...ending(checked), at: checked.at },
                };
                say({ t: 'note', level: checked.ok === false ? 'warning' : 'info', text: `The goal check ${checked.ok === true ? 'passed' : checked.ok === false ? 'did not pass' : 'is for the verifier'}: ${checked.kind} ${checked.value.slice(0, 300)}` });
                if (checked.output) say({ t: 'note', level: 'info', text: `Check output: ${checked.output.slice(-2000)}` });
            } catch (e) {
                result.goal = { goal: job.goal.goal, check: job.goal.check, proposal: answer.slice(0, 4000), check_output: '', evidence: '', error: scrub(e.message) };
                say({ t: 'note', level: 'warning', text: `The goal check could not run: ${scrub(e.message)}` });
            }
        }
        if (job.push && result.ok && result.files.length) {
            say({ t: 'step', text: 'Pushing a new branch' });
            try {
                result.push = await pushBranch(work, job, { env, fetchImpl, base });
            } catch (e) {
                result.push = { pushed: false, reason: scrub(e.message) };
            }
            say({ t: 'step', text: result.push.pushed ? `Pushed ${result.push.branch}` : `Not pushed: ${result.push.reason}` });
        }
    } catch (e) {
        result.error = scrub(e.message);
        say({ t: 'note', text: result.error });
    } finally {
        putBack();
        // Work is kept (a receipt, or the clone held) until it is somewhere else for good: an unfinished attempt's
        // always; a finished one's until it is published (the branch pushed) or its result can rebuild it (a whole
        // patch, no binary file). A finished attempt whose push failed or was not asked for, with a binary file or a
        // patch cut to fit, would otherwise leave its bytes nowhere once the clone goes.
        const finished = !!(result.ok && !result.error);
        const keep = job.kind === 'code' && (!finished || !((result.push && result.push.pushed === true) || reconstructible(result)));
        const what = finished ? 'finished work (not published, and more than its diff can carry)' : 'unfinished work';
        // Whether this attempt's work is accounted for (published or rebuilt from its result, saved or held anew): only
        // then does a held clone it took over go; otherwise that clone is put back under its name, the earlier work whole.
        let accounted = finished && !keep;
        if (job.recovery && !recoveredWork()) {
            // The earlier attempt's work was not picked up, so it still lives only in its receipt or its held clone:
            // that goes on to the next attempt as it came, and this attempt's empty clone never stands in for it.
            const reason = (result.recovered && result.recovered.reason) || 'not restored';
            const name = held ? heldNameOf(job.taskId, held.clone) : null;
            result.recovery = held ? { state: 'pending', reason, ...(name ? { held: name } : {}) } : { state: 'pending', reason, receipt: job.recovery };
            // So does the diff that came beside it (the earlier turns, whole, against the task's start): this attempt
            // changed nothing of its own, and the site's next turn takes the diff from this result, for a job runner
            // that knows no recovery. Without it, one waiting attempt would leave the next one only the bare branch.
            if (job.base_patch && typeof result.patch !== 'string') result.patch = job.base_patch;
        } else if (store && keep && fs.existsSync(path.join(work, '.git'))) {
            if (!job.taskId) {
                // Only a task's own work can be resumed: a job without a task id has nothing to save it for.
                result.recovery = { state: 'off', reason: 'the job names no task, so its work could not be resumed' };
            } else {
                try {
                    // Checkpoints that failed (or never started) are tried once more now, on the commit the agent
                    // started from: the clone is about to go, and this is the last chance to save what is in it.
                    if (!checkpoints) checkpoints = createCheckpoints({ cwd: work, task: job.taskId, run: env.OPENVIBE_JOB_ID || checkpointRun || `run_${started.toString(36)}`, ...(startHead ? { base: startHead } : {}) });
                    // The latest tree, or no receipt: an older checkpoint must never stand in for the work.
                    if (!checkpoints.capture('handoff')) throw new Error('no room for a last checkpoint');
                    result.recovery = { state: 'saved', receipt: checkpoints.saveReceipt(store) };
                    accounted = true;
                    say({ t: 'note', level: 'info', text: `The ${what} is saved for the next attempt (checkpoint ${result.recovery.receipt.n})` });
                } catch {
                    // No receipt: the clone itself is held in the same store, under its task's name, so the next
                    // attempt of the task works in it rather than starting over; the result names it, the site passes
                    // the name on.
                    const name = `${heldPrefix(job.taskId)}${safeName(checkpointRun || env.OPENVIBE_JOB_ID || `run_${started.toString(36)}`)}`;
                    try {
                        if (!startHead) throw new Error('no start commit');
                        await git(['update-ref', HELD_BASE, startHead], { cwd: work });
                        await holdClone(work, store, name);
                        result.recovery = { state: 'pending', reason: 'no durable receipt could be written', held: name };
                        accounted = true;
                        say({ t: 'note', level: 'warning', text: `No receipt could be written for the ${what}; its clone is held on this machine for the next attempt` });
                    } catch {
                        // Nothing of this attempt's own is kept, but the earlier attempt's work still is, where this one
                        // found it: the held clone it took over (put back below), or the receipt it restored, whose
                        // bundle is still in the store. The next attempt picks that up rather than nothing.
                        const earlier = taken ? { held: taken.name }
                            : job.recovery && result.recovered && result.recovered.state === 'restored' ? { receipt: job.recovery } : null;
                        result.recovery = earlier
                            ? { state: 'pending', reason: `this attempt's work could not be saved; the earlier attempt's is still ${taken ? 'held' : 'saved'}`, ...earlier }
                            : { state: 'off', reason: `the ${what} could not be saved or held` };
                        if (earlier) say({ t: 'note', level: 'warning', text: `The ${what} could not be saved or held; the earlier attempt's work goes on to the next attempt` });
                    }
                }
            }
        } else if (recovery.reason && keep) {
            result.recovery = { state: 'off', reason: recovery.reason };
        }
        // Said, never pretended: with recovery off only the bounded patch carries the work on, as without it.
        if (result.recovery && result.recovery.state === 'off') say({ t: 'note', level: 'warning', text: `The ${what} is not kept for the next attempt: ${result.recovery.reason}` });
        if (taken) {
            if (accounted) dropClaim(taken.root, taken.claimed);
            else { try { fs.renameSync(taken.claimed, taken.from); } catch { /* it stays claimed, still whole, and abandoned once this attempt ends */ } }
        }
        // Only now, with the claim gone or put back, does this attempt stop answering for it.
        if (claimLive) claimLive.close();
        result.duration_ms = Date.now() - started;
        fs.rmSync(dir, { recursive: true, force: true });
    }
    result.lines = LINES;
    result.log = sessionLog(log);
    writeResult(result);
    return result;
}

/** The Link's result channel is fd 3; outside a job the result is the last stdout line. */
function resultWriter(emit) {
    return (doc) => {
        const text = JSON.stringify(doc);
        try {
            fs.writeSync(3, text);
        } catch {
            emit(JSON.stringify({ t: 'result_doc', result: doc }));
        }
    };
}

module.exports = { commitLeft, headOf, changeRequest, changeUrl, placeImport, systemBrief, briefPrompt, CONDUCTOR_AGENTS, conductorMcpLauncher, opencodeConfig, gitAuthFor, credentialFor, giteaHosts, pushForge, cloneProblem, runJob, parseArgs, compact, sessionLog, stepInput, resultWriter, scrub, githubRepo, pushTarget, jobEnv, localGitSource, ENV_NAMES, JOB_PROTOCOL, codesToken, conductorMcpConfig, writeAttachments, attachmentPrompt, agentPrompt, jobAttachments };
