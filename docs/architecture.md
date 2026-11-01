# Architecture

customer-finder is one Node.js package: a TypeScript kernel, a CLI and a local web server, plus a static browser UI
the server delivers. It runs entirely on the user's machine. The authoritative design is
[`docs/spec/reimplementation-spec.md`](spec/reimplementation-spec.md) (amendments A01–A04); this page is the map.

```
            browser (127.0.0.1 only)                       terminal
         ┌──────────────────────────┐              ┌──────────────────────┐
         │ web/  (Preact, Vite)     │              │ cli/  (customer-finder│
         │ imports api-types only   │              │       <command>)      │
         └────────────┬─────────────┘              └──────────┬───────────┘
                      │ JSON API + SSE (session cookie,       │ in-process
                      │ CSRF token, Host/Origin checks)       │
         ┌────────────▼─────────────┐                         │
         │ server/  (hono)          │   `serve` spawns it     │
         └────────────┬─────────────┘◄────────────────────────┤
                      │                                       │
         ┌────────────▼───────────────────────────────────────▼───┐
         │ app/container  — composition root: data dir, lock,     │
         │ store, secrets, every adapter, every service           │
         └────────────┬───────────────────────────────┬───────────┘
                      │                               │
         ┌────────────▼─────────────┐   ┌─────────────▼───────────────────────┐
         │ services/ (S0 … S3)      │   │ adapters/ (one per port, no adapter │
         │ use cases, operations,   │──►│ imports another): sqlite, llm-pi,   │
         │ locks, budgets           │   │ fetch-gate, search, secrets, …      │
         └────────────┬─────────────┘   └─────────────┬───────────────────────┘
                      │ ports/ (interfaces)            │
         ┌────────────▼────────────────────────────────▼───┐
         │ domain/  — pure: no I/O, no node:* imports       │
         └──────────────────────────────────────────────────┘
```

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
- **app** (`src/app/container.ts`) is the only module that constructs adapters. **cli** and **server** call services
  through the app; they never import each other. **web** imports only the type-only `src/server/api-types.ts`.
- **mcp** (`src/mcp/*`, A05 spec-M51, from MS21b) is the third shell: an MCP stdio server (`customer-finder mcp`
  spawns `dist/mcp/main.js`, as `serve` spawns the server). It may import app, services, domain and ports (types
  only), and among packages only `@modelcontextprotocol/server` (and its subpaths) and zod. It never imports adapters,
  cli, server or web, and nothing imports it. Logic two shells share lives below them (e.g. the error-kind → exit-code
  table `exitCodeOfKind` in `domain/model`). Like the CLI it owns its file-system edge (MS21c, `src/mcp/files.ts`):
  exports go only to `<data dir>/exports/`, and CSV paths are checked with the CLI's rules before a service reads them.
  Its five egress tools (MS21d) run the existing operations only with a server-side plan token from `plan`
  (`src/mcp/tokens.ts`) and, in the default `--egress ask` mode, the user's consent through a form elicitation
  (`src/mcp/egress-tools.ts`); the shell keeps the plan tokens, the consent HMAC key and the operation table itself.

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
- **Supply chain:** exact pins and a committed lockfile. pnpm 12's default 24 h release-age window is respected
  with no override. Every dependency lifecycle script is reviewed and denied (`allowBuilds`). No native build runs
  at install time: better-sqlite3 and @napi-rs/keyring ship prebuilt binaries.

## Data directory

`$CUSTOMER_FINDER_HOME`, or the platform default, holds:

- `customer-finder.db`: SQLite in WAL mode, with `application_id` and versioned migrations.
- `backups/`, `logs/` (JSONL, rotated 5 × 5 MB), `cache/<source>/` (downloads) and `imports/` (CSV uploads,
  removed after 24 h).
- `state/`, `instance.lock` and `server.json` (`0600`, written while `serve` runs).
- `secrets.json`, only with the file backend.

The directory is created `0700`.
