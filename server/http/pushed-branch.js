'use strict';
/**
 * Where a task's work went when it was pushed, for the pages that show it (chat.js's result card, c4.js's Changes and
 * Pull request panels, run.js's result).
 *
 * The runner (harness/job.js pushBranch, pushForge) pushes the branch first and asks for the pull request after it. When
 * that ask fails, the work is still on the branch: the pages say so and link to it, and on GitHub to the branch's
 * compare view, which shows its patch and opens the pull request from it. A result without a file list (an older
 * release's, one cut on its way back, one a later turn wrote over) never reads as "changed no files" while it says
 * a branch was pushed (config-agent-1205: the branch held the exact patch and the page said nothing changed).
 *
 * The result comes back from the person's machine, so only what it proves is used: a pushed branch with a name, an
 * https link, and a GitHub compare address built from that link's own owner and name, never from the words around it.
 *
 *   pushedBranch(result) → { branch, href, compare, open } | null
 *     branch   the branch name
 *     href     its https page, or null
 *     compare  GitHub's compare view of it against the branch the task started from (its patch), or null
 *     open     the same view ready to open the pull request, or null
 */
const BRANCH_PAGE = /^https:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9._-]{0,38}))\/([A-Za-z0-9._-]{1,100})\/tree\/[^\s?#]+$/;
const REF = /^(?!.*\.\.)(?!\/)(?!.*\/$)[A-Za-z0-9._/-]{1,200}$/;

const asObject = (v) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    if (typeof v === 'string') { try { const p = JSON.parse(v); return p && typeof p === 'object' && !Array.isArray(p) ? p : null; } catch { return null; } }
    return null;
};
const https = (v) => {
    if (typeof v !== 'string' || v.length > 2000) return null;
    try { return new URL(v).protocol === 'https:' ? v : null; } catch { return null; }
};
/** A ref in a compare path: each part escaped, its slashes kept (GitHub reads `compare/main...openvibe-codes/x`). */
const part = (ref) => ref.split('/').map(encodeURIComponent).join('/');

function pushedBranch(result) {
    const r = asObject(result);
    const push = r && asObject(r.push);
    if (!push || push.pushed !== true || typeof push.branch !== 'string' || !REF.test(push.branch)) return null;
    const branch = push.branch;
    const href = https(push.branch_url);
    const m = href ? BRANCH_PAGE.exec(href) : null;
    const base = typeof r.base === 'string' && REF.test(r.base) && r.base !== 'HEAD' ? r.base : null;
    // A follow-up pushes onto the branch it started from: there is nothing to compare it with.
    const compare = m && base !== branch ? `https://github.com/${m[1]}/${m[2]}/compare/${base ? `${part(base)}...` : ''}${part(branch)}` : null;
    return { branch, href, compare, open: compare ? `${compare}?expand=1` : null };
}

module.exports = { pushedBranch };
