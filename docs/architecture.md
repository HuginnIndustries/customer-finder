# Architecture

customer-finder is one Node.js package: a TypeScript kernel with three shells — a CLI, a local web server (plus the
static browser UI it delivers) and an MCP stdio server for AI agents. It runs entirely on the user's machine. The
authoritative design is [`docs/spec/reimplementation-spec.md`](spec/reimplementation-spec.md) (amendments A01–A04)
and, for the MCP shell, [`docs/spec/amendment-A05-mcp-server.md`](spec/amendment-A05-mcp-server.md) and
[`docs/spec/amendment-A06-route-writes-through-serve.md`](spec/amendment-A06-route-writes-through-serve.md) (the
agent tool core and the agent route); this page is the map.

```
     browser (127.0.0.1 only)          terminal                      AI agent (Claude Code, Hermes, …)
  ┌──────────────────────────┐   ┌──────────────────────────┐   ┌────────────────────────────┐
  │ web/  (Preact, Vite)     │   │ cli/  customer-finder    │   │ MCP client; starts         │
  │ imports api-types only   │   │       <command>          │   │ `customer-finder mcp`      │
  └────────────┬─────────────┘   └──┬─────────┬─────────┬───┘   └──────────────┬─────────────┘
               │ JSON API + SSE     │ `serve` │ in-     │ `mcp`                │ JSON-RPC over stdio
               │ (session cookie,   │ spawns  │ process │ spawns it            │ (no listener)
               │ CSRF, Host/Origin) │ it      │         │ (inherited stdio)    │
  ┌────────────▼─────────────┐      │         │         │       ┌──────────────▼─────────────┐
  │ server/  (hono)          │◄─────┘         │         └──────►│ mcp/  (stdio server)       │
  └────────────┬─────────────┘                │                 └──────────────┬─────────────┘
               │                              │                 ┌──────────────▼─────────────┐
               │                              │                 │ agent/ (tool core, no SDK) │
               │                              │                 └──────────────┬─────────────┘
  ┌────────────▼──────────────────────────────▼────────────────────────────────▼─────────────┐
  │ app/container — composition root: data dir, instance lock, store, secrets, every adapter │
  │ and every service (one App per process; in mcp/ one per call or the shared write slot)   │
  └────────────┬──────────────────────────────────────────────┬──────────────────────────────┘
               │                                              │
  ┌────────────▼─────────────┐                  ┌─────────────▼───────────────────────┐
  │ services/ (S0 … S3)      │                  │ adapters/ (one per port, no adapter │
  │ use cases, operations,   │─────────────────►│ imports another): sqlite, llm-pi,   │
  │ locks, budgets           │                  │ fetch-gate, search, secrets, …      │
  └────────────┬─────────────┘                  └─────────────┬───────────────────────┘
               │ ports/ (interfaces)                          │
  ┌────────────▼──────────────────────────────────────────────▼───┐
  │ domain/  — pure: no I/O, no node:* imports                    │
  └───────────────────────────────────────────────────────────────┘
```

While `serve` runs, `mcp/` sends its write and egress calls to `server/` over HTTP on `127.0.0.1` (the agent route,
[below](#the-agent-route-a06)); `server/` runs them through the same `agent/` core on its own App.

## Rings (enforced by `test/architecture.test.ts`, T-ARCH-01)

- **domain** (`src/domain/*`) is pure. It may import only other domain modules and zod, htmlparser2 and ipaddr.js.
  It covers the model and enums, URL rules, the IP policy, redaction, text and CSV helpers, dedupe and merge keys,
  the query planner, search normalisation, web heuristics, prompt templates, the decoder and LLM outcome classifier,
  the catalogue and selectors, record normalisation, the OSM query builder and CSV import mapping.
- **ports** (`src/ports/*`) are type-only interfaces: `LlmClient`, `SearchProvider`, `PageFetcher`, `Resolver`,
  `Geocoder`, `Store`, `SecretStore`, `Downloader`, `TabularReader`, `ProspectSource`, `WorkerHost` and the others.
- **adapters** (`src/adapters/*`) implement one port each, with their own third-party package:
  - `sqlite`: better-sqlite3, migrations, FTS5 and R*Tree.
  - `llm-pi`: `@earendil-works/pi-ai` 1.0.4.
  - `fetch-gate`: undici with DNS-pinned connects.
  - `search`: Serper, SerpAPI and Google CSE.
  - `geocoder-nominatim`.
  - `secrets`: the OS keychain, or the opt-in `0600` file.
  - `download`: resumable, validator-checked downloads.
  - `tabular`: csv-parse and yauzl.
  - `osm-extract`: PBF import in a worker thread.
  - `overpass`, `npi-registry`, `datasets` and `system` (logger, clock, ids, instance lock, files).
  - Adapters never import each other. Shared infrastructure arrives as an injected port.
- **services** (`src/services/*`) hold the use cases, layered S0 → S3. A service imports only lower layers, never an
  adapter, and never `node:fs` / `net` / `http`.
  - S0: `operations`, `usage`, `pipeline`, `trash`, `export`, `backup`, `geocode`, `merge` (A05; the running-operation
    check arrives as an injected predicate, since S0 services cannot import each other).
  - S1: `settings`, `catalogue`, `datasets`.
  - S2: `sources`, `contacts`, `outreach`, `type-suggest`.
  - S3: `discovery`, `csv-import`.
- **app** (`src/app/container.ts`) is the only module that constructs adapters. The three shells — **cli**,
  **server** and **mcp** — call services through the app and never import each other. **web** imports only the
  type-only `src/server/api-types.ts`. `src/app/server-info.ts` reads and writes `server.json`, so the MCP shell can
  find a running `serve` without importing the server.
- **agent** (`src/agent/*`, A06 D066) is the SDK-free tool core of the 37 agent tools. It sits between app / services
  and the shells that run it. It may import app, services, domain and ports (types only), among packages only zod,
  and among built-ins only `node:fs`, `node:path` (the two file tools) and `node:crypto` (the plan fingerprint, the
  D071 hello proof and answer signature); no
  dynamic module loading. It never imports adapters, the MCP SDK, cli, server, mcp or web. Two shells run it: mcp,
  and in the server **only `src/server/routes/agent.ts`** (the agent route), the one server file allowed to import
  it. No other server file imports it, and the CLI never does (T-ARCH-01 has a planted violation per rule). It runs
  against interfaces, so it does not know which process hosts it:
  - `context.ts`: `AgentAccess` (`read(fn)`, `write(fn)` whose lease can `hold()` the write access through an
    operation, the write App while open) and the per-call `AgentContext` (access, the host's operation handles, plan
    handles and rolling destructive cap, the consent layer, host facts, editor `agent`, clock, abort signal, progress
    listener). An egress call that needs the human's consent returns `NeedsConsent` (the plan summary); the host asks
    and answers through `AgentConsent.accepted` on the retried call;
  - `tool.ts` (the tool shape, annotation flags, the per-call cap check), `catalogue.ts` (the tools in `tools/list`
    order), `read-tools.ts` (13 read tools), `write-tools.ts` (19 local write tools and the batch runner),
    `egress-tools.ts` (5 egress tools, the consent summary, the drift check at execution);
  - `schemas.ts` (zod argument, data and envelope schemas, row projections), `envelope.ts` (the envelope's data part
    and the error mapping), `operations.ts` (`OperationState`, the handle-table contract, the outcome rule),
    `plan.ts` (plans, the fingerprint, `planDrift`, what a plan token binds);
  - `files.ts`: like the CLI it owns its file-system edge — exports go only to `<data dir>/exports/`, and CSV paths
    are checked before a service reads them: inside a folder listed in `mcp.importDirs` (D077, on the settings of the
    App that runs the call — `serve`'s when routed), then the D063 rules; the file is then opened once, checked on
    the descriptor (D081) and handed to the service as bytes, which the `TabularReader` port accepts in place of a
    path; at most two such contents are held at once per process (`csvImportContents`, D082), a further call is
    `operation_busy` before it reads;
  - shared by both hosts: `limits.ts` (`RollingLimits`: the call-rate and rolling destructive caps) and
    `operation-table.ts` (the SDK-free operation-handle table);
  - the agent route's two halves (A06): `rpc.ts` (the wire format and its zod schemas, the `rpc` protocol number,
    the version-skew message) and `rpc-host.ts` (`AgentRpcHost`, serve's host of the core: its App as access, its
    per-token limits and operation table, the forwarded consent as the call's single plan handle).
- **mcp** (`src/mcp/*`, A05 spec-M51) may import agent, app, services, domain and ports (types only), and among
  packages only `@modelcontextprotocol/server` (and its subpaths) and zod. It never imports adapters, cli, server or
  web, and nothing imports it (T-ARCH-01 has a planted violation per rule). Logic two shells share lives below them,
  e.g. the error-kind → exit-code table `exitCodeOfKind` in `domain/model`. Its files:
  - `main.ts` (rebinds the console to stderr before anything loads) and `run.ts` (flags, stdout guard, start line,
    `serveStdio`, shutdown); `server.ts` (registers the agent catalogue on one `McpServer` per connection, all
    sharing one `McpShell`; the call-rate limit, the cap and argument checks, the output-schema check);
  - `shell.ts` + `slot.ts` (the `AgentAccess` of this process: per-call read Apps and the shared write slot, below),
    `tools.ts` (the core's `AgentContext` for one MCP call), `envelope.ts` (the text block and `CallToolResult`
    around the core's envelope; the redaction choke point), `schemas.ts` (the zod schemas listed as compact JSON
    Schema 2020-12), `limits.ts` (rolling destructive and call-rate limits);
  - `consent.ts` (MRTR / form-elicitation consent around the core's `NeedsConsent`), `tokens.ts` (single-use plan
    tokens), `operations.ts` (the operation table behind `operation_get` / `operation_cancel`, plus remote handles of
    operations that run in serve);
  - `router.ts` (A06: per call, run locally or forward to a running `serve`) and `agent-client.ts` (the route's
    client). `agent-client.ts` is the only network code in mcp: `node:http`, dialling `127.0.0.1` only (T-MCP-02
    checks it statically).
- **server** (`src/server/*`) is the hono shell behind `serve`. One file is an exception to the rings above:
  `src/server/routes/agent.ts`, the agent route, is the only server file that may import agent/ (`AGENT_ROUTE` in
  `test/arch/rings.ts`). `security.ts` runs that route's own gate instead of the browser session checks, and
  `startup.ts` holds the start-up wait for the lock.

## Processes and the instance lock

One data directory has one writer at a time: a write takes the instance lock (`instance.lock`, which records the
holder's pid and mode); a second writer gets `operation_busy` (exit code 4) with a message naming the holder. Reads
open SQLite read-only (WAL) and never take the lock.

| Process | Started by | Data access | Lock |
|---|---|---|---|
| CLI read command (`list`, `show`, `plan` without `--resolve`, `merge --dry-run`, …) | the user | read-only App | none |
| CLI write command | the user | write App | held for the command (mode `cli`) |
| `serve` → `dist/server/main.js` | `customer-finder serve` (spawned child) | one write App | held for the server's lifetime (mode `serve`); at start it waits up to 10 s for an `mcp` / `cli` holder (D068) |
| `mcp` → `dist/mcp/main.js` | the agent's client, through `customer-finder mcp` (spawned child, inherited stdio) | per call, below | per write call (mode `mcp`); none while `serve` runs (writes are routed to it) |

Inside the MCP process (D051, A06 D064 / D069):

| Tool class | App | Lock |
|---|---|---|
| read tools; without `serve` also `export` and the merge / CSV dry runs | a read-only App opened for the call and closed after | none: read tools work while `serve` runs |
| local write tools | the shared write slot: the first writer opens the write App, parallel calls in the process share it | held for the call, released when the last lease ends |
| egress tools, `csv_import` commit | the write slot, pinned while the operation runs | held for the call and the whole operation |
| every write and egress tool (`export` and the dry runs included) while `serve` holds the lock | `serve`'s App, through the agent route (below) | none here: `serve` holds it |

- The MCP process never holds the lock for its lifetime (agent hosts keep servers alive for hours), so the web app and
  the CLI can write between agent calls. While `serve` runs, MCP write and egress calls are routed to it and reads
  stay local. CLI writes are not routed: they still fail with `operation_busy` while `serve` runs (D069).
- `serve` starting while an `mcp` or `cli` write holds the lock waits up to 10 s (retrying every 250 ms, one stderr
  line `waiting for customer-finder <mode> (pid N) to finish…`), then starts or fails busy as before. A `serve`
  holder is never waited for.
- `customer-finder mcp` forwards SIGINT / SIGTERM and passes the child's exit code through. The server opens nothing
  (no database, keychain or network) until the first tool call; stdout carries only JSON-RPC and stderr one start line.
  On stdin EOF, SIGTERM or SIGINT it cancels running operations, closes every App, releases the lock and exits 0.
- Process-wide MCP state lives in `McpShell`, outside the per-connection servers: plan tokens (in memory, 10 min,
  single use), the consent `requestState` HMAC key, the operation table (finished entries 1 h / at most 50), the
  rolling limits and the redactor. A06 adds the router and the remote operation handles (at most 200).

## The agent route (A06)

While `serve` holds the instance lock, MCP write and egress calls run in `serve` (D064). The decision is made per
call by `mcp/router.ts`:

```
agent ─stdio─► mcp/server.ts (call-rate cap, batch cap, zod) ─► mcp/router.ts
                 ├─ read tool ─────► local read-only App (D069: no lock, no route request), except
                 │                   `operation_get` of a remote handle (forwarded to the serve that runs it)
                 └─ write / egress tool
                      ├─ no live `serve` holder, or server.json without its pid + `agent` block
                      │     └─► local write slot (A05: lock mode `mcp` per call)
                      │         busy because `serve` took the lock meanwhile → look again (≤ 2 s for its
                      │         server.json, D075) and forward
                      └─ a live `serve` holds the lock and server.json names its pid with an `agent` block
                            ├─ egress: prepareEgress HERE (plan token, consent round, local drift check)
                            └─► mcp/agent-client ── 127.0.0.1, one keep-alive connection ──► serve
                                  │   POST /api/v1/agent/hello {rpc, nonce} (no token) → proof checked (D071)
                                  │   POST /api/v1/agent/call (same connection) → signed answer checked
                                  │   security.ts (agent gate) → routes/agent.ts → agent/rpc-host.ts:
                                  │   handshake, re-validation, drift check, the tool core on serve's App
                                  └─ never connected (serve just stopped), or the hello failed (a stale
                                     server.json: nothing but the hello sent) → one local retry through the slot
```

- **Gate** (`security.ts`, an exact-path branch after the Host allowlist and `OPTIONS` → 403): POST only; no
  `Origin`, `Cookie` or `Sec-Fetch-*`; `X-Customer-Finder-Agent: 1`; `Authorization: Bearer <agent token>` compared
  in constant time; a nonce in `X-Customer-Finder-Nonce`; `Content-Type: application/json`; the route's own body cap
  of 24 MiB, derived from the tools' argument caps so every call that is valid locally is accepted (D072; the browser
  routes keep 1 MiB; the hello 1 KiB). A declared length over the cap is refused before the body is read, a chunked
  body is cut off at the cap, and every non-200 answer closes the connection (D080). The browser session and CSRF
  checks never run there, and the agent token is accepted on no other path. More than 5 failures a minute → 429
  (the right credentials still pass); failures are logged at most once per kind and minute, plus a count of the rest
  (D074).
- **In-flight budget** (D080): the calls in flight may declare at most 64 MiB of body (chunked = the 24 MiB cap) and
  at most 4 of them may be over 1 MiB (`AgentBudget` in `routes/agent.ts`); past it the body is dropped and a signed
  429 `operation_busy` (`planSpent: false`) is answered — the MCP side returns a retryable `operation_busy`.
- **Authenticity of `serve`** (D071): before each call the client sends `POST /api/v1/agent/hello` with a random
  nonce and no token; `serve` answers `{rpc, proof}` with `proof = HMAC-SHA256(token, "cf-agent-hello\n" nonce "\n"
  pid "\n" port)` over its own pid and port, and the client recomputes it for `server.json`'s pid and port
  (constant time) before it writes the call on the same connection; a hello of another `rpc` gets a signed 422
  `config_error` (D080). Every answer of an authenticated call carries `X-Customer-Finder-Signature =
  HMAC-SHA256(token, "cf-agent-resp\n" nonce "\n" status "\n" sha256hex(body))` (the status since D080), checked
  before parsing (failure: `internal` naming the port, no fallback). A listener that cannot prove the token (a stale
  `server.json` whose port another program took) gets neither the token nor the arguments; the router treats
  `server.json` as stale (local slot; a stderr line, at most one per listener and minute). The forwarded `untrusted`
  pointers are unioned with the tool's own.
- **Token** (D065): 256 random bits per `serve` launch, separate from the browser launch token, written into
  `server.json` as `agent {token, rpc, version}` (`0600`, removed on exit) and registered with the redactor.
- **Handshake:** the body carries `{rpc, version}`; another protocol or app version is `config_error` naming both
  ("restart one of them"), and nothing runs. The MCP side also refuses an `agent` block of another `rpc` before any
  request.
- **Consent stays in the MCP process** (D067). Plan tokens and the human's answer never leave it; the router takes
  the plan token, then forwards `consent {request, plan, planFingerprint, followUp?}` with `args: {}`. `serve`
  re-validates, recomputes the plan on its own config and runs the drift check (`conflict`, nothing sent), and runs
  the execute phase in `allow` mode. The token is put back only when nothing was sent (no connection, a failed
  hello, a cancel during the hello — D080) or when `serve`'s signed answer says `planSpent: false` (every refusal
  before execution says so, D073, and so does an operation refused at start — PR #2 review P2-7: the core gives
  `serve`'s one-call plan back with `AgentPlans.restore`); a 5xx, an unsigned or a cut-off answer keeps it spent.
- **Operations** a routed call starts run in `serve`'s OperationManager, so the web app shows them; the MCP table
  keeps them as remote handles, and `operation_get` / `operation_cancel` are forwarded (progress comes back in the
  answer, no SSE). A handle whose `serve` is gone answers `not_found` ("the server that ran this operation has
  stopped"); one whose `serve` is alive but unreachable is retried (3 × 200 ms) and then a retryable
  `operation_busy` ("it may still be running", D080). The MCP shutdown cancels every remote handle last seen
  running (`Router.cancelRemote`, parallel, ≤ 1 s).
- **Limits:** the MCP process counts the call and reserves destructive items in its own caps first; `serve` applies
  its own per-token caps with the same limits, so two MCP clients cannot double the budget. A failure after the
  connection keeps the reserved items (they may have been destroyed in `serve`, D080); nothing sent or a signed
  refusal gives them back. The edit tools and an export overwrite (PR #2 review P2-3, D078) reserve an upper bound
  judged on the MCP process's read-only App (`overwriteItems`, the core's rule); `serve`'s answer reports what its
  core kept (`destructive`) and the MCP side settles to it.
- **Failures:** a forward that never connected (or whose hello failed) is retried once locally; a failure after the
  call was sent is an `internal` error naming `serve`'s pid, never a local re-run (the call may have run there).

The wire format is in [`docs/BUILD-LOG.md`](BUILD-LOG.md) (MS22b); the design and its interpretations are in A06 §2–§6
and §11.

## Main flows

- **Sources-mode discovery** (the key-free default) has five steps. (1) The planner turns your organisation types
  into source selectors: OSM tags, dataset codes and NPI taxonomies. (2) `LocalRecordSource` queries the imported
  records (OSM extract and datasets) by area. The opted-in online sources (Overpass, NPI) are queried live. (3) The
  results are merged with the D045–D047 merge keys and proximity rule. (4) Up to `sources.maxProspectsPerRun` are
  saved as prospects, with record links and provenance. (5) Missing websites are optionally enriched through the
  search provider and the fetch gate.
- **Web-mode / AI-knowledge discovery** builds search queries from templates and sends them to the configured search
  provider. The results go to your LLM in the `discovery@2` prompt. Decoder v2 then validates each item, and
  items are deduped and saved.
- **Contacts** has three steps: crawl the prospect's own site through the fetch gate (worker-thread HTML
  extraction, caps and time budget), call the LLM with `contact@2`, and keep a verified mark only when the value
  appears on the fetched pages.
- **Outreach** drafts with `outreach@2`. You copy, open a `mailto:` link or mark sent; the app never sends e-mail.
- **Agent egress (MCP):** `plan` computes the destinations with the same planner as the CLI and web plans
  (spec-R279) and keeps the request server-side behind a token. The egress tool re-plans and refuses on drift, asks
  for consent in `ask` mode, then runs the existing operation on the write slot and waits up to `waitMs` before it
  hands back an operation handle for `operation_get`. While `serve` runs, the plan and the consent stay in the MCP
  process and the execution (re-plan, drift check, operation) runs in `serve` (the agent route, above).
- **Imports** run as cancellable operations with progress events. They include the dataset imports per state, the
  OSM extract import per state, CSV lists through the mapping wizard and re-classification after mapping changes.
  At most one import or re-classification runs at a time.

## The LLM boundary (MS1)

`adapters/llm-pi` creates one pi-ai `Models` collection per config generation and registers only the configured
provider. The collection gets a read-only credential bridge to the `SecretStore` and an auth context that hides
the environment and credential files, so ambient keys are never used. Every call passes the key, the abort signal,
the timeout, `maxRetries` (0 by default), `maxTokens` and a fetch wrapper with `redirect: "error"`. Results are
mapped to `LlmRaw`, and the domain classifier turns that into `config_error | provider_error | cancelled |
unparseable | empty | ok`. A provider failure is therefore never shown as "no results". The container loads pi-ai
lazily on the first call.

## Security boundaries

- **Local server:** listens on 127.0.0.1 only.
  - Every route checks the Host allowlist.
  - A per-launch 256-bit token is exchanged for an `HttpOnly; SameSite=Strict` session cookie.
  - State-changing requests need a CSRF token plus `Origin` and `Sec-Fetch-Site` checks and JSON bodies (one
    streamed CSV-upload exception).
  - There is no CORS. HTML gets a strict CSP (`connect-src 'self'`, no inline script), plus `nosniff`, `DENY`
    and `no-referrer`.
  - Body caps apply, and error envelopes are redacted.
- **Untrusted fetches:** the fetch gate resolves names in-app, requires every answer to be a public IP, pins the
  connection and allows ports 80/443 only. It follows at most 5 manual redirects and checks each hop again,
  enforces caps and timeouts, and accepts only listed content types. HTML extraction runs in a worker with
  input and output caps.
- **Secrets** live in the OS keychain, namespaced per data directory, or in an explicitly chosen `0600` file. They are
  registered with the redactor at start-up and redacted from logs, reports, errors and exports.
- **MCP shell:** stdio only, no listener; its one outbound connection is the agent route of a running `serve` on
  `127.0.0.1`. Every result is the untrusted-data envelope (`structuredContent` plus the same JSON inside
  `<untrusted_data>` with `<` escaped, after one redaction pass). Read and local-write tools never reach another
  host; the five egress tools need a plan token from `plan` and, in the default `--egress ask` mode,
  the user's consent through a form elicitation (`requestState` sealed with a per-process HMAC key). Secrets, settings,
  opt-ins, purges, backup / restore and import undo are not exposed. Per-call caps and rolling limits bound what a
  looping agent can change.
- **Agent route** (`POST /api/v1/agent/call`, A06 D065): a non-browser route on the same 127.0.0.1 listener. It needs
  the per-launch agent token from `server.json` (`0600`) as a bearer token plus the custom header, and refuses any
  request with `Origin`, `Cookie` or `Sec-Fetch-*`; the browser credentials do not work there and the agent token works
  nowhere else. Trust equals the CLI: whoever can read `server.json` is the same OS user. It exposes only the write
  and egress tools (plus `operation_get` of routed operations); `serve` re-validates, re-plans and redacts, and keeps
  its own per-token caps. The MCP side sends nothing but a nonce until `serve` has proved the token (the hello,
  D071), and trusts only signed answers.
- **Supply chain:** exact pins and a committed lockfile. pnpm 12's default 24 h release-age window is respected
  with no override. Every dependency lifecycle script is reviewed and denied (`allowBuilds`). No native build runs
  at install time: better-sqlite3 and @napi-rs/keyring ship prebuilt binaries.

## Data directory

`$CUSTOMER_FINDER_HOME`, or the platform default, holds:

- `customer-finder.db`: SQLite in WAL mode, with `application_id` and versioned migrations.
- `backups/`, `logs/` (JSONL, rotated 5 × 5 MB), `cache/<source>/` (downloads) and `imports/` (CSV uploads,
  removed after 24 h).
- `exports/` (`0700`): files the MCP `export` tool writes, never outside this folder.
- `state/`, `instance.lock` and `server.json` (`0600`, written while `serve` runs: pid, port, launch link and the
  `agent` block with the per-launch agent token; removed on exit).
- `secrets.json`, only with the file backend.

The directory is created `0700`.
