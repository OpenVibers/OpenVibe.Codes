'use strict';
/**
 * Codes fetches no URL anyone typed (roadmap WS-R task 5, the SSRF class). The values a caller can hand Codes (a
 * routing request's requirements, sign-in's next=, the developer console's old addresses that now redirect) are read
 * or echoed into a redirect, never requested: every outbound request of the process is recorded while requests full
 * of internal addresses in every spelling go through them, and none may go to any of them. And a ratchet: every file
 * in server/ that makes an outbound request itself is on a reviewed list with where it goes.
 *
 *   node test/security-ssrf.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const outbound = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (url, opts) => { outbound.push(String((url && url.url) || url)); return realFetch(url, opts); };

const { boot, check, done } = require('./helpers/boot');

const PROBE = '/ssrf-probe-path';
const INTERNAL = [`http://127.0.0.1:3000${PROBE}`, `http://2130706433${PROBE}`, `http://0x7f000001${PROBE}`, `http://[::1]${PROBE}`, `http://[::ffff:127.0.0.1]${PROBE}`,
    `http://169.254.169.254/latest/meta-data${PROBE}`, `http://10.0.0.1${PROBE}`, `http://localhost:4001${PROBE}`, `file:///etc/passwd${PROBE}`, `gopher://127.0.0.1:6379/_x${PROBE}`];

(async () => {
    const t = await boot();
    const dev = t.network.addUser('dev');
    await check('routing requests, sign-in and the moved addresses full of internal URLs are never fetched', async () => {
        for (const u of INTERNAL) {
            await t.get('/api/v1/harnesses/route', { as: dev, json: { task: 'edit', requirements: { capabilities: [u], url: u, endpoint: u } } });
            await t.get(`/auth/login?next=${encodeURIComponent(u)}`);
            await t.get(`/projects?url=${encodeURIComponent(u)}`);
            await t.get(`/tools/webhooks?url=${encodeURIComponent(u)}`);
            await t.get('/api/v1/releases', { method: 'POST', json: { url: u } });
        }
        const hit = outbound.filter((u) => u.includes(PROBE));
        assert.deepStrictEqual(hit, [], 'Codes fetched a URL a caller typed');
    });

    await check('ratchet: every file that makes an outbound request itself is reviewed', () => {
        const REVIEWED = {
            'server/auth/keys.js': 'no request itself; openvibe-sdk/auth fetches the JWKS',
            'server/auth/sso.js': 'Network OAuth token and revoke (configured)',
            'server/auth/keys.js': 'no request itself; openvibe-sdk/auth fetches the JWKS',
            'server/data/model-directory.js': 'OpenVibe.AI\'s model directory (config.ai.internalUrl, the configured AI base) at the fixed path /api/v1/exchange/directory, unauthenticated, 20 s timeout',
            'server/domain/forge.js': 'OpenVibe Git API (CODES_GIT_INTERNAL_URL, configured loopback) with Codes\' own Network service token (audience openvibe.git); paths built from validated owner/name, the person named in X-OV-Subject',
            'server/domain/actor-tasks.js': 'OpenVibe.Actor API (CODES_ACTOR_INTERNAL_URL, configured loopback) with Codes\' own Network service token (audience openvibe.actor); fixed paths /api/v1/tasks and /api/v1/tasks/<tsk_ ULID>, the person named in X-OV-Subject (plan §AD.22)',
            'server/domain/agent-copilot.js': 'OpenVibe.Chat (the configured Chat base) with Codes\' own Network service token, for the owner\'s Co-pilot room: the digest, the poll and the answer line; the room id is the stream\'s own id, never a URL from a person',
            'server/http/home.js': 'OpenVibe Git\'s public repository list (CODES_GIT_INTERNAL_URL, configured loopback) for the home page; no token',
            'server/domain/run-client.js': 'OpenVibe.Run (CODES_RUN_URL, configured) and the Network token endpoint; job ids only, never a URL from a person',
            'server/domain/bench-publisher.js': 'OpenVibe.Bench (CODES_BENCH_URL, configured) run publishing and the Network token endpoint; artifact URLs use the configured render origin',
            'server/domain/races.js': 'OpenVibe.Bench (CODES_BENCH_URL, configured) POST /api/v1/matches with Codes\' Network service token (audience openvibe.bench, bench.judgement.cast) and the Network token endpoint; the match body carries the race\'s stored repository, never a URL from a person that is fetched',
            'server/http/agent-view.js': 'OpenVibe.Live (the configured Live base) with the signed-in person\'s own Network token: their own agent streams, a view ticket, the frame, pause, curtain, mute and end; stream ids from Live\'s own answer, URL-encoded; no URL from a person',
            'server/domain/agent-copilot.js': 'OpenVibe.Chat (OV_CHAT_URL/config, configured) with Codes\' own service token for the room digest, answer and poll, and OpenVibe.Live for the state, copilot-ready and step calls; the stream id must be ags_<ULID> and is URL-encoded; no URL from a person or a chat line',
            'server/http/run.js': 'Network projects API (configured) with the viewer\'s token, and the Run job stream URL run-client.js builds on its own base',
            'server/http/home.js': 'OpenVibe Git\'s public repository list (CODES_GIT_INTERNAL_URL, configured loopback) for the home page; no token',
            'server/http/me-api.js': 'Network projects API (configured) with the viewer\'s token, for the user task API; no URL from a person',
            'server/http/spare-page.js': 'Network projects API (OV_NETWORK_INTERNAL_URL, configured) with the viewer\'s token, for the project spare usage runs in; no URL from a person',
            'server/http/tasks-api.js': 'OpenVibe.Bench (CODES_BENCH_URL, configured), Network projects API (configured) with the verified user token; benchmark ids and task ids are URL-encoded, no URL from a person',
            'server/http/pages.js': 'Network projects API (configured) for Improve OpenVibe project creation; OpenVibe Git repo read (CODES_GIT_INTERNAL_URL) for repo details; no URL from a person',
            'server/domain/staff.js': 'OpenVibe.Network (OV_NETWORK_INTERNAL_URL, configured) GET /api/v1/staff/moderators with Codes\' own service token: who is staff now; a fixed path, no URL from a person',
            'server/domain/connections.js': 'OpenVibe.AI (CODES_AI_URL, configured) for a person\'s own keys: the credential routes and the two model endpoints, with the provider and the subject as path segments; no URL from a person',
            'server/domain/ai-catalog.js': 'OpenVibe.AI (CODES_AI_URL, configured) GET /v1/models with Codes\' own Network service token: the base is the operator-set AI address and the path is fixed; no URL from a person or a developer',
            'server/domain/goal-verifier.js': 'OpenVibe.AI (CODES_AI_URL, configured) POST /v1/chat/completions, or /v1/messages on a 404, for the independent goal verifier: the operator-set base and fixed paths only, never a URL from a person or a developer',
            'server/media.js': 'OpenVibe.Media\'s objects API (CODES_MEDIA_URL, configured) with Codes\' Network service token, and the presigned upload URL Media itself answers for that object; never a URL from a person or a model',
            'server/domain/run-tokens.js': 'OpenVibe.Network\'s token endpoint (OV_NETWORK_INTERNAL_URL, configured) for a run token; no URL from a person',
            'server/domain/machines.js': 'OpenVibe.Network (OV_NETWORK_INTERNAL_URL, configured) /api/v1/me/nodes with the person\'s own session token: their machines and a revoke; the path id is checked against a lnk_ shape, never a URL from a person',
            'server/domain/conductor.js': 'OpenVibe.Network\'s projects API (OV_NETWORK_INTERNAL_URL, configured) with the person\'s own token, for the project a conductor runs in; and the Run job stream URL run-client.js builds on its own base. No URL from a person',
            'server/domain/memory.js': 'OpenVibe.AI (CODES_AI_INTERNAL_URL, configured) /api/v1/memory with the person\'s own session token: their own notes, their profile and their read log. The base is the configured address, the path is fixed, and a note id is checked against a mem_ shape before it goes in a path; no URL from a person',
            'server/http/memory-share.js': 'OpenVibe.AI (CODES_AI_INTERNAL_URL, configured) /api/v1/memory-store/{id}/share with the person\'s own session token: the configured base, the fixed share path and the id from the API route; a JSON body is forwarded as-is, never a URL from a person',
            'server/domain/knowledge.js': 'OpenVibe.Network\'s projects API (OV_NETWORK_INTERNAL_URL, configured) with the person\'s own token, to read the teams a knowledge row may be shared with; the path is fixed and no URL from a person is fetched',
            'server/sharing.js': 'the configured Network internal base (OV_NETWORK_INTERNAL_URL) for the token endpoint, identity lookups and one notification push, and the configured Events URL (CODES_EVENTS_URL); share refs are the sharing system\'s own kind/id strings, never a URL from a person (test/sharing.test.js)',
            'server/domain/issue-tickets.js': 'api.github.com only, at fixed paths: a watched repository, its open issues with the watch\'s label, and one issue\'s events. The owner/name passed REPO_RE when the person added the watch (no .., no host), the label is a URL-encoded query value and the issue number an integer from GitHub\'s own answer; Codes\' configured GitHub token, never the person\'s.',
            'server/domain/github.js': 'api.github.com only, at fixed paths: the public repository search and a pull request\'s state. The owner/name/number come from a Codes-stored task result and are checked against GitHub\'s id shapes before they are put in a path',
            'server/domain/github-learning.js': 'api.github.com fixed search, repository, README, contents and release paths using validated GitHub owner/name and allowlisted file names; the configured Exchange origin for bounded analysis with a capped run token; no URL from a repository is fetched',
            'server/domain/fleet.js': 'OpenVibe.Bot (CODES_BOT_INTERNAL_URL, configured) /api/v1/machines with the person\'s own session token: their machines and the fleet their Nodes reported; the path is fixed, never a URL from a person',
            'server/domain/ship.js': 'the service\'s own GET <publicOrigin>/release.json and api.github.com\'s compare, both at fixed paths: the origin is the contracts\' service manifest, never a URL from a person; the shas are checked hex',
            'server/events-consumer.js': 'OpenVibe.Events subscriptions (EVENTS_URL, configured) at boot; no URL from a person',
            'server/report.js': 'OpenVibe.Report (OV_REPORT_INTERNAL_URL, configured) for the report of a finished task, and the Network token endpoint (OV_NETWORK_INTERNAL_URL, configured) for the Codes service token; the paths are fixed, no URL from a person',
            'server/domain/repo-picker.js': 'the owner\'s custom source URL (https, with {q}) is the only URL a person influenced: it is fetched with openvibe-shared/egress assertPublicUrl and safeLookup at every hop, https only, no credentials, a capped body; the built-in sources go to the configured OpenVibe Git (forge.js) and api.github.com at fixed paths from a validated owner/name, never a URL from a person',
            'server/owner-inputs-tests.js': 'the admin panel\'s Test button for the owner\'s keys, owner-only (codes.config.manage): fixed origins only (api.github.com/rate_limit, github.com/login/oauth/access_token, registry.npmjs.org/-/whoami) ; one read-only call each, never a URL from a person',
            'server/events/outbox.js': 'OpenVibe.Events publish (EVENTS_URL, configured) of fixed codes.task.* payloads; no URL from a person',
            'server/data/public-updates.js': 'the configured Network base (config.networkUrl) public changelog feed at the fixed path /api/v1/changelog?service=codes&limit=50 for the /updates page; no URL from a person',
        };
        const root = path.join(__dirname, '..');
        const found = [];
        const walk = (dir) => {
            for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
                const f = path.join(dir, e.name);
                if (e.isDirectory()) walk(f);
                else if (e.name.endsWith('.js')) {
                    const src = fs.readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
                    if (/(^|[^.\w])(fetch|fetchImpl)\(|\bhttps?\.(get|request)\(|new WebSocket\(|require\(['"](axios|got|node-fetch|undici)['"]\)/m.test(src)) found.push(path.relative(root, f));
                }
            }
        };
        walk(path.join(root, 'server'));
        assert.ok(found.includes('server/auth/sso.js'), `the scan finds the known site (${found.join(', ')})`);
        assert.deepStrictEqual(found.filter((f) => !REVIEWED[f]).sort(), [], 'a new outbound request site: a developer-chosen URL goes through openvibe-shared/egress; then add the file here with where it goes');
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
