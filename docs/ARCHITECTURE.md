# 9Router Architecture

_Last updated: 2026-02-06_

## Executive Summary

9Router is a local AI routing gateway and dashboard built on Next.js.
It provides a single OpenAI-compatible endpoint (`/v1/*`) and routes traffic across multiple upstream providers with translation, fallback, token refresh, and usage tracking.

Core capabilities:

- OpenAI-compatible API surface for CLI/tools
- Request/response translation across provider formats
- Model combo fallback (multi-model sequence)
- Account-level fallback (multi-account per provider)
- OAuth + API-key provider connection management
- Local persistence for providers, keys, aliases, combos, settings, pricing
- Usage/cost tracking and request logging
- Optional cloud sync for multi-device/state sync

Primary runtime model:

- Next.js app routes under `src/app/api/*` implement both dashboard APIs and compatibility APIs
- A shared SSE/routing core in `src/sse/*` + `open-sse/*` handles provider execution, translation, streaming, fallback, and usage

## Scope and Boundaries

### In Scope

- Local gateway runtime
- Dashboard management APIs
- Provider authentication and token refresh
- Request translation and SSE streaming
- Local state + usage persistence
- Optional cloud sync orchestration

### Out of Scope

- Cloud service implementation behind `NEXT_PUBLIC_CLOUD_URL`
- Provider SLA/control plane outside local process
- External CLI binaries themselves (Claude CLI, Codex CLI, etc.)

## High-Level System Context

```mermaid
flowchart LR
    subgraph Clients[Developer Clients]
        C1[Claude Code]
        C2[Codex CLI]
        C3[OpenClaw / Droid / Cline / Continue / Roo]
        C4[Custom OpenAI-compatible clients]
        BROWSER[Browser Dashboard]
    end

    subgraph Router[9Router Local Process]
        API[V1 Compatibility API\n/v1/*]
        DASH[Dashboard + Management API\n/api/*]
        CORE[SSE + Translation Core\nopen-sse + src/sse]
        DB[(db.json)]
        UDB[(usage.json + log.txt)]
    end

    subgraph Upstreams[Upstream Providers]
        P1[OAuth Providers\nClaude/Codex/Gemini/Qwen/iFlow/GitHub/Kiro/Cursor/Antigravity]
        P2[API Key Providers\nOpenAI/Anthropic/OpenRouter/GLM/Kimi/MiniMax]
        P3[Compatible Nodes\nOpenAI-compatible / Anthropic-compatible]
    end

    subgraph Cloud[Optional Cloud Sync]
        CLOUD[Cloud Sync Endpoint\nNEXT_PUBLIC_CLOUD_URL]
    end

    C1 --> API
    C2 --> API
    C3 --> API
    C4 --> API
    BROWSER --> DASH

    API --> CORE
    DASH --> DB
    CORE --> DB
    CORE --> UDB

    CORE --> P1
    CORE --> P2
    CORE --> P3

    DASH --> CLOUD
```

## Core Runtime Components

## 1) API and Routing Layer (Next.js App Routes)

Main directories:

- `src/app/api/v1/*` and `src/app/api/v1beta/*` for compatibility APIs
- `src/app/api/*` for management/configuration APIs
- Next rewrites in `next.config.mjs` map `/v1/*` to `/api/v1/*`

Important compatibility routes:

- `src/app/api/v1/chat/completions/route.js`
- `src/app/api/v1/messages/route.js`
- `src/app/api/v1/responses/route.js`
- `src/app/api/v1/models/route.js`
- `src/app/api/v1/messages/count_tokens/route.js`
- `src/app/api/v1beta/models/route.js`
- `src/app/api/v1beta/models/[...path]/route.js`

Management domains:

- Auth/settings: `src/app/api/auth/*`, `src/app/api/settings/*`
- Providers/connections: `src/app/api/providers*`
- Provider nodes: `src/app/api/provider-nodes*`
- OAuth: `src/app/api/oauth/*`
- Keys/aliases/combos/pricing: `src/app/api/keys*`, `src/app/api/models/alias`, `src/app/api/combos*`, `src/app/api/pricing`
- Usage: `src/app/api/usage/*`
- Sync/cloud: `src/app/api/sync/*`, `src/app/api/cloud/*`
- CLI tooling helpers: `src/app/api/cli-tools/*`

## 2) SSE + Translation Core

Main flow modules:

- Entry: `src/sse/handlers/chat.js`
- Core orchestration: `open-sse/handlers/chatCore.js`
- Provider execution adapters: `open-sse/executors/*`
- Format detection/provider config: `open-sse/services/provider.js`
- Model parse/resolve: `src/sse/services/model.js`, `open-sse/services/model.js`
- Account fallback logic: `open-sse/services/accountFallback.js`
- Account pool (error classification + session failure cache): `open-sse/services/accountPool.js`
- Translation registry: `open-sse/translator/index.js`
- Stream transformations: `open-sse/utils/stream.js`, `open-sse/utils/streamHandler.js`
- Usage extraction/normalization: `open-sse/utils/usageTracking.js`

## 3) Persistence Layer

Primary state DB:

- `src/lib/localDb.js`
- file: `${DATA_DIR}/db.json` (or `~/.9router/db.json` when `DATA_DIR` is unset)
- entities: providerConnections, providerNodes, modelAliases, combos, apiKeys, settings, pricing

Usage DB:

- `src/lib/usageDb.js`
- files: `~/.9router/usage.json`, `~/.9router/log.txt`
- note: currently independent from `DATA_DIR`

## 4) Auth + Security Surfaces

- Dashboard cookie auth: `src/proxy.js`, `src/app/api/auth/login/route.js`
- API key generation/verification: `src/shared/utils/apiKey.js`
- Provider secrets persisted in `providerConnections` entries
- Optional proxy support for upstream calls via env proxy variables (`open-sse/utils/proxyFetch.js`)

## 5) Cloud Sync

- Scheduler init: `src/lib/initCloudSync.js`, `src/shared/services/initializeCloudSync.js`
- Periodic task: `src/shared/services/cloudSyncScheduler.js`
- Control route: `src/app/api/sync/cloud/route.js`

## Request Lifecycle (`/v1/chat/completions`)

```mermaid
sequenceDiagram
    autonumber
    participant Client as CLI/SDK Client
    participant Route as /api/v1/chat/completions
    participant Chat as src/sse/handlers/chat
    participant Core as open-sse/handlers/chatCore
    participant Model as Model Resolver
    participant Auth as Credential Selector
    participant Exec as Provider Executor
    participant Prov as Upstream Provider
    participant Stream as Stream Translator
    participant Usage as usageDb

    Client->>Route: POST /v1/chat/completions
    Route->>Chat: handleChat(request)
    Chat->>Model: parse/resolve model or combo

    alt Combo model
        Chat->>Chat: iterate combo models (handleComboChat)
    end

    Chat->>Auth: getProviderCredentials(provider)
    Auth-->>Chat: active account + tokens/api key

    Chat->>Core: handleChatCore(body, modelInfo, credentials)
    Core->>Core: detect source format
    Core->>Core: translate request to target format
    Core->>Exec: execute(provider, transformedBody)
    Exec->>Prov: upstream API call
    Prov-->>Exec: SSE/JSON response
    Exec-->>Core: response + metadata

    alt 401/403
        Core->>Exec: refreshCredentials()
        Exec-->>Core: updated tokens
        Core->>Exec: retry request
    end

    Core->>Stream: translate/normalize stream to client format
    Stream-->>Client: SSE chunks / JSON response

    Stream->>Usage: extract usage + persist history/log
```

## Combo + Account Fallback Flow

```mermaid
flowchart TD
    A[Incoming model string] --> B{Is combo name?}
    B -- Yes --> C[Load combo models sequence]
    B -- No --> D[Single model path]

    C --> E[Try model N]
    E --> F[Resolve provider/model]
    D --> F

    F --> G[Select account credentials]
    G --> H{Credentials available?}
    H -- No --> I[Return provider unavailable]
    H -- Yes --> J[Execute request]

    J --> K{Success?}
    K -- Yes --> L[Return response]
    K -- No --> M{Fallback-eligible error?}

    M -- No --> N[Return error]
    M -- Yes --> O[Mark account unavailable cooldown]
    O --> P{Another account for provider?}
    P -- Yes --> G
    P -- No --> Q{In combo with next model?}
    Q -- Yes --> E
    Q -- No --> R[Return all unavailable]
```

Fallback decisions are driven by `open-sse/services/accountFallback.js` using status codes and error-message heuristics.

### Account pool semantics (`open-sse/services/accountPool.js`)

Whenever a provider has more than one active connection, the single-model path in
`src/sse/handlers/chat.js` treats them as one pool and feeds each selected
credential into the normal executor. The pool layer only decides *which* account
gets the request and *when to move on*:

- `classifyPoolError(status, errorText)` reuses `accountFallback.js` rules to
  produce one of three actions:
  - **fallback** — 429/quota/rate-limit/auth/5xx → cooldown the account (durable
    `modelLock_*` via `markAccountUnavailable`) and try the next one.
  - **capability** — "model not found / not supported for this account" →
    retire that account+model pair (long model lock) and try the next account.
    New model ids work automatically; no per-model alias or combo is needed.
  - **non-fallback** — malformed request / context overflow → return to the
    client immediately; rotating accounts cannot fix it.
- A session-scoped, in-memory failure cache records which account failed for
  which model in the current logical conversation (keyed by the client session
  id / assistant-text hash, shared across accounts). Follow-up requests skip a
  cooling-down account even before the durable DB lock is written, and the cache
  is cleared for the winning account on success.
- Works identically for every provider and every chat request format
  (`/v1/chat/completions`, `/v1/messages`, `/v1/responses`), because all of them
  funnel through the same `handleSingleModelChat` loop. Combos are unaffected:
  they still fan out over their own model list and call the single-model path.

### Headroom compression modes

The `headroomEnabled` + `headroomMode` settings choose how the optional
[Headroom](https://github.com/headroomlabs-ai/headroom) integration is applied to
chat requests (`headroomUrl` points at a local proxy):

- **`compress`** (default) — `compressWithHeadroom()` in `open-sse/rtk/headroom.js`
  POSTs the translated OpenAI-shaped messages to Headroom's `/v1/compress` and
  writes the result back. Messages only; fail-open. Tool schemas, system prompts
  and output shaping are out of scope for that endpoint by design.
- **`pipeline`** — `open-sse/services/headroomPipeline.js` + the hook in
  `open-sse/utils/proxyFetch.js` route the executor's own upstream inference calls
  through Headroom using its per-request `x-headroom-base-url` override. AsyncLocalStorage
  scopes the routing to `executor.execute()` so token refresh/usage calls stay direct,
  only `/v1/{chat/completions,responses,messages}` paths are rewritten, loopback/private
  upstreams are skipped, and connection failures fail open to the provider. This gives
  the full Headroom pipeline (messages + tools + system + output shaping) with stock
  Headroom — no fork. Requires the proxy; 9Router's account pool still selects the
  credential before the Headroom hop. When using pipeline mode, keep Headroom's retries
  disabled (`--retry-max-attempts 1`) so 429s reach the account pool immediately.

## Bridge Discovery API

A bridge/plugin (e.g. a VS Code chat provider) only needs a base URL and an API
key; account selection stays server-side. To render provider/combos/pools
pickers, these read-only, secret-free endpoints are available under `/v1`
(same CORS/no-store behavior as `/v1/models`):

- `GET /v1/providers` — providers that currently have at least one active
  connection, plus usable no-auth free providers (e.g. OpenCode Free), each
  with its routable models grouped underneath. `?kind=` accepts any of
  `llm,image,tts,stt,embedding,imageToText,video,webSearch,webFetch`
  (default `llm`). Providers with no active account and no free access never
  appear, so a model in this list is always routable. Model entries include
  `name` when known.

### Live provider model lists

Model lists are fetched from the provider whenever its registry entry declares
a `modelsFetcher`, so the catalog tracks the account instead of a snapshot:

- `modelsFetcher: { url, type, auth? }` on the registry entry; `auth` is
  `"bearer"` or `"api-key"` and carries the selected connection's own
  credential (never a global key). Public endpoints (OpenCode Free, OpenRouter,
  Venice, Vercel AI Gateway, Kilo, Airforce, MiMo) omit `auth`.
- Implemented in `src/lib/providers/liveModels.js`: 8s timeout, 10-minute
  in-memory cache keyed per provider/connection, fail-open to the registry's
  static `models` list (offline fallback only).
- Applies to every catalog surface (`/v1/models`, `/v1/providers`,
  `/v1/combos`, `/v1/bridge`) and to the dashboard's model selector through
  `GET /api/providers/{connectionId}/models` (same fetcher, per connection).
- OpenRouter uses `type: "openrouter-all"`: the full live catalog with chat
  models flagged `free: true` when pricing is 0/0. The bridge splits those into
  separate "OpenRouter" / "OpenRouter Free" picker groups; routing ids are
  unchanged.
- Ollama uses its account-scoped `https://ollama.com/api/tags`, which also
  excludes models retired upstream; Perplexity uses its authenticated
  `/v1/models`.
- Providers without a list endpoint keep the static registry list as their
  source of truth; adding `modelsFetcher` makes them dynamic without other
  code changes.
- `GET /v1/combos` — configured combos with their models; every model carries
  `available: true|false` based on whether its provider has an active connection.
- `GET /v1/pools` — per-provider account pool health as counts only
  (`connections`, `ready`, `cooling`, `unavailable`, `locks`, `strategy`,
  `last_activity`). No account ids, names or credentials are exposed.
  `?models=1` adds `model_count` (slower: resolves live catalogs).
- `GET /v1/bridge` — one-call manifest: `modes` metadata plus `providers`,
  `pools` and `combos` inline, with `counts`. Intended for picker bootstrap.

The payload builders live in `src/lib/bridge/discovery.js` and are pure so they
can be unit-tested without the DB (`tests/unit/bridge-discovery.test.js`).

## Local Model Management

Local providers get a dedicated manager on their provider page and
dashboard-auth endpoints under `/api/local`:

- `ollama-local` — installed models (`/api/tags`), running models with VRAM
  (`/api/ps`), latency test, delete and unload proxied through
  `/api/local/ollama/{status,models,unload,test}`. `POST
  /api/local/ollama/pull` streams Ollama's NDJSON pull progress so the UI can
  render a live progress bar, and the install combobox is populated from a
  cached scrape of ollama.com/library (`/api/local/ollama/library`, curated
  offline fallback, per-model tags).
- `llamacpp` (port 8080) and `vllm` (port 8000) — keyless local providers in
  the Free group, configured through a connection (Server URL) so the same
  provider can point at a remote instance. They expose nothing until a
  connection exists and the server answers; `{{baseUrl}}/v1/models` is then
  fetched live. `/api/local/server/status` reports health, the served model and
  llama.cpp's context size; the provider page shows a connection selector,
  per-connection models and (local hosts only) process start/stop + logs.
- Ollama Cloud lives under API Key (it needs a key); Ollama Local is keyless
  (Free). Both are connection-based; `keyOptional` providers validate without a
  credential by probing their models endpoint.
- `modelsFetcher` URLs understand `{{baseUrl}}`, expanded from the
  connection's `providerSpecificData.baseUrl` or the provider's default
  transport origin (localhost:11434 / 8080 / 8000).
- `/api/local/*` is dashboard-auth protected; remote callers are subject to
  the same SSRF guard as provider-node validation.
- `src/lib/local/processManager.js` starts/stops local inference processes
  (`llama-server -hf …`, `vllm serve …`, `ollama serve`) detached, records pid
  state and logs to `~/.9router/local/<provider>.*`, validates every argument
  (shell-safe tokens) and parses vLLM's Prometheus `/metrics` for the UI.
  State detection checks the managed pid first, then scans the system process
  table (`parseProcessList`) for an existing `ollama serve` / `llama-server` /
  `vllm serve`, and finally falls back to "external" when the endpoint answers
  but no local process matches (containers, remote hosts). The panel offers
  Stop only for processes this app started.

## Dashboard Chat Panel

`/dashboard/basic-chat` (Chat in the sidebar) is a routing-aware chat UI:

- Model/combo picker fed by `GET /api/chat/models` — the same live catalog the
  API serves (providers, free providers, combos).
- `POST /api/chat/completions` proxies the body to the internal chat handler
  with a local API key, streams the response unchanged, and appends a final
  `event: 9router.routing` block. The trace is looked up by the request body's
  `metadata.clientRequestId` (newest-rows scan), so timing races are avoided.
- Each answer renders a routing card (provider, account, combo order, fallback
  attempts with statuses/actions, TTFT, total latency, tokens) plus a Run
  Details panel with the raw trace.

## Remote Agent Host

`/dashboard/remote` turns the 9Router machine into a VS Code remote agent host:

- `src/lib/remote/agentHost.js` drives the VS Code CLI: `code agent host
  --tunnel --name <host>` starts a standalone Agent Host (AHP over WebSocket)
  exposed through a dev tunnel, logged to `~/.9router/remote/agent-host.log`.
  `code agent endpoints` (with connection tokens) and `code agent ps` feed the
  dashboard's endpoint/session lists; workspaces are cloned into
  `~/.9router/remote/workspaces` with strict URL/branch validation.
- Clients connect from the desktop Agents window (New session → Remote →
  Tunnels) or `insiders.vscode.dev/agents`; sessions run next to the workspace
  on this machine and survive client disconnects.
- Harnesses (Claude Code / Codex / opencode) read their own model config on the
  host — point them at `http://127.0.0.1:20128` with the CLI Tools page so
  remote sessions consume 9Router providers/comboes/pools.
- API: `GET/POST/DELETE /api/remote/agent`, `GET /api/remote/agent/logs`
  (dashboard-auth).

## Cloud Agent Sessions

`src/lib/remote/sessions.js` + `/api/v1/agent/sessions*` (API-key auth) run
agent sessions on the 9Router machine:

- A session binds to a workspace copy (`~/.9router/remote/workspaces`) and a
  harness CLI (`claude` preferred, `opencode` fallback) spawned with the
  harness env pointed at the local 9Router (`ANTHROPIC_BASE_URL`,
  `OPENAI_BASE_URL`, API key), so its models come from 9Router
  providers/combos/pools.
- `claude -p --output-format stream-json --include-partial-messages` output is
  parsed into SSE events (`text`, `thinking`, `tool`, `result`, `done`); the
  transcript and harness session id are persisted, so sessions survive client
  disconnects.
- `--resume <id>` continues a session and `--resume <id> --fork-session` backs
  the fork endpoint; stop kills the running harness.
- The VS Code bridge registers this as a native chat session type (`9router`)
  through the `chatSessionsProvider` proposed API: session list, fork, model
  option group and streaming markdown are all built-in UI, which gives the
  same "continue elsewhere" experience as cloud sessions but on this host.

## Remote Workspace Tunnel (VS Code harness on this machine)

`code tunnel` (VS Code Server + tunnel) is managed from `/dashboard/remote`:

- `src/lib/remote/tunnel.js` starts/stops `code tunnel --name <host>
  --accept-server-license-terms` (or `tunnel service install` for an
  always-on service), logs to `~/.9router/remote/tunnel.log` and surfaces the
  `https://vscode.dev/tunnel/<name>` URL plus the GitHub device code from the
  log. API: `/api/remote/tunnel` (dashboard) and `/api/v1/remote/tunnel`
  (API-key).
- Connecting a client to that tunnel runs **VS Code Server and the extension
  host on this machine**, so the normal chat harness — tools, terminal, MCP
  servers, model picker — executes here against the local workspace copies.
- The bridges prefer the workspace extension host (`extensionKind:
  ["workspace", "ui"]`), so in a remote window they run on this machine and
  serve this machine's 9Router models. `9Router Bridge: Add This Machine as
  Provider` writes a group with `baseUrl: http://127.0.0.1:20128/v1` for the
  window that runs it (remote or local).
- The Agent Host path (`code agent host --tunnel`) remains for the Agents
  window harnesses (Copilot/Claude/Codex) with handoff support.

## OAuth Onboarding and Token Refresh Lifecycle

```mermaid
sequenceDiagram
    autonumber
    participant UI as Dashboard UI
    participant OAuth as /api/oauth/[provider]/[action]
    participant ProvAuth as Provider Auth Server
    participant DB as localDb
    participant Test as /api/providers/[id]/test
    participant Exec as Provider Executor

    UI->>OAuth: GET authorize or device-code
    OAuth->>ProvAuth: create auth/device flow
    ProvAuth-->>OAuth: auth URL or device code payload
    OAuth-->>UI: flow data

    UI->>OAuth: POST exchange or poll
    OAuth->>ProvAuth: token exchange/poll
    ProvAuth-->>OAuth: access/refresh tokens
    OAuth->>DB: createProviderConnection(oauth data)
    OAuth-->>UI: success + connection id

    UI->>Test: POST /api/providers/[id]/test
    Test->>Exec: validate credentials / optional refresh
    Exec-->>Test: valid or refreshed token info
    Test->>DB: update status/tokens/errors
    Test-->>UI: validation result
```

Refresh during live traffic is executed inside `open-sse/handlers/chatCore.js` via executor `refreshCredentials()`.

## Cloud Sync Lifecycle (Enable / Sync / Disable)

```mermaid
sequenceDiagram
    autonumber
    participant UI as Endpoint Page UI
    participant Sync as /api/sync/cloud
    participant DB as localDb
    participant Cloud as External Cloud Sync
    participant Claude as ~/.claude/settings.json

    UI->>Sync: POST action=enable
    Sync->>DB: set cloudEnabled=true
    Sync->>DB: ensure API key exists
    Sync->>Cloud: POST /sync/{machineId} (providers/aliases/combos/keys)
    Cloud-->>Sync: sync result
    Sync->>Cloud: GET /{machineId}/v1/verify
    Sync-->>UI: enabled + verification status

    UI->>Sync: POST action=sync
    Sync->>Cloud: POST /sync/{machineId}
    Cloud-->>Sync: remote data
    Sync->>DB: update newer local tokens/status
    Sync-->>UI: synced

    UI->>Sync: POST action=disable
    Sync->>DB: set cloudEnabled=false
    Sync->>Cloud: DELETE /sync/{machineId}
    Sync->>Claude: switch ANTHROPIC_BASE_URL back to local (if needed)
    Sync-->>UI: disabled
```

Periodic sync is triggered by `CloudSyncScheduler` when cloud is enabled.

## Data Model and Storage Map

```mermaid
erDiagram
    SETTINGS ||--o{ PROVIDER_CONNECTION : controls
    PROVIDER_NODE ||--o{ PROVIDER_CONNECTION : backs_compatible_provider
    PROVIDER_CONNECTION ||--o{ USAGE_ENTRY : emits_usage

    SETTINGS {
      boolean cloudEnabled
      number stickyRoundRobinLimit
      boolean requireLogin
      string password_hash
    }

    PROVIDER_CONNECTION {
      string id
      string provider
      string authType
      string name
      number priority
      boolean isActive
      string apiKey
      string accessToken
      string refreshToken
      string expiresAt
      string testStatus
      string lastError
      string rateLimitedUntil
      json providerSpecificData
    }

    PROVIDER_NODE {
      string id
      string type
      string name
      string prefix
      string apiType
      string baseUrl
    }

    MODEL_ALIAS {
      string alias
      string targetModel
    }

    COMBO {
      string id
      string name
      string[] models
    }

    API_KEY {
      string id
      string name
      string key
      string machineId
      boolean isActive
    }

    USAGE_ENTRY {
      string provider
      string model
      number prompt_tokens
      number completion_tokens
      string connectionId
      string timestamp
    }
```

Physical storage files:

- main state: `${DATA_DIR}/db.json` (or `~/.9router/db.json`)
- usage stats: `~/.9router/usage.json`
- request log lines: `~/.9router/log.txt`
- optional translator/request debug sessions: `<repo>/logs/...`

## Deployment Topology

```mermaid
flowchart LR
    subgraph LocalHost[Developer Host]
        CLI[CLI Tools]
        Browser[Dashboard Browser]
    end

    subgraph ContainerOrProcess[9Router Runtime]
        Next[Next.js Server\nPORT=20128]
        Core[SSE Core + Executors]
        MainDB[(db.json)]
        UsageDB[(usage.json/log.txt)]
    end

    subgraph External[External Services]
        Providers[AI Providers]
        SyncCloud[Cloud Sync Service]
    end

    CLI --> Next
    Browser --> Next
    Next --> Core
    Next --> MainDB
    Core --> MainDB
    Core --> UsageDB
    Core --> Providers
    Next --> SyncCloud
```

## Module Mapping (Decision-Critical)

### Route and API Modules

- `src/app/api/v1/*`, `src/app/api/v1beta/*`: compatibility APIs
- `src/app/api/v1/{providers,combos,pools,bridge}`: bridge discovery APIs
- `src/app/api/providers*`: provider CRUD, validation, testing
- `src/app/api/provider-nodes*`: custom compatible node management
- `src/app/api/oauth/*`: OAuth/device-code flows
- `src/app/api/keys*`: local API key lifecycle
- `src/app/api/models/alias`: alias management
- `src/app/api/combos*`: fallback combo management
- `src/app/api/pricing`: pricing overrides for cost calculation
- `src/app/api/usage/*`: usage and logs APIs
- `src/app/api/sync/*` + `src/app/api/cloud/*`: cloud sync and cloud-facing helpers
- `src/app/api/cli-tools/*`: local CLI config writers/checkers

### Routing and Execution Core

- `src/sse/handlers/chat.js`: request parse, combo handling, account selection loop
- `open-sse/handlers/chatCore.js`: translation, executor dispatch, retry/refresh handling, stream setup
- `open-sse/executors/*`: provider-specific network and format behavior

### Translation Registry and Format Converters

- `open-sse/translator/index.js`: translator registry and orchestration
- Request translators: `open-sse/translator/request/*`
- Response translators: `open-sse/translator/response/*`
- Format constants: `open-sse/translator/formats.js`

### Persistence

- `src/lib/localDb.js`: persistent config/state
- `src/lib/usageDb.js`: usage history and rolling request logs

## Provider Executor Coverage

Specialized executors:

- `antigravity`
- `gemini-cli`
- `github`
- `kiro`
- `codex`
- `cursor`

Default executor path:

- all other providers (including compatible node providers) use `open-sse/executors/default.js`

## Format Translation Coverage

Detected source formats include:

- `openai`
- `openai-responses`
- `claude`
- `gemini`

Target formats include:

- OpenAI chat/Responses
- Claude
- Gemini/Gemini-CLI/Antigravity envelope
- Kiro
- Cursor

Translations are selected dynamically based on source payload shape and provider target format.

## Failure Modes and Resilience

## 1) Account/Provider Availability

- provider account cooldown on transient/rate/auth errors
- account fallback before failing request
- combo model fallback when current model/provider path is exhausted

## 2) Token Expiry

- pre-check and refresh with retry for refreshable providers
- 401/403 retry after refresh attempt in core path

## 3) Stream Safety

- disconnect-aware stream controller
- translation stream with end-of-stream flush and `[DONE]` handling
- usage estimation fallback when provider usage metadata is missing

## 4) Cloud Sync Degradation

- sync errors are surfaced but local runtime continues
- scheduler has retry-capable logic, but periodic execution currently calls single-attempt sync by default

## 5) Data Integrity

- DB shape migration/repair for missing keys
- corrupt JSON reset safeguards for localDb and usageDb

## Observability and Operational Signals

Runtime visibility sources:

- console logs from `src/sse/utils/logger.js`
- per-request usage aggregates in `usage.json`
- textual request status log in `log.txt`
- optional deep request/translation logs under `logs/` when `ENABLE_REQUEST_LOGS=true`
- dashboard usage endpoints (`/api/usage/*`) for UI consumption

## Security-Sensitive Boundaries

- JWT secret (`JWT_SECRET`) secures dashboard session cookie verification/signing
- Initial password fallback (`INITIAL_PASSWORD`, default `123456`) must be overridden in real deployments
- API key HMAC secret (`API_KEY_SECRET`) secures generated local API key format
- Provider secrets (API keys/tokens) are persisted in local DB and should be protected at filesystem level
- Cloud sync endpoints rely on API key auth + machine id semantics

## Environment and Runtime Matrix

Environment variables actively used by code:

- App/auth: `JWT_SECRET`, `INITIAL_PASSWORD`
- Storage: `DATA_DIR`
- Security hashing: `API_KEY_SECRET`, `MACHINE_ID_SALT`
- Logging: `ENABLE_REQUEST_LOGS`
- Sync/cloud URLing: `NEXT_PUBLIC_BASE_URL`, `NEXT_PUBLIC_CLOUD_URL`
- Outbound proxy: `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY` and lowercase variants
- Platform/runtime helpers (not app-specific config): `APPDATA`, `NODE_ENV`, `PORT`, `HOSTNAME`

## Known Architectural Notes

1. `usageDb` currently stores under `~/.9router` and does not follow `DATA_DIR`.
2. `/api/v1/route.js` returns a static model list and is not the main models source used by `/v1/models`.
3. Request logger writes full headers/body when enabled; treat log directory as sensitive.
4. Cloud behavior depends on correct `NEXT_PUBLIC_BASE_URL` and cloud endpoint reachability.
5. The OpenCode free-tier fingerprint in `open-sse/utils/opencodeFingerprint.js` rewrites `tools` before the upstream call: a caller tool that already uses a fingerprint name (`read`/`shell`) adopts OpenCode's definition when its parameters can carry them, otherwise it is aliased and restored on the response side. The definitions are a frozen capture of the OpenCode CLI, so `shell`'s description embeds the capture platform (`Linux`/`bash`) and is rewritten for clients on any other platform.

## Operational Verification Checklist

- Build from source: `cd /root/dev/9router && npm run build`
- Build Docker image: `cd /root/dev/9router && docker build -t 9router .`
- Start service and verify:
- `GET /api/settings`
- `GET /api/v1/models`
- CLI target base URL should be `http://<host>:20128/v1` when `PORT=20128`
