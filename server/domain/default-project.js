'use strict';

/**
 * The one default-project ensure a person gets when they start work with no project they may run in (Codes item 72).
 *
 * `coalesced(subject, run)` holds one in-flight ensure per person per app instance, shared by the Account
 * (me-api) and Conductor paths, so overlapping starts on those surfaces — mixed pairs included — mint one
 * project and every task lands in it. Two limits are stated plainly: the guided ensure still lives in
 * server/http/pages.js (frozen by PR #761), so guided overlaps are sequential-only until it joins this
 * coalescer; and separate app instances cannot coalesce in memory — across instances the callers converge on
 * `pickFirst` of the re-list (below), so tasks land in one project even if Network minted a duplicate there.
 *
 * Cleanup hangs off `then(onOk, onErr)`, never a detached `.finally()`: a rejected ensure must reject only
 * the promise its callers hold, not exit the process as an unhandled rejection.
 */
const inflight = new Map();

function coalesced(key, runFn) {
    if (!key) return runFn();
    const pending = inflight.get(key);
    if (pending) return pending;
    const p = (async () => runFn())();
    inflight.set(key, p);
    const cleanup = () => { if (inflight.get(key) === p) inflight.delete(key); };
    p.then(cleanup, cleanup);
    return p;
}

/** The projects a person may run jobs in: owner or admin, not archived. */
const eligible = (list) => (Array.isArray(list) ? list : []).filter((p) => p && ['owner', 'admin'].includes(p.role) && !p.archived_at);

/**
 * The one eligible project every caller converges on: the earliest created (then id), whatever order the
 * list came back in. Archived projects are never picked.
 */
function pickFirst(list) {
    const sorted = [...eligible(list)].sort((a, b) =>
        String(a.created_at || '').localeCompare(String(b.created_at || '')) || String(a.id).localeCompare(String(b.id)));
    return sorted[0] || null;
}

module.exports = { coalesced, eligible, pickFirst };
