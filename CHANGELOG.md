# Changelog

All notable changes are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed

- Distribution is GitHub-only for now (D085): releases are git tags, there is no npm package and none is planned,
  and the README's new *Distribution* note says so.

## [1.0.0-rc.1] — 2026-12-10

First public release candidate, distributed from GitHub only (not published to npm; `private: true` keeps it that
way, D085). It is the feature-complete build described under
*Feature-complete build* below, plus the MCP server (amendments A05, A06) and the public-release prep (D083, D084)
listed first.

### Security

- Dependency bumps for public advisories: `undici` 8.14.1 (TLS certificate validation bypass and others), `zod` 4.6.7,
  `hono` 4.13.24, `@hono/node-server` 2.1.11; dev `happy-dom` 21.0.4 and `vite` 8.3.8. `pnpm-workspace.yaml`
  overrides pin the vulnerable transitive ranges (`undici`, `ws`, `zod`, `cross-spawn`, `vite`, `css-what`). D083.

### Changed

- Public-release prep (D083): the repository ships no copies of the public datasets. The trimmed live captures in
  `test/fixtures/sources/live/` are replaced by synthetic fixtures with the same layouts (`shapes/`: invented
  organisations, people, addresses and identifiers); `scripts/live-capture/` plus the opt-in
  `test/integration/live-capture.test.ts` re-check the parsers against your own local download (git-ignored).
  README: install from `main`, Data sources and Responsible-use sections (incl. the NPI Registry's query limits);
  NOTICE: no bundled data; SECURITY.md: GitHub private vulnerability reporting as the reporting channel. The
  synthetic OSM / BMF / CSV fixtures no longer use names of real private businesses (`build_fixtures.py`
  regenerated; public institutions and places are kept). T-DOM-10 asserts its < 200 ms bound on the best of 3 runs.
- CI runs the full Linux/macOS/Windows matrix on pushes too (D084; the D043 reduction is lifted now that the
  repository is public).

### Added

- **MCP server** `customer-finder mcp [--egress ask|allow|off]` for AI agents such as Claude Code and Hermes:
  stdio only, 2026-07-28 and 2025-era clients from one process, 37 tools (13 read, 19 local write, 5 egress).
  - Every result is the untrusted-data envelope, redacted, with licence attribution.
  - The five egress tools (`geocode`, `discover`, `contacts_find`, `datasets_import`, `osm_import`) need a
    single-use plan token from `plan` and, by default, your consent through the client (form elicitation).
  - Per-call caps and rolling limits on destructive changes; the instance lock is taken per write call, and held
    through the run of an egress operation or a `csv_import` import.
  - `csv_import` reads only from folders you list in the new `mcp.importDirs` setting (none by default; CLI
    `config set` or Settings → AI agents (MCP) in the web app; not readable or settable through MCP).
  - Secrets, settings, opt-ins, purges, backup / restore and import undo are not exposed.
- **Agent writes while the web app runs** (A06): with `customer-finder serve` running, the MCP server's write and
  egress tools run inside `serve` through a local agent route (`POST /api/v1/agent/call` on its `127.0.0.1`
  listener), so the web app and an agent can write at the same time.
  - The web app shows the agent's changes on its next refresh, and routed imports and other operations in its
    progress views; `operation_get` / `operation_cancel` follow them through the route.
  - Read tools stay on the MCP server's local read-only database connection.
  - Plans, plan tokens and your consent stay in the MCP server; `serve` re-checks the plan before anything is sent.
- **Field edits** of a prospect's e-mail, phone and address (with name, location, website, description and the
  rest): CLI `edit`, `PATCH /api/v1/prospects/:id`, and an edit form in the web UI with field errors.
- **Note append:** CLI `note <id> --append`, `POST /api/v1/prospects/:id/notes/append`, "Append a note" in the web
  UI; atomic, never truncated.
- **Outreach add:** CLI `outreach add <prospect-id>` saves a draft you or an agent wrote.
- **Merge** of duplicate prospects: CLI `merge <keep-id> <merge-id> [--dry-run]`, `POST /api/v1/prospects/:id/merge`,
  and "Merge into…" in the web UI with a dry-run preview. Contacts, drafts, search results and record links move;
  empty fields are filled; differing values are reported, never overwritten; the merged prospect goes to the trash.
- **`created_via`** on prospects, contacts and drafts (migration `0003`, schema 3): rows an agent wrote are marked
  "Added by an agent" in the web UI and carry `created_via` in the exports.
- **`updated_via`** on prospects, contacts and drafts (migration `0004`, schema 4): rows an agent edited last are
  marked "Edited by an agent" in the web UI and carry `updated_via` in the exports (`contacts.csv` gains it as its
  last column).
- **Evidence URLs:** an agent's edit or new prospect can cite the page it came from; it is kept as a search-result
  source of the prospect.
- **Plan destinations:** the discovery plan (CLI `plan`, the web plan and its confirmation) lists every host a run
  contacts, what it receives and the request cap.
- **Dependency:** `@modelcontextprotocol/server` 2.4.0 (exact pin; no install scripts). Runtime dependencies: 13.

### Changed

- The "busy" message names the holder of the data directory, e.g. "customer-finder serve (pid N) holds the data
  directory — stop it or use the web app".
- A manual add with an invalid e-mail address is refused (it used to be stored as typed).
- A read command on a database that needs a migration now migrates it, with a backup first, instead of failing with
  "opened read-only". This was already done for a missing database.
- Merge keeps a duplicate contact's notes, appended to the kept contact, and keeps its verified flag when the verified
  e-mail or phone is the one that remains. Each such fold is listed in the merge report.
- While `serve` runs, MCP write and egress tools no longer fail as busy: they are routed to `serve` (A06). CLI write
  commands still fail as busy while `serve` runs.
- `serve` waits up to 10 s at start for an MCP or CLI write in flight ("waiting for customer-finder mcp (pid N) to
  finish…") instead of failing busy at once. A running `serve` is never waited for.
- The MCP server and `serve` must run the same version; otherwise routed calls fail with a configuration error
  naming both versions ("restart one of them").
- `server.json` gains an `agent` block (`token`, `rpc`, `version`).
- Internal: the SDK-free tool core moved from `src/mcp` to a new ring `src/agent`, shared by the MCP server and the
  agent route (no behaviour change).

### Fixed

- Routed agent calls (PR #3 review, D080): stopping the MCP server cancels the operations it started in `serve`; a
  call cancelled during the handshake keeps its plan token; a call that may have run in `serve` keeps its
  destructive-change budget spent; a brief connection problem no longer makes `operation_get` report a running
  routed operation as stopped (it retries, then answers busy "it may still be running"); the "not routing" stderr
  line repeats at most once a minute instead of once per process.
- Routed agent calls (A06 review S3, S7): a valid call larger than 1 MiB, e.g. 25 long outreach drafts, no longer
  fails with an internal error while `serve` runs; a call too large for the route is a validation error asking to
  split the batch. An MCP write made while `serve` is still starting (lock taken, `server.json` not written yet) waits
  up to 2 s for it instead of failing as busy.
- An edited field no longer keeps its old source: a value you replaced is no longer counted as OpenStreetMap data, so
  exports stop claiming ODbL for it and "exclude OSM values" no longer blanks it.
- MCP review fixes (A05 §17):
  - The contact-search plan and consent show the exact website address, the same-site page rule and the redirect
    rule, and warn about query strings and agent-chosen websites. A change to any of these after the plan is
    refused.
  - Nominatim and NPI pacing are shared across calls.
  - `csv_import` refuses hidden, system and data-directory paths.
  - An agent's CSV imports are marked `created_via = agent`.
  - Export overwrites reset the file mode and remove a stale attribution file.
  - A fatal error releases the lock.
  - Error results are marked untrusted.
- PR #2 review fixes (A05 §17, P2-1–P2-9):
  - MCP `csv_import` reads only inside the folders listed in `mcp.importDirs` (D077), so an agent can no longer read
    a browser password export from `Downloads`. It no longer reads `.txt` files.
  - A contact whose e-mail or phone changes is no longer marked verified, in every shell. Agent edits of
    contacts, drafts and prospects are marked (`updated_via`).
  - `prospects_update`, `contacts_update`, `outreach_update` and `export` are marked destructive. Items that
    clear or overwrite a stored value, and an overwritten export, count against the hourly destructive cap.
  - A merge keeps the "an agent chose this website" warning of `plan contacts_find`.
  - The `records_search` source statement is marked untrusted.
  - Consent prompts escape every invisible character, including tag characters, the soft hyphen, Hangul fillers
    and variation selectors.
  - An egress operation the app refuses at start (no AI provider, a busy lock) no longer spends its plan token.
  - `records_promote` through MCP marks the prospect as agent-created.
  - The README and spec now describe the lock and the operation-table bounds correctly.
- The PR #2 review fixes also hold for agent calls routed to `serve` (A06): `serve` checks `csv_import` paths against
  `mcp.importDirs` and marks the rows the agent edits; clearing or replacing a value and overwriting an export count
  against both the MCP server's and `serve`'s destructive caps (`serve`'s answer reports the count it kept); an
  egress operation `serve` refuses at start no longer spends the plan token.
- A vanity number's letters now count wherever a phone decides the verified mark (PR #3 final review R3-1, D082), in
  every shell: a merge no longer carries a duplicate contact's verified mark onto a number with the same digits but
  other letters (`1-800-FLOWERS` folded into `1-800-ATTACKR`), and a contact found on a website is no longer marked
  verified when the page shows its digits with other letters (`1-620-555-GROW` against `1-620-555-FLOW`).

### Security

- Agent route (A06): a separate per-launch 256-bit agent token in `server.json` (`0600`, removed on exit), never
  logged and registered with the redactor. The route needs that bearer token (constant-time compare) plus
  `X-Customer-Finder-Agent: 1` and a JSON body, and refuses any request with `Origin`, `Cookie` or `Sec-Fetch-*`
  headers. The Host allowlist and no-CORS apply, with the route's own body cap (24 MiB, derived from the tools' limits
  so every call that works locally also works routed; the browser routes keep 1 MiB); more than 5 failures a minute
  get 429, and failures are logged at most once per kind and minute plus a count of the rest. The browser session does
  not work on the route, and the agent token works on no other route. Same-user trust, equal to the CLI.
- Agent route review fixes (A06 review S1–S9, D071–D075):
  - The MCP server makes `serve` prove it holds the agent token (a hello handshake bound to its pid and port) before
    it sends the token or any tool argument, and checks the signature on every answer. A program that took over the
    port of a crashed `serve` gets neither; the call then runs locally and reports the lock as busy.
  - The untrusted-data pointers of a routed answer can only be added to by `serve`, never removed.
  - A routed egress call's plan token is given back only when nothing was sent or `serve`'s signed answer says it did
    not use it; a server error keeps it spent. `serve`'s per-token rate limit now says so explicitly.
  - The MCP server redacts the agent token it read from `server.json`.
- `serve` validates every routed call again, recomputes the plan on its own settings (a changed plan is refused and
  nothing is sent), applies its own per-token rolling caps, and redacts before replying. The MCP server dials only
  `127.0.0.1`.
- Agent route PR #3 review fixes (P3-1–P3-10, D080):
  - `serve` refuses an oversized request on its declared length before reading the body (hello 1 KiB, call 24 MiB),
    cuts chunked bodies off at the cap and never drains a refused body; it takes at most 64 MiB of agent calls at
    once (at most four over 1 MiB) and answers more as busy (a retryable `operation_busy` for the agent, nothing
    runs).
  - The answer signature covers the HTTP status, so a status changed in transit is refused.
  - The handshake answer carries only the proof and the protocol number (no pid, port or app version for other local
    programs), and a handshake of another protocol gets a signed configuration error.
- MCP `csv_import` (PR #2 second review Q2-2 / Q2-3, D081), locally and in `serve`: the file is opened once without
  following a symbolic link in its place, checked on the open file (the same file the folder check saw, one hard
  link, at most 50 MiB) and imported from what was read, so a file swapped for a link after the check is refused,
  never read; a hard-linked file is refused; and a missing file behind a link that leads out of a listed folder gets
  the same answer as an existing one (no existence check through it). A contact's phone edit that changes only the
  letters of a vanity number (`1-800-FLOWERS` → `1-800-ATTACKR`) now unverifies the contact (Q2-1).
- PR #3 final review (R3-2, R3-3, D082):
  - MCP `csv_import` holds at most two files in memory at once per process (the MCP server, or `serve` for every
    routed call), at most 100 MiB; a further call is refused as busy before it reads its file ("another file import
    is being read; retry shortly", exit 4). Before, each concurrent call held its whole file (12 dry runs of a 45 MiB
    file: +545 MiB in `serve`; now +92 MiB).
  - Agent-route requests whose body stalls (10 s without data) or trickles (60 s overall) get a 408 and are closed,
    and give back their share of the in-flight budget; a call refused as busy with a stalled body gets its 429 within
    the same 10 s. Before, a stalled body held its share for up to 5 minutes.

### Feature-complete build (spec milestones MS0–MS20, review amendments A02–A04)

First feature-complete build of v1 (spec milestones MS0–MS20 plus review amendments A02–A04). Not published to npm.

#### Added

- **Key-free discovery** from local data:
  - OpenStreetMap regional extracts (Geofabrik), imported per state into SQLite with FTS5 and R*Tree.
  - Public datasets per state: NCES CCD (+ EDGE geocodes), NCES PSS, IPEDS, IRS EO BMF (+ Form 990-N), USGS
    Structures.
  - CSV import of your own lists, through a mapping wizard with duplicate review and undo.
  - Opt-in online sources: Overpass (usage-policy acknowledgement, daily caps, backoff) and the CMS NPI Registry
    (organisations only).
- **Organisation-type catalogue:** 33 editable built-in types with web-search templates, OSM selectors and dataset
  codes. Type suggestions from your business profile (AI, with approval).
- **Web-mode discovery** with your own search key (Serper, SerpAPI, Google Custom Search), and a clearly labelled
  AI-knowledge mode as a last resort. The plan and the call estimate are shown before running, above-threshold runs
  ask for confirmation, and every run is logged.
- **Contacts** from the organisation's own website through an SSRF-safe fetch gate, with verified marks. Officials
  named in datasets are added as unverified contacts.
- **Outreach drafts:** copy, `mailto:` and "mark sent / replied / bounced". The pipeline has statuses, notes, a
  trash with retention, CSV / JSON export with an ODbL notice and attribution file, and SQLite backup / restore.
- **AI provider of your choice** via `@earendil-works/pi-ai` 1.0.4: Anthropic, OpenAI, OpenRouter, Groq, xAI,
  Mistral, DeepSeek, and any OpenAI-compatible endpoint (Ollama, LM Studio, llama.cpp, vLLM), including keyless
  loopback / LAN servers. Calls are classified into ready / provider error / cancelled / unreadable / empty / ok, so
  a provider failure is never shown as "no results".
- **CLI** `customer-finder` with `--json` output and stable exit codes. `serve` runs the local web UI on 127.0.0.1
  with a one-time launch link; `open` prints the link again.
- **Web UI:** prospects, discover, records, sources & data, types, trash, settings. Static assets only, under a
  strict CSP.
- **Docs:** `docs/privacy.md` (every egress and when), `docs/architecture.md`, `SECURITY.md`.

#### Security

- Local server hardening: Host allowlist, launch token → `HttpOnly; SameSite=Strict` session, CSRF + Origin +
  Sec-Fetch-Site checks, no CORS, strict CSP, body caps, redacted error envelopes, session expiry.
- Fetch gate: DNS-pinned public-IP connects, manual re-checked redirects, port and scheme rules, byte and time caps.
- Secrets live in the OS keychain (namespaced per data directory), or in a plaintext `0600` file only by explicit
  opt-in. Redaction applies everywhere.
- LLM requests: explicit key per call, ambient credentials locked out, redirects refused, `maxRetries` 0 by default.
- Supply chain: exact pins, frozen lockfile, pnpm's 24 h release-age window respected with no override, every
  dependency lifecycle script reviewed and denied, no native compilation at install.

#### Known limitations

- Google Gemini cannot be used directly (its client refuses the app's redirect-safe fetch); use it through
  OpenRouter.
- The LLM model must exist in pi-ai 1.0.4's catalogue for built-in providers (`openai_compatible` accepts any id).
- The datasets and sources cover the United States only.
- Manual release checks T-OSM-09 (extract benchmark incl. Texas) and T-DS-15 (live dataset layouts) are still open
  (see `docs/BUILD-LOG.md`).
