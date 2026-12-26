'use strict';
/**
 * The task bridge as MCP tools (plan new 268; server/domain/task-bridge.js): a person's own harness (Hermes, OpenClaw,
 * Claude Code, a dot) connects to POST /mcp/tasks over HTTPS and works the tasks its owner queued.
 *
 *   claim_tasks      { request_id, max? }  → { leases: [{ id, kind, revision, claim, lease_expires_at, live }], … }
 *   get_task         { id, claim }         → { id, kind, revision, role, instruction, allowed_paths }   never the claim
 *   report_progress  { id, claim, revision, note?, request_id }      renews the lease
 *   submit_result    { id, claim, revision, status, summary?, evidence: { model, effort?, run_ref }, request_id }
 *   announce_harness { request_id, instance, harness: { kind, name?, version? }, features?: { resume?, cancel?, subagents? },
 *                      scheduler? }   what this harness supports, on connecting (server/domain/bridge-harnesses.js);
 *                    the transport and MCP version recorded are the ones this request used
 *
 * Sign-in is Network OAuth with PKCE, the MCP way: a call without a token answers 401 with
 * WWW-Authenticate: Bearer resource_metadata="…/.well-known/oauth-protected-resource/mcp/tasks" (RFC 9728), whose
 * document names Network as the authorization server. Only the person's own Network token counts, as a Bearer header:
 * never a cookie, a Dock token, a delegated token or a service token, and never a request from another site's page.
 * Both MCP eras are served (openvibe-sdk/mcp): 2026-07-28 statelessly, and the 2025 initialize handshake.
 * Off with the bridge: unless CODES_TASK_BRIDGE_ENABLED=1, both addresses answer 404. Arguments are never logged.
 */
const express = require('express');
const mcp = require('openvibe-sdk/mcp');
const { http } = require('openvibe-contracts');
const { asyncRouter } = require('./router');
const { bearerSubject, bridgeState } = require('./task-bridge-api');

const PATH = '/mcp/tasks';
const METADATA = `/.well-known/oauth-protected-resource${PATH}`;
const BRT = /^brt_[0-9A-HJKMNP-TV-Z]{26}$/;
const VERSIONS = new Set([...mcp.MODERN_VERSIONS, ...mcp.LEGACY_VERSIONS]);
const SERVER = { name: 'openvibe-codes-tasks', title: 'OpenVibe.Codes tasks', version: require('../../package.json').version };
const INSTRUCTIONS = 'Tasks your owner queued on OpenVibe.Codes. When you connect, say what you support with announce_harness. Claim up to 6, read each with get_task, report progress '
    + 'before the 10 minute lease runs out, and submit completed, unverified or blocked with the model and run you used. '
    + 'Keep each claim to yourself: hand a subagent get_task\'s answer, never the claim.';

const input = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false });
const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const held = {
    id: str('The task id (brt_…)'),
    claim: str('The claim claim_tasks gave you for this task'),
    revision: { type: 'integer', minimum: 1, description: 'The revision claim_tasks gave you' },
    request_id: str('Your own id for this call: a retry with the same id answers the same', { maxLength: 100 }),
};
const TOOLS = Object.freeze([
    { name: 'claim_tasks', title: 'Claim tasks', description: 'Take up to 6 queued tasks on a 10 minute lease. A retry with the same request_id answers the same claims.',
        inputSchema: input({ request_id: held.request_id, max: { type: 'integer', minimum: 1, maximum: 6 } }, ['request_id']), annotations: { idempotentHint: true, openWorldHint: false } },
    { name: 'get_task', title: 'Read a task', description: 'The role, instruction and allowed paths of a task you hold. The answer has no claim, so a subagent may have it.',
        inputSchema: input({ id: held.id, claim: held.claim }, ['id', 'claim']), annotations: { readOnlyHint: true, openWorldHint: false } },
    { name: 'report_progress', title: 'Report progress', description: 'A short note on a task you hold; it renews the lease.',
        inputSchema: input({ ...held, note: str('What happened so far', { maxLength: 400 }) }, ['id', 'claim', 'revision', 'request_id']), annotations: { idempotentHint: true, openWorldHint: false } },
    { name: 'submit_result', title: 'Submit a result', description: 'End a task you hold as completed, unverified or blocked, with the model and run that did it.',
        inputSchema: input({
            ...held,
            status: { type: 'string', enum: ['completed', 'unverified', 'blocked'] },
            summary: str('What was done, or what blocks it', { maxLength: 2000 }),
            evidence: input({ model: str('The model that ran', { maxLength: 120 }), effort: str('Its effort level', { maxLength: 20 }), run_ref: str('Your run, commit or log reference', { maxLength: 300 }) }, ['model', 'run_ref']),
        }, ['id', 'claim', 'revision', 'status', 'evidence', 'request_id']), annotations: { idempotentHint: true, openWorldHint: false } },
    { name: 'announce_harness', title: 'Say what you support',
        description: 'Call when you connect: what you are, whether the same run can resume, whether you can cancel, and who runs the schedule. '
            + 'Anything you leave out counts as unsupported. scheduler self asks to run your owner\'s schedule; only one harness holds it.',
        inputSchema: input({
            request_id: held.request_id,
            instance: str('Your own lasting id for this harness on this machine', { pattern: '^[A-Za-z0-9._-]{1,64}$' }),
            harness: input({ kind: { type: 'string', enum: ['hermes', 'openclaw', 'other'] }, name: str('Its name', { maxLength: 80 }), version: str('Its version', { maxLength: 40 }) }, ['kind']),
            features: {
                type: 'object', description: 'What you support; a feature you leave out is unsupported',
                properties: { resume: { type: 'string', enum: ['same_run', 'none'] }, cancel: { type: 'boolean' }, subagents: { type: 'boolean' } },
            },
            scheduler: { type: 'string', enum: ['codes', 'self'], description: 'codes (default): you work the queue and run no schedule of your own; self: you run your owner\'s schedule' },
        }, ['request_id', 'instance', 'harness']), annotations: { idempotentHint: true, openWorldHint: false } },
]);

/**
 * The site's agent descriptor (server/agent-descriptor.js) with this endpoint as Codes' own MCP server, so a harness finds
 * it in /.well-known/mcp.json (before the network's), /.well-known/agent.json and every Markdown twin's "For AI agents".
 * Only while the bridge serves: off, or on without its secret (a 503), the descriptor is returned unchanged.
 */
function advertise(descriptor, config) {
    if (bridgeState(config) !== 'on') return descriptor;
    return { ...descriptor, mcp: { transport: 'streamable-http', url: PATH, auth: {
        type: 'oauth2', pkce: true, bearer: 'the person\'s own Network token',
        resource_metadata: new URL(METADATA, descriptor.home).href,
    } } };
}

function createTaskBridgeMcp({ config, keys, bridge, harnesses, actorLimits, log = console }) {
    const r = asyncRouter();
    const resource = `${config.baseUrl}${PATH}`;
    const problem = (req, res, status, code, detail) => http.sendProblem(res, status, code, { detail, ctx: req.ov });
    const rpc = (id, result) => ({ jsonrpc: '2.0', id, result });
    const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } });
    const writes = actorLimits ? actorLimits.budget('codes.bridge.write') : (req, res, next) => next();

    r.use([PATH, METADATA], (req, res, next) => {
        const state = bridgeState(config);
        if (state === 'off') return problem(req, res, 404, 'not_found', 'no such page');
        if (state === 'unconfigured') return problem(req, res, 503, 'bridge.unconfigured', 'the task bridge is switched on without its secret');
        res.set('Cache-Control', 'no-store');
        return next();
    });
    r.get(METADATA, (_req, res) => res.json({
        resource,
        authorization_servers: [config.networkIssuer],
        scopes_supported: [config.oauth.scope],
        bearer_methods_supported: ['header'],
        resource_name: 'OpenVibe.Codes tasks',
    }));
    // No server-to-client stream and no sessions to end.
    r.all(PATH, (req, res, next) => (req.method === 'POST' ? next() : res.set('Allow', 'POST').status(405).json(rpcError(null, -32600, 'POST a JSON-RPC message'))));

    r.post(PATH, async (req, res, next) => {
        // A page on another site may not drive a person's harness (MCP: servers check Origin).
        const origin = req.get('origin');
        if (origin && origin !== new URL(config.baseUrl).origin) return res.status(403).json(rpcError(null, -32600, 'not from this origin'));
        const subject = await bearerSubject({ config, keys }, req.get('authorization'));
        if (!subject) {
            res.set('WWW-Authenticate', `Bearer resource_metadata="${config.baseUrl}${METADATA}"`);
            return res.status(401).json(rpcError(null, -32001, 'sign in with OpenVibe: send your Network token as a Bearer'));
        }
        req.principal = { sub: `user:${subject}`, subject, via: 'user', owner: true };
        return next();
    }, writes, express.json({ limit: '32kb' }), async (req, res) => {
        const msg = req.body;
        if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return res.status(400).json(rpcError(null, -32600, 'Invalid Request'));
        const params = msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params) ? msg.params : {};
        const modern = mcp.requestVersion(params);
        if (modern) {
            const bad = mcp.checkRequest({ header: (n) => req.get(n), method: msg.method, params });
            if (bad) return res.status(bad.status).json({ jsonrpc: '2.0', id: Object.hasOwn(msg, 'id') ? msg.id : null, error: bad.error });
        } else if (req.get('mcp-protocol-version') && !VERSIONS.has(req.get('mcp-protocol-version'))) {
            return res.status(400).json(rpcError(msg.id, -32600, 'Unsupported protocol version'));
        }
        if (!Object.hasOwn(msg, 'id')) return res.status(202).end();   // a notification
        const id = msg.id;
        const done = (result) => res.json(rpc(id, modern ? mcp.complete(result) : result));
        switch (msg.method) {
            case 'initialize': return res.json(rpc(id, { protocolVersion: mcp.legacyVersion(params.protocolVersion), capabilities: { tools: { listChanged: false } }, serverInfo: SERVER, instructions: INSTRUCTIONS }));
            case 'server/discover': if (modern) return res.json(rpc(id, mcp.discoverResult({ serverInfo: SERVER, capabilities: { tools: { listChanged: false } }, instructions: INSTRUCTIONS }))); break;
            case 'ping': return done({});
            case 'tools/list': return res.json(rpc(id, modern ? mcp.listResult('tools', TOOLS, { cacheScope: 'public', ttlMs: 3600000 }) : { tools: TOOLS }));
            // The MCP version this request used: its own _meta in 2026-07-28, else the header (null when none was sent).
            case 'tools/call': return done(await call(req.principal.subject, params, { transport: 'streamable-http', protocol_version: modern || req.get('mcp-protocol-version') || null }));
            default: break;
        }
        if (modern) { const nf = mcp.methodNotFound(msg.method); return res.status(nf.status).json({ jsonrpc: '2.0', id, error: nf.error }); }
        return res.json(rpcError(id, -32601, `Method not found: ${msg.method}`));
    });
    // A body that is not JSON is a JSON-RPC parse error, not a page; anything else a plain internal error.
    // eslint-disable-next-line no-unused-vars
    r.use(PATH, (err, req, res, _next) => {
        if (err && err.type === 'entity.parse.failed') return res.status(400).json(rpcError(null, -32700, 'Parse error'));
        if (err && err.type === 'entity.too.large') return res.status(413).json(rpcError(null, -32600, 'Request too large'));
        log.warn(`[Codes] bridge mcp: ${String(err && err.message).slice(0, 160)}`);
        return res.status(500).json(rpcError(null, -32603, 'Internal error'));
    });

    const ok = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value, isError: false });
    const fail = (code, message) => ({ content: [{ type: 'text', text: `${code}: ${message}` }], structuredContent: { error: { code, message } }, isError: true });

    /** One tool call for the verified owner: a bridge refusal is the tool's own error, anything else a plain one. */
    async function call(subject, params, via) {
        const a = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? params.arguments : {};
        if (!TOOLS.some((t) => t.name === params.name)) return fail('bridge.unknown_tool', 'no such tool');
        if (!['claim_tasks', 'announce_harness'].includes(params.name) && !BRT.test(String(a.id || ''))) return fail('bridge.not_found', 'no such task of yours');
        if (params.name === 'announce_harness' && !harnesses) return fail('bridge.unknown_tool', 'no such tool');
        try {
            switch (params.name) {
                case 'claim_tasks': return ok(await bridge.claim(subject, { max: a.max, request_id: a.request_id }));
                case 'get_task': return ok(await bridge.body(subject, a.id, a.claim));
                case 'report_progress': return ok(await bridge.progress(subject, a.id, a));
                case 'announce_harness': return ok(await harnesses.announce(subject, a, via));
                default: {
                    const out = await bridge.submit(subject, a.id, a);
                    if (log.info) log.info(`[Codes] bridge mcp: ${a.id} ${out.state} at revision ${out.revision}`);
                    return ok(out);
                }
            }
        } catch (e) {
            if (e && e.code && String(e.code).startsWith('bridge.')) return fail(e.code, String(e.message).slice(0, 300));
            log.warn(`[Codes] bridge mcp: ${String(e && e.message).slice(0, 160)}`);
            return fail('bridge.failed', 'that did not work');
        }
    }
    return r;
}

module.exports = { createTaskBridgeMcp, advertise, TOOLS, PATH, METADATA };
