# Changelog

All notable changes are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versions follow [Semantic Versioning](https://semver.org/).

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
