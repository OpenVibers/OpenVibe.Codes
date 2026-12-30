'use strict';

/**
 * OpenVibe.Codes configuration. Every value comes from the environment (production:
 * /etc/openvibe/codes.env, see .env.example). Only environment variable NAMES appear in code and
 * docs; secrets are never logged.
 *
 * load(env) is pure so tests can build a config without touching process.env.
 */
if (process.env.NODE_ENV !== 'test') require('dotenv').config();
const trim = (s) => String(s || '').replace(/\/+$/, '');
const int = (v, def) => (Number.isFinite(parseInt(v, 10)) ? parseInt(v, 10) : def);
const bool = (v) => ['1', 'true', 'yes', 'on'].includes(String(v == null ? '' : v).trim().toLowerCase());

function load(env = process.env) {
    const nodeEnv = env.NODE_ENV || 'development';
    const isProduction = nodeEnv === 'production';
    // No unconfigured test neighbour is a real site or a workstation's running dev service.
    const neighbour = (url) => nodeEnv === 'test' ? 'http://127.0.0.1:9' : url;
    const port = int(env.PORT, 4900);
    const baseUrl = trim(env.BASE_URL || neighbour(isProduction ? 'https://openvibe.codes' : `http://localhost:${port}`));
    const networkUrl = trim(env.OV_NETWORK_URL || neighbour('https://openvibe.network'));

    return {
        service: 'codes',
        agentUi: bool(env.CODES_AGENT_UI),
        port,
        host: env.HOST || '127.0.0.1',
        nodeEnv,
        isProduction,
        baseUrl,
        // Keep every background loop off in a drill (CODES_DRILL=1), the network's convention.
        drill: env.CODES_DRILL === '1' || env.CODES_DRILL === 'true',
        trustProxy: env.TRUST_PROXY != null ? Number(env.TRUST_PROXY) : 2,
        // Per-actor limits (server/http/actor-limits.js, roadmap WS-R task 4): the reads one caller (an
        // app, a person, else an address) may make per minute and per hour. Writes set tighter numbers there.
        limits: {
            minute: Math.max(1, int(env.CODES_LIMITS_MINUTE, 120)),
            hour: Math.max(1, int(env.CODES_LIMITS_HOUR, 3000)),
        },

        // PostgreSQL (ADR-035): DATABASE_URL serves (PgBouncer), DATABASE_DIRECT_URL migrates (owner role).
        // In development without DATABASE_URL an embedded PGlite database in data/pglite is used
        // (CODES_PGLITE_DIR overrides the directory — how a test gets an isolated database of its own).
        db: { url: env.DATABASE_URL || '', directUrl: env.DATABASE_DIRECT_URL || '', pgliteDir: env.CODES_PGLITE_DIR || '' },
        valkey: { url: env.VALKEY_URL || '', prefix: env.VALKEY_PREFIX || 'ov:codes:' },

        // OpenVibe.Network: SSO (OAuth2 authorization server with PKCE) and its JWKS.
        networkUrl,
        // The Workbench's helper on the owner's computer (server/http/workbench.js): the SHA-256 of its key, never the key. Empty: no helper.
        workbenchHelperSha256: /^[0-9a-f]{64}$/.test(String(env.CODES_WORKBENCH_HELPER_SHA256 || '')) ? env.CODES_WORKBENCH_HELPER_SHA256 : '',
        networkInternalUrl: trim(env.OV_NETWORK_INTERNAL_URL || neighbour('http://127.0.0.1:4000')),
        // OpenVibe.Report (the session report of a finished task, Agent Streams S3).
        reportInternalUrl: trim(env.OV_REPORT_INTERNAL_URL || neighbour('http://127.0.0.1:5080')),
        networkIssuer: trim(env.OV_NETWORK_ISSUER || networkUrl),
        // OpenVibe Git (git.openvibe.codes): its loopback address for the home page's repository list and the API
        // calls, and the public address people use. Codes acts for a person with its own Network service token
        // (audience openvibe.git), so there is no app secret of its own here.
        git: {
            internalUrl: trim(env.CODES_GIT_INTERNAL_URL || neighbour('http://127.0.0.1:5270')),
            publicUrl: trim(env.CODES_GIT_URL || neighbour('https://git.openvibe.codes')),
            // G3: the directory OpenVibe Git keeps its bare repositories in, when Codes runs on the same host. A
            // session then clones from the disk instead of the network; empty anywhere else.
            dataDir: trim(env.CODES_GIT_DATA_DIR || ''),
        },
        // OpenVibe.Live (Agent Streams S1, Dock K-D3): the person's own agent streams, read and steered with their own
        // token for the Dock's agent view (server/http/agent-view.js). Codes holds no token of its own here.
        live: { url: trim(env.CODES_LIVE_URL || neighbour('https://openvibe.live')) },
        // The audience of the Network service tokens a first-party service calls /api/v1/tasks with (codes.task.*).
        serviceAudience: env.CODES_AUDIENCE || 'openvibe.codes',
        oauth: {
            clientId: env.OV_OAUTH_CLIENT_ID || 'codes',
            clientSecret: env.OV_OAUTH_CLIENT_SECRET || '',
            redirectUri: env.OV_OAUTH_REDIRECT_URI || `${baseUrl}/auth/callback`,
            scope: 'profile',
            // Network session tokens (what /oauth/token hands Codes) carry this audience; FedCM
            // assertions, app and service tokens signed with the same key do not.
            sessionAudience: env.OV_SESSION_AUDIENCE || 'openvibe.network',
        },
        cookies: { secure: env.COOKIE_SECURE ? env.COOKIE_SECURE === 'true' : isProduction },
        // OpenVibe.AI (Codes C3): where a person's own provider key is sealed (it never leaves AI) and where the
        // harnesses run. Codes talks to it with its own Network token (audience openvibe.ai).
        ai: {
            // The public address: what a harness on the person's own machine is given.
            url: trim(env.CODES_AI_URL || neighbour('https://ai.openvibe.services')),   // tests never reach production (11-28)
            // Codes' own address for AI: the vault (a person's keys) is a host-local API, so Codes reaches it over
            // the loopback. The public address answers 403 there (nginx: /api/ is host-local only).
            internalUrl: trim(env.CODES_AI_INTERNAL_URL || neighbour('http://127.0.0.1:4700')),
            audience: 'openvibe.ai',
            // The scopes Codes asks Network for: it stores a person's key with the first and runs a test request
            // (and the harnesses' requests) with the second.
            scope: 'ai.credential.manage ai.run.create',
        },
        // OpenVibe.Exchange's compatible API: the deepseek harness's default path (openvibe-sdk/exchange). The run
        // token names the person; the Exchange speaks the same chat-completions API and the same model ids.
        exchange: { url: trim(env.CODES_EXCHANGE_URL || neighbour('https://api.openvibe.exchange')) },
        // AI Exchange P9: OpenVibe.AI's real model catalog (GET /v1/models) in the pickers. Off by default; with the
        // flag on, AI's own AI_MODEL_CATALOG still decides whether it answers more than the legacy `openvibe` model,
        // and Codes keeps today's picker until it does. The answer is cached for about five minutes.
        aiCatalog: {
            enabled: bool(env.CODES_AI_CATALOG),
            ttlMs: Math.max(0, int(env.CODES_AI_CATALOG_TTL_MS, 5 * 60_000)),
        },
        // New task behavior is owner opt-in. A saved plan has no effect until this switch is on.
        modelPlans: { enabled: bool(env.CODES_MODEL_PLANS) },
        // Mission Control (/mission, plan new 189): the signed-in person's own orchestration status, read-only. Off by
        // default; with it off the page is not found.
        missionControl: { enabled: bool(env.CODES_MISSION_CONTROL) },
        // The Memory page's export and delete by source, by project or both (plan new 240). Off by default: a store
        // before OpenVibe.AI #1007 ignores `scope=` on a delete and would take the source from every project.
        memoryFilters: { enabled: bool(env.CODES_MEMORY_PRECISE_FILTERS) },
        // A run token (Codes C3): the short-lived Network token an attempt's harness carries, so that AI knows whose
        // key and whose budget the run is. Two hours is the longest a coding attempt may run.
        runTokens: {
            ttlSeconds: Math.min(7200, Math.max(60, int(env.CODES_RUN_TOKEN_TTL_S, 7200))),
            // Hosted CLI requests use Exchange by default after the production canary; set to 0 to roll back to AI.
            cliExchange: env.CODES_CLI_EXCHANGE == null || bool(env.CODES_CLI_EXCHANGE),
            // The harness env variable names a job may set (harness/job.js): the model APIs' own names, nothing else.
            envNames: ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_CUSTOM_HEADERS', 'OPENAI_BASE_URL',
                'OPENAI_API_KEY', 'OPENAI_CUSTOM_HEADERS', 'DEEPSEEK_BASE_URL', 'DEEPSEEK_API_KEY', 'OPENVIBE_AI_URL',
                'OPENVIBE_AI_TOKEN', 'OPENVIBE_EXCHANGE_URL', 'OPENVIBE_EXCHANGE_KEY', 'OPENVIBE_EXCHANGE_SERVICE_KEY',
                'OPENVIBE_EXCHANGE_MODEL',
                'OPENVIBE_CODES_BASE_URL', 'OPENVIBE_CODES_API_KEY', 'OPENVIBE_CODES_MODEL', 'OPENVIBE_CODES_HEADERS'],
        },
        bench: {
            url: trim(env.CODES_BENCH_URL || neighbour('https://openvibe.compare')),
            renderOrigin: trim(env.CODES_BENCH_RENDER_ORIGIN || neighbour('https://bench-render.openvibe.services')),
            dailyTasks: Math.max(1, int(env.CODES_BENCH_DAILY_TASKS, 50)),
            maxMatrixSize: Math.max(1, int(env.CODES_BENCH_MAX_MATRIX, 100)),
            // Placement A1: Bench's quality priors, cached an hour. On in production; off in tests unless asked for, so a
            // unit test never reaches the real Bench. CODES_BENCH_PRIORS=off turns it off everywhere.
            priors: env.CODES_BENCH_PRIORS != null ? bool(env.CODES_BENCH_PRIORS) : nodeEnv !== 'test',
            priorsTtlMs: Math.max(0, int(env.CODES_BENCH_PRIORS_TTL_MS, 60 * 60_000)),
        },
        // OpenVibe.Events (ADR-033): account export and deletion arrive at POST /internal/events, signed with one of
        // these; run.job.* subscriptions are created at boot. The outbox relay publishes codes.task.* with the
        // service's events.event.publish token.
        events: {
            url: trim(env.CODES_EVENTS_URL || env.EVENTS_URL || ''),
            endpoint: env.CODES_EVENTS_ENDPOINT || '',
            secrets: String(env.CODES_EVENTS_SECRET || '').split(',').map((s) => s.trim()).filter(Boolean),
            intervalMs: Math.max(500, int(env.CODES_EVENTS_INTERVAL_MS, 5000)),
            scope: env.CODES_EVENTS_SCOPE || 'events.event.publish',
            // How many tries an event gets before it is marked dead: an event OpenVibe.Events refused (its envelope
            // can never pass) fewer than one that keeps failing for another reason.
            deadAfterRefusals: Math.max(1, int(env.CODES_EVENTS_DEAD_AFTER_REFUSALS, 3)),
            deadAfterAttempts: Math.max(1, int(env.CODES_EVENTS_DEAD_AFTER_ATTEMPTS, 20)),
        },
        // A ticket follows its pull request (AL5): a red check, a conflict or a review comment wakes the bound
        // ticket's worker with a follow-up Run job, at most 3 automatic fixes per PR. Default off: set
        // CODES_PR_FOLLOW_ENABLED=1 to let Codes start follow-ups on github.* deliveries.
        prFollow: {
            enabled: env.CODES_PR_FOLLOW_ENABLED === '1',
        },
        // Session lines in PostgreSQL: no total cap; finished tasks keep theirs for this many days (default 90).
        sessions: {
            retentionDays: Math.max(1, int(env.CODES_SESSION_RETENTION_DAYS, 90)),
            retentionIntervalMs: Math.max(60_000, int(env.CODES_SESSION_RETENTION_INTERVAL_MS, 86_400_000)),
        },
        // OpenVibe.Bot (Codes C9c): a person's machines, the fleet each one reports with its heartbeat, and the device
        // id Run places a job on. Codes reads it with the person's own token, on the loopback.
        bot: { internalUrl: trim(env.CODES_BOT_INTERNAL_URL || neighbour('http://127.0.0.1:4630')) },
        // OpenVibe.Actor (plan §AD.22): desktop and browser work a conductor hands over, as the person, on the loopback.
        actor: { internalUrl: trim(env.CODES_ACTOR_INTERNAL_URL || neighbour('http://127.0.0.1:4950')) },
        // How long a machine's fleet reading is kept before Bot is asked again (the fleet's own cache).
        fleet: { ttlMs: Math.max(0, int(env.CODES_FLEET_TTL_MS, 60_000)) },
        // OpenVibe.Media: the private objects a task's pictures live in. A proof screenshot can show anything on the
        // person's screen, so it is never public: the bytes go to Media as a private object of the person, and the
        // session shows a short-lived signed URL that only that person can use. Media takes no app keys (C-71): Codes
        // uses its Network service token (server/media.js), so without a client secret there are no pictures.
        media: {
            url: trim(env.CODES_MEDIA_URL || neighbour('https://openvibe.media')),
            app: trim(env.CODES_MEDIA_APP || 'codes'),
            ttl: int(env.CODES_MEDIA_URL_TTL, 600),
        },

        // OpenVibe.Run (plan T16): a coding task on the person's own machine is a Run job Codes starts for them.
        // sharedPlacement (plan new 269, domain/shared-nodes.js): a task of a person with no machine of their own may be
        // pinned to one of the shared nodes in CODES_SHARED_NODES. Off by default, and only with the daily free minutes set.
        run: { url: trim(env.CODES_RUN_URL || neighbour('http://127.0.0.1:4920')), sharedPlacement: bool(env.CODES_SHARED_PLACEMENT) },
        // A hosted coding job (plan 271): one on OpenVibe's own Run workers, never the person's machine. Off unless the
        // owner turns it on; every job needs a dollar budget no larger than maxUsd and a time no longer than maxMinutes.
        hosted: {
            enabled: bool(env.CODES_HOSTED_JOBS),
            maxUsd: Math.max(0, Number(env.CODES_HOSTED_MAX_USD) || 2),
            maxMinutes: Math.max(1, Math.min(90, int(env.CODES_HOSTED_MAX_MINUTES, 30))),
        },

        // GitHub (Codes C4b): the repository search behind the Home picker, and the CI and merge state beside a task's
        // pull request. Read-only, public answers; the token only raises GitHub's limits and is never shown or logged.
        github: { token: String(env.CODES_GITHUB_TOKEN || '').trim() },

        // A task's own budget (engine/budget.js): steps (tool calls), minutes (wall clock) and dollars. A limit that is
        // not set is no limit — 0 means "no limit", never a zero budget. Steps and minutes buy one wrap-up turn.
        budget: {
            steps: int(env.CODES_TASK_STEPS, 0),
            minutes: int(env.CODES_TASK_MINUTES, 0),
            usd: Number(env.CODES_TASK_USD || 0) || 0,
            // The tokens one attempt may spend, when the task does not say (a run token's budget, Codes C3).
            tokens: int(env.CODES_TASK_TOKENS, 0),
        },
        // Know (the shared lessons store, Know K): on a Link this is the portal's know/lessons.js, never a hard-coded
        // home. The path is configuration; a store that cannot be read gives no lessons, never an error.
        know: { lessons: String(env.CODES_KNOW_LESSONS || env.OPENVIBE_CODES_LESSONS || '').trim() },
        // The task's timeline (stage C2): how many automatic continues one task may have before it needs a person.
        task: { maxContinues: Math.max(0, int(env.CODES_TASK_MAX_CONTINUES, 2)) },
        // The Memory page's portable import shows a review (one tick per item, conflicts side by side) before
        // anything is written. Off by default: it needs OpenVibe.AI's import preview.
        memory: { portableReview: bool(env.CODES_MEMORY_PORTABLE_REVIEW),
            reviewedServiceSync: bool(env.CODES_MEMORY_REVIEWED_SERVICE_SYNC) },
        // The task bridge (plan new 268): owner-scoped tasks a person's own worker claims on a lease. Off unless set.
        // Claims are an HMAC under CODES_TASK_BRIDGE_SECRET (32+ characters), so a retried claim answers the same claims
        // after a restart; switched on without it, every bridge route answers 503.
        taskBridge: { enabled: env.CODES_TASK_BRIDGE_ENABLED === '1', secret: String(env.CODES_TASK_BRIDGE_SECRET || '') },
        // Goal and independent-verification flow (AL1) stays opt-in: a task without a goal behaves exactly as before.
        // The verifier is a cheap fast model on OpenVibe.AI; CODES_GOALS_MODEL may name another rung.
        goals: {
            enabled: env.CODES_GOALS_ENABLED === '1',
            model: env.CODES_GOALS_MODEL || 'deepseek-chat',
            timeoutMs: Math.max(1000, int(env.CODES_GOALS_TIMEOUT_MS, 120000)),
        },
        // The conductor (Codes C9b): one long Claude Code session on the person's own machine. A turn's wall time (the
        // session may work through a plan), and the harness a sub-task gets when the conductor names none (never an
        // Anthropic one: the conductor is the only Anthropic session).
        conductor: {
            wallMs: Math.max(60_000, int(env.CODES_CONDUCTOR_TURN_MS, 4 * 60 * 60_000)),
            subagentAgent: String(env.CODES_CONDUCTOR_SUBAGENT_AGENT || 'auto').trim() || 'auto',
        },
        // The event stream of a task (GET /api/v1/tasks/:id/events): the heartbeat that keeps a connection alive.
        sse: { heartbeatMs: Math.max(1000, int(env.CODES_SSE_HEARTBEAT_MS, 15_000)) },
        // Free coding minutes on OpenVibe's shared nodes (domain/free-minutes.js): minutes per person per UTC day, and the
        // Bot device ids (dev_…) of the shared nodes they count on. Off unless both are set; a person's own machine never counts.
        freeMinutes: {
            daily: Math.max(0, int(env.CODES_FREE_MINUTES_DAILY, 0)),
            nodes: String(env.CODES_SHARED_NODES || '').split(',').map((s) => s.trim()).filter(Boolean),
        },
        // The chat plays sandbox workers (Agent Streams S6, sandbox/worker.js): the secret their heartbeats are signed
        // with (a comma list during a rotation), and how long a worker that stopped checking in still counts.
        sandbox: {
            workerSecrets: String(env.CODES_SANDBOX_WORKER_SECRET || '').split(',').map((s) => s.trim()).filter(Boolean),
            staleMs: Math.max(10_000, int(env.CODES_SANDBOX_STALE_MS, 90_000)),
        },

    };
}

module.exports = { load };
