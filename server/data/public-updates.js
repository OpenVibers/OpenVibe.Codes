'use strict';
// Public feed only: bounded wait, five-minute cache, and the last good response on failure.
// A line links to our own code: OpenVibe.Git (git.openvibe.codes, where the changelog links since the forge moved) or
// GitHub. Only github.com was accepted until 12-09, so every entry was dropped and /updates said the feed was down
// (UI note #46).
const OUR_CODE = /^https:\/\/(?:git\.openvibe\.codes|github\.com)\/OpenVibers\//;
function createPublicUpdates({ base, fetchImpl = globalThis.fetch }) {
    let cached = [], expires = 0, pending = null;
    return async function updates() {
        if (Date.now() < expires) return cached;
        if (pending) return pending;
        pending = (async () => {
            try {
                const response = await fetchImpl(`${base}/api/v1/changelog?service=codes&limit=50`, { signal: AbortSignal.timeout(2000), headers: { Accept: 'application/json' } });
                if (response.ok) {
                    const data = await response.json();
                    if (Array.isArray(data.entries)) cached = data.entries.filter(e => typeof e.subject === 'string' && OUR_CODE.test(e.url || '')).slice(0, 50);
                }
            } catch { /* The public page still renders the last successful feed. */ }
            expires = Date.now() + 300000;
            return cached;
        })().finally(() => { pending = null; });
        return pending;
    };
}
module.exports = { createPublicUpdates, OUR_CODE };
