'use strict';

/**
 * OpenVibe.Codes — the open coding-agent harness. Express app factory; server/index.js listens, tests build their own
 * instance with a temp database and mock neighbours.
 *
 *   /, /harnesses, /improve, /policy/*, /updates   the public pages (http/pages.js)
 *   /api/v1/harnesses, /api/v1/harnesses/route     the agent catalog and its router (http/api.js)
 *   /auth/*           Network SSO with PKCE (auth/sso.js)
 *   /api/health, /api/ready, /release.json, /metrics (loopback only)
 *
 * The developer console moved to OpenVibe.Services on 2026-10-08: http/moved.js answers its addresses (/projects,
 * /docs, /oauth, /tools, /manifests, /releases, /apps, /staff, the platform policy pages and the rest of /api/v1)
 * with permanent redirects there, before anything else runs.
 */
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');
const contracts = require('openvibe-contracts');
const cache = require('openvibe-shared/cache-policy');

const configLib = require('./config');
const { openStore } = require('./db');
const { createKeyStore } = require('./auth/keys');
const { createSso } = require('./auth/sso');
const { createHarnesses } = require('./domain/harnesses');
const { createPageRoutes } = require('./http/pages');
const { createSharing } = require('./sharing');
const { createSkills } = require('./domain/skills');
const { createSkillsApi } = require('./http/skills-api');
const { createSkillPageRoutes } = require('./http/skills-pages');
const { createRunRoutes } = require('./http/run');
const { createTasksApi } = require('./http/tasks-api');
const { createConnectionsApi } = require('./http/connections-api');
const { createActionsApi } = require('./http/actions-api');
const { createConductorApi } = require('./http/conductor-api');
const { createAttachmentsApi } = require('./http/attachments-api');
const { createImportsApi } = require('./http/imports-api');
const { createRunnerApi } = require('./http/runner-api');
const { createSessionImports } = require('./domain/session-imports');
const { createHomes } = require('./domain/homes');
const { createActorTasks } = require('./domain/actor-tasks');
const { createRunClient } = require('./domain/run-client');
const { createRunTasks } = require('./domain/run-tasks');
const { createRaces } = require('./domain/races');
const { createConnections } = require('./domain/connections');
const { createAiCatalog } = require('./domain/ai-catalog');
const { createRunTokens } = require('./domain/run-tokens');
const { createAttempts } = require('./domain/attempts');
const { createBenchPublisher } = require('./domain/bench-publisher');
const { createBenchQueue } = require('./domain/bench-queue');
const { createSessionLines } = require('./domain/session-lines');
const { createConductor } = require('./domain/conductor');
const { createApprovals } = require('./domain/approvals');
const { createNotify } = require('./domain/notify');
const { createOutbox, createPublisher } = require('./events/outbox');
const { createEventsConsumer } = require('./events-consumer');
const { createApi } = require('./http/api');
const { createMeApi } = require('./http/me-api');
const { createAgentView } = require('./http/agent-view');
const { createKnowledgeApi } = require('./http/knowledge-api');
const { createMovedRoutes } = require('./http/moved');
const { createCodesReadiness } = require('./observability');
const { createActorLimits } = require('./http/actor-limits');
const createAiCatalogConfig = require('./ai-catalog-config').create;
const createOwnerInputs = require('./owner-inputs-config').create;
const createHarnessConfig = require('./harness-config').create;
const { createModelDirectory } = require('./data/model-directory');
const { createOwnerInputTests } = require('./owner-inputs-tests');
const { createMachines } = require('./domain/machines');
const { createMemory } = require('./domain/memory');
const { createKnowledge } = require('./domain/knowledge');
const { createFleet } = require('./domain/fleet');
const { createNotices } = require('./domain/notices');
const { createUserSettings } = require('./domain/user-settings');
const { createModelPlans } = require('./domain/model-plans');
const { createAttachments } = require('./domain/attachments');
const { createPlacementOutcomes } = require('./domain/placement-outcomes');
const { createBenchPriors } = require('./domain/bench-priors');
const { createPlacementContext } = require('./domain/placement-context');
const { createGitHub } = require('./domain/github');
const { createUsage } = require('./domain/usage');
const { createFreeMinutes } = require('./domain/free-minutes');
const { assetVersion, send } = require('./render/layout');
const { html, raw } = require('./render/html');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const VERSION = require('../package.json').version;

/**
 * opts: config, store, now (clock), fetchImpl, log, limitsNow (the per-actor limiter's clock,
 * tests), actorLimits (false: count nobody, tests only), valkey
 */
async function createApp(opts = {}) {
    const config = opts.config || configLib.load();
    const log = opts.log || console;
    const fetchImpl = opts.fetchImpl;
    // PostgreSQL (ADR-035): opened and migrated here unless the caller (a test, a script) hands in a store.
    const store = opts.store || await openStore(config, { now: opts.now, log });

    const keys = createKeyStore({ config, fetchImpl: fetchImpl || globalThis.fetch, log });
    // D11 owner settings (codes.ai): the catalog switch reads through the store, env pins winning.
    // The owner's outside accounts (codes.accounts, codes.publishing; the owner-setup design): sealed in Codes' store,
    // read at use time with the environment as the fallback. config.github's token becomes a getter, so a value
    // entered in the admin panel takes effect without a restart.
    const ownerInputs = await createOwnerInputs({ db: store.db, env: opts.env || process.env, log });
    const envGithubToken = config.github ? config.github.token : '';
    const fromPanel = (key, fallback) => { const v = ownerInputs.accounts.get(key); return typeof v === 'string' && v ? v : (fallback || ''); };
    config.github = config.github || {};
    Object.defineProperty(config.github, 'token', { enumerable: true, configurable: true, get: () => fromPanel('github.token', envGithubToken) });
    const findTest = createOwnerInputTests({ ownerInputs, fetchImpl: opts.fetchImpl || globalThis.fetch });
    // Which coding agents people may use and each one's default model (codes.harnesses; plan §AD.9 step 3).
    const harnessConfig = await createHarnessConfig({ db: store.db, env: opts.env || process.env, log });
    const aiCatalogConfig = await createAiCatalogConfig({ db: store.db, keys, config, env: opts.env || process.env, log, also: [...ownerInputs.stores, harnessConfig.store], test: findTest });
    Object.defineProperty(config.aiCatalog, 'enabled', { enumerable: true, configurable: true, get: () => aiCatalogConfig.get('catalog') });
    config.agentUiSetting = () => aiCatalogConfig.get('agentRuns');
    const sso = createSso({ config, keys, fetchImpl: fetchImpl || globalThis.fetch, now: store.now, log });
    // The harness catalog (server/data/harness-offers.json), read once: a bad seed row fails boot.
    // The owner's switches apply at once (codes.harnesses): an off agent leaves the catalogue, a default model leads.
    const harnesses = harnessConfig.gate(createHarnesses());
    // Every model each agent runs, from AI's model directory, read at start and every 30 minutes (data/model-directory.js).
    const modelDirectory = createModelDirectory({ config, fetchImpl: fetchImpl || globalThis.fetch, log });
    require('./data/models').useDirectory(modelDirectory);
    if (opts.modelDirectory !== false && process.env.NODE_ENV !== 'test') modelDirectory.start();   // its own drill check inside
    // Sessions, the run.job.* consumer and the codes.task.* outbox share one store and one clock.
    const sessions = createSessionLines({ store, config, log, media: require('./media').createMedia({ config, log }) });
    const outbox = createOutbox({ store, log, baseUrl: config.baseUrl });
    const run = opts.run || createRunClient({ config, fetchImpl: fetchImpl || globalThis.fetch });
    // A person's own connections (Codes C3): their provider keys live in OpenVibe.AI, and their harnesses run with a
    // short-lived run token that names them.
    const connections = opts.connections || createConnections({ config, fetchImpl: fetchImpl || globalThis.fetch, log });
    // OpenVibe.AI's real model catalog (AI Exchange P9), when CODES_AI_CATALOG is on: the pickers read it, and
    // nothing else depends on it.
    const aiCatalog = createAiCatalog({ config, fetchImpl: fetchImpl || globalThis.fetch, now: store.now });
    const modelPlans = createModelPlans({ store, aiCatalog, config });
    const runTokens = createRunTokens({ config, store, fetchImpl: fetchImpl || globalThis.fetch, log });
    // The task's attempts (stage C2): every Run job is one attempt, and the engine decides what happens next.
    const attempts = createAttempts({ store, config, log, harnesses });
    // The fleet (C9c): each machine's agents and limit windows, reported with its heartbeat and read from Bot.
    const fleet = createFleet({ config, store, fetchImpl: fetchImpl || globalThis.fetch, log, now: store.now, balance: opts.balance || null });
    // A person's choices (their notification switches) and the notices a task sends once (C9c).
    const userSettings = createUserSettings({ store, harnesses });
    // The files a person attaches to a message (owner 2026-11-07): their own store, linked to a turn when it is sent.
    const attachments = createAttachments({ store, log });
    const sessionImports = createSessionImports({ store, log });
    const homes = createHomes({ store });
    const actorTasks = createActorTasks({ config, log });
    const notify = opts.notify || createNotify({ config, fetchImpl: fetchImpl || globalThis.fetch, log });
    const notices = createNotices({ store, config, notify, userSettings, log });
    const benchPublisher = createBenchPublisher({ config, store, fetchImpl: fetchImpl || globalThis.fetch, log });
    // Placement A1: the learned counts, Bench's priors (an hour), and the context place() gets for a task.
    const placementOutcomes = opts.placementOutcomes || createPlacementOutcomes({ store, now: store.now, log });
    const benchPriors = opts.benchPriors || createBenchPriors({ config, fetchImpl: fetchImpl || globalThis.fetch, now: store.now, log, ttlMs: config.bench.priorsTtlMs });
    const placementContext = createPlacementContext({ store, config, userSettings, outcomes: placementOutcomes, priors: benchPriors, harnesses, now: store.now });
    // Know K5: the lessons and facts a person's runs teach, private by default and shareable with a team.
    const knowledge = createKnowledge({ store, config, fetchImpl: fetchImpl || globalThis.fetch, log });
    // The one sharing system (design 2026-11-06): a run task is its owner's until the Share sheet says otherwise.
    const sharing = opts.sharing || createSharing({ db: store.db, config, fetchImpl: fetchImpl || globalThis.fetch, log });
    // The skills hub (Compute plan §5, E6): versioned skills, rules and MCP servers, shared through the same SDK.
    const skills = opts.skills || createSkills({ store, sharing, log });
    const freeMinutes = createFreeMinutes({ store, config });
    const tasks = createRunTasks({ store, run, config, log, userSettings, freeMinutes, sessions, outbox, runTokens, connections, attempts, fleet, notices, placementContext, harnesses, knowledge, sharing, attachments, modelPlans, goalVerifier: opts.goalVerifier || null, benchAttemptEnded: (row) => {
        // The ended task's slot goes to the person's next waiting benchmark task, then its run may publish.
        benchQueue.onTaskEnded(row);
        return (opts.benchAttemptEnded || benchPublisher.onTaskTerminal)(row);
    } });
    // At most three of a person's benchmark tasks run at once; the other cells of a matrix wait their turn (plan 276).
    const benchQueue = createBenchQueue({ store, tasks, log });
    const ctx = { freeMinutes, sessionImports, homes, actorTasks, config, store, keys, aiCatalogConfig, sso, harnesses, log, sessions, outbox, run, tasks, connections, aiCatalog, modelPlans, runTokens, attempts, fleet, notices, notify, userSettings, attachments, benchPublisher, benchQueue, placementOutcomes, benchPriors, placementContext, knowledge, sharing, skills };
    // The C4b screens: the person's machines (from Network), their own choices, the GitHub reader and their usage.
    ctx.machines = createMachines({ config, fetchImpl: fetchImpl || globalThis.fetch, log });
    // Spare usage (plan §AD.37): the person's list, started on an agent whose plan resets soon with time left.
    ctx.spare = opts.spare || require('./domain/spare').createSpare({ store, fleet, harnesses, tasks, notify, log, now: store.now, config });
    if (opts.spareWorker !== false && process.env.NODE_ENV !== 'test') ctx.spare.start();   // its own drill check inside
    // The person's own memory store (OpenVibe Memory M2b): the notes live in OpenVibe.AI, sealed there, and only the
    // person's own token opens them. Codes forwards the token and renders the answer; it never holds a note.
    ctx.memory = createMemory({ config, fetchImpl: fetchImpl || globalThis.fetch, log });
    ctx.github = opts.github || createGitHub({ config, store, fetchImpl: fetchImpl || globalThis.fetch, log });
    ctx.learning = require('./domain/github-learning').createGitHubLearning({ store, config, tasks, runTokens, fetchImpl: fetchImpl || globalThis.fetch, now: store.now, log });
    // OpenVibe Git through Codes' service token, acting for the person it names (server/domain/forge.js).
    ctx.forge = opts.forge || require('./domain/forge').createForge({ config, fetchImpl: fetchImpl || globalThis.fetch, log });
    // The repository field's dropdown (ask 348): the owner's sources, merged in their order.
    ctx.repoPicker = opts.repoPicker || require('./domain/repo-picker').createRepoPicker({
        config, store, forge: ctx.forge, github: ctx.github, fetchImpl: fetchImpl || globalThis.fetch, fetchCustom: opts.fetchCustom || null, log, now: store.now,
    });
    tasks.setForge?.(ctx.forge);
    ctx.usage = createUsage({ store });
    // The conductor (Codes C9b) and its approvals inbox. The conductor starts Run jobs and reads their events through
    // tasks, so the two are wired to each other here, not in a constructor (which would be a cycle).
    ctx.approvals = createApprovals({ store, config, log, notify: ctx.notify, userSettings: ctx.userSettings });
    ctx.conductor = createConductor({
        store, config, log, run, attempts, tasks, sessions, approvals: ctx.approvals, notify: ctx.notify,
        fetchImpl: fetchImpl || globalThis.fetch, fleet, userSettings, harnesses, attachments,
    });
    tasks.setConductor(ctx.conductor);
    // A ticket follows its pull request (AL5): bindings need tasks (a follow-up is a task), and tasks need
    // bindings (a terminal result with a PR binds it) — wired to each other here, not in a constructor.
    ctx.prBindings = require('./domain/pr-bindings').createPrBindings({ store, tasks, outbox, config, log, github: ctx.github });
    // GitHub issues as tasks (plan §AD.6 (2)): a watched repository's labeled issues; started by server/index.js.
    ctx.issueTickets = require('./domain/issue-tickets').createIssueTickets({ store, tasks, config, log });
    tasks.attachBindings(ctx.prBindings);
    // Stopping a task settles its waiting tool approvals (AL1 provenance): every stop entry point funnels
    // through stopTask, which can only deny them through the approvals module wired here.
    if (typeof tasks.attachApprovals === 'function') tasks.attachApprovals(ctx.approvals);
    // Race mode (compare-arena-ecosystem.md §5): one task, two harnesses, one budget, the tests first and the merge
    // later. Its sides are ordinary tasks, so tasks tells it when a side ended; its check jobs are its own rows.
    ctx.races = opts.races || createRaces({
        store, config, tasks, run, github: ctx.github, forge: ctx.forge, fleet, harnesses,
        fetchImpl: fetchImpl || globalThis.fetch, log, now: store.now,
        recorder: opts.matchRecorder || null, random: opts.random || Math.random,
    });
    tasks.attachRaces(ctx.races);

    const app = express();
    ctx.indexnow = require('openvibe-shared/indexnow').createIndexNow({ host: config.baseUrl, key: (opts.env || process.env).INDEXNOW_KEY || '', log: (message) => log.warn(message) });
    if (ctx.indexnow.enabled) app.use(ctx.indexnow.keyFile);
    aiCatalogConfig.mount(app);
    // GET /openapi.json (SEO-3): this service's public API as OpenAPI 3.1, generated from the contracts
    // (openvibe-contracts); the operations they mark internal-only are left out.
    app.get('/openapi.json', (_req, res) => {
        const doc = require('openvibe-contracts').openapi.document('codes');
        if (!doc) return res.status(404).type('text/plain').send('No API document.');
        const METHODS = new Set(['get', 'put', 'post', 'delete', 'patch', 'head', 'options']);
        const paths = {};
        for (const [p, item] of Object.entries(doc.paths || {})) {
            const kept = {};
            for (const [k, op] of Object.entries(item || {})) {
                if (!METHODS.has(k)) { kept[k] = op; continue; }
                const vis = [].concat((op && op['x-openvibe-visibility']) || []);
                if (vis.length && vis.every((v) => v === 'internal')) continue;
                kept[k] = op;
            }
            if (Object.keys(kept).some((k) => METHODS.has(k))) paths[p] = kept;
        }
        Object.assign(paths, require('./http/model-plan-openapi').modelPlanPaths());
        require('./http/model-plan-openapi').extendTaskCreate(paths);
        res.set('Cache-Control', 'public, max-age=3600').set('Access-Control-Allow-Origin', '*').json({ ...doc, paths });
    });
    app.disable('x-powered-by');
    app.set('trust proxy', config.trustProxy);
    const release = require('openvibe-shared/release').createRelease({ service: 'codes', root: path.join(__dirname, '..') });
    require('./render/layout').setRelease(release.release);
    const metrics = require('openvibe-shared/metrics').instrument(app, { service: 'codes', release: release.release });
    app.use(require('openvibe-sdk/service').telemetryMiddleware);   // request telemetry: a no-op until server/index.js calls telemetry.init()
    // Request analytics (plan-analytics-1219 P1, openvibe-sdk/analytics forService): one bounded event per finished request
    // to Network's ingest with Codes' own token. Null (nothing mounted) unless ANALYTICS_INGEST_URL is set, and in a drill.
    // `mounts` names the prefixes the routers below are mounted at, so a route is counted as its template.
    ctx.analytics = opts.analytics !== undefined ? opts.analytics : require('openvibe-sdk/analytics').forService({
        service: 'Codes', baseUrl: config.baseUrl, networkUrl: config.networkInternalUrl,
        clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret, drill: config.drill,
        mounts: ['/internal/events', '/internal/sandbox-workers', '/auth', '/api/v1'],
        env: opts.env || process.env, fetch: fetchImpl, log,
    });
    if (ctx.analytics) app.use(ctx.analytics);
    app.locals.metrics = metrics.registry;
    app.locals.ctx = ctx;
    // Per-actor limits (http/actor-limits.js) at /api/v1, counted once the caller is known; the per-address
    // limits below stay.
    // Valkey (ADR-035): shared, never-authoritative state (per-actor limit counters). Optional.
    const valkey = opts.valkey !== undefined ? opts.valkey : (config.valkey.url ? require('openvibe-sdk/valkey').createValkey({ url: config.valkey.url, prefix: config.valkey.prefix, log }) : null);
    ctx.valkey = valkey;
    ctx.actorLimits = createActorLimits({ config, now: opts.limitsNow || (() => Date.now()), registry: metrics.registry, log, enabled: opts.actorLimits !== false, valkey });

    app.use(contracts.http.middleware());
    app.use(helmet({
        contentSecurityPolicy: {
            directives: {
                defaultSrc: ["'self'"],
                // The OpenVibe Frame (theme-loader, navbar, footer) comes from the Network; the inline init is ours.
                // Cloudflare Web Analytics: Cloudflare injects its beacon at the edge and the privacy text says it may
                // measure performance; script-src loads the beacon, connect-src is where it reports.
                scriptSrc: ["'self'", "'unsafe-inline'", 'https://openvibe.network', 'https://static.cloudflareinsights.com'],
                styleSrc: ["'self'", "'unsafe-inline'", 'https://openvibe.network', 'https://fonts.googleapis.com', 'https://cdnjs.cloudflare.com'],
                fontSrc: ["'self'", 'data:', 'https://fonts.gstatic.com', 'https://cdnjs.cloudflare.com'],
                imgSrc: ["'self'", 'data:', 'blob:', 'https://openvibe.network', 'https://openvibe.media'],
                mediaSrc: ["'self'", 'blob:', 'https:'],
                // openvibe.events: release notifications (release-watch's EventSource, openvibe-shared 1.17).
                // The navbar's Messages count asks Chat (openvibe-shared 4.130.0).
                connectSrc: ["'self'", 'https://openvibe.chat', 'https://openvibe.network', 'https://openvibe.media', 'https://cloudflareinsights.com', 'https://openvibe.events'],
                frameSrc: ["'self'", 'https://openvibe.network', 'https://openvibe.chat'],
                frameAncestors: ["'none'"],
                objectSrc: ["'none'"],
                baseUri: ["'self'"],
                formAction: ["'self'", 'https://openvibe.network'],
            },
        },
        frameguard: { action: 'deny' },
        crossOriginEmbedderPolicy: false,
        crossOriginResourcePolicy: { policy: 'same-site' },
        referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    }));
    app.use(cookieParser());

    // ── OpenVibe.Events → Codes (loopback only: nginx answers 404 for /internal/) ──
    // run.job.* finalizes the coding tasks people started here; network.account.export_requested and
    // network.account.deleted (ADR-033) go to openvibe-sdk/account-data. The consumer reads the raw body itself (the
    // v2 signature covers it) and refuses a request that came through a proxy.
    {
        const { createNetworkSender } = require('openvibe-sdk/account-data');
        const accountData = require('./account-data').create({ db: store.db, log });
        const accountSend = opts.accountSend || (config.oauth.clientSecret
            ? createNetworkSender({ networkInternalUrl: config.networkInternalUrl, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret, fetch: fetchImpl || globalThis.fetch })
            : null);
        const consumer = createEventsConsumer({ config, store, tasks, run, accountData, accountSend, bindings: ctx.prBindings, races: ctx.races, log });
        ctx.accountData = accountData;
        ctx.eventsConsumer = consumer;
        ctx.publisher = createPublisher({ config, store, fetchImpl: fetchImpl || globalThis.fetch, log });
        ctx.sessionRetention = sessions.retention;
        app.use('/internal/events', consumer.router);
    }
    // ── Chat plays sandbox workers → Codes (Agent Streams S6; loopback only, signed heartbeats) ──
    app.use('/internal/sandbox-workers', require('./http/sandbox-workers').createSandboxWorkerRoutes({ store, config, log }));

    // ── Machine endpoints ───────────────────────────────────
    app.get('/api/health', (_req, res) => res.json({ status: 'ok', service: 'openvibe-codes', version: VERSION }));
    // GET /release.json (ADR-016) and POST /release-metrics: open tabs' update reports into /metrics.
    release.mount(app, { registry: metrics.registry });
    const readiness = createCodesReadiness({ store, harnesses, config, release: release.release, valkey: ctx.valkey, sso});
    app.get('/api/ready', readiness.handler);

    // ── The developer console's addresses: permanent redirects to OpenVibe.Services ──
    app.use(createMovedRoutes());

    // ── Who is asking (verified offline; refreshed when expired) ──
    app.use(sso.middleware());

    // ── Sign-in (OAuth2 + PKCE client of OpenVibe.Network) ──
    // The limit is on the sign-in routes only: the shared navbar asks /auth/me on every page view, so
    // counting it here would 429 (and render the visitor signed out) after 60 views in 15 minutes.
    app.use(['/auth/login', '/auth/callback', '/auth/logout'], rateLimit({ windowMs: 15 * 60_000, limit: 60, standardHeaders: true, legacyHeaders: false }));
    app.use('/auth', sso.routes());
    { const legal = require('openvibe-shared/legal'); app.get(legal.PATHS, legal.handler({ id: 'codes', service: 'codes', host: 'openvibe.codes', name: 'OpenVibe.Codes', profile: 'ugc' })); }

    // ── Static assets (content-hashed ?v= → immutable) ──────
    // This site's own pinned copy of the OpenVibe Frame's browser files (openvibe-shared/serve).
    app.use('/shared', require('openvibe-shared/serve').handler());
    app.use(express.static(PUBLIC_DIR, {
        index: false, redirect: false,
        setHeaders(res, filePath) {
            const rel = path.relative(PUBLIC_DIR, filePath).split(path.sep).join('/');
            const v = res.req && res.req.query && res.req.query.v;
            res.setHeader('Cache-Control', cache.assetHeaders(rel, { hashed: !!v && v === assetVersion(rel) }));
        },
    }));

    // ── API ─────────────────────────────────────────────────
    // Run locally (plan T16): coding tasks on the person's own machine, through OpenVibe Run, from the /run
    // pages below or, for a first-party service acting for the person, from /api/v1/tasks (codes.task.*).
    // ── /api/v1/task/:id/share — the one Share sheet's API (openvibe-sdk/share) ──
    // GET/PUT .../share, .../share/requests, .../share/transfer[/accept|decline|cancel], GET /api/v1/share/people
    // and /api/v1/shared-with-me. Access is still decided by canView on every read path; the router answers only
    // its own paths.
    // Memory M5: a memory store's share row lives in OpenVibe.AI, so its sheet is proxied there before the local
    // share router sees the path. AI authenticates the same person token and decides; Codes only forwards.
    app.use(require('./http/memory-share').createMemoryShareProxy({ config, sso: ctx.sso, fetchImpl: fetchImpl || globalThis.fetch, log }));
    {
        const shareApi = express.Router();
        shareApi.use(sharing.shares.router({
            service: 'codes',
            authenticate: (req) => sharing.shareViewer(req.viewer),
            describe: sharing.describe,
        }));
        const SHARE_PATH = /^\/api\/v1\/(?:shared-with-me$|share\/people$|[^/]+\/[^/]+\/share(?:\/|$))/;
        app.use((req, res, next) => (SHARE_PATH.test(req.path) ? shareApi(req, res, next) : next()));
    }
    // Expire members and transfers and send queued share events/notifications. Unref'd: it never holds a test open.
    if (opts.startSharingWorker !== false) {
        const timer = setInterval(() => { sharing.work().catch(() => { /* logged inside */ }); }, 15_000);
        if (timer.unref) timer.unref();
        app.locals.sharingTimer = timer;
    }
    const taskBridge = require('./domain/task-bridge').createTaskBridge({ store, now: store.now, secret: config.taskBridge.secret });
    ctx.taskBridge = taskBridge;   // the owner's page (/bridge) reads it too
    // The harnesses that connected, by what each said it supports (announce_harness on /mcp/tasks).
    const bridgeHarnesses = require('./domain/bridge-harnesses').createBridgeHarnesses({ store, bridge: taskBridge, now: store.now });
    app.use('/api/v1', require('./http/task-bridge-api').createTaskBridgeApi({ config, keys, bridge: taskBridge, harnesses: bridgeHarnesses, actorLimits: ctx.actorLimits, log }));
    // The same bridge as MCP tools for a person's own harness (POST /mcp/tasks, Network OAuth): off with the bridge.
    app.use(require('./http/task-bridge-mcp').createTaskBridgeMcp({ config, keys, bridge: taskBridge, harnesses: bridgeHarnesses, actorLimits: ctx.actorLimits, log }));
    // Mission Control as JSON (GET /api/v1/me/mission, plan new 189): only with CODES_MISSION_CONTROL on, like the page.
    if (config.missionControl && config.missionControl.enabled) app.use('/api/v1', require('./http/mission-page').createMissionApi(ctx));
    app.use('/api/v1', require('./http/spare-api').createSpareApi({ config, keys, spare: ctx.spare, actorLimits: ctx.actorLimits, log }));
    app.use('/api/v1', createApi(ctx));
    app.use('/api/v1', createSkillsApi({ config, skills: ctx.skills, actorLimits: ctx.actorLimits, log }));
    app.use('/api/v1', createTasksApi({ config, store, keys, run, harnesses, forge: ctx.forge, tasks, benchQueue: ctx.benchQueue, modelPlans, fleet: ctx.fleet, conductor: ctx.conductor, attachments: ctx.attachments, actorLimits: ctx.actorLimits, sharing, races: ctx.races, machines: ctx.machines, log }));
    // The composer's files: upload before send (with progress), or as the multipart form without JavaScript.
    app.use('/api/v1', createAttachmentsApi({ attachments: ctx.attachments, actorLimits: ctx.actorLimits, config, keys, log }));
    app.use('/api/v1', createRunnerApi());
    app.use('/api/v1', createImportsApi({ sessionImports: ctx.sessionImports, actorLimits: ctx.actorLimits, config, keys, log }));
    app.use('/api/v1', createMeApi({ config, store, sso, keys, run, harnesses, tasks, fleet: () => ctx.fleet, userSettings: ctx.userSettings, github: ctx.github, approvals: ctx.approvals, repoPicker: ctx.repoPicker, forge: ctx.forge, homes: ctx.homes, actorTasks: ctx.actorTasks, actorLimits: ctx.actorLimits, freeMinutes, log }));
    // The owner's repository sources (ask 348): the dropdown's sources and their order.
    ctx.adminRepos = require('./http/admin-repos').createAdminRepos(ctx);
    app.use('/api/v1', ctx.adminRepos.api);
    // The Workbench's shared notes (staff only): the API for the Companion's staff build, and the same as pages.
    {
        ctx.workbenchMedia = require('./media').createMedia({ config, log });
        ctx.staff = require('./domain/staff').createStaff({ config });
        ctx.workbench = require('./domain/workbench').createWorkbench({ store, media: ctx.workbenchMedia, repositoryOf: require('./domain/site-repositories').repositoryOf, files: require('./domain/workbench-files').createWorkbenchFiles({ git: ctx.forge, log }), staffOf: async (s) => { const p = await ctx.staff.of(s); return p && p.can('staff.console.access') ? p : null; }, staffAll: async () => (await ctx.staff.all()).filter((p) => p.can('staff.console.access')), log });
        ctx.workbenchRoutes = require('./http/workbench').createWorkbenchRoutes({ config, sso, staff: ctx.staff, workbench: ctx.workbench, shell: (...a) => ctx.chatShell(...a), log });
    }
    app.use('/api/v1', ctx.workbenchRoutes.api);
    // Hosted coding jobs (plan 271): owner-only; new jobs only while CODES_HOSTED_JOBS is on.
    ctx.hostedJobs = require('./domain/hosted-jobs').createHostedJobs({ config, store, run, runTokens, log });
    app.use('/api/v1', require('./http/admin-hosted-jobs').createAdminHostedJobs(ctx).api);
    ctx.githubLearningRoutes = require('./http/github-learning').createGitHubLearningRoutes(ctx);
    app.use('/api/v1', ctx.githubLearningRoutes.api);
    // The Dock's agent view (Dock K-D3, Agent Streams S1): the person's own desk stream with a view ticket minted here.
    app.use('/api/v1', createAgentView({ config, sso, actorLimits: ctx.actorLimits, log }));
    // Know K5: the person's own agents read and add workspace knowledge with their token (the ov-know MCP server).
    app.use('/api/v1', createKnowledgeApi({ config, store, knowledge: ctx.knowledge, actorLimits: ctx.actorLimits, log }));
    // A person's connections: their own provider keys (stored in OpenVibe.AI, never here) and their machines' plans.
    app.use('/api/v1', createConnectionsApi({ config, store, connections, actorLimits: ctx.actorLimits, log }));
    app.use('/api/v1', createActionsApi({ config, store, keys, run, tasks, actorLimits: ctx.actorLimits, log }));
    // The conductor's own routes (Codes C9b): its turns, sub-tasks, and the approvals inbox the MCP tools speak to.
    app.use('/api/v1', createConductorApi({
        config, store, keys, harnesses, tasks, conductor: ctx.conductor, approvals: ctx.approvals,
        machines: ctx.machines, fleet: ctx.fleet, userSettings: ctx.userSettings, attachments: ctx.attachments, sessionImports: ctx.sessionImports,
        actorLimits: ctx.actorLimits, log,
    }));
    app.use('/api', (req, res) => contracts.http.sendProblem(res, 404, 'route.not_found', { detail: 'No such API route', ctx: req.ov }));

    // ── Pages ───────────────────────────────────────────────
    app.use(rateLimit({ windowMs: 60_000, limit: Number(process.env.CODES_RATE_LIMIT_PER_MIN) || 300, standardHeaders: true, legacyHeaders: false }));   // per address; tests raise it
    ctx.skillPages = createSkillPageRoutes({ config, skills: ctx.skills });
    ctx.publicFetch = fetchImpl || globalThis.fetch;
    const pageRoutes = createPageRoutes(ctx);
    ctx.publicPages = pageRoutes.publicPages;
    // The agent layer (openvibe-shared/agent-layer): /.well-known/agent.json and the Markdown twins of the public
    // pages. The pages themselves keep their own routes — a signed-in visitor's account bar and forms are theirs
    // — so only the manifest and twin requests reach this mount; the pages advertise the twin themselves.
    let c4Routes = null;   // created below, after the chat app's routes (the twin of / reads its front door)
    const agentLayer = express();
    ctx.renderPublicPage = require('./agent-pages').createAgentPages(ctx, pageRoutes.publicViews, { home: () => c4Routes && c4Routes.visitorHome() }).renderPublicPage;
    require('openvibe-shared/agent-layer').mount(agentLayer, {
        // With the task bridge serving, /mcp/tasks is Codes' own MCP server, listed before the network's.
        descriptor: require('./http/task-bridge-mcp').advertise(require('./agent-descriptor'), config),
        render: ctx.renderPublicPage,
    });
    app.use((req, res, next) => {
        const twin = req.path.endsWith('.md') || req.query.format === 'markdown' || String(req.headers.accept || '').includes('text/markdown');
        if (!['/.well-known/agent.json', '/.well-known/mcp.json', '/.well-known/mcp'].includes(req.path) && !twin) return next();
        return agentLayer(req, res, next);
    });
    app.use(ctx.skillPages);
    app.get('/community', (_req, res) => res.redirect(301, '/policy'));
    // The chat app (L31 CH1) answers a signed-in person's / and /tasks/:id; everyone else falls through to C4.
    app.use(require('./http/chat').createChatRoutes(ctx));
    app.use(require('./http/git').createGitRoutes(ctx));   // after the chat app: it renders in ctx.chatShell
    app.use(ctx.adminRepos.page);
    app.use(ctx.workbenchRoutes.page);
    app.use(require('./http/admin-model-plans').createAdminModelPlans(ctx));
    app.use(ctx.githubLearningRoutes.page);
    // C4 workspace pages sit before the legacy marketing pages and share the existing owner-scoped task store.
    c4Routes = require('./http/c4').createC4Routes(ctx);
    app.use(c4Routes);
    app.use(pageRoutes);
    app.use(createRunRoutes({ config, store, sso, harnesses, run, tasks, sessions, keys, sharing, races: ctx.races, fleet, aiCatalog, fetchImpl: fetchImpl || globalThis.fetch, log }));
    // The shared not-found card (12-13, the owner, of a not-found page on a phone: "the button styles are lame, need icons,
    // and the overall layout and design for these kinda pages needs overhaul").
    app.use((req, res) => send(res, 404, { viewer: req.viewer, config, path: req.originalUrl, title: 'Page not found', styles: ['kit.css'],
        body: html`${raw(require('openvibe-shared/kit').gone({
            status: 404, title: 'Page not found', icon: 'link-off',
            text: 'Nothing lives at this address on OpenVibe.Codes. The link may be old or mistyped.',
            actions: [{ href: '/harnesses', label: 'The agents', icon: 'user' }, { href: '/improve', label: 'Improve OpenVibe', icon: 'code' }, { href: 'https://openvibe.services', label: 'Developer platform', icon: 'link' }],
            search: { action: '/improve', name: 'q', placeholder: 'Find a repository', label: 'Find a repository' },
            report: { href: 'https://openvibe.help/tickets/new?site=openvibe.codes', label: 'Report a broken link' },
        }))}` }));

    // eslint-disable-next-line no-unused-vars
    app.use((err, req, res, _next) => {
        // A start refused because today's free minutes on shared nodes are used (domain/free-minutes.js) is the
        // person's own limit, not a fault: every start route answers it as a 429 with its plain message.
        if (err && err.code === 'codes.free_minutes_used' && !res.headersSent) {
            res.set('Cache-Control', cache.htmlHeaders({ private: true }));
            const detail = String(err.message || 'Your free minutes on shared nodes are used for today.').slice(0, 300);
            if (req.path.startsWith('/api/')) return contracts.http.sendProblem(res, 429, err.code, { detail, ctx: req.ov });
            return res.status(429).type('text/plain').send(`${detail}\n`);
        }
        // Never log request bodies: forms here carry secrets.
        log.error('[Codes]', err && err.message ? err.message.slice(0, 300) : err);
        if (res.headersSent) return;
        res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        if (req.path.startsWith('/api/') && err && err.type === 'entity.too.large') return contracts.http.sendProblem(res, 413, 'too_big', { detail: 'that was too large', ctx: req.ov });
        if (req.path.startsWith('/api/')) return contracts.http.sendProblem(res, 500, 'internal.error', { detail: 'Internal error', ctx: req.ov });
        if (err && err.type === 'entity.too.large') return res.status(413).type('text/plain').send('That form was too large.');
        res.status(500).type('text/plain').send('Something went wrong on our side. Try again in a moment.');
    });

    return { app, ctx };
}

module.exports = { createApp };
