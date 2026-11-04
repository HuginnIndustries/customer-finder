# Changelog

All notable changes are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased] — branch `feat/mcp-server` (amendment A05)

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

### Fixed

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

## [1.0.0-rc.1] — unreleased (branch `build/v0`, awaiting owner review)

First feature-complete build of v1 (spec milestones MS0–MS20 plus review amendments A02–A04). Not published to npm.

### Added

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

### Security

- Local server hardening: Host allowlist, launch token → `HttpOnly; SameSite=Strict` session, CSRF + Origin +
  Sec-Fetch-Site checks, no CORS, strict CSP, body caps, redacted error envelopes, session expiry.
- Fetch gate: DNS-pinned public-IP connects, manual re-checked redirects, port and scheme rules, byte and time caps.
- Secrets live in the OS keychain (namespaced per data directory), or in a plaintext `0600` file only by explicit
  opt-in. Redaction applies everywhere.
- LLM requests: explicit key per call, ambient credentials locked out, redirects refused, `maxRetries` 0 by default.
- Supply chain: exact pins, frozen lockfile, pnpm's 24 h release-age window respected with no override, every
  dependency lifecycle script reviewed and denied, no native compilation at install.

### Known limitations

- Google Gemini cannot be used directly (its client refuses the app's redirect-safe fetch); use it through
  OpenRouter.
- The LLM model must exist in pi-ai 1.0.4's catalogue for built-in providers (`openai_compatible` accepts any id).
- The datasets and sources cover the United States only.
- Manual release checks T-OSM-09 (extract benchmark incl. Texas) and T-DS-15 (live dataset layouts) are still open
  (see `docs/BUILD-LOG.md`).
