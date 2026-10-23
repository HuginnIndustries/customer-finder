# Decisions

<!--
  Project-level skeleton. codecarto_init seeds this to `.codecarto/DECISIONS.md` (one level up
  from templates/); entries accumulate as phases complete.

  This file is an append-only numbered log of cross-cutting decisions made during the project
  that diverge from spec text, prompt direction, or the obvious-default. Each entry is a
  one-liner with a back-reference to the closeout where the decision was made and the rationale
  lives.

  This file is **append-only and orchestrator-maintained**. Completion appends each phase
  handoff's `decisions` array as rows under `## Completion log` (added at first use); the
  orchestrator may re-file entries into the category sections below. Numbering is shared across
  the whole file.
-->

Append-only log of cross-cutting decisions that diverge from spec text, prompt direction, or
obvious-default. Each entry is a one-liner with a back-reference to the closeout where the
decision was made and the rationale lives.

This file is **append-only and orchestrator-maintained**. Completion appends each phase handoff's
`decisions` array as numbered rows under `## Completion log`; the orchestrator may re-file entries
into the category sections at the phase boundary.

## Format

```
D<NNN> | <ONE-LINER> | <SOURCE-CLOSEOUT> | <RATIONALE-POINTER>
```

- `D<NNN>` — sequential within category (see Categories below). Use leading zeros to width 3.
- `<ONE-LINER>` — the decision in one sentence. Should answer "what did we decide and why is it
  not obvious?"
- `<SOURCE-CLOSEOUT>` — closeout filename (e.g., `2026-05-02-architecture`).
- `<RATIONALE-POINTER>` — short pointer to where the full rationale lives. Usually the closeout's
  "Decisions Beyond Prompt" section.

## Categories

Numbering is sequential within each category, not within the file. Future sessions add at the
end of the appropriate category.

- **D000–D099** — Type system, discriminators, cross-cutting type discipline
- **D100–D199** — Toolchain, lint, project-level config
- **D200–D299** — Module-internal patterns
- **D300–D399** — Cross-module primitives lifted into a shared module
- **D400–D499** — Native code, OS-platform-specific, sandboxing
- **D500–D599** — Pending spec deltas (proposed but not yet applied)
- **D600–D699** — Reserved for future categories — extend the table here when you open a new range

Categories are project-specific. Edit this list when the project's shape demands a new range.

---

## D000–D099: Type system and discriminator

<!-- Append entries here as they accumulate. Example:

D001 | Outcome<T,E> is a brand newtype keyed by a unique Symbol, NOT a value-union; only OutcomeSink can construct one. | 2026-05-02-protocol | Spike List #11 requires unconstructable-outside-the-sink.

-->

## D100–D199: Toolchain and lint

## D200–D299: Module-internal patterns

## D300–D399: Cross-module primitives lifted

## D400–D499: Native / platform-specific

## D500–D599: Pending spec deltas

---

## How decisions get added

Completion appends every phase handoff's `decisions` array as `D<NNN>` rows under
`## Completion log` — nothing gets stranded in closeout prose. The orchestrator may re-file an
entry into the category sections above at the phase boundary. Phase executors never edit this
file directly; they record decisions in the handoff.

If a decision is later overturned, do **not** delete the entry. Append a new `D<NNN>` superseding
it (with `Supersedes D<old-NNN>` in the one-liner) and update the old entry's one-liner to begin
`SUPERSEDED by D<new-NNN>:`. The history is the value.

## Completion log

Appended by completion from each phase handoff's `decisions` array. The orchestrator may re-file entries into the category sections above; numbering is shared with them.

D001 | Architecture map separates feature-core modules, host-app seams, and port-replacement items explicitly; host internals (IntegrationSettings, credentialVault, chat UI) are treated as seams, not analysed. | 2026-10-05-architecture | closeouts/2026-10-05-architecture.md §Decisions Beyond Prompt (architecture)
D002 | pi-ai behaviour observed in a non-pinned local install (0.99.2) is recorded only as an external-behavior claim, never as fact about ^0.73.1. | 2026-10-05-architecture | closeouts/2026-10-05-architecture.md §Decisions Beyond Prompt (architecture)
D003 | Classified arch-CF2 (missing apiKey) as critical/fix-before-porting rather than verify-at-runtime, because arch-OQ1 is closed in the same handoff on a runtime probe against the exact pinned pi-ai 0.73.1. | 2026-10-05-defect-scan-mechanical | closeouts/2026-10-05-defect-scan-mechanical.md §Decisions Beyond Prompt (defect-scan-mechanical)
D004 | Answered arch-OQ2 using upstream src/lib/integrations/registry.ts read from TheAmericanMaker/Aimbroidery at the snapshot commit afa2416 (file absent from source/), with a copy kept under scratch/evidence/arch-OQ2/. | 2026-10-05-defect-scan-mechanical | closeouts/2026-10-05-defect-scan-mechanical.md §Decisions Beyond Prompt (defect-scan-mechanical)
D005 | Read pinned third-party sources (reqwest 0.12.28, sqlx-sqlite 0.8.6, tauri-plugin-sql 2.4.1, versions from the upstream Cargo.lock at afa2416) as observed-fact evidence for dependency defaults (no timeouts, FK enforcement on, error Display includes URL). | 2026-10-05-defect-scan-mechanical | closeouts/2026-10-05-defect-scan-mechanical.md §Decisions Beyond Prompt (defect-scan-mechanical)
D006 | Contracts record both As-is behaviour (defects included, cited by mechanical id) and a Port contract (intent) per feature, and the acceptance list carries an as-is deviation column, so the port is tested against intent rather than parity with bugs. | 2026-10-05-contracts | closeouts/2026-10-05-contracts.md §Decisions Beyond Prompt (contracts)
D007 | Because arch-OQ3 is open, every candidate feature got a full contract with a boundary tag (CORE / OQ3-a..e) instead of being scoped out; the spec prunes after the user's ruling. | 2026-10-05-contracts | closeouts/2026-10-05-contracts.md §Decisions Beyond Prompt (contracts)
D008 | Read four host files absent from source/ (connectionTest.ts, trashRepository.ts, dataMigration.ts, backup.ts) from upstream TheAmericanMaker/Aimbroidery at the snapshot commit afa2416 as observed-fact evidence (same precedent as D004), with copies under scratch/evidence/contracts/. | 2026-10-05-contracts | closeouts/2026-10-05-contracts.md §Decisions Beyond Prompt (contracts)
D009 | Dedupe of prospects/contacts and per-prospect source URLs are recorded as recommended new intent (strong inference), not as observed contracts, since the source has neither. | 2026-10-05-contracts | closeouts/2026-10-05-contracts.md §Decisions Beyond Prompt (contracts)
D010 | Re-ran the in-scope url_guard.rs verbatim (only the reqwest::Url import changed to url::Url, its re-export) against url 2.5.8, the version pinned in the upstream Cargo.lock at afa2416, and recorded the results as observed fact for P6 and proto-CF1. | 2026-10-05-protocols | closeouts/2026-10-05-protocols.md §Decisions Beyond Prompt (protocols)
D011 | Treated current Crawl4AI response and request shapes, taken from Crawl4AI's public docs and docker server source, as external-behavior claims tied to arch-OQ4 rather than fact. The action stays verify-at-runtime. | 2026-10-05-protocols | closeouts/2026-10-05-protocols.md §Decisions Beyond Prompt (protocols)
D012 | Did not re-register the inherited open questions (arch-OQ3, arch-OQ4, mech-OQ1, mech-OQ2). They were re-triaged as still open and referenced by id in the protocols output. | 2026-10-05-protocols | closeouts/2026-10-05-protocols.md §Decisions Beyond Prompt (protocols)
D013 | Reused the existing semantic probes (sem-fetch-ssrf, sem-html-extract) gathered by an earlier executor of this phase, plus proto-url-guard and the arch-OQ1 spike, without re-running them. No new probes were written in this phase. | 2026-10-05-defect-scan-semantic | closeouts/2026-10-05-defect-scan-semantic.md §Decisions Beyond Prompt (defect-scan-semantic)
D014 | Read pinned tauri-plugin-opener 2.5.5 (scope under opener:default) as observed-fact evidence. This refines mech-CF2/H11/ctr-A40: non-http(s)/mailto/tel schemes are refused by the shell scope. The port still needs its own allowlist because it will not inherit Tauri capability config. | 2026-10-05-defect-scan-semantic | closeouts/2026-10-05-defect-scan-semantic.md §Decisions Beyond Prompt (defect-scan-semantic)
D015 | Left proto-OQ1 open although pinned tauri 2.11.6 ipc/mod.rs suggests a panicking async command never settles invoke. sem-3.4 is recorded as open question / verify at runtime. | 2026-10-05-defect-scan-semantic | closeouts/2026-10-05-defect-scan-semantic.md §Decisions Beyond Prompt (defect-scan-semantic)
D016 | Expressed remediation as normative port rules R-SEM-01..15 referenced from each finding, and limited probe descriptions to one-line outcomes (no payloads), because the report doubles as hardening requirements for the rewrite. | 2026-10-05-defect-scan-semantic | closeouts/2026-10-05-defect-scan-semantic.md §Decisions Beyond Prompt (defect-scan-semantic)
D017 | Action 'leave behind' is used as the pipeline's term for 'do not port' (host-only items sem-3.7 and sem-5.6). | 2026-10-05-defect-scan-semantic | closeouts/2026-10-05-defect-scan-semantic.md §Decisions Beyond Prompt (defect-scan-semantic)
D018 | Porting bundle is form-factor-neutral: a 5-ring kernel plus decision tags ([FF], [AUD], [LOC], [OQ3-a..e], [PI-1/2]) with option tables port-X1..X5 and recommended defaults; no product choice was made for the user (port-OQ1 and arch-OQ3 open). | 2026-10-06-porting | closeouts/2026-10-06-porting.md §Decisions Beyond Prompt (porting)
D019 | LLM dependency recommendation: @earendil-works/pi-ai@1.0.4 pinned exactly, used through createModels()/createProvider() (not the temporary /compat entry) behind an own LlmClient interface; own thin adapters (PI-2) are the alternative and are mandatory for a Rust kernel. | 2026-10-06-porting | closeouts/2026-10-06-porting.md §Decisions Beyond Prompt (porting)
D020 | LLM outcomes are classified from stopReason into config_error / provider_error / cancelled / unparseable / empty / ok, so 'no results' is only ever shown for a valid empty answer (C02); prompts become versioned name@n with v1 kept verbatim for golden tests and v2 defined by explicit deltas (C04). | 2026-10-06-porting | closeouts/2026-10-06-porting.md §Decisions Beyond Prompt (porting)
D021 | Standalone SQLite schema replaces the host DDL: no host FKs, CHECK enums, unique dedupe keys, provenance tables, a budget ledger, ISO-8601 UTC timestamps and a transactional PRAGMA user_version marker, validated by the port-ddl probe. | 2026-10-06-porting | closeouts/2026-10-06-porting.md §Decisions Beyond Prompt (porting)
D022 | Untrusted-URL egress uses a connection-level FetchGate (DNS-resolved IP checks, manual redirects re-gated per hop, streaming caps), separate from user-configured endpoints and fixed provider hosts; Crawl4AI is off by default while sem-OQ1 is open. | 2026-10-06-porting | closeouts/2026-10-06-porting.md §Decisions Beyond Prompt (porting)
D023 | mech-OQ1 and proto-OQ1 are judged moot for the port by design (reasoning in the bundle §Re-triage) but left open without runtime evidence; the dependent defect rows keep 'verify at runtime'. | 2026-10-06-porting | closeouts/2026-10-06-porting.md §Decisions Beyond Prompt (porting)
D024 | USER RULING (port-OQ1.1, port-X1): form factor FF:B — local web app, TypeScript kernel on Node, browser UI on 127.0.0.1; CLI (FF:C) kept as the test shell. Tauri desktop (FF:A) not pursued. | orchestrator 2026-10-06 (user answer via clarify) | reverse-engineering-bundle.md §port-X1
D025 | USER RULING (port-OQ1.2, port-X2): audience AUD:G — any small business, NO embroidery preset. Prompts become templates over a user-entered BusinessProfile; query templates and organisation types become data (type enum user-extensible per bundle [AUD:G] tags). v1 embroidery prompt text is kept only as a golden-test fixture of the template engine, not shipped as a preset. | orchestrator 2026-10-06 (user answer) | reverse-engineering-bundle.md §port-X2
D026 | USER RULING (port-OQ1.3, port-X3 / OQ3-e): location input LOC:1 — OpenStreetMap Nominatim lookup via an explicit "Resolve location" button only (no type-ahead; ≤1 req/s; identifying User-Agent; attribution; endpoint configurable). Plain text entry always works without resolving. | orchestrator 2026-10-06 (user answer) | reverse-engineering-bundle.md §port-X3
D027 | USER RULING (arch-OQ3 a–d): recommended v1 boundary — OQ3-a drop convert-to-customer ('converted' is a manual terminal status) + CSV export of prospects/contacts and per-prospect export; OQ3-b no chat assistant/skills; OQ3-c outreach = drafts + copy/mailto hand-off + manual 'mark sent' status, no SMTP; OQ3-d single local user, no created_by. | orchestrator 2026-10-06 (user answer) | reverse-engineering-bundle.md §port-X5
D028 | USER RULING (port-OQ1.4, port-X4): repository/product name `customer-finder`; private, Apache-2.0, local-only until the user approves a push. | orchestrator 2026-10-06 (user answer) | reverse-engineering-bundle.md §port-X4
D029 | ORCHESTRATOR: LLM library PI-1 (@earendil-works/pi-ai@1.0.4 exact pin behind own LlmClient) per D019 recommendation; user did not override. Spec variant = OPINIONATED (target stack locked by D024: TypeScript, Node >=22.19, SQLite, browser UI). | orchestrator 2026-10-06 | Strategic Alignment Hook
D030 | Locked toolchain for customer-finder (exact pins): Node >=22.19.0 (.nvmrc 24.21.0), pnpm 12.9.1, TypeScript 7.0.2, Biome 2.5.15, Vitest 5.0.3, hono 4.13.13 + @hono/node-server 2.1.3, better-sqlite3 13.0.3 (chosen over node:sqlite, which is experimental on Node 22), @napi-rs/keyring 2.1.0, undici 8.11.2, zod 4.6.5, htmlparser2 12.0.0, ipaddr.js 2.5.0, Preact 10.29.8 + Vite 8.3.2 (bundled, dev-only). 9 runtime dependencies; single npm package with an enforced ring rule instead of a workspace. | 2026-10-06-reimplementation-spec | closeouts/2026-10-06-reimplementation-spec.md §Decisions Beyond Prompt (reimplementation-spec)
D031 | Secrets: OS keychain by default; when no keychain is available the app fails visibly, and a plaintext 0600 file is used only after an explicit user opt-in with disclosure. A passphrase-encrypted file is rejected for v1. | 2026-10-06-reimplementation-spec | closeouts/2026-10-06-reimplementation-spec.md §Decisions Beyond Prompt (reimplementation-spec)
D032 | Build order is risk-first: the MS1 runtime gate for pi-ai 1.0.4 runs before the kernel, the acceptance harness with fakes (MS5-MS10) precedes the real network adapters (MS11-MS12), and the CLI (v0) precedes the local web app (v1). | 2026-10-06-reimplementation-spec | closeouts/2026-10-06-reimplementation-spec.md §Decisions Beyond Prompt (reimplementation-spec)
D033 | AUD:G: prompts are @2 templates over slots derived from the BusinessProfile. v1 embroidery text survives only as test fixtures that the template engine re-renders byte-for-byte. The eight v1 organisation categories with 22 templates are seeded as editable generic starter data (confirmation routed as spec-PP7). | 2026-10-06-reimplementation-spec | closeouts/2026-10-06-reimplementation-spec.md §Decisions Beyond Prompt (reimplementation-spec)
D034 | Crawl4AI is postponed out of v1 (enabling is refused) until sem-OQ1 is answered. Search failure never auto-falls-back to AI-knowledge mode. Every run, including empty, failed and cancelled ones, is logged (revises ctr-A04). The contact no-data path makes no LLM call. | 2026-10-06-reimplementation-spec | closeouts/2026-10-06-reimplementation-spec.md §Decisions Beyond Prompt (reimplementation-spec)
D035 | LOC:1 detail: the location goes into the query text only. Provider geo parameters are never sent, and a Nominatim candidate becomes a canonical short name (city, state, country code). | 2026-10-06-reimplementation-spec | closeouts/2026-10-06-reimplementation-spec.md §Decisions Beyond Prompt (reimplementation-spec)
D036 | Local server hardening: bind 127.0.0.1 only, Host allowlist, per-launch token exchanged for an HttpOnly SameSite=Strict session cookie, X-CSRF-Token on state-changing requests, no CORS, strict CSP, text-only rendering of scraped data. | 2026-10-06-reimplementation-spec | closeouts/2026-10-06-reimplementation-spec.md §Decisions Beyond Prompt (reimplementation-spec)
D037 | New spec-level requirements not in the scans: a CSV formula-injection guard on exports; GLOB-based URL CHECKs and a PRAGMA application_id in the DDL; LLM calls through an injected fetch with redirect:error so credentials are never replayed across hosts. | 2026-10-06-reimplementation-spec | closeouts/2026-10-06-reimplementation-spec.md §Decisions Beyond Prompt (reimplementation-spec)
D038 | USER RULING (spec-PP7, 2026-10-06): the organisation-type catalogue is expanded beyond the eight v1 types (healthcare/dental, daycare/colleges, gyms/studios, salons, restaurants, trades/contractors, real-estate/property managers, professional services, auto, hotels, manufacturers, clubs/civic orgs, HOAs, farms, ...) and users can add and edit types and templates. An AI "suggest types from my business profile" helper (user-approved, saved as editable data) is in scope. | orchestrator 2026-10-06 (user answer) | spec delta A01
D039 | USER RULING (data sources): add key-free discovery sources to v1 — OpenStreetMap POI data (Overpass API, plus offline regional extract), downloadable public datasets that can be searched locally (e.g. US school, college and nonprofit/church registries), and CSV import of user lists. Paid search APIs (Serper/SerpAPI/Google CSE) stay as optional enrichment; AI-knowledge mode stays last resort. Self-hosted SearXNG goes on the roadmap (not v1). | orchestrator 2026-10-06 (user answer) | spec delta A01
D040 | USER RULING (repo): GitHub remote is HuginnIndustries/customer-finder (private); local path <local clone>. Supersedes the location part of D028. | orchestrator 2026-10-06 (user answer) | —
D041 | Spec amendment A01 design decisions (26 items: ProspectSource port scope, sources-mode caps, Overpass etiquette defaults, OSM extract import shape, merge precedence, ODbL export handling, 33-type catalogue, deps osm-pbf-parser-node 1.1.4 / csv-parse 7.0.3 / yauzl 3.4.0 → 12 runtime deps, etc.) are filed by reference to delta §12 rather than as individual rows. | orchestrator 2026-10-06 | findings/reimplementation-spec/delta-A01-data-sources-and-catalogue.md §12
D042 | Review fixes F01–F29 applied (delta §13): MS1 gate self-contained; pnpm 12 allowBuilds denies @google/genai, protobufjs, fsevents scripts; CSV keys csv:<run>:row:<n>; ring rule rewritten; milestone gates reordered; v1 prompt fixtures committed; validator-less downloads; exact cache semantics. pnpm 12's default 24 h minimumReleaseAge is respected (no committed override): dependencies younger than the window are added at the milestone that needs them once they age in. Overpass default cap stays 50 req/day pending owner ruling (F29). | orchestrator 2026-10-06 | delta §13; scratch/reviews/spec-review-A01.md
D043 | Build start (owner instruction: sanity check then code while AFK). Recheck verdict GO (scratch/reviews/spec-review-A01-recheck.md). Work happens on branch build/v0 (pushed to HuginnIndustries/customer-finder; no merge to main without owner OK). MS1 (pi-ai gate) is executed when @earendil-works/pi-ai@1.0.4 clears pnpm 12's 24 h minimumReleaseAge (after 2026-10-06T21:47Z); until then the pure milestones that do not import pi-ai (MS2, MS17, MS3, MS4, MS5, MS6) proceed in spec order — no minimumReleaseAgeExclude is committed. CI: push runs Linux × Node 22.19.0/24.21.0 only; the full Linux/macOS/Windows matrix runs on pull_request and workflow_dispatch, to conserve the org's private-repo Actions minutes. Recheck minors N3–N7 are fixed in the spec during the build when their milestone is reached. | orchestrator 2026-10-06 | scratch/reviews/spec-review-A01-recheck.md
D044 | Build batch 1 (MS0, MS2, MS17, MS3, MS4, MS5, MS6) accepted on build/v0 @6085ae5: orchestrator re-ran frozen install + `pnpm check` locally (124 tests green) and confirmed push CI green. Accepted the implementer's conservative resolutions of two spec contradictions (docs/BUILD-LOG.md §MS4): T-PRM-11 exempts heuristics/denylist.ts for the two verbatim seller hosts; suggest_types@1 business-profile values in the system prompt are escaped like the <business_profile> block (spec-R219). Spec text to be reconciled at the next spec touch. MS8's gate tests T-LLM-10/11 (full) depend on MS1 and are closed when MS1 lands; MS8 modules may be built on fakes before that. | orchestrator 2026-10-06 | customer-finder docs/BUILD-LOG.md
D045 | Code review @0a0bdc0 (scratch/reviews/code-review-0a0bdc0.md) verdict FIX-SOON. Orchestrator ruling on F1 (spec defect, dedupe/merge keys): a website host identifies an organisation only when it is not shared. (a) Never derive a bare `host:` key from a multi-tenant or denylisted host (social/platform hosts in denylist@2, e.g. facebook.com, plus a maintained list of platform hosts such as sites.google.com, wixsite.com, squarespace.com, linktr.ee, business.site); use `page:<host>/<first non-empty path segment>` instead, and if no path segment exists use no website key (fall back to `name:`). (b) Ordinary hosts still produce `host:`, but a host-key collision only counts as the same organisation when the normalised names also match (equal, or one is a token-prefix of the other); otherwise both are kept (covers district-wide school domains). Applies to web-mode prospect dedupe and sources-mode record merging alike. Fixes F2 (finalise flag set only after successful commit), F3 (redactAndTruncate type-suggest errors), minors F4–F12 and the four surviving-mutation test gaps are applied in the same fix batch, logged as spec amendment A02 (small) before MS19. | orchestrator 2026-10-06 | code-review-0a0bdc0.md F1–F12
D046 | Live smoke (Kansas, 2026-10-06; customer-finder BUILD-LOG 'Live smoke') found cross-source duplicates (e.g. the same fire station from USGS and OSM; OSM copy has no address). Orchestrator ruling, extending D045 without loosening it: add a proximity merge key — two records are the same organisation when their normalised names match under the D045 name rule (equal or token-prefix) AND both have coordinates within 250 m. Name mismatch never merges, whatever the distance. Applies to sources-mode record grouping and web-mode prospect dedupe when coordinates exist. Mapping observations (USGS post offices and OSM community centres classed as government; OSM amenity=college on single buildings; 990-N websites pointing at a parent organisation; district-shared school hosts) are left as-is and listed for the owner. | orchestrator 2026-10-06 | customer-finder docs/BUILD-LOG.md §Live smoke
D047 | Code review @eef5614 (scratch/reviews/code-review-eef5614.md) verdict FIX-SOON, 0 critical / 4 major. Orchestrator rulings: F4 — D045/D046 grouping must not be transitive across name mismatches: a record joins a group only if its name is compatible (D045 name rule) with EVERY member's name (complete linkage); otherwise it starts/joins another group. F3 — a Linux kernel keyring (keyutils) backend is not a persistent keychain: treat it as "keychain unavailable" and fail visibly with the explicit file-backend opt-in message (spec-R021). F2 — keychain entries are namespaced per data directory (service name includes a stable hash of the resolved CUSTOMER_FINDER_HOME) so backend switches in one data dir never touch another's keys; existing entries in the legacy un-namespaced service are migrated only for the default data dir. F1 — downloader resume requires the validator saved alongside the partial file to equal the server's current one; otherwise restart from zero. Minors fixed in the same batch where cheap and safe (IPv4-compatible ::/96 treated as non-public; launch-token lockout not triggerable by third-party pages; upload expiry; overlapping OSM region removal keeps records still covered by another imported region; Google CSE key via x-goog-api-key header if the API accepts it, else documented; plain-http endpoints refused at save except loopback/LAN per existing rule; abort signal on cache writes; session idle/absolute expiry; the 3 test gaps). | orchestrator 2026-10-06 | code-review-eef5614.md
D048 | MS1 gate (scheduled run, 2026-10-06): @earendil-works/pi-ai@1.0.4 installed exactly under pnpm's default 24 h minimumReleaseAge (no override) and passed T-LLM-01..09, T-LLM-12..15 against the 127.0.0.1 recorder → PI-1 confirmed, PI-2 not triggered. pi-ai's Google Generative AI adapter rejects an injected fetch (documented behaviour), so per spec-R118 `google` is not offered until handled: config_error `unsupported_provider` before any request, hidden in the UI, kept in the config enum for stored configs; Gemini via OpenRouter. openai_compatible sends the local-server field set (max_tokens, no store/developer/reasoning_effort). pi-ai loads lazily on the first LLM call. | orchestrator (cron MS1 run) 2026-10-06 | docs/BUILD-LOG.md §MS1, docs/spikes/spec-SP1/report.md
