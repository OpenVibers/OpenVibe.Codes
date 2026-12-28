'use strict';

/**
 * Codes' small GitHub reader (Codes C4b): which repositories a person may pick for a task, and what happened to the
 * pull request a task opened.
 *
 * Two rules shape it. The first is that Codes holds no GitHub account of a person: there is no per-person GitHub link
 * in OpenVibe.Network today, so a repository is searched on GitHub's public repository search, narrowed to the person's
 * own repositories when they have used them here before. The second is that a pull request's state is GitHub's, not
 * Codes': the link comes from the task's own result, and its CI and merge state are read from api.github.com and shown
 * as read, or said not to have been read — never guessed.
 *
 *   createGitHub({ config, store, fetchImpl, log })
 *     search(subject, q)        → { recent, found, problem }: repositories, the person's own first
 *     pullRequest(url)          → { url, state, ci, mergeable, checked_at } or { url, problem }
 *     publicRepo(owner, name)  → one public repository, or null
 *     userRepos(login, q)       → a linked account's public repositories, newest first
 *     writeAccess(repo, { id }) → whether the GitHub account with that stable id can write to owner/name now
 *                               (uncached; false: GitHub said no; null: unavailable now, retried by the caller)
 *     pullRequestState(repo, n) → 'open' | 'merged' | 'closed' now (uncached; null: unread)
 *     pullRequestNow(repo, n)   → { state, head_ref, head_same_repo } now (uncached; null: unread)
 *
 * The optional token (CODES_GITHUB_TOKEN) raises GitHub's limits, and writeAccess needs it (without one the
 * permission is unavailable, so no comment steers or stops a bound worker until it can be read); it is never logged, never in an answer and never sent
 * anywhere but api.github.com.
 */

const { createShip } = require('./ship');

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,38})$/;
const NAME = /^[A-Za-z0-9._-]{1,100}$/;
const PR_URL = /^https:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d{1,10})\/?$/;
const REPO_URL = /^(?:https:\/\/|git@)github\.com[/:]([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/i;
const TTL_MS = 2 * 60_000;
const FAIL_MS = 20_000;
const SEARCH_TTL_MS = 60_000;
const MAX_FOUND = 8;
/** The account kinds GitHub names (users/{id} and a permission record's user); any other value is not an answer. */
const ACCOUNT_TYPES = new Set(['User', 'Bot', 'Organization', 'Mannequin', 'EnterpriseUserAccount']);
/** The collaborator permissions GitHub's permission endpoint names (it reports maintain as write, triage as read):
 *  these may write … */
const WRITE_PERMISSIONS = new Set(['admin', 'write']);
/** … and these may not. Anything else is a malformed answer, so the evidence is unavailable, not a refusal. */
const BELOW_WRITE = new Set(['read', 'none']);
/** GitHub's own error body ({ message: … }): a 404 without it (a proxy's page, an empty body) is not GitHub's word. */
const gitHubSaid = (doc) => Boolean(doc && typeof doc === 'object' && !Array.isArray(doc) && typeof doc.message === 'string');

/** A repository URL as Codes stores it (https, no .git), or null when it is not a GitHub one. */
function githubRepo(url) {
    const m = REPO_URL.exec(String(url || '').trim());
    return m && OWNER.test(m[1]) && NAME.test(m[2]) ? { owner: m[1], name: m[2], url: `https://github.com/${m[1]}/${m[2]}` } : null;
}

/** A pull request URL's parts, or null when it is not one. */
function pullRequestParts(url) {
    const m = PR_URL.exec(String(url || '').trim());
    return m ? { owner: m[1], name: m[2], number: Number(m[3]) } : null;
}

/** The merge state in the words a person reads. */
function mergeWord(pr) {
    if (!pr) return null;
    if (pr.merged) return 'Merged';
    if (pr.state === 'closed') return 'Closed without merging';
    if (pr.draft) return 'Draft';
    if (pr.mergeable === false) return 'Has conflicts';
    if (pr.mergeable_state === 'blocked') return 'Waiting for checks or a review';
    if (pr.mergeable_state === 'behind') return 'Behind its base branch';
    if (pr.mergeable_state === 'clean' || pr.mergeable === true) return 'Ready to merge';
    return 'Open';
}

/** The CI state in the words a person reads, from GitHub's combined commit status. */
function ciWord(status) {
    const state = status && (status.state || status.status);
    return ({ success: 'Passed', failure: 'Failed', error: 'Errored', pending: 'Running' })[state] || null;
}

function createGitHub({ config = {}, store = null, fetchImpl = globalThis.fetch, log = console, ship = null } = {}) {
    // Read at use time: the owner's token from the admin panel (codes.accounts github.token), else CODES_GITHUB_TOKEN.
    const tokenOf = () => String((config.github && config.github.token) || '').trim();
    const cache = new Map();
    const searches = new Map();
    // The host's own deploy signal: the service's /release.json, which `ovhost status` reads too (Codes C9c).
    const deployments = ship || createShip({ config, fetchImpl, log });

    const headers = () => ({
        Accept: 'application/vnd.github+json',
        'User-Agent': 'openvibe-codes',
        ...(tokenOf() ? { Authorization: `Bearer ${tokenOf()}` } : {}),
    });

    async function getJson(path, timeoutMs = 6000) {
        const res = await fetchImpl(`https://api.github.com${path}`, { headers: headers(), signal: AbortSignal.timeout(timeoutMs) });
        const doc = await res.json().catch(() => null);
        return { status: res.status, ok: res.ok, doc };
    }

    /** One public repository, exactly as named (never a private one): null when GitHub does not have it or it is private. */
    async function publicRepo(owner, name, { timeoutMs = 6000 } = {}) {
        if (!OWNER.test(String(owner || '')) || !NAME.test(String(name || ''))) return null;
        const out = await getJson(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`, timeoutMs);
        if (!out.ok || !out.doc || typeof out.doc !== 'object' || out.doc.private) return null;
        return {
            full_name: String(out.doc.full_name || `${owner}/${name}`).slice(0, 140),
            html_url: String(out.doc.html_url || `https://github.com/${owner}/${name}`).slice(0, 300),
            private: false,
            description: out.doc.description ? String(out.doc.description).slice(0, 160) : null,
            updated_at: out.doc.updated_at || null,
        };
    }

    /**
     * A linked GitHub account's repositories, newest first, narrowed by the query. Codes only asks this when
     * OpenVibe.Network has told it the person's GitHub login; without a link there is no account to read.
     */
    async function userRepos(login, q, { limit = 8, timeoutMs = 6000 } = {}) {
        if (!/^[A-Za-z0-9-]{1,39}$/.test(String(login || ''))) return [];
        const out = await getJson(`/users/${encodeURIComponent(login)}/repos?per_page=100&sort=updated`, timeoutMs);
        if (!out.ok || !Array.isArray(out.doc)) return [];
        const asked = String(q || '').trim().toLowerCase();
        return out.doc
            .filter((x) => x && !x.private && x.full_name)
            .map((x) => ({
                full_name: String(x.full_name).slice(0, 140),
                html_url: String(x.html_url || `https://github.com/${x.full_name}`).slice(0, 300),
                private: false,
                description: x.description ? String(x.description).slice(0, 160) : null,
                updated_at: x.updated_at || null,
            }))
            .filter((x) => !asked || `${x.full_name} ${x.description || ''}`.toLowerCase().includes(asked))
            .slice(0, limit);
    }

    /** The person's own repositories used here, newest first (a URL is enough: Codes stored them already). */
    async function recent(subject, limit = MAX_FOUND) {
        if (!store || !subject) return [];
        const rows = await store.db.many(
            `SELECT repo, max(created_at) AS at FROM run_tasks WHERE subject = $1 AND repo LIKE 'https://github.com/%' GROUP BY repo ORDER BY at DESC LIMIT $2`,
            [subject, limit],
        );
        return rows.map((r) => githubRepo(r.repo)).filter(Boolean)
            .map((r) => ({ full_name: `${r.owner}/${r.name}`, url: r.url, recent: true }));
    }

    /**
     * Search: the person's own repositories first (the ones they used here, then GitHub's search for what they typed).
     * A GitHub that does not answer leaves the answers Codes already knows, and says it could not search.
     *
     * The answer is cached for a minute: a person typing the same letters again should not spend GitHub's budget twice.
     */
    async function search(subject, q, { limit = MAX_FOUND } = {}) {
        const query = String(q || '').trim().slice(0, 100);
        const key = `${subject || ''}|${query.toLowerCase()}|${limit}`;
        const hit = searches.get(key);
        if (hit && Date.now() - hit.at < SEARCH_TTL_MS) return hit.value;
        const value = await searchNow(subject, query, limit);
        searches.set(key, { at: Date.now(), value });
        if (searches.size > 200) searches.delete(searches.keys().next().value);
        return value;
    }

    async function searchNow(subject, query, limit) {
        const mine = await recent(subject, limit);
        const found = [];
        let problem = null;
        const qq = query.replace(/[^A-Za-z0-9._/-]+/g, ' ').trim();
        if (qq) {
            const path = `/search/repositories?q=${encodeURIComponent(`${qq} in:name`)}&sort=stars&order=desc&per_page=${limit}`;
            try {
                const out = await getJson(path);
                if (out.ok && out.doc && Array.isArray(out.doc.items)) {
                    for (const item of out.doc.items.slice(0, limit)) {
                        if (!item || !item.full_name || item.private) continue;
                        found.push({
                            full_name: String(item.full_name).slice(0, 140),
                            url: String(item.html_url || `https://github.com/${item.full_name}`).slice(0, 300),
                            description: item.description ? String(item.description).slice(0, 160) : null,
                            updated_at: item.updated_at || null,
                            stars: Number(item.stargazers_count) || 0,
                        });
                    }
                } else {
                    problem = {
                        status: out.status === 403 || out.status === 429 ? 429 : 502,
                        detail: out.status === 403 || out.status === 429
                            ? 'GitHub limits how many searches one address may make; the repositories you used here still work'
                            : `GitHub answered ${out.status} for the search`,
                    };
                }
            } catch (e) {
                problem = { status: 503, detail: `GitHub did not answer: ${String(e && e.message).slice(0, 120)}` };
            }
        }
        // The person's own repositories that match what they typed come first, then GitHub's public answer.
        const asked = query.toLowerCase();
        const own = mine.filter((r) => !asked || r.full_name.toLowerCase().includes(asked));
        const seen = new Set(own.map((r) => r.full_name.toLowerCase()));
        const rest = found.filter((r) => !seen.has(r.full_name.toLowerCase()));
        return { q: query, recent: mine, found: [...own, ...rest].slice(0, limit), problem };
    }

    /**
     * A pull request's state, as GitHub has it now. Cached for two minutes (a failure for twenty seconds), so a page a
     * person reloads does not spend GitHub's budget. Never throws: a read that failed is a problem, and the page shows
     * the link without the state.
     */
    async function pullRequest(url) {
        const parts = pullRequestParts(url);
        if (!parts) return { url: String(url || ''), problem: { status: 422, detail: 'that is not a GitHub pull request' } };
        const key = `${parts.owner}/${parts.name}#${parts.number}`;
        const hit = cache.get(key);
        if (hit && Date.now() - hit.at < (hit.problem ? FAIL_MS : TTL_MS)) return hit.value;
        let value;
        try {
            const pr = await getJson(`/repos/${parts.owner}/${parts.name}/pulls/${parts.number}`);
            if (!pr.ok || !pr.doc || typeof pr.doc !== 'object') {
                value = { url, problem: { status: pr.status === 404 ? 404 : 502, detail: pr.status === 404 ? 'GitHub has no such pull request (a private repository needs its own access)' : `GitHub answered ${pr.status}` } };
            } else {
                const doc = pr.doc;
                let ci = null;
                const sha = doc.head && doc.head.sha ? String(doc.head.sha) : null;
                if (sha && /^[0-9a-f]{7,40}$/i.test(sha)) {
                    const status = await getJson(`/repos/${parts.owner}/${parts.name}/commits/${sha}/status`);
                    if (status.ok && status.doc) ci = ciWord(status.doc);
                }
                value = {
                    url, number: parts.number, owner: parts.owner, name: parts.name,
                    state: doc.merged ? 'merged' : (doc.state === 'closed' ? 'closed' : 'open'),
                    merge: mergeWord(doc),
                    merged: !!doc.merged,
                    merge_commit_sha: doc.merge_commit_sha ? String(doc.merge_commit_sha).slice(0, 40) : null,
                    head_sha: sha && /^[0-9a-f]{40}$/i.test(sha) ? sha.toLowerCase() : null,
                    ci,
                    title: doc.title ? String(doc.title).slice(0, 200) : null,
                    branch: doc.head && doc.head.ref ? String(doc.head.ref).slice(0, 120) : null,
                    base: doc.base && doc.base.ref ? String(doc.base.ref).slice(0, 120) : null,
                    // CI, merge, then the deploy the host reports for the service this repository builds.
                    deploy: await deployments.deployOf({ repo: `${parts.owner}/${parts.name}`, mergeCommitSha: doc.merge_commit_sha || null, merged: !!doc.merged }),
                    checked_at: new Date().toISOString(),
                };
            }
        } catch (e) {
            log.warn(`[Codes] pull request ${key} could not be read: ${String(e && e.message).slice(0, 160)}`);
            value = { url, problem: { status: 503, detail: 'GitHub did not answer, so its state is not shown' } };
        }
        cache.set(key, { at: Date.now(), value, problem: !!value.problem });
        if (cache.size > 500) cache.delete(cache.keys().next().value);
        return value;
    }

    /** owner and name of an "owner/name" slug, or null. */
    const repoParts = (repo) => {
        const m = /^([^/]+)\/([^/]+)$/.exec(String(repo || ''));
        return m && OWNER.test(m[1]) && NAME.test(m[2]) ? { owner: m[1], name: m[2] } : null;
    };

    /**
     * Whether a GitHub account can write to the repository now (permission admin or write; GitHub reports maintain as
     * write), read from GitHub on every call and never cached: a comment's author_association names a relation (an
     * org member, a read-only collaborator), not current write access.
     *
     * The account is its stable numeric id. A login is not an identity (it can be renamed and claimed by someone
     * else), so GitHub is first asked who that id is now (GET /user/{id}), and the permission is read for that
     * account's current login, whose record must carry the same id again.
     *
     * → true: a person (type User) with admin or write. false only when GitHub answered and that is final: no such
     * account (GitHub's own 404 on the id), another kind of account (Bot, Organization), or a permission GitHub names
     * below write (read, none). null when the evidence is unavailable now: no token, a refused or rate-limited
     * request (401/403/429), a server error, no answer, a malformed answer (a 404 without GitHub's error body, an account
     * or record without its type, a permission GitHub does not name), the permission hidden from the token (404 for an
     * account that exists), or a login that changed between the two reads. A caller retries null later and never reads
     * it as "yes" or as "no": only an answer GitHub gave, in full, is a refusal.
     */
    async function writeAccess(repo, { id, timeoutMs = 6000 } = {}) {
        const parts = repoParts(repo);
        if (!parts || !Number.isSafeInteger(id) || id <= 0) return false;
        if (!tokenOf()) return null;
        try {
            const who = await getJson(`/user/${id}`, timeoutMs);
            if (who.status === 404) return gitHubSaid(who.doc) ? false : null;
            const user = who.ok && who.doc && typeof who.doc === 'object' ? who.doc : null;
            if (!user || user.id !== id || typeof user.login !== 'string' || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(user.login)) return null;
            if (!ACCOUNT_TYPES.has(user.type)) return null;
            if (user.type !== 'User') return false;
            const out = await getJson(`/repos/${encodeURIComponent(parts.owner)}/${encodeURIComponent(parts.name)}/collaborators/${encodeURIComponent(user.login)}/permission`, timeoutMs);
            if (!out.ok || !out.doc || typeof out.doc !== 'object' || typeof out.doc.permission !== 'string') return null;
            const named = out.doc.user && typeof out.doc.user === 'object' ? out.doc.user : null;
            if (!named || named.id !== id || !ACCOUNT_TYPES.has(named.type)) return null;
            if (named.type !== 'User') return false;
            if (WRITE_PERMISSIONS.has(out.doc.permission)) return true;
            return BELOW_WRITE.has(out.doc.permission) ? false : null;
        } catch (e) {
            log.warn(`[Codes] write access on ${parts.owner}/${parts.name} could not be read: ${String(e && e.message).slice(0, 160)}`);
            return null;
        }
    }

    /**
     * A pull request now, read from GitHub uncached: its state ('open', 'merged' or 'closed' without merging), the branch
     * it merges (head_ref) and whether that branch lives in the PR's own repository (head_same_repo: false for a fork, a
     * deleted head repository or an answer without both repositories).
     * → null when it could not be read (any failure, a malformed answer); a caller treats null as "not verified".
     */
    async function pullRequestNow(repo, number, { timeoutMs = 6000 } = {}) {
        const parts = repoParts(repo);
        if (!parts || !Number.isInteger(number) || number <= 0) return null;
        try {
            const out = await getJson(`/repos/${encodeURIComponent(parts.owner)}/${encodeURIComponent(parts.name)}/pulls/${number}`, timeoutMs);
            if (!out.ok || !out.doc || typeof out.doc !== 'object' || !['open', 'closed'].includes(out.doc.state)) return null;
            const state = out.doc.merged === true || out.doc.merged_at ? 'merged' : out.doc.state;
            const head = out.doc.head && typeof out.doc.head === 'object' ? out.doc.head : null;
            const base = out.doc.base && typeof out.doc.base === 'object' ? out.doc.base : null;
            const idOf = (side) => (side && side.repo && typeof side.repo === 'object' && Number.isSafeInteger(side.repo.id) ? side.repo.id : null);
            return {
                state,
                head_ref: head && typeof head.ref === 'string' && head.ref ? head.ref : null,
                head_same_repo: idOf(head) !== null && idOf(head) === idOf(base),
            };
        } catch (e) {
            log.warn(`[Codes] pull request ${parts.owner}/${parts.name}#${number} could not be read: ${String(e && e.message).slice(0, 160)}`);
            return null;
        }
    }

    /** A pull request's state now ('open' | 'merged' | 'closed'), or null when it could not be read (pullRequestNow). */
    async function pullRequestState(repo, number, opts = {}) {
        const now = await pullRequestNow(repo, number, opts);
        return now ? now.state : null;
    }

    /**
     * GitHub's code search over named repositories at their default branch, with Codes' own token (GitHub searches code
     * only for a signed-in caller): → { total, items: [{ repository, path, url }] }. `term` is a name or a word that
     * the caller checked already; it is searched as one quoted phrase. A refusal or no answer throws ({ status }).
     */
    async function searchCode(term, repos, { timeoutMs = 8000 } = {}) {
        if (!tokenOf()) throw Object.assign(new Error('Codes has no GitHub token to search with'), { status: 401 });
        const names = repos.filter((r) => /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(r));
        const q = [`"${String(term).replace(/"/g, '')}"`, ...names.map((r) => `repo:${r}`)].join(' ');
        const out = await getJson(`/search/code?q=${encodeURIComponent(q)}&per_page=30`, timeoutMs);
        if (!out.ok || !out.doc || !Array.isArray(out.doc.items)) throw Object.assign(new Error(`GitHub's code search answered ${out.status}`), { status: out.status });
        const items = out.doc.items.filter((i) => i && i.repository && names.includes(i.repository.full_name) && typeof i.path === 'string')
            .map((i) => ({ repository: i.repository.full_name, path: i.path.slice(0, 300), url: /^https:\/\/github\.com\//.test(i.html_url || '') ? String(i.html_url).slice(0, 500) : null }));
        return { total: Number(out.doc.total_count) || items.length, items };
    }

    /** One file of a repository at its default branch, as text (cut at a megabyte), or null when it cannot be read. */
    async function fileText(repo, path, { timeoutMs = 8000 } = {}) {
        try {
            const res = await fetchImpl(`https://api.github.com/repos/${repo.split('/').map(encodeURIComponent).join('/')}/contents/${path.split('/').map(encodeURIComponent).join('/')}`,
                { headers: { ...headers(), Accept: 'application/vnd.github.raw' }, signal: AbortSignal.timeout(timeoutMs) });
            return res.ok ? (await res.text()).slice(0, 1_000_000) : null;
        } catch { return null; }
    }

    return { search, pullRequest, recent, githubRepo, pullRequestParts, publicRepo, userRepos, writeAccess, pullRequestState, pullRequestNow, searchCode, fileText };
}

module.exports = { createGitHub, githubRepo, pullRequestParts, mergeWord, ciWord, MAX_FOUND };
