'use strict';
const { esc } = require('../render/html');

// Presentation only. A public report is not permission to pin or start a task.
function officialReadiness(agents, nodes, now = Date.now()) {
    const official = nodes?.filter((n) => n?.official === true);
    const empty = official ? 'No official machines listed' : 'Official readiness unavailable';
    const rows = [];
    for (const n of official || []) {
        const report = n.agent_readiness;
        const at = Date.parse(report?.checked_at);
        const fresh = Number.isFinite(at) && at <= now && now - at <= 5 * 60_000;
        const byId = new Map((Array.isArray(report?.agents) ? report.agents : [])
            .filter((a) => typeof a?.agent === 'string').map((a) => [a.agent, a]));
        for (const { id, name } of agents) {
            const a = byId.get(id) || (id === 'claude-code' ? byId.get('claude') : null);
            const why = n.online === false ? 'Machine offline' : n.online !== true ? 'Connection unknown'
                : a?.why || report?.why || (!Number.isFinite(at) || at > now ? 'Not checked yet'
                    : !fresh ? 'Not checked in the last 5 minutes' : a?.ready !== true ? 'Not checked yet' : null);
            rows.push(`<option data-agent="${esc(id)}"${why ? ' disabled' : ''}>${esc(name)} · ${esc(n.name || 'Official machine')} · ${esc(why || 'Ready')}</option>`);
        }
    }
    return `<label class="ch-pick ch-for-agents" title="Last reported readiness; this does not place work"><span class="ch-sr">Official machines</span><select data-ch-official aria-label="Official machines by agent, for reference"><option value="">${rows.length ? 'View readiness' : empty}</option>${rows.join('')}</select></label>`;
}
module.exports = { officialReadiness };
