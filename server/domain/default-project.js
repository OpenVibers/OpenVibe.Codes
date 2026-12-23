'use strict';

/**
 * The one default-project ensure a person gets when they start work with no project they may run in (Codes item 72).
 *
 * `coalesced(subject, run)` holds one in-flight ensure per person per app instance, shared by the Account
 * (me-api) and Conductor paths, so overlapping starts on those surfaces share one selection or create.
 * Guided still works independently in server/http/pages.js (frozen by PR #761) until it joins this
 * coalescer; and separate app instances cannot coalesce in memory. The same successful list snapshot
 * selects the same project, but the app instances can see different snapshots or create duplicates.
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
const eligible = (list) => (Array.isArray(list) ? list : []).filter((p) =>
    p && typeof p.id === 'string' && p.id.length && ['owner', 'admin'].includes(p.role) && !p.archived_at);

/** Network lists newest first by descending ULID; Guided takes its first eligible row. */
function pickFirst(list) {
    return eligible(list).reduce((first, item) => !first || first.id < item.id ? item : first, null);
}

/** A successful response with no project array is not a successful empty list. */
function projectList(body) {
    if (Array.isArray(body?.projects)) return body.projects;
    throw Object.assign(new Error('Network returned an invalid project list'), { status: 502, invalidProjectList: true });
}

function unavailable(error) {
    return !error.invalidProjectList && !(error instanceof SyntaxError)
        && (error.status == null || error.status >= 500);
}

/**
 * Share only verified results (or the reason a lookup stopped). A caller's legacy fallback must
 * remain outside the shared promise so it cannot become another surface's successful lookup.
 */
async function selectDefault(list, create) {
    let projects;
    try { projects = await list(); } catch (error) { return { error, initialUnavailable: unavailable(error) }; }
    for (let attempt = 0; attempt < 3; attempt++) {
        const project = pickFirst(projects);
        if (project) return { id: project.id };
        let created;
        try { created = await create(); } catch (error) { return { error }; }
        if (typeof created?.id !== 'string' || !created.id) return { error: new Error('Network did not return the created project') };
        let relisted;
        try {
            relisted = await list();
        } catch (error) {
            // A fresh active create acknowledgment is evidence only when the new read was unavailable,
            // not when access was refused, the list was invalid, or we already know this id is ineligible.
            if (unavailable(error) && created.archived_at === null && eligible([created]).length
                && !projects.some(p => p?.id === created.id)) return { id: created.id };
            return { error };
        }
        const newest = pickFirst(relisted);
        if (newest) return { id: newest.id };
        // Only explicit archive evidence justifies trying another create. Absence or loss of
        // eligibility means stop, without submitting or minting a duplicate under uncertainty.
        if (!relisted.some(p => p?.id === created.id && p.archived_at)) {
            return { error: new Error('Network no longer lists the new project as available') };
        }
        projects = relisted;
    }
    return { error: new Error('Network kept archiving the new project') };
}

module.exports = { coalesced, eligible, pickFirst, projectList, selectDefault };
