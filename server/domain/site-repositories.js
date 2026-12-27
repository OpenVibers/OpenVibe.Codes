'use strict';
/**
 * Which repository draws a site, from openvibe-contracts' service register. Only a name in it is ours: a member's own site
 * (a name under openvibe.website, or their own domain) is theirs, and nobody here changes it.
 */
const { services } = require('openvibe-contracts');

// Sites a service serves beside the ones its manifest names.
const ALSO = { 'openvibe.expert': 'OpenVibers/OpenVibe.Actor', 'openvibe.finance': 'OpenVibers/OpenVibe.Finance', 'openvibe.markets': 'OpenVibers/OpenVibe.Markets' };
let map = null;

function repositoryOf(url) {
    if (!map) map = new Map([...Object.entries(ALSO), ...Object.values(services.manifests).flatMap((s) => (s.domains || []).map((d) => [d, s.repository || null]))]);
    try { return map.get(new URL(String(url)).hostname.replace(/^www\./, '')) || null; } catch { return null; }
}
module.exports = { repositoryOf };
