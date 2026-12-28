'use strict';
/**
 * Who is on our staff, asked of OpenVibe.Network, which owns the roles (ADR-022).
 *
 *   createStaff({ config }).of(subject)   → { subject, name, role, owner, since, can(capability) } | null
 *
 * A token is not enough here: the Companion's carries no role on purpose, and a session's keeps an old one until it runs
 * out. So the list is asked for (GET /api/v1/staff/moderators, Codes' own service token with network.staff.read) and kept
 * for KEEP_MS: a role taken away ends access within that time. When Network does not answer, nobody is staff: `of` throws
 * an error with status 503, and an old list is never used in its place.
 */
const { createServiceTokenClient } = require('openvibe-sdk/auth');

const KEEP_MS = 5000;
/**
 * `role_since`: when the person was given the role they hold now (ms or an ISO time), or null when Network does not say.
 * A look at the list now and then cannot see a role taken away and given back in between; this can.
 */
const sinceOf = (v) => {
    const t = typeof v === 'number' ? v : typeof v === 'string' && v ? Date.parse(v) : NaN;
    return Number.isSafeInteger(t) && t > 0 ? t : null;
};

function createStaff({ config, fetchImpl = (...a) => fetch(...a), now = Date.now, tokens = null } = {}) {
    const oauth = config.oauth || {}, base = String(config.networkInternalUrl || '').replace(/\/+$/, '');
    const auth = tokens || (oauth.clientSecret && base
        ? createServiceTokenClient({ tokenUrl: `${base}/oauth/token`, clientId: oauth.clientId, clientSecret: oauth.clientSecret, audience: 'openvibe.network', scope: 'network.staff.read' }) : null);
    let kept = null, asking = null;
    const unknown = (why) => Object.assign(new Error(`Network did not say who is staff: ${why}`), { status: 503, code: 'staff.unavailable' });

    async function ask() {
        if (!auth) throw unknown('Codes has no service sign-in');
        let res, body;
        try {
            res = await fetchImpl(`${base}/api/v1/staff/moderators`, { headers: { ...await auth.authHeaders(), accept: 'application/json' }, signal: AbortSignal.timeout(5000), redirect: 'error' });
            body = res.ok ? await res.json() : null;
        } catch (e) { throw unknown(String(e && e.message).slice(0, 120)); }
        if (res.status === 401 && auth.invalidate) auth.invalidate();
        if (!body || !Array.isArray(body.staff)) throw unknown(`HTTP ${res.status}`);
        const people = new Map();
        for (const s of body.staff) if (s && /^usr_[0-9A-Z]{26}$/.test(String(s.subject))) people.set(s.subject, { subject: s.subject, name: String(s.display_name || s.username || 'staff').slice(0, 80), username: String(s.username || '').slice(0, 80), role: String(s.role || ''), owner: s.is_owner === true, since: sinceOf(s.role_since), caps: new Set(Array.isArray(s.capabilities) ? s.capabilities : []) });
        kept = { at: now(), people };
        return people;
    }
    async function people() {
        if (kept && now() - kept.at < KEEP_MS) return kept.people;
        if (!asking) asking = ask().finally(() => { asking = null; });
        return await asking;
    }
    async function of(subject) {
        const s = (await people()).get(String(subject || ''));
        return s ? { subject: s.subject, name: s.name, username: s.username, role: s.role, owner: s.owner, since: s.since, can: (c) => s.caps.has(c) } : null;
    }
    /** Everybody on the list, for the owner's page of who may send a Workbench note. */
    const all = async () => [...(await people()).values()].map((s) => ({ subject: s.subject, name: s.name, owner: s.owner, since: s.since, can: (c) => s.caps.has(c) }));
    return { of, all, forget() { kept = null; } };
}

module.exports = { createStaff, KEEP_MS };
