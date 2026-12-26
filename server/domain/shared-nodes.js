'use strict';
/**
 * OpenVibe's shared nodes for coding tasks (plan new 269): the machines in CODES_SHARED_NODES (OpenVibe.Bot device ids,
 * `dev_…`) that run a person's task when they have no machine of their own, inside the daily free minutes.
 *
 * Off by default. It is on only when all three are set: CODES_SHARED_PLACEMENT=1, CODES_FREE_MINUTES_DAILY above 0
 * and at least one shared node. So a shared node never takes a task unless the daily limit is configured too.
 *
 * A task placed here is pinned to one shared node: Run runs it there and nowhere else, so every minute lands on a node
 * the limit counts. Run is never asked to choose among OpenVibe's machines by itself.
 *
 *   createSharedNodes({ config })
 *     enabled           → whether tasks may be placed on a shared node
 *     has(node)         → whether this device id is one of the shared nodes (and placement is on)
 *     pick(subject)     → the shared node for this person, the same one each time; null when off
 *     trustFor(node)    → the trust classes a Run job pinned to `node` names (platform.workload-requirements@1)
 */
const DEVICE = /^dev_[0-9A-HJKMNP-TV-Z]{26}$/;

function createSharedNodes({ config } = {}) {
    const free = (config && config.freeMinutes) || {};
    const nodes = [...new Set((Array.isArray(free.nodes) ? free.nodes : []).filter((n) => DEVICE.test(String(n))))];
    const enabled = !!(config && config.run && config.run.sharedPlacement) && Number(free.daily) > 0 && nodes.length > 0;
    const has = (node) => enabled && nodes.includes(String(node || ''));
    /** One node per person, spread by a stable hash, so a person's turns land where the last one ran. */
    function pick(subject) {
        if (!enabled || !subject) return null;
        let h = 0;
        for (const ch of String(subject)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
        return nodes[h % nodes.length];
    }
    /** A shared node is OpenVibe's own machine (first-party); the person's own machines stay allowed as before. */
    const trustFor = (node) => (has(node) ? ['user-owned', 'first-party'] : ['user-owned']);
    return { enabled, nodes: enabled ? nodes : [], has, pick, trustFor };
}

module.exports = { createSharedNodes };
