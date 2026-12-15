# Build log — customer-finder

Implementation record against `docs/spec/reimplementation-spec.md` (amendment A01 + review fixes F01–F29), branch
`build/v0`. One section per milestone: modules built, tests passing, deviations/ambiguities and how they were resolved,
and the recheck items (`spec-review-A01-recheck.md`, N1–N7) addressed. Orchestrator decision **D043** governs this run:
MS1 (pi-ai gate) is deferred until `@earendil-works/pi-ai@1.0.4` clears pnpm 12's default 24 h `minimumReleaseAge`
(after 2026-10-06T21:47Z); the pure milestones proceed in spec order (MS0 → MS2 → MS17 → MS3 → MS4 → MS5 → MS6).

Toolchain used locally: Node v22.22.3, pnpm 12.9.1 via `corepack pnpm` (`packageManager` field), TypeScript 7.0.2,
Biome 2.5.15, Vitest 5.0.3.

## MS0 — Bootstrap

**Modules / files:** `package.json` (exact pins, `engines`, `packageManager`, `license`), `.npmrc` (`save-exact`,
`engine-strict`), `.nvmrc` (24.21.0), `pnpm-workspace.yaml` (`allowBuilds` deny map only), `pnpm-lock.yaml`,
`tsconfig.json` / `tsconfig.build.json`, `vitest.config.ts`, `biome.json` (recommended preset +
`noDangerouslySetInnerHtml` as error), `NOTICE`, `src/app/paths.ts` (data directory per §Data directory),
`.github/workflows/ci.yml`, `test/architecture.test.ts`, `test/arch/rings.ts` (pure ring-rule checker),
`test/unit/app-paths.test.ts`.

**Tests:** T-ARCH-01 (real tree + planted violations for every rule + negative control), T-ARCH-02, T-ARCH-03,
T-ARCH-04, T-ARCH-05, T-ARCH-07, T-ARCH-08; app/paths unit tests. 13 tests passing.

**Deviations / ambiguities and resolutions**

1. *Runtime dependency count (T-ARCH-08 says 12).* `@earendil-works/pi-ai@1.0.4` (and its `pi-telemetry`) is not
   installed at MS0: pnpm 12's default 24 h `minimumReleaseAge` rejects it until ≈ 2026-10-06T21:47Z and the repo
   commits no override (D043, recheck N1 alternative). T-ARCH-08 asserts the 11 other Locked-Stack runtime pins
   exactly and that 11 + the deferred set = 12; MS1 removes pi-ai from `DEFERRED_RUNTIME` and the test then demands 12.
   Web-build dev deps (`preact`, `@preact/preset-vite`, `@babel/core`, `vite` as a direct pin, `happy-dom`) are added at
   MS15, their first consumer (their transitive pins were also too young on 2026-10-06). `vite@8.3.2` is present only
   transitively through Vitest.
2. *"Whole lockfile, all platforms" in T-ARCH-08.* The pnpm 12 lockfile (v9) records no build-script flags, so a
   test cannot see the lifecycle scripts of packages for other platforms without network. Resolution: the test checks
   every *installed* package's manifest (scripts / `gypfile`) against `allowBuilds`, checks the `allowBuilds` map is
   exactly the three denials, and the CI matrix's `pnpm install --frozen-lockfile` on Linux/macOS/Windows covers the
   other platforms (pnpm ≥ 11 fails with `ERR_PNPM_IGNORED_BUILDS` on any unreviewed build script). Note: with pi-ai
   deferred, `@google/genai` and `protobufjs` are not in today's tree; their denials stay so MS1 needs no policy edit.
   `fsevents@2.3.3` (macOS, optional, via Vite) is in the lockfile.
3. *Release-age override detection (recheck N1).* T-ARCH-08 refuses any `minimumReleaseAge*` key, including
   `minimumReleaseAgeExclude`, in `pnpm-workspace.yaml` or `.npmrc` (comment lines ignored; the detector is proven
   on planted keys). The lockfile was resolved under pnpm's default policy (never `minimumReleaseAge: 0`); pnpm wrote
   no exclusion because no pin in today's set is younger than 24 h. `CI=true pnpm install --frozen-lockfile` from an
   empty `node_modules` exits 0.
4. *Ports importing ports.* The ring rule says "ports imports domain types only"; `ports/sources.ts`
   (`DatasetAdapter.join(store: RecordsRepo …)`) needs the store port's types. The checker allows ports → ports and
   ports → domain, **type-only** in both cases (a value import from a port fails).
5. *Service built-in ban.* "no `node:fs/net/http`" is enforced as fs, fs/promises, net, http, https, http2, dgram, dns,
   dns/promises, tls (the network/file family; conservative reading).
6. *CI pnpm.* CI installs `corepack@0.34.6` (the version verified locally) before `corepack enable` so the pinned
   pnpm 12.9.1 is fetched by the same corepack release on Node 22.19.0 and 24.21.0.
7. *TypeScript 7.0.2 (spec-SP7).* `tsc -p tsconfig.build.json` emits `dist/` correctly for the MS0 tree; no fallback to
   6.x needed so far.

**Recheck items:** N1 handled (no `minimumReleaseAge*` key; detector test; frozen install verified). N2–N7 not touched
by MS0.

## MS2 — Domain I

**Modules:** spec-M01 `src/domain/model` (enums mirroring the DDL CHECK lists, `OperationReport`, `SearchResult` /
`SearchOutcome`, `LlmRaw` / `LlmCallResult` / `LlmOutcome<T>`, A01 `SearchArea` / `NormalisedRecord` /
`SourceOutcome`, coverage statuses, SM1/SM3 transition functions, SM4/SM6 state lists), spec-M02 `src/domain/url`,
spec-M03 `src/domain/ip-policy`, spec-M04 `src/domain/redact`, spec-M05 `src/domain/text`, spec-M06
`src/domain/dedupe`; plus `src/domain/heuristics/denylist.ts` (the denylist part of spec-M09).

**Tests:** T-DOM-01, T-DOM-02, T-DOM-03, T-DOM-04 (+ A01 record merge keys), T-DOM-05, T-DOM-11, T-DOM-12, T-DOM-13,
T-DOM-16, T-DOM-17, text normalisers. 12 new tests; suite total 25.

**Deviations / ambiguities and resolutions**

1. *T-DOM-05 gated at MS2, but the denylist belongs to M09 (MS3).* Built the denylist (data + host/dot-suffix matcher)
   at MS2 as `src/domain/heuristics/denylist.ts`; the rest of M09 lands in MS3. No later test changes.
2. *Domain types also named in `ports`.* `NormalisedRecord`, `SearchArea`, `SourceOutcome`, `LlmRaw`, `LlmCallResult`
   are defined in `domain/model` (domain code — M11, M38 — needs them and may not import ports); `src/ports/*` (MS5)
   re-exports them, keeping the shapes of §ProspectSource port / §LLM protocol.
3. *IP policy is a superset of the spec list.* Besides every range of §FetchGate step 3 (each tested), anything
   `ipaddr.js` does not class as ordinary `unicast` is refused (e.g. IPv6 6to4 `2002::/16` and Teredo, which can tunnel
   to non-public IPv4; IPv4 AS112/AMT). Zone ids (`fe80::1%eth0`) and non-literals are refused. Both public examples of
   T-DOM-12 pass. Conservative for an SSRF gate.
4. *Redactor parameter set.* Credential query/form parameters redacted wherever they appear: `api_key`, `apikey`,
   `key`, `token`, `access_token`, `auth_token` (spec names `api_key=`/`key=`/`token=`; the others are conservative
   additions). Secret variants covered: raw, `encodeURIComponent`, form-encoded (`+`), `encodeURI`, JSON-escaped.
   Errors are redacted including their `cause` chain and stack.
5. *`tel:` merge key.* An 11-digit NANP number with leading `1` is keyed without it (`+16203412365` and
   `(620) 341-2365` both → `tel:6203412365`), otherwise the record normaliser's `+1…` form would never meet a raw
   10-digit phone. Keys still require ≥ 10 digits.
6. *Prospect key with an invalid website* falls back to the name key (an invalid website is never stored, spec-R093).

**Recheck items:** none touched.

## MS17 — Source domain (pure, A01)

**Modules:** spec-M37 `src/domain/catalogue` (zod selector grammar per source, `validateSelector` with field errors,
OSM import key set + `man_made=works` / `place=farm`, literal `name_regex` matcher, `matchSelector` /
`classifyRecord`, coverage-status rules and area requirements, US state ↔ USPS table), spec-M38
`src/domain/records` (record name/website/phone/email/ZIP/state/status normalisers, `finaliseRecord`,
`groupByMergeKeys` (transitive over `host:`/`tel:`/`nz:`), `mergeGroup` with precedence, primary record and
`field_sources`), spec-M39 `src/domain/osm` (import predicate, tag mapping, GNIS / chain flags, bbox centre, Overpass
QL builder, `/api/status` parser, area-id rule, ODbL constants and URL builders, Geofabrik region rules), spec-M40
`src/domain/csv-import` (UTF-8 → windows-1252 decode with BOM strip, delimiter sniff, header synonyms + value
sniffing, header fingerprint, row → record with `csv:<run>:row:<n>` keys, within-file dedupe, type-value mapping).

**Tests:** T-OSM-04 (pure mapping + import predicate over the fixture tags), T-DS-06 (pure normalisers + pure merge),
T-CAT-06 (selector validation, pure part; all 98 seeded selectors validate; the 19 spec-ddl reference classification
cases), T-CAT-12 (pure part, incl. 100 000 × 200-char linear scan), T-CSV-02 (pure suggestions), plus CSV sniffing /
row → record over the user-list fixtures, the Overpass QL builder against the probe's committed example query,
the status parser against both status fixtures, and coverage-status rules. 11 new tests; suite total 36.

**Deviations / ambiguities and resolutions**

1. *Fixture tags for T-OSM-04 at MS17.* The PBF parser is an adapter (MS20), so the pure test uses the node/way tags
   exactly as `test/fixtures/probes/spec-sources/build_fixtures.py` writes them (copied into the test). The real
   parse is T-OSM-02 at MS20.
2. *Expected phone values.* The spec's `+162****0102` / `+162****2365` are masked in the document; the normaliser
   rule (10 digits → `+1…`) gives `+16205550102` / `+16203412365`, which the tests assert.
3. *Codes conventions for the matcher* (the spec defines selector JSON, not the record `codes` keys): OSM = all tags;
   `nces_ccd` `{file, level}`; `nces_pss` `{level}`; `ipeds_hd` `{sector}`; `irs_bmf` `{ntee, subsection,
   classification, foundation, filing_req}`; `usgs_structures` `{layer, fcode}`; `npi_registry` `{taxonomy_query}` —
   the same keys the spec-ddl probe's reference classifier uses. The adapters (MS18/MS19) write these keys.
4. *Selector strictness.* Selectors are strict objects (unknown fields → 422), `irs_bmf` needs at least one positive
   criterion (an `exclude_ntee_prefix` alone is refused), `ipeds_hd` `sector` 0–9, USGS layers limited to the v1 set.
   `osm_overpass` accepts any well-formed tag (spec-R214); `and` / `exclude_values` lists are capped (5 / 50).
5. *Coverage-status precedence* (not stated by the spec): `disabled` → `needs_opt_in` (an opt-in source that is not
   enabled) → `needs_area` → `not_imported` (local sources only) → `ready`. Area requirements: datasets need a state;
   the OSM extract needs a bbox or a state; Overpass needs a relation id or a bbox; NPI needs city + state; CSV lists
   are never blocked on area.
6. *Overpass QL details not shown in the example:* `*` values → `["k"]`; `exclude_values` → `["k"!~"^(…)$"]`;
   `name_regex` → `["name"~"…",i]` with `.` escaped; bbox coordinates rounded to 7 decimals. The canonical line order
   (de-duplicated, sorted) reproduces the probe's example byte-for-byte.
7. *CSV header fingerprint canonical form:* SHA-256 (WebCrypto global, no `node:*` import) of
   `JSON.stringify(sorted lower-cased trimmed headers)`; the spec fixes only "SHA-256 of the sorted lower-cased
   headers".
8. *Region refusal:* whole-continent and `north-america/us` paths are refused with "Choose a state".
9. M38 imports the state table from M37 (both pure domain, same milestone); the inventory lists M38 → M02/M05/M06.

**Recheck items:** none touched.

## MS3 — Domain II

**Modules:** spec-M07 `src/domain/planner` (web plan: fair round-robin, cap, estimate; AI-knowledge estimate;
confirmation rule; A01 sources plan with per-type coverage, local / online query lists and estimate),
spec-M08 `src/domain/search-normalise` (P3.1 mapping verbatim, cap across sections, drift, error envelopes, HTTP
status classes), spec-M09 `src/domain/heuristics` (scorer + `pickOfficialSite`, feed sniff incl. markdown link
lists, contact-page URLs, contact / official-site queries, streaming HTML → text extractor core `html.ts`).
Fixtures added: `test/fixtures/search/{serper,serpapi,google-cse}/all-sections.json` (synthetic, per the spec's
"synthetic until spec-PP1"), `test/fixtures/html/{footer-contacts,homepage-links,multi-byte,malformed-100k}.html`.
Test helper `test/helpers/catalogue.ts` reads the seeded catalogue by applying the real migration to `:memory:`.

**Tests:** T-DOM-06, T-DOM-07, T-DOM-08, T-DOM-09, T-DOM-10 (in-process part), T-DOM-14 (+ sources-plan part),
T-DOM-15, T-SRCH-04, T-SRCH-05, T-SRCH-06, T-SRCH-07 (pure parts). 12 new tests; suite total 48.

**Deviations / ambiguities and resolutions**

1. *Malformed 100 000-char input.* The analysis workspace's `sem-html-extract` input is not in the repo; a
   deterministic synthetic malformed document (unclosed tags, stray `<`, broken comments/CDATA, unterminated
   attributes) is committed as `test/fixtures/html/malformed-100k.html`. A 50 000-deep unclosed `<div>` input is also
   timed.
2. *Hidden content and harvesting.* `mailto:`/`tel:` are harvested from every **rendered** element of the whole
   document (header/footer included, fixing M1.5); links inside hidden subtrees are not harvested, so hidden
   injected addresses never reach the prompt (T-DOM-09 asserts it). `svg`, `math`, `iframe`, `object` and
   `<input type=hidden>` are also dropped. Whitespace: runs of spaces collapse to one, block boundaries become single
   newlines.
3. *Feed URLs.* `webcal:` links are stored as `https:` (the DDL requires http(s) for `calendar_feed_url`).
4. *Contact URLs* exclude the homepage itself and non-http(s) hrefs; the cap (`budgets.contactPages`) applies to found
   links + guesses together.
5. *Search URL values* are kept as given (only empty → `null`); website provenance is enforced later by decoder v2
   against the sourced-host set.
6. *Sources-plan estimate:* Overpass = 1 call when ready, NPI = 6 pages per tile, capped by
   `budgets.onlineSourceQueries`; enrichment = `enrichmentLookups` searches (only with a search provider) +
   `enrichmentLookups` homepage fetches; `llmCalls` 0. Coverage lists every enabled mapping's source (including
   disabled / opt-in ones, for T-CAT-08) in mapping sort order; types without a mapping get `no_mapping` + "no
   structured source"; types with no ready source get the five spec-R201 actions.
7. *CI follow-up (commit after MS4):* the MS3 push failed CI (run 37432197651) on an extra, non-spec assertion of
   T-DOM-10 — a 50 000-deep unclosed `<div>` input took 600 ms on the runner. Cause: htmlparser2 12.0.0 keeps its
   open-element stack with `Array#unshift`, which is superlinear on deep nesting (local: 12 500 → 19 ms, 50 000 →
   955 ms). The spec's T-DOM-10 input (malformed 100 000 chars, < 200 ms) passes on CI. The extra check now asserts
   completion on 10 000-deep input only; the worker's 2 000 ms per-page budget (spec-R130, MS11) is the bound for
   the deep-nesting shape and must be exercised with it there.
8. *Recheck N3c* applied in the test harness: the seeded catalogue is loaded by applying `0001_init.sql` directly
   (also used at MS4 for T-SUG-01 / T-PRM-13).

**Recheck items:** N3(c) addressed (test helper).

## MS4 — Prompts + decoder

**Modules:** spec-M10 `src/domain/prompts` (single-pass fail-closed engine, `deriveSlots` from the business profile
and catalogue, shipped `discovery@2` / `discovery_ai_knowledge@2` / `contact@2` / `outreach@2` / `suggest_types@1`
templates in `templates.ts`, user-message builders with untrusted-block escaping, prompt registry with delta ids and
diff-hunk counts), spec-M11 `src/domain/decode` (JSON extraction, generic `decodeWith` classifier per §LLM outcomes,
discovery / contact / outreach / suggest_types decoders, verbatim-verification of contacts, outcome messages).
`docs/prompts-changelog.md` added. `.gitattributes` added (LF everywhere; `test/fixtures/**` never converted, so the
byte-exact oracles survive a Windows checkout). Test helpers: `test/helpers/udiff.ts` (a port of Python
`difflib.unified_diff(n=0)`, the probe's tool), embroidery slot values moved to
`test/fixtures/prompts/embroidery-slots.json`.

**Tests:** T-PRM-01..04 (v1 byte-for-byte), T-PRM-05 (shipped text = spec text; golden SHA-256), T-PRM-06 (the
committed `.v1-to-v2.diff` files recomputed exactly; every hunk mapped to a registry delta), T-PRM-07..10, T-PRM-11
(on `src/`), T-PRM-12, T-PRM-13, T-DEC-01..09, T-SUG-01 (system + user goldens), T-SUG-03 (decoder part), T-SUG-04.
25 new tests; suite total 73.

**Deviations / ambiguities and resolutions**

1. *Engine: "value not expanded" and "no `{{` left after render" (T-PRM-07) conflict when a slot value itself
   contains `{{`.* Resolution: rendering is single-pass and a `{{` inside a slot value is neutralised to `{ {`; a
   malformed placeholder in the template throws; a missing slot throws; a literal `}}` is kept.
2. *T-PRM-11 vs the denylist (spec defect).* T-PRM-11 forbids `spiritshop.com` / `customink.com` in shipped code,
   while §Web heuristics keeps the v1 denylist (which contains both hosts) verbatim as a data constant (T-DOM-05).
   Resolution: the T-PRM-11 scan exempts exactly `src/domain/heuristics/denylist.ts` for exactly those two host names;
   every other term and file is scanned. The same exemption must apply when T-PRM-11 runs on `dist/` at MS16.
3. *spec-R219 vs `suggest_types@1`.* The rule says profile values appear only inside the escaped
   `<business_profile>` block, but the shipped template (and its golden) puts `{{business.kind_phrase}}` and
   `{{business.offering_phrase}}` in the system prompt. Resolution: the template is kept verbatim (golden unchanged)
   and those two slots are block-escaped (`&`, `<`, `>`) for `suggest_types@1`, so injected markup cannot open or
   close blocks anywhere (T-SUG-04 asserts both the user message and the system prompt).
4. *spec-R008 placement of fixture values.* The embroidery golden slot values live in
   `test/fixtures/prompts/embroidery-slots.json` (not inside test code), together with the test-only
   `signature.v1_lines` value of recheck N4 (`Business: Stitch & Co\nEmail: hello@stitch.example\nPhone: 555-0100`).
5. *Outcome details not fixed by the spec:* decoder failures while `stopReason = "length"` all report `truncated`;
   an object root without the expected array (or an outreach object without non-empty `subject` and `body`) is
   `unparseable{reason:"root"}`; an `all_items_invalid` outcome has the message "The AI response contained no valid
   items"; config-error cause texts are defined in `CONFIG_CAUSE_TEXT`.
6. *Contact verification:* email = case-insensitive substring of the supplied content; phone = its digits (≥ 7, a
   leading NANP `1` ignored) equal the digits of a phone-like token of the content (not a substring of all digits,
   which would match across unrelated numbers).
7. *Website provenance:* a decoded website is kept only when its exact host (lower-cased, trailing dot removed)
   is a host of this run's results; `www.` variants are not unified (conservative).
8. *suggest_types decoder counts:* invalid items → `rejected`; dropped queries / tags, duplicates and items beyond 8
   are reported in `stats`; rationale truncated to 300 code points; a missing / invalid `plural_label` defaults to
   label + "s".

**Recheck items:** N4 addressed (test-only `signature.v1_lines` fixture value); N3(c) addressed (T-SUG-01 / T-PRM-13
load the seeded catalogue by applying `0001_init.sql` to `:memory:`).

## MS5 — Ports + testkit

**Modules:** spec-M12 `src/ports/` — `llm`, `search`, `fetch`, `resolver`, `geocoder`, `secrets`, `clock`, `ids`,
`logger`, `usage`, `html` (HtmlExtractor), `worker` (WorkerHost, review F04), `store` (Store, StoreOpener,
UnitOfWork and the repositories incl. A01 `RecordsRepo`, `CatalogueRepo`, `ImportRunsRepo`, `SourcesRepo`), A01
`sources` (ProspectSource, DatasetAdapter, Artifact, Downloader, TabularReader, PbfImporter, RecordSink). Ports import
domain types only (`import type`; enforced by T-ARCH). spec-M36 `test/testkit/` — `FakeClock`, `SeqIds`,
`CaptureLogger` (redaction always on, verbose gated), `MemoryUsageLedger`, `MemorySecretStore`, `FakeLlm`,
`FakeSearch` (recorded fixtures through the real normaliser), `FakeResolver`, `FakePageFetcher` (gate URL rules +
resolver check), `FakeGeocoder` (Nominatim fixture), `FakeProspectSource`, `FakeDownloader` (fixture set, validators,
Range/If-Range, truncation, redirects, cap), `osm-synthetic.ts` (the elements of `emporia-synthetic.osm.pbf` and their
normalised records), `seedRecords()`, test-only `test-container.ts` (no app-container dependency, review F05).
Shared contract suites in `test/contract/`: T-KIT-01 search, T-KIT-02 page fetcher, T-KIT-03 secret store + geocoder,
T-KIT-04 prospect source, T-KIT-05 downloader.

**Tests:** T-KIT-01..03 (fakes), T-KIT-04 (FakeProspectSource), T-KIT-05 (FakeDownloader) + 7 harness self-checks
(incl. the synthetic OSM records = the T-OSM-02 list). 37 new tests; suite total 110.

**Deviations / ambiguities and resolutions**

1. *Downloader failures.* The spec signature is `fetchToCache(url, {maxBytes, signal}): Promise<{path, bytes,
   sha256}>` and does not say how `needs_confirmation`, refusals and network failures are reported. Kept the signature
   (rejection on failure) and typed the rejection: an `Error` whose `cause` is a `DownloadFailure {kind, message}`
   (`needs_confirmation | refused | network | http_status | checksum_mismatch | cancelled`). Additive optional
   fields: `opts.validator` (stored ETag / Last-Modified for `If-Range`), result `warnings`.
2. *`LlmRequest` shape* is not spelled out in the spec beyond §LLM protocol; defined as `{promptId, system, user,
   signal, timeoutMs, maxOutputTokens, temperature?}`. MS1 (pi-ai adapter, deferred per D043) implements it and may
   extend it additively.
3. *Repository method sets* are the spec's named repositories with the methods the spec's rules imply
   (insert-if-new by dedupe key, fill-nulls for contacts, RETURNING ids, stale marking, scope removal, cache hit,
   run membership). Methods may be added by later milestones; none is removed without a log entry.
4. *`seedRecords()`* is written against the Store port at MS5; its first real use and test is at MS6 (it needs the
   SQLite store). *TabularReader contract* (the other half of T-KIT-05) is written at MS18 with the real reader — no
   fake TabularReader is named by the spec.
5. *Stub web server.* T-KIT-02 runs against `FakePageFetcher` here; `stub-web-server` (node:http on 127.0.0.1)
   arrives with FetchGate at MS11, where the same suite runs against it.
6. *FakePageFetcher Content-Length rule:* pages are served with a Content-Length by default, so a body above the cap
   is `too_large` without reading (gate step 6); `chunked: true` serves without one (streamed, truncated at the cap).

**Recheck items:** none specific to MS5.

## MS6 — Store

**Modules:** spec-M13 `src/adapters/sqlite/` — `index.ts` (migration loader for `migrations/NNNN_*.sql`, runner:
each migration in one `BEGIN IMMEDIATE` transaction with `user_version` and, for migration 1, `application_id =
1129727566` as its last statements; automatic pre-migration backup; refusal of newer / foreign / unmarked-but-non-empty
databases; SQLite ≥ 3.45.0 check; PRAGMAs `foreign_keys=ON`, `journal_mode=WAL`, `busy_timeout=5000`,
`synchronous=NORMAL`; single-flight opener; online backup converted to a single rollback-journal file and
integrity-checked; offline restore with identity checks and a pre-restore backup), `repos.ts` (config, catalogue,
sources, records incl. FTS5 query / R*Tree prefilter / batched upserts / stale marking / classification / run-membership
links / scope removal, import runs incl. the online-query cache hit with the review-F08 guard, search runs, prospects,
contacts, outreach, usage). `build` now copies `src/adapters/sqlite/migrations/` to `dist/` (verified: the built
module opens a store and seeds 33 types).

**Tests:** T-DB-01, T-DB-02 (all **132** spec-ddl probe cases ported from `probe.py` + `probe_a01.py` and replayed
through the real store: 48 + 84, asserted by count), T-DB-03..07, plus repository behaviour (seedRecords through the
real store, records area/FTS/stale/removal, cache hit + guard, prospects/contacts/outreach/runs/usage/config/catalogue
round-trips, transaction rollback on throw and on abort, backup + restore refusals, read-only open). 13 new tests;
suite total 123.

**Deviations / ambiguities and resolutions**

1. *Store port: restore moved from `Store` to `StoreOpener.restore(dbPath, candidate, {backupDir})`.* Restore is
   offline (spec-R101) — no store may be open on the file — so it cannot be a method of an open store. It refuses
   while the opener holds the file open ("busy").
2. *Pre-migration backup* (spec-R100) is taken whenever a pending migration meets a database that already has schema
   objects; a brand-new empty file has nothing to back up. Backups go to `<db dir>/backups/` unless `backupDir` is
   given (the app passes the data-dir `backups/` at MS13/MS14).
3. *Foreign database rule:* `application_id` ≠ customer-finder's is foreign; `application_id = 0` is accepted only for
   an empty database (`user_version 0`, no schema objects) — an unmarked database with tables is refused rather than
   migrated over.
4. *Probe port (T-DB-02):* the Python reference selector validator / classifier in `probe_a01.py` is replaced by the
   real domain module (`validateSelector` + `osmSelectorKept`, `classifyRecord`), which the probe text names as the
   reference semantics; the same 98 seeded selectors and 19 code cases pass. The probe's `fresh()` connections are
   real `:memory:` stores opened by the opener (migration runner + PRAGMAs).
5. *`alt_names`* are stored newline-separated (plain text for FTS5), read back as an array.
6. *Area query* (records repo): with a bbox → R*Tree prefilter (±1e-4° slack for 32-bit floats) plus an exact
   lat/lon check, or records without coordinates matching state + (city or ZIP5) (spec-R203); without a bbox →
   state + city/ZIP only. The source-specific "area satisfied" rules stay in the domain (M37) / LocalRecordSource (MS18).
7. *`seedRecords()`* writes extract/dataset records as a succeeded `download` run (placeholder Geofabrik URL and the
   fixture's header timestamp as vintage, as the import-run CHECKs require) and CSV records as a `csv` run; online
   sources are refused (their records reach runs only through their own query runs, review F08).
8. *SQLite `fillNulls`* (contacts) compares the row before/after to report whether anything changed (spec-R076: manual
   values are never overwritten).

**Follow-up commit:** `test/testkit/temp-db.ts` (spec-M36 item that needs M13; recheck N3(b)) + its test → suite
total 124.

**Recheck items:** N3(b) addressed — the MS5 testkit items that need M13 (`seedRecords()`, `temp-db.ts`) are tested at
MS6. N3(c) — the catalogue tests from MS3 still read the seed through `test/helpers/catalogue.ts`
(raw migration on `:memory:`); from MS7 the catalogue service reads it through this store.

## MS7 — Core services

**Modules:** spec-M20 `src/services/operations` (OperationManager: ids, AbortControllers, lock keys — global
discovery lock, per-prospect locks, the single import/re-classification lock —, progress events with subscribers,
deadlines per spec-R140/R258 run on the injected clock, final report on cancel/deadline even when the work never
settles, late-result fencing via the aborted signal + `Store.transaction(fn, signal)`, bounded table 50 / 1 h),
spec-M21 `src/services/settings` (`config.ts`: zod config schema with every default and bound of §Config object,
cross-field rules, pure `migrateConfig` v0 → v1; `index.ts`: init / atomic save / hot current config, write-only
secrets registered with the redactor, one `LlmClient` per config generation from an injected `LlmFactory`, search
provider from an injected `SearchFactory`, LLM and search Test Connection as operations with `api_usage` rows,
provider health records), spec-M22 `src/services/catalogue` (types + templates CRUD with spec-R032/R033 invariants,
planner / prompt views), spec-M26 `src/services/pipeline` (list / filter / stats / get / patch / manual add, SM1,
URL normalisation), spec-M27 `src/services/trash` (SM2, confirmed purge, retention loop on the injected clock), and
the store-backed `StoreUsageLedger` of spec-M30 (`src/services/usage`, S0; the rest of M30 is MS8).
`domain/model` gained `ServiceError` (kind → HTTP status, fields, details) and `OperationReport.error`. Store port:
`ProspectsRepo.sourcesOf` / `recordsOf`; the prospect `q` filter now also searches description and notes
(spec-R091). Test helpers: `test/testkit/services.ts` (real services over a temp store + the container fakes),
`test/fixtures/config/config-v0.json`.

**Tests:** T-OPS-01, T-OPS-02, T-OPS-03, T-OPS-06, T-SET-01, T-SET-02, T-SET-03, T-SET-04, T-SET-06, T-SET-09,
T-SET-10, T-SET-11, T-SET-12, T-SET-13, T-CAT-01..04, T-PIPE-01..08, T-TRASH-02..05, plus lock refusal, LLM test
failure classification, template CRUD. 33 new tests; suite total 157.

**Deviations / ambiguities and resolutions**

1. *Config v0.* The spec names a "stored `config_version 0` fixture" without defining v0. v0 is taken to be the
   pre-A01 draft the spec mentions (no `config_version`, `location.contact`); migration moves it to
   `network.contact`, A01 sections take defaults. Unknown keys are refused (strict objects); missing keys default.
2. *Bounds not given by the spec:* `llm.maxOutputTokens` 1–200 000, `fetch.connectTimeoutMs` 1 000–60 000,
   `fetch.totalTimeoutMs` 1 000–120 000, `npi.cacheTtlDays` 1–365, `privacy.trashRetentionDays` 1–3 650 or null,
   text fields ≤ 200 code units, profile lists ≤ 12.
3. *LLM readiness in the service.* spec-R112 places configuration resolution in the adapter (MS1). Settings also
   resolves it before calling the client (no provider → `no_provider`, no model → `unknown_model`, keyless without
   base URL → `invalid_base_url`, keyed provider without key → `missing_api_key`), so the same text appears in Test
   Connection and features whatever adapter is wired. The outcome text for a missing key is now "AI provider not
   ready: missing API key for <provider>" (T-SET-08 wording; `CONFIG_CAUSE_TEXT.missing_api_key` = "missing API
   key").
4. *Search failure text* (test and features): "Web search failed (<provider>): <redacted message>" (spec-R056).
5. *Health drift count:* `shape_drift` outcomes and `ok` results carrying `driftCount > 0` increment; a clean
   `ok`/`empty` clears.
6. *Operation timeout report:* `status: failed`, `error: {kind: "timeout", message: "Timed out after N s"}`; a held lock
   → `ServiceError("operation_busy")` (409) and nothing starts. Locks are released when the report is final (cancel
   or deadline included), so a never-settling adapter cannot keep a lock.
7. *Purge without `confirm: true`* → 422 whose message is the backup notice (`PURGE_CONFIRMATION_TEXT`, T-TRASH-06
   asserts it at MS10); trash of an already-trashed row and restore of an active row → 409.
8. *Retention loop* lives in the trash service (clock-driven); the app container (MS13) starts it.

**Recheck items:** none in scope (N3c: the catalogue is now read through the store).

## MS8 — Discovery (web and AI-knowledge modes) — gate closed at MS1 (T-LLM-10/11 full forms)

**Modules:** spec-M23 `src/services/discovery` (plan without network; mode rules — `web` only when chosen and a
search provider is configured, `ai_knowledge` only when chosen and disclosed, no mode → `mode: null` / run `422
needs_coverage` until the sources mode of MS18; server-side re-plan and confirmation; configuration refused before any
call (profile, search, LLM readiness); one discovery at a time; SM4 run: run row inserted at start and finalised
exactly once in every outcome — an abort finalises it at once, so a hung adapter cannot leave it `running`; searches
with `budgets.concurrency`, results renumbered `R1..Rn` in plan order; partial / total search failure; empty search →
no LLM call; `discovery@2` / AI-knowledge prompts; decoder v2; within-run dedupe (first wins, sources merged); trashed
/ active duplicates; enrichment within `budgets.enrichmentLookups` (official-site query, homepage through the
`PageFetcher`, links via the `HtmlExtractor` port, feed sniff, never fetching the feed; candidates beyond the budget →
`skipped_budget` rows); one persistence transaction checked against the signal; interrupted-run recovery; run history
with spend), spec-M30 `src/services/usage` completed (`aggregateUsage` by service / provider / operation kind / day,
per-operation summaries, rolling 24 h meter). `services/operations` gained `mapLimit` (bounded concurrency).
`domain/model` gained `ResolvedLocation` (spec-R046 shape). Store port: `UsageRepo.between`. Testkit:
`InProcessExtractor` (HtmlExtractor over the pure extractor until the worker host of MS11), discovery wired into
`test/testkit/services.ts`.

**Tests:** T-DISC-01..23, T-OPS-05, T-SET-07, T-SET-08, + run history / usage aggregation. 27 new tests; suite total
184. Mutation check: disabling the abort-time run finalisation fails T-DISC-12 (the LLM never answers there).

**Pending (D044):** **T-LLM-10** (usage of a real discovery run through pi-ai against the recorder) and **T-LLM-11**
(Test Connection and discovery send identical URL / auth header / model through the same `LlmClient`) in their full
forms need the real `@earendil-works/pi-ai@1.0.4` adapter (MS1, release-age gate). Their service-side halves are
covered on the fake LLM: token usage reaches `api_usage` from a discovery run (usage test, T-SET-13) and Test
Connection and discovery share one client per config generation (T-SET-07, `llmBuilds = 1`). Both full tests are
written when MS1 lands; this milestone's gate closes then.

**Deviations / ambiguities and resolutions**

1. *Configuration errors before a run are refusals, not runs.* Blank location (422), missing profile, web mode
   without search, and LLM not ready (`config_error`) are thrown before an operation or `search_runs` row exists
   ("no calls", T-DISC-03/21, T-SET-08). Runs that start always get a row (spec-R054).
2. *Prompt version of AI-knowledge runs* is stored as `discovery_ai_knowledge@2` (the system prompt is `discovery@2`;
   the run records the delta that makes the mode).
3. *Empty search with partial failures* (some queries failed, the rest returned nothing) finishes `empty` with the
   failures as warnings — no LLM call on zero results (conservative reading of spec-R057).
4. *Run status when every valid item was a duplicate* is `succeeded` with `inserted 0` (T-DISC-10); `empty` is
   reserved for a valid empty answer or no search results.
5. *Enrichment budget:* the first `enrichmentLookups` new candidates (LLM order) get at most one official-site search
   and one homepage fetch each (estimate: `maxEnrichmentSearches` = `maxFetches` = `enrichmentLookups`); each
   candidate beyond gets one `skipped_budget` row (`search` if it lacked a usable website, else `fetch`).
6. *Stored location:* a decoded item without `location` takes the run's location query (used for its dedupe key too).
7. *Persistence failure* (store fault) reports `internal` "Saving the prospects failed: …" and finalises the run
   `failed`; the transaction rolls back every insert (T-DISC-11).

**Recheck items:** none in scope.

## MS9 — Contacts + outreach

**Modules:** spec-M24 `src/services/contacts` (SM5 under the per-prospect lock: website stage — normalise, homepage
through the `PageFetcher`, extraction via the `HtmlExtractor` port, exact-origin contact links + path guesses capped at
`budgets.contactPages`, fetched with the concurrency cap, pages kept with ≥ 100 characters of visible text, feed
filled when null —; search fallback with the two contact queries; `no_data_source` without an LLM call; `contact@2`
prompt with `<page>` / `<search_result>` blocks; decoder v2 with verbatim verification; one upsert transaction —
dedupe key, fill-nulls only, first contact with an email primary, `general` details copied only where null —;
manual add / edit / delete / set-primary; exported `upsertContacts` / `fillProspectDetails` for the A01 dataset
contacts of MS18), spec-M25 `src/services/outreach` (generate as an operation, never persisted; recipient rule;
save with origin / contact / snapshot / prompt version; edit only while `drafted`; delete drafts; SM3 marks;
`buildMailto` per RFC 6068 with the 1 900-character limit). `domain/model`: error kind `no_data_source` (422).

**Tests:** T-CONT-01..18, T-OUT-01..09, T-TRASH-01, + the 100-character page rule. 29 new tests; suite total 213.

**Deviations / ambiguities and resolutions**

1. *T-CONT-03 "schemeless website".* `prospects.website` has a DDL CHECK for `http(s)://`, so a schemeless value
   cannot be stored; it is normalised to `https://school.example/` on write (spec-R093) and fetched as such. The
   contact service still normalises defensively and reports "Website is not a valid http(s) URL" for an invalid
   stored value (never a silent degrade).
2. *Search fallback with zero results* (both queries succeed empty): the run ends `empty` — "No contacts found (web
   search returned nothing)" — without an LLM call; if both queries fail it is `failed` with the search error.
3. *Draft edits and deletes outside `drafted`* are refused with 409 (SM3 lists edit and delete only from `drafted`);
   `notes` stay editable in every state.
4. *Generate* takes no lock (spec-R070 names only find-contacts); an unknown `contactId` for the prospect → 404.
5. *Counts message* of find-contacts: "N new, M updated, K unchanged" (+ ", J skipped (invalid)").

**Recheck items:** none in scope.

## MS10 — Export + backup + geocode service

**Modules:** spec-M28 `src/services/export` (prospects / contacts CSV with the §Export formats headers, RFC 4180 +
CRLF + formula guard via `csvWrite`, optional BOM, trashed rows only on request; JSON envelope for one / all
prospects with `field_sources`, `records` (source, key, vintage), contacts, outreach, web sources and an
`attribution` array per source with data; `ExportEnvelopeSchema` (zod) for the schema check; `sources` / `licence`
CSV columns from the linked records), spec-M29 `src/services/backup` (Back up now through `Store.backup` —
integrity-checked —, last 10 automatic backups kept, manual / pre-migration / pre-restore never pruned; confirmed
offline restore through the `StoreOpener` port with identity refusals mapped to 422 and "busy" to 409), spec-M31
`src/services/geocode` (`resolve(text, ctx)`, disclosure text, `canonicalShortName`, `toResolvedLocation` with bbox
and USPS state, `chooseCandidate` / `editLocation`, failure text of T-LOC-05, `geocode` usage row). New port
`src/ports/files.ts` (`BackupDirectory`). Testkit: `TempBackupDirectory`, `tempDb().opener`, export / backup /
geocode (+ a shell-style `resolve` operation wrapper) in `test/testkit/services.ts`.

**Tests:** T-EXP-01..07 (+ automatic-backup retention), T-TRASH-06, T-LOC-01 (service part), T-LOC-05, T-LOC-06.
12 new tests; suite total 225.

**Deviations / ambiguities and resolutions**

1. *Backup files without `node:fs` in services.* Retention (keep the last 10 automatic backups) needs to list and
   delete files, which the ring rule forbids in services; a minimal `BackupDirectory` port (dir, pathOf, list,
   remove) is added. The app (MS13) wires a real directory adapter.
2. *Geocode service and the operation manager are both S0* (strictly-lower-layer rule), so `GeocodeService` exposes
   `resolve(text, {id, signal})` and the caller (app container / shells) runs it as the `geocode` operation (30 s,
   spec-R140). The geocode usage row is written by the service; the Nominatim adapter (MS12) must not write a second
   row for the same request.
3. *Restore precedence.* The opener refuses with "busy" while the database is open before it inspects the candidate,
   so T-EXP-06 checks "busy" with the store open and the three identity refusals offline.
4. *JSON envelope prospect fields* use the CSV column names (snake_case); contacts / outreach / web sources likewise.
5. *`sources` CSV cell separator* is `"; "` (the spec's example); `licence` lists the distinct licences of the linked
   sources. OSM share-alike notice, `.ATTRIBUTION.txt` and `excludeOsmValues` are MS18 (T-LIC-02, T-LIC-06).

**Recheck items:** N3(d) handled — T-LOC-01 is tested in its service form here (no geocoder request from planning or
running with typed text); the UI / CLI form stays with MS13 / MS15.

## MS18 — (A01) Sources, catalogue mappings, CSV import, type suggestions, offline dataset parsing (on fakes)

MS18 is large (≈ 75 gate tests), so it lands in three sequential sub-commits, each with `pnpm check` green and pushed;
the last one closes the gate: **MS18a** tabular reader + dataset adapters + datasets service + CSV import, **MS18b**
catalogue mappings / re-classification / restore, sources service (registry, search area, coverage,
`LocalRecordSource`, records browser, promotion) and the sources mode of discovery, **MS18c** licensing / attribution
/ export notices, type suggestions and the remaining gate tests. No network in any test: dataset adapters run on the
`FakeDownloader` with the committed fixtures and real parsing (csv-parse 7.0.3, yauzl 3.4.0 — already pinned at MS0).

### MS18a — TabularReader, dataset adapters, datasets service, CSV import

**Modules:** spec-M42 `src/adapters/tabular` (`FileTabularReader`: ZIP entry by regex on the base name via yauzl,
streaming `TextDecoder(<encoding>)`, csv-parse through `stream.pipeline`, header assertion → `schema_drift: <cols>`,
headerless exact field count → `schema_drift: field count N != M`, raw mode for user lists, `inspect` = size cap /
SHA-256 / first bytes / UTF-8 validity), spec-M45 `src/adapters/datasets` (`nces_ccd` school + LEA + EDGE joins,
`nces_pss`, `ipeds_hd`, `irs_bmf` per state + Form 990-N join, `usgs_structures` REST pages through the injected
Downloader; registry `createDatasetAdapters`), spec-M48 `src/services/datasets` (SM7 per state: run row at start,
finalised once in every outcome, HEAD size confirmation, download, stream parse, upserts of 10 000 per transaction,
joins, classification by mapping, stale marking committed together with success; removal of a state / OSM region with
`{removed, keptLinked}`; history), spec-M49 `src/services/csv-import` (preview, saved mappings, dedupe review, commit
operation, undo), `src/services/sources/persist.ts` (spec-M47 part: merged-group → prospect, dataset contacts,
fill-null merge — shared with MS18b). Testkit: `GatedDownloader` (slow transfers), `serveDatasets` (fixture URLs),
`test/helpers/zip.ts` (stored-ZIP writer for fixtures that the hosts ship zipped), datasets / CSV import in
`test/testkit/services.ts`.

**Tests:** T-KIT-05 (real `TabularReader` contract suite), T-DS-01, T-DS-05, T-DS-07, T-DS-08, T-DS-09, T-DS-10,
T-DS-12, T-DS-13 (import part: cancel, 409; the "discovery during import" part is MS18b), T-DS-14, T-DS-17,
T-CSV-01, T-CSV-03…T-CSV-09, + download-cap confirmation. 25 new tests; suite total 250.

**Deviations / ambiguities and resolutions**

1. *Port additions (spec-M12, additive):* `Artifact.role` (`records` | `join`), `Artifact.required` (a required join
   failing fails the run), `Artifact.raw` (arrays incl. header row); `TabularReader.inspect` (CSV sniffing needs size,
   SHA-256, the first 64 KiB and whole-file UTF-8 validity, and services may not touch files); `TabularFailure` (typed
   `cause`, like `DownloadFailure`); `Downloader.discard?` (delete after import unless `datasets.keepDownloads`);
   `RecordsRepo.markStaleNotInRun` / `classificationInputs` / `hasRecords`; `ImportRunsRepo.latestBySha256`;
   `ProspectsRepo.linkedProspects` / `createdByImportRun` / `remove`; `CsvMappingsRepo`.
2. *`DatasetAdapter.join` signature.* The spec's `join(store, runId, signal)` gives the join no file and would write
   from inside the adapter across awaits (the store's transactions are synchronous). Resolution: `join({artifact,
   path}, keys, signal)` streams one downloaded join artefact and yields `RecordPatch`es (`set` overwrites lat/lon/
   county, `fill` only fills website/email/phone/contact); the service applies them in its own transactions.
3. *Deferred to MS19 (real Downloader, its gate T-DS-02/03/04/16):* the CCD file-listing lookup (MS18 uses the pinned
   2025-26 artefacts), the HEAD-validator / SHA-256 "Up to date" decisions, and the `api_usage` `download` rows (spec
   §Downloader: "every request is an api_usage row" — written by the Downloader adapter so a service never
   double-counts). MS18 implements the HEAD size rule (`needs_confirmation` before any GET, confirmed cap 10 ×).
4. *Run granularity and staleness.* One import run per (source, state), `scope_json = {"state":"KS"}` (the scope the
   records repo removes / marks). Stale = records of the scope **not upserted by this successful run**
   (`import_run_id <> run`) instead of a `last_seen_at` comparison — same rule, independent of clock resolution.
5. *Joins (spec-R240):* the EDGE public-school file has a measured layout, so its drift fails the run (T-DS-05); the
   EDGE LEA file (layout unmeasured; assumed equal to the school file) and Form 990-N (field order unverified) are
   soft joins — a mismatch fails only that join with a warning and leaves the base records usable.
6. *Encodings:* CCD latin1 (spec), EDGE latin1 (same publisher, assumption); PSS / IPEDS / BMF UTF-8 (unspecified; a
   BOM is stripped) — T-DS-15 (live layouts, manual) verifies.
7. *Counts and vintage:* `rows_rejected` = rows the adapter drops (no name, IPEDS `CYACTIVE ≠ 1`); out-of-state rows of
   national files are not counted. Vintage = the artefact edition (CCD "2025-26 preliminary", PSS "2023-24", IPEDS
   "HD2025"), else the newest USGS `LOADDATE`, else the HEAD `Last-Modified` date, else the download date.
8. *CSV import specifics:* the service reads the uploaded file by path through the `TabularReader` port; mappings are
   stored as target → header name, so a saved mapping applies to the same headers in any order (fingerprint is
   order- and case-insensitive); rows collapsed within the file and rows the user skips produce no record; DB matches
   are against active prospects (their own website / phone / name + ZIP5, or their linked records' keys) — a record no
   prospect links is not offered for review (records merge later by record keys); "Keep separate" with a colliding
   website key creates the separate prospect under the name key. A CSV `contact_name` becomes a contact with
   provenance `dataset`, `verified 0` (the list is a structured record naming a person, spec-R210); CSV notes stay in
   the record's `extra` (never in `prospects.notes`). Undo's "untouched" test: status `new`, no notes, no outreach, no
   contacts other than `dataset` ones, `updated_at = created_at`; every kept prospect is reported with its reason.
9. *Dataset contacts* (`persist.ts`) are inserted only when their dedupe key is new — an existing (e.g. manual) contact
   is never touched (T-SRC-11), unlike `upsertContacts`' fill-nulls. Prospect descriptions use short source names
   ("IRS EO BMF: NTEE X21", "NCES CCD: school High"); a user list gives no description.

### MS18b — catalogue mappings and re-classification, sources service, sources mode of discovery

**Modules:** spec-M22 extension (`mappings`, `addMapping` / `updateMapping` / `deleteMapping` with selector
validation → 422 field errors, `restoreBuiltins`, the re-classification queue: one `reclassify` operation per source
under the import lock, queued — never 409 — while an import or another re-classification runs, persisted through the
new `PendingReclassifyStore` port, `resumePending()` at start, `stop()` at shutdown; a type deletion re-classifies
its sources), spec-M47 `src/services/sources` (registry with effective opt-in state and per-scope vintages,
`setEnabled` / `configureOverpass` / `configureNpi`, search area, coverage with the spec-R242/R255 notes, the source
plan, `LocalRecordSource`, the SM6 run body: local then online queries → classify → merge → order and cap → one
persist transaction; records browser, promotion, statements / OSM badges / IRS caveats), spec-M23 extension (sources
is the default mode when a source is ready, plan carries `sources`, `#runSources` with the run row finalised inside
the persist transaction, then the spec-R207 enrichment through the existing enrichment step; `needs_coverage` as
before). Domain: `deriveSearchArea`, `haversineKm`, `bboxAround`, `recordInArea` (spec-M37), `TypeCoverage.notes`.
SQLite: `CatalogueRepo.restoreBuiltins` (reads the 0001 seed into an in-memory database and re-inserts missing rows
by id / natural key), `RunsRepo.setSearchProvider`. Testkit: `FilePendingStore` / `MemoryPendingStore`, Overpass /
NPI `FakeProspectSource`s wired as the online sources, `seedRecords()` now re-classifies the whole source.

**Tests:** T-SRC-01…T-SRC-15, T-KIT-04 (`LocalRecordSource` through the shared contract suite + the F08 refusal),
T-CAT-05, T-CAT-06, T-CAT-07, T-CAT-08, T-CAT-09, T-CAT-10, T-CAT-11, T-CAT-12, T-DS-13 (discovery during an import),
T-LIC-04 (service part). 34 new tests; suite total 284.

**Deviations / ambiguities and resolutions**

10. *Opt-in sources' `enabled`.* The registry row of `osm_overpass` / `npi_registry` is effective only while the
    settings opt-in is complete (Overpass `public` + acknowledged or `custom` + endpoint; NPI enabled + acknowledged).
    `PATCH /sources/:id {enabled:true}` on them without the opt-in → 409 "opt-in required"; `configureOverpass` /
    `configureNpi` (the `PUT /sources/overpass|npi` routes) set settings and the row together. The Overpass / NPI
    adapters themselves are MS20.
11. *"Imported for the area" (`not_imported`, spec-R201):* a dataset counts as imported when current records exist
    for the area's state; the OSM extract when records lie inside the area's bbox (else its state); CSV lists when
    any record exists. A source can therefore be `ready` and still return nothing for a city (→ run `empty`).
12. *Online records in a run.* The `ProspectSource` port returns records without ids; the MS20 adapters persist their
    `online_query` runs (spec-R232 cache), so the run links online records by `(source_id, source_key)`; rows not
    found in the store are reported as a warning. In MS18 the online sources are scripted fakes (errors / empty).
13. *Merge against existing prospects.* A group whose record is already linked to a prospect counts as a duplicate
    (or `skipped_trashed`); otherwise the prospect dedupe key decides (`ON CONFLICT DO NOTHING`). Duplicates do not use
    the per-run cap; `more_available_count` = groups not attempted after the cap was reached (T-SRC-07 reads 70).
14. *Type of a merged group* = the first selected type (catalogue order) that any member matched; ordering is
    round-robin over the selected types in catalogue order; within a type: any member with a website, then a phone,
    then the rest, ties by the primary's name.
15. *Run outcome when only some sources fail:* `succeeded` with each failure as a warning; when at least one source
    failed and none succeeded → `failed` ("Every source failed"); sources `skipped` count as neither. The run row is
    finalised in the persist transaction (as in web mode); the enrichment (spec-R207) runs after the commit — its
    cancellation is a step, not a run failure; `search_provider` is set only when enrichment searched (DDL comment).
16. *IRS caveats / small-business note / "Add it on openstreetmap.org"* are coverage-row `notes` and
    `prospectAttribution().caveats`; rendering is the UI's (MS15). Business-category types for the spec-R255 note:
    business, trades, professional_services, retail, food_drink, salon_beauty, auto_services, fitness, studio,
    real_estate, lodging, manufacturing, coworking (the spec names no list).
17. *Re-classification queue failures:* a `reclassify` operation that fails drops its source from the queue with a
    warning log (no endless retry); a cancelled one (shutdown) stays pending for the next start.
18. *Pending-queue file adapter:* the port is in `ports/files.ts`; the app's `<data dir>/state/reclassify-pending.json`
    adapter is wired with the container (MS13); tests use the testkit file / memory stores.

### MS18c — licensing / attribution / export notices, type suggestions, record-seeded website — gate closed

**Modules:** spec-M28 extension (`ExportOptions.excludeOsmValues` on the CSV / JSON exports — blanks every column
whose `field_sources` source is OSM, keeps `sources`; `notice()` → the spec-R253 warning and the
`<name>.ATTRIBUTION.txt` text with the export date and the newest OSM data timestamp; the JSON `attribution` entry of
an OSM source carries the ODbL statement + notice), spec-M47 attribution helpers (`statement`, `prospectAttribution`,
`osmCreditFor`, `osmCreditForProspects`, `osmBadge`, `recordBadges`), spec-M50 `src/services/type-suggest`
(`suggest()` as a `suggest_types` operation, `approve()` with re-validation of edited items), spec-M24 behaviour
(dataset contacts via `persist.ts`; the record-seeded website is the prospect's `website`, which Find contacts already
fetches first — no code change needed, T-CONT-19 proves it).

**Tests:** T-LIC-01, T-LIC-02, T-LIC-03, T-LIC-05, T-LIC-06, T-LIC-07 (service level; T-LIC-04 in MS18b), T-SUG-02,
T-SUG-05, T-SUG-06, T-SUG-07, T-CONT-19. 11 new tests; suite total 295.

**MS18 gate:** closed across the three sub-commits — T-SRC-01..15, T-CAT-05..12, T-SUG-02, T-SUG-05..07, T-CSV-01,
T-CSV-03..09, T-LIC-01..07 (service level), T-CONT-19, T-DS-05, T-DS-07..10, T-DS-12, T-DS-13, T-DS-17, T-KIT-04
(`LocalRecordSource`), T-KIT-05 (real `TabularReader`). The UI halves of T-LIC-01/02/04/05 (rendering of the credit,
badges, caveats, the export dialog) are MS15; the CLI forms named in the Module Order row (`sources`, `records`,
`datasets`, `import csv`, `types suggest`) arrive with the shells (MS13/MS14), as for every earlier milestone.

**Deviations / ambiguities and resolutions**

19. *When the ODbL notice applies.* "Contains OSM-derived values" = some exported prospect has a `field_sources`
    entry naming `osm_extract` / `osm_overpass`; with `excludeOsmValues` those cells are blank, so no notice is due,
    while the `sources` column still names the OSM record (a reference, not a value; spec-R254). A prospect merely
    *linked* to an OSM record whose fields all came from other sources carries no OSM value either.
20. *Blanked cells:* `name` becomes `""` (the JSON schema keeps it a string), other columns `null` / empty. The phone
    keeps the export formula guard (`'+1…`, spec-R197).
21. *Type-suggest approval* re-validates every item (the client sends the possibly edited suggestion): queries
    1–200 code points without `{{` or line breaks (≤ 4), OSM tags as single-value selectors (≤ 4); one invalid item →
    422 and nothing saved for it (items before it are saved — approvals are per item, as the UI approves them one by
    one). OSM tags become an `osm_overpass` mapping and, when the extract keeps the tag, an `osm_extract` mapping.
    An approved existing type is enabled and gets the approved queries not already present.
22. *`suggest()` failures before the call* (no profile, no ready provider) are thrown `config_error`s — no operation,
    no LLM call — like discovery; failures of the call are failed operations naming the provider (outcome text of
    §LLM outcomes, never "No new types suggested").

## MS11 — FetchGate + worker host

**Modules:** spec-M14 `src/adapters/fetch-gate` (`FetchGate`: WHATWG parse, http/https only, no userinfo, ports
80/443, typed host with one trailing dot removed, host-name rules, A/AAAA through the `Resolver` port with **every**
answer classified by spec-M03 (IPv4-mapped / NAT64 by the embedded IPv4), socket opened only to the first validated
address by an undici `Agent` whose connector `lookup` returns that address (`Host`/SNI = the hostname), one resolution
per hop, manual redirects (301/302/303/307/308) re-gated from step 1 with `fetch.maxRedirects` and `https → http`
refused, `Content-Length` pre-check, streaming byte counter cut at `fetch.maxBytes`, content-type allowlist, connect
timeout in the connector and a total timeout over the whole call, charset header → `<meta charset>`/`http-equiv` in
the first 4 096 bytes → UTF-8, fixed `User-Agent: customer-finder/<v> (+local install)`, no cookies or credentials,
errors and reasons through the redactor, one `api_usage` row per call); spec-M19 worker part
`src/adapters/system/` — `worker-host.ts` (`ThreadWorkerHost`, the `WorkerHost` port over `node:worker_threads`:
`resourceLimits`, deadline, cancel, `error` / exit mapping, the promise settles only after the thread has stopped),
`html-extractor.ts` (`WorkerHtmlExtractor`, the `HtmlExtractor` port: input cap before the copy into the worker,
64 MB old-generation heap (PH16), the per-page budget as deadline), `html-worker.ts` (worker entry over the pure
spec-M09 extractor), `worker-protocol.ts`. Testkit: `stub-web-server.ts` (node:http on 127.0.0.1: routes by host +
path, redirects, drip bodies, announced lengths, request log with peer / local address / headers; `silentTcp()`;
`stubIsPublic`, `dialTo`, `dialNever`), `worker-host.ts` (the real host with the TS-source `execArgv`),
`test/fixtures/workers/` (`ts-hooks.mjs`, `spin-extractor.mjs`); `createTestServices` takes `fetcher` / `extractor`
overrides.

**Tests:** T-GATE-01…T-GATE-12, T-KIT-02 (the shared `PageFetcher` contract on the real gate against the stub
server), T-OPS-04, T-DOM-10 (in the worker), + the deep-nesting bound, the pre-worker input cap and the host outcome
mapping (crash / exit code / cancel / overrun). 23 new tests; suite total 318. Mutation check (each guard disabled in
turn, file restored by content): every-answer check, downgrade, pinned lookup, streaming cap, `Content-Length`
pre-check, content-type allowlist, hop limit, port rule, per-hop re-gating and the usage row — each is killed by a
named T-GATE / T-KIT-02 test. `dist/` checked by hand: the built `WorkerHtmlExtractor` runs `dist/.../html-worker.js`
with no `execArgv`.

**Deviations / ambiguities and resolutions**

1. *Usage attribution (spec §FetchGate step 8 vs the port).* The gate writes the `api_usage` row, but the MS5 port
   `fetch(url, budgets, signal)` carried no operation. Additive-but-required fourth parameter `ctx: FetchContext
   {operationId, operationKind, prospectId?, searchRunId?}`; discovery passes `enrich` + the run id, contacts
   `find_contacts` + the prospect. One row per **call** (not per hop): `ok` / `blocked_gate` / `cancelled` / `error`,
   provider = host of the requested URL, `bytes` = body bytes read, `durationMs`. `FakePageFetcher` records the
   contexts but writes no rows (as before).
2. *Test seams on the gate (spec harness: "a test-only address classifier … only in positive-path tests").*
   `FetchGateOptions.testOnly` — `classifyResolved` replaces the IP policy for **DNS answers only** (IP-literal URLs
   always meet the real policy, so the contract suite's `http://127.0.0.1/` stays refused) and `dial` maps port
   80/443 to the stub's ephemeral port (optionally plain text for an `https:` hop); the socket still goes to the pinned
   address, and `null` refuses the socket. Test hooks refuse any address other than 127.0.0.1, and negative-path gates
   use `dialNever`, so even a broken gate cannot open a socket to a public address (found by the mutation run: two
   mutants had attempted one). The app container (MS13) never sets `testOnly`.
3. *Hop limit outcome.* More than `maxRedirects` redirects → `{blocked: "too many redirects (more than N)"}` (the
   6th redirect of T-GATE-04 is refused; five are followed). `FakePageFetcher` was aligned (it returned an
   `http_status` error).
4. *Unspecified edges, conservative:* a response without `Content-Type` is refused (`content_type`); a redirect
   status without `Location` is an `http_status` error; a non-numeric `Content-Length` is ignored (the streaming cap
   still applies); a `<meta>`-declared UTF-16 decodes as UTF-8 (HTML rule); a body cut at the cap drops its
   incomplete trailing character; unknown charset labels fall back to UTF-8. HTTP 4xx/5xx with an allowed type are
   `ok` with their status (contacts already treats ≥ 400 as "not read").
5. *Timers.* Connect timeout = undici connector `timeout`; total timeout = a real timer aborting the call (also bounds
   DNS, which the gate races against the signal in case a resolver ignores it). Network timeouts are not on the
   injected `Clock` (that clock only times `durationMs`).
6. *Worker host shape.* One thread per run, terminated after the result as well (no pool); the deadline includes thread
   start-up (conservative bound on the 2 000 ms budget). `ExtractOutcome.ok` gained optional `elapsedMs` (parse time
   inside the worker).
7. *T-DOM-10 in the worker.* The < 200 ms bound is asserted on the parse time measured inside the worker; thread
   start-up (type stripping in tests) is excluded and bounded by the 2 000 ms budget. The 100 000-deep nesting shape
   of the MS3 note now runs in the worker: `ok` or `timeout` at the budget, never a hang.
8. *Workers from the TypeScript sources (tests only).* Node ≥ 22.18 strips types; `test/fixtures/workers/ts-hooks.mjs`
   maps the sources' `.js` specifiers to `.ts`. The extractor picks its sibling entry by its own extension
   (`html-worker.ts` from `src/`, `html-worker.js` from `dist/`). The worker entry and the domain modules it loads
   use erasable syntax only.
9. *T-OPS-04 and contacts.* Sub-pages whose extraction fails (overrun / crash) were silently dropped by the MS9
   contacts service; they now add a step + warning ("<url> skipped (timeout)") and the operation continues. The
   overrun is forced by a test-only extractor fixture (`spin-extractor.mjs`, busy loop on a marker) rather than by
   htmlparser2's slow deep-nesting path.
10. *CI follow-up (commit after MS11): windows-1252 on Node 22.19.0.* The MS11 push failed CI on Node 22.19.0 only
    (run 37448527606, T-GATE-09): that runtime's `TextDecoder("windows-1252")` decodes 0x80–0x9F as C1 controls
    (`“` came out as U+0093); Node 24.21.0 and 22.22.3 decode per WHATWG. `domain/text` now has
    `decodeWindows1252` (the WHATWG table for 0x80–0x9F) and `isWindows1252Label` (every WHATWG label of that
    encoding, incl. `latin1` / `iso-8859-1` / `us-ascii`); the gate's charset decode and `<meta>` sniff, the CSV-import
    fallback decode (MS18, `decodeCsvBytes`) and the tabular reader's `latin1` / `windows-1252` artefacts (MS18) all
    use it, so imports of cp1252 lists and NCES latin1 files decode the same on every supported Node. +2 unit tests;
    suite total 320.

## MS12 — Search, Nominatim, secrets, logger

**Modules:** spec-M15 `src/adapters/search` (`SerperSearch`, `SerpApiSearch`, `GoogleCseSearch`,
`createSearchProvider`: origins are frozen constants of the module — no origin parameter —, the requests of §Search
provider protocol (Serper `POST /search` JSON `{q, num}` + `X-API-KEY`; SerpAPI `GET /search.json?engine=google&q&num
&api_key`; Google `GET /customsearch/v1?key&cx&q&num=min(n,10)`), `User-Agent: customer-finder/<v>`, one undici
`Pool` per provider with the 5 s connect timeout, a 15 s total timer, a 2 MiB streaming cap, 3xx never followed,
every message through the shared redactor after the adapter registers its own key, responses through the pure
normaliser), spec-M18 `src/adapters/geocoder-nominatim` (`NominatimGeocoder`: endpoint and contact read per request,
`GET <endpoint>/search?q&format=jsonv2&addressdetails=1&limit=5`, UA `customer-finder/<v> (+<contact | "local
install">)`, no redirects, 5 s / 10 s timeouts, 256 KiB streaming cap, ≤ 1 request/s on the injected `Clock` —
queued, cancellable —, a process-lifetime cache keyed by endpoint + normalised text, defensive zod parsing),
spec-M17 `src/adapters/secrets` (`KeychainSecretStore` over a `KeyringBackend` — production `@napi-rs/keyring`
`Entry` / `findCredentials`, service `customer-finder`, account = slot —, `FileSecretStore` (`secrets.json`, temp
file `wx` 0600 + fsync + rename, data dir 0700, group/other-readable file refused with a chmod fix-it),
`UnavailableSecretStore`, `probeKeychain`, `openSecretStore`, `moveSecrets`), spec-M19 rest of `src/adapters/system`
(`JsonlLogger`, `SystemClock`, `RandomIds`, `acquireInstanceLock`). Domain / ports: `SearchOutcome.provider_error`
gained optional `reason` (`http | redirect | timeout | too_large | network`); `GeocodeOutcome.ok` gained optional
`cached`; the geocode service writes no usage row for a cache hit.

**Tests:** T-SRCH-01, T-SRCH-02, T-SRCH-03, T-SRCH-08, T-SRCH-09, T-SRCH-10, T-SRCH-11, T-SRCH-12, T-SEC-07, T-KIT-01
(the shared contract on each of the three real adapters under MockAgent), T-LOC-02, T-LOC-03, T-LOC-04, T-LOC-07,
T-LOC-08, T-KIT-03 (Geocoder contract on the real adapter; SecretStore contract on the keychain store and the file
store), T-SEC-05, T-SEC-06, + T-LOC-05 on the real adapter, response-cap / parsing, cancel, keychain error texts,
logger redaction / verbose gate / rotation / failure, clock, ids, instance lock. 50 new tests + 3 opt-in (skipped);
suite total 370 passed, 3 skipped. Mutation check (restored by content): message redaction and key registration
(T-SRCH-08), streaming caps (T-SRCH-11, Nominatim cap test), rate limit (T-LOC-03), cache (T-LOC-07/08), file-mode
refusal (T-SEC-05), source deletion on switch (T-SEC-05), keychain probe (T-SEC-06), verbose gate — all killed.
Survivors are deliberate double guards: the adapter redacts both the caught error and the final message; the logger
redacts each field and the serialised line (removing both is killed); the secrets temp file is created 0600 and
chmod-ed 0600; rotation deletes the oldest file before a rename that would replace it anyway.

**Deviations / ambiguities and resolutions**

1. *Keychain tests never touch the developer's keychain (owner rule).* The keychain store is tested through the
   shared contract over an in-memory `KeyringBackend`; the same contract against the real OS keychain (throw-away
   service `customer-finder-test-<uuid>`, entries removed afterwards) runs only with `CF_TEST_REAL_KEYCHAIN=1` and is
   **skipped** in CI and by default. T-SEC-05's "CI on all 3 OS; Linux with a Secret Service" is therefore not run
   yet: it needs a CI change (a Secret Service on the Linux runner, the PR matrix for macOS / Windows) and belongs with
   spike spec-SP6 (keychain matrix). The `@napi-rs/keyring` wrapper (`napiKeyring`) is type-checked and its module
   load is T-ARCH-04.
2. *`auto` without a keychain.* Every operation — `list` included — fails with the spec-R021 `config_error`, and an
   explicit `keychain` choice without a working keychain behaves the same. `SettingsService.init()` calls `list()` at
   start, so the app container (MS13) must open the store before `init` and surface the error instead of failing to
   start (logged here for MS13). The backend switch (spec-R022) is `moveSecrets(from, to)`: copy, verify each value,
   then delete from the old backend; wiring it to `secrets.backend` changes is MS13 (app container).
3. *Slot names* are validated as `llm|search:[a-z0-9_]{1,40}`; foreign accounts under the keychain service (e.g. a
   left-over probe entry) are never listed.
4. *File layout:* `{"version": 1, "secrets": {slot: value}}`, keys sorted. An unreadable / non-JSON / wrong-layout
   file is a `config_error` naming the path (never silently treated as empty).
5. *Nominatim timeouts.* spec-R043 names "the configured-endpoint timeouts" without values; the adapter uses connect
   5 s / total 10 s (the `fetch.*` defaults). The rate limiter and the cache are per adapter instance; "process-wide"
   holds because the app constructs exactly one. A cancelled queued request keeps its reserved slot (the next request
   still waits — conservative). Only `ok` outcomes are cached.
6. *Geocode usage on a cache hit.* spec-R129 meters egress attempts; a cache hit makes none, so `GeocodeService`
   writes no row for an `ok` outcome with `cached: true` (MS10 wrote one per resolve). T-LOC-08 asserts one row for
   the first resolve and none for the cached repeat.
7. *Search error detail.* Transport failures are `provider_error` with `reason` (`timeout` retryable, `too_large` not,
   `network` retryable), a 3xx is `reason: "redirect"`, non-retryable; a non-JSON 2xx body is `shape_drift`. The
   adapters write no `api_usage` rows (discovery, contacts and the settings test already do, per call).
8. *T-SRCH-10* runs on Vitest fake timers (`setTimeout` / `clearTimeout`), which drive both MockAgent's `delay(20 s)`
   and the adapter's 15 s timer — no real 15 s wait; the result is unsettled at 14.9 s and `provider_error{timeout}`
   right after 15 s.
9. *Logger.* At most 5 files of ≤ 5 MB (live file + `.1`…`.4`; conservative reading of "5 × 5 MB"); files 0600,
   `logs/` 0700; `undefined` fields dropped; the reserved keys `at` / `level` / `event` cannot be overwritten by
   fields. The instance lock (spec-R007) is implemented here with unit tests; its shell behaviour T-CLI-05 is MS13.

## A02 — Review fixes (code review @0a0bdc0, F1–F12; ruling D045)

Spec impact recorded in [`docs/spec/amendment-A02-review-fixes.md`](spec/amendment-A02-review-fixes.md) (the big
spec file is not regenerated). Governing decisions D043–D045 are now mirrored in `docs/decisions/DECISIONS.md` (F12).

**Changes:** `domain/dedupe` (D045: `websiteKey` — `host:` for ordinary hosts, `page:<host>/<segment>` or none for
shared hosts = `denylist@2` + `SHARED_PLATFORM_HOSTS`; `namesMatch` token-prefix gate; `resolveProspectKey`;
`firstWinsDuplicates`), `domain/records.groupByMergeKeys` (name-gated website keys), the prospect key resolution in
web / AI-knowledge persistence, sources `insertGroup`, CSV import (DB match) and manual add; `ProspectsRepo
.findByDedupeKey` returns the holder's name. New `services/operations/run-finaliser.ts` (F2) used by all four run
bodies; `SourcesRunInput.onCommitted` / `onRolledBack`. Type-suggest failures redacted + truncated and
`OperationManager` redacts every final report (F3). Sources-mode enrichment writes fenced (F4). Ring checker (F5).
Atomic restore through `<db>.restore-tmp` (F6). Per-batch contact dedupe (F7). All-or-nothing type approval with
`details.failedItem` (F8). T-DOM-11 encoded secrets outside credential parameters (F9). T-OPS-02 awaits its report;
contacts late-result test (F10). F11 gap tests.

**Tests:** `test/integration/review-fixes-a02.test.ts` (14: F1 ×3, F2 ×3, F3 ×2, F4, F10, F7, F8, F11 ×2), two
`T-DOM-04 (A02/D045)` unit tests, `T-ARCH-01 (A02 F5)`, `T-PIPE-07 (A02/D045)`, the store's atomic-restore test;
T-DOM-11 extended. 19 new tests; suite total 389 passed, 3 skipped.

**Mutation re-check** (scratch copy, each mutation reverted after its run): the four surviving mutations of the review
are now **killed** — M10 within-run last-wins (`F1/F11 web mode within one run`), M11 redactor without the
`encodeURIComponent` form (T-DOM-11), M13 CSV undo ignoring edits (`F11 undo keeps an edited prospect`), M14 CSV match
ignoring linked records (`F11 DB match through a prospect's linked record`). Each fix reverted in turn is killed by its
named test: shared host → `host:` (T-DOM-04 A02), no name gate in merge grouping / prospect keys (F1 tests), success
flag set inside the transaction (all three F2 tests), type-suggest unredacted (F3), no central redaction (F3 safety
net), restore by plain copy (atomic-restore test), no per-batch contact dedupe (F7), non-atomic approval (F8),
backtick dynamic import missed (T-ARCH-01 A02). F4: removing the signal check alone survives — the transaction's own
signal fence is a second guard; removing both is killed by the F4 test.

**Deviations / ambiguities and resolutions**

1. *T-PIPE-07 and T-DISC-16* used a duplicate with a different name on the same host ("Other name", "Old name"); under
   D045 (b) those are separate organisations, so both tests now use a matching name and T-PIPE-07 gained the D045
   case. Spec test text "a duplicate host → 409" is read as "same host and matching name".
2. *`page:` keys are name-gated like `host:`* (D045 only says "use `page:`"): a first path segment such as
   `wikipedia.org/wiki` or `facebook.com/pages` is shared by unrelated pages — conservative.
3. *Shared-host matching is by dot-suffix* (as the denylist): a subdomain tenant of a platform gets `page:` with its
   path, a bare tenant homepage no website key (merges then rely on phone / name+ZIP). The platform list is a data
   constant in `domain/dedupe` (spec-NG7 style); `domain/dedupe` imports `heuristics/denylist.ts` (domain → domain).
4. *Central report redaction* (F3 defence in depth) redacts only — truncation stays per provider message (spec-R117),
   so long step lists are never cut.
5. *Approval failure* keeps the original error kind (e.g. 409 conflict, 422 validation) with "— nothing was saved"
   and `details {failedItem, saved: []}`; re-classification is requested once after the commit.
6. *F4 run status:* a cancel during sources-mode enrichment still leaves the run row `succeeded` (it was committed
   before the enrichment) while the operation reports `cancelled`; only the late writes are dropped, as spec-R141
   requires.

## MS19 — (A01) Downloader

**Modules:** spec-M41 `src/adapters/download` (`HttpDownloader`: per-instance host allow-list and cache directory,
`https` only — `http` only where `httpAllowed(host)` says so (the class-2 loopback / LAN rule of spec-R120 for the OSM
extract base) —, manual redirects (≤ 5) only to an allow-listed host with the same or an upgraded scheme, HEAD with
whichever validators were sent, GET into `<sha16(url)><ext>.part` with SHA-256 + byte counter, `Range` + `If-Range`
only with a stored validator, `206` append (checked against `Content-Range`), `200` to a `Range` request → restart
from zero with "server does not support resume", announced and streamed caps → `needs_confirmation` ("size not
announced; larger than 500 MB"), `Content-Length` equality when no `Content-Encoding`, atomic rename, 3 retries with
5 s / 20 s / 60 s backoff on network errors and 5xx, no cookies, `accept-encoding: identity`, User-Agent of
spec-R227, one `api_usage` `download` row per request with the counted bytes). spec-M45: the CCD file-listing lookup
(`ccdListingUrl`, `pickCcdFiles`; pinned fallback with a warning), every request carries the operation's
`DownloadContext`, per-source Downloaders through `downloaderFor`. spec-M48: HEAD of every artefact before the run,
"Up to date" by the validators the servers sent (no download, no run), downloads before parsing and the SHA-256
"Up to date (content unchanged)" run (`succeeded`, 0 rows, previous vintage, `error_kind = up_to_date`, nothing
stale), resume warnings as operation warnings. Testkit: `MockFileHost` (the `FakeFile` vocabulary served through an
undici `MockAgent` on the real hostnames, plus `Set-Cookie`, request log, `patch`) and `startLoopback` (the same files
from a 127.0.0.1 node:http server); `serveDatasets` serves any `FileServer`.

**Tests:** T-KIT-05 (the shared Downloader contract on the real `HttpDownloader` twice: MockAgent on the real hostnames
and a 127.0.0.1 stub as a class-2 endpoint), T-DS-03 (http / off-list redirect / https→http refused, allow-listed
redirect followed, Content-Length shorter / longer → `network` after 3 retries, Range ignored → restart with warning,
no Cookie ever sent, one usage row per request with bytes), T-DS-16 (a)–(f) (service level on the measured
`www.irs.gov` shape, plus the downloader-level (e)/(f)), T-DS-02, T-DS-04, T-DS-11, T-DS-01 + T-DS-14 (all five v1
datasets imported through their own allow-listed real Downloaders give exactly the records and counts of the
FakeDownloader runs), retries/backoff. 22 new tests; suite total 411 passed, 3 skipped.

**MS19 gate:** T-DS-01..04, T-DS-11, T-DS-14, T-DS-16, T-KIT-05 (real Downloader) — closed. T-DS-04's CLI half
("CLI without `--yes` refuses") arrives with the CLI (MS13).

**Deviations / ambiguities and resolutions**

1. *Port additions (additive):* `DownloadContext {operationId, operationKind}` as an optional parameter of
   `Downloader.head`, `FetchToCacheOptions.ctx`, `DatasetAdapter.resolve` / `rows` (USGS follow-up pages are metered
   too); `Artifact.warning`; `DatasetsDeps.downloaderFor` / `DatasetAdapterDeps.downloaderFor` (one Downloader per
   source = its allow-list + `<data dir>/cache/<source>/`; the app container wires them at MS13 with the version and
   `network.contact`). Without a context no usage row is written (only tests do that).
2. *Several artefacts per run (CCD + LEA + EDGE, BMF + 990-N).* `import_runs` has one `etag` / `last_modified` /
   `sha256` column. Resolution: one artefact → the values as sent; several → a JSON array per field in resolve order
   (`validatorsOf`), and `sha256` = SHA-256 of the artefacts' hex digests joined by newlines (`compositeSha`).
   "Up to date" by validators needs **every** artefact to have sent an ETag or Last-Modified, equal encoded values,
   the same first URL and (when every artefact sent one) the same total size; anything else downloads and compares
   the composite SHA-256. A soft join that failed enters the digest as "-", so that run is never "unchanged".
3. *REST artefacts (USGS)* are never "up to date": a first page's SHA-256 says nothing about the later pages, and
   ArcGIS query URLs are not HEAD-ed. Every update re-imports them (conservative).
4. *"Up to date" by validators inserts no run* (spec-R235: the run is "inserted when the download started"); the
   state result reports the current run's id with `errorKind: up_to_date` and the step message "Up to date".
5. *CCD listing:* school-year ids pinned+1 (41) then pinned (40) are tried; every string of the JSON is scanned for
   `ccd_(sch|lea)_029_<yyyy>_w_<release>_<digits>.zip` (SAS / SPSS variants are ignored), the newest year then the
   greatest name wins, an absolute nces.ed.gov URL in the listing is used as given, else `CCD_BASE + name`. Nothing
   usable → the pinned names and the warning "CCD file listing could not be read (…); using the pinned 2025-26
   preliminary files". T-DS-02's "0 downloads" counts artefact downloads; the listing GETs are metadata requests
   (metered like every request).
6. *Joins are downloaded before parsing* (the content check needs every artefact). A soft join's download failure is
   still a warning; a join that needs size confirmation stops the state run with `needs_confirmation` (a question to
   the user rather than a silent skip).
7. *Timeouts* (not fixed by the spec): connect 10 s, headers / body idle 120 s per request (Geofabrik stalls of 60 s
   were observed); retries 5 s / 20 s / 60 s on network errors and 5xx only (4xx and refusals are final).
8. *Edge cases:* a `206` whose `Content-Range` does not continue the `.part` → `network` (part removed); a network
   break keeps the `.part` for a resume, an over-cap abort deletes it; a GET (not HEAD) announcing more than the cap →
   `needs_confirmation` "size N above cap"; a refused redirect hop is metered as `blocked_gate`, a followed one as
   `ok` with 0 bytes.

## MS20 — (A01) OSM extract importer, Overpass, NPI

MS20 is large (≈ 26 gate tests over three adapters), so it lands in sequential sub-commits, each green and pushed:
**MS20a** OSM offline extract (spec-M43 + the region import of spec-M48), **MS20b** Overpass (spec-M44), **MS20c**
NPI Registry (spec-M46) — the last one closes the gate.

### MS20a — OSM offline extract importer

**Modules:** spec-M43 `src/adapters/osm-extract` (`WorkerPbfImporter`: the two-pass import of spec §OSM offline
extract in a worker thread through the `WorkerHost` port — `pbf-worker.ts` keeps named POI nodes / ways
(`isImportablePoi`), way→node refs and the needed-node set in a scratch SQLite database next to the extract
(`node:sqlite`, `journal_mode OFF`), counts and skips relations, resolves pass-2 coordinates and writes each way's bbox
centre; the main thread pages the kept POIs (10 000 per batch) through `osmElementToRecord` into the `RecordSink`
and awaits each write; a worker `error` / exit → "Unsupported or corrupt PBF file" (`PbfFailure` `unsupported_pbf`);
the scratch database is always removed). spec-M48: `DatasetsService.importOsmRegion(region, {confirm})` (SM7 for a
region: HEAD, "Up to date" by validators, download through the class-2 Downloader of the extract base, "Up to date
(content unchanged)" by SHA-256, import, classification by the `osm_extract` mappings, stale marking of the region,
vintage = PBF header timestamp else Last-Modified, `data_timestamp` = the header timestamp), `planOsmRegion` (HEAD
size, the measured Kansas reference, a size-proportional time labelled `estimate`, `needsConfirmation` above
`maxDownloadBytes`), `regionPath` (a state code / name → `north-america/us/<slug>`; whole countries → 422 "Choose a
state"). Domain: `OSM_IMPORT_REFERENCE`, `osmImportEstimateSeconds`. Ports: `PbfFailure`. Testkit: `MockFileHost`
`cutOnceAt` (a first GET cut mid-body). Fixture: `test/fixtures/sources/osm/emporia-synthetic-no1002.osm.pbf`, built
by `build_no1002.py` with the spec-sources probe's own PBF encoder (the probe extract without node 1002).

**Tests:** T-OSM-01 (loopback mirror as a class-2 endpoint: URL shape, cut at 40 % then a `Range` + `If-Range` resume,
SHA-256 recorded, above the cap → confirmation before any GET), T-OSM-02, T-OSM-03 (cancel at the pass-2 boundary
with 8 way refs held in the scratch table; nothing stale; the worker source holds no `Set` / `Map`; a later run
succeeds; no scratch file left), T-OSM-05, T-OSM-06, T-OSM-07 (and the process imports a good file afterwards),
T-OSM-08 (+ "Up to date" with no GET and no run), T-SRC-06 and T-CONT-19 re-run with the PBF imported for real.
9 new tests; suite total 420 passed, 3 skipped. T-OSM-04 (pure) stays MS17; T-OSM-09 is the manual MS16 benchmark.

**Deviations / ambiguities and resolutions**

1. *Scratch database engine.* The spec puts the way refs in "a temporary SQLite table in a scratch database next to
   the cache file" while the M43 dependency list names only `osm-pbf-parser-node` (better-sqlite3 belongs to the store
   adapter, and adapters never import each other). Resolution: Node's built-in `node:sqlite` (`DatabaseSync`,
   unflagged since Node 22.13, so present on the 22.19.0 floor) in the worker and for the main-thread read-back. On
   Node 22 it prints one `ExperimentalWarning` per process; no new dependency. **Superseded (prep commit before
   MS13):** the scratch database now uses `better-sqlite3` (already a Locked-Stack runtime pin, loads in worker
   threads), so the CLI prints no `ExperimentalWarning` on Node 22; the ring checker lists `better-sqlite3` as an
   `osm-extract` package (the spec's Locked-Stack row rejects `node:sqlite` for exactly this warning; the Depends On
   cell of spec-M43 is read as "its third-party packages", conservative). Verified on the built `dist/` (Node
   22.22.3): the synthetic PBF imports 11 records with no warning on stderr.
2. *Back-pressure.* The `WorkerHost` port carries messages one way only, so records are not streamed through
   `postMessage`; the worker writes POIs to the scratch table and the main thread reads them back in 10 000-row pages
   awaiting the sink — memory stays bounded by the batch size.
3. *Where the region import lives.* spec-M48 ("datasets and OSM regions"): `DatasetsService` gained an optional
   `osm` dependency (importer, `osm.extract.baseUrl` getter, Downloader factory for that base — allow-list exactly its
   host, `http` only for a loopback / LAN host); the app container wires it at MS13. `region` may be a USPS code /
   state name or a Geofabrik path.
4. *Cancelled bodies never delete downloads* (all dataset and OSM imports): the operation's report is final at the
   cancel, so a new import may start on the same cache path while the old body is still unwinding; its clean-up would
   delete the new download (found by T-OSM-03). The next successful run removes the file instead.
5. *Operation error kind* for an unsupported PBF is `schema_drift` (the operation error vocabulary has no
   `unsupported_pbf`); the import run keeps the SM7 kind `unsupported_pbf` and the exact message.
6. *Ways whose nodes are missing from the extract* are stored without coordinates (matched by city / ZIP like other
   uncoded records).

### MS20b — Overpass (opt-in online)

**Modules:** spec-M44 `src/adapters/overpass` (`OverpassSource`: endpoint only after the opt-in — `public` needs the
policy acknowledgement, `custom` its URL; `needs_area` without a relation id / bbox; areas above
`osm.overpass.maxAreaKm2` → `area_too_large` "Use the offline extract for large areas"; one canonical union query
(`buildOverpassQuery`); the `online_query` cache of spec-R232 checked first (hit = the run's `import_run_records`
link set, served with no request; a run whose link count differs from `rows_upserted` is a miss and logs
`overpass.cache_damaged`); a process-wide single flight; the rolling 24 h caps per endpoint host over `api_usage`
(the public host clamped to 100 requests / 10 MB) → `skipped_budget` row + `budget` skip; the `/api/status` preflight
(free slot → go; wait ≤ 60 s → cancellable sleep on the clock; longer → `busy` skip; a custom endpoint without a
status page is tolerated); `POST data=<query>` (form-encoded) with the identifying User-Agent; backoff 30 s / 60 s
on 429 / 406 / 504 / timeout, 3 attempts, then "Overpass is busy — try later or use the offline extract"; no
redirects, 16 MiB cap, connect 5 s / total 45 s; invalid JSON, a `remark` or a missing `elements` array is an error
(never an empty ok, C02); elements → `osm_overpass` records via `osmElementToRecord` (nodes `lat/lon`, ways /
relations `center`), `data_timestamp` = `osm3s.timestamp_osm_base`, `osm3s.copyright` kept in the run scope).
spec-M47: `SourcesService` passes a `SourceQueryContext` (operation id + a per-run `budgets.onlineSourceQueries`
counter shared by Overpass and NPI), turns actionable skips into warnings with texts (`SKIP_MESSAGES`), classifies an
online record that no mapping classified yet by the query's own selectors, and returns `OVERPASS_DISCLOSURE` from
`configureOverpass` (the operators' rules, "about 50 requests per day", self-hosted / paid note). Ports:
`SourceQueryContext` (optional 4th `query` argument). Usage: `meter` ignores `skipped_budget` rows (they are not
requests; counting them would extend a cap window forever). Testkit: `MockApi` / `startStubApi` (MockAgent on the real
hostname, or a 127.0.0.1 stub with an in-flight probe), `FakeClock.autoAdvance` (sleeps up to a bound advance the
clock at once), `createTestServices({online})` (real online adapters), and the T-KIT-04 contract's `unsupported`
option.

**Tests:** T-OVP-01..12, T-KIT-04 for `OverpassSource` (the `truncated` case is reported n/a: Overpass answers have
no record cap — `out center tags;` is unlimited and the 16 MiB cap is an error).

**Deviations / ambiguities and resolutions**

1. *Status preflight for custom endpoints.* spec-R229 requires it for `overpass-api.de` and tolerates a custom
   endpoint without a status page; the adapter asks every endpoint's `/api/status` and proceeds on anything but a
   parsable "no slot" answer (self-hosted servers usually expose the same page).
2. *Bbox area rule* uses the resolved bbox even when a relation id is present (the relation is the place's own
   boundary; its bbox is the best size estimate available without geometry).
3. *Cache-key text* is `sha256(endpoint + "\n" + query)`; the query text is canonical (sorted, de-duplicated
   selector lines), so equal selector sets in any order share an entry.
4. *Overlapping queries* (T-OVP-11) need no special code: each run's link set is its own, so re-upserting a record
   under a newer run never shrinks an older hit.
5. *T-KIT-04 needs_area for real adapters* is exercised by stripping the contract's area to its label (the contract's
   area always carries a relation id and a city).

### MS20c — NPI Registry (opt-in online) — closes MS20

**Modules:** spec-M46 `src/adapters/npi-registry` (`NpiSource`: `needs_opt_in` unless `npi.enabled` and acknowledged;
`needs_area` without both city and state — never `state` alone; one tile per distinct `taxonomy_description`; the
tile cache first (spec-R232 semantics: link set, count guard, `truncated` repeated as "Results truncated — narrow the
area"); pages `skip = 0…1000` of 200, stop on a short page, a full sixth page = the 1 200 cap → `truncated`; each page
takes one unit of the run's `budgets.onlineSourceQueries` (exhausted → a `skipped_budget` usage row, a warning, later
tiles not queried, partial tiles shown but never cached; nothing at all → `budget` skip); ≥ 1 s between requests on
the injected clock; GET with the identifying User-Agent, no redirects, 2 MiB cap, connect 5 s / total 15 s; an
`Errors` answer, an unknown shape, invalid JSON or HTTP ≠ 200 is an error, never empty (C02); `npiResultToRecord`
drops every row whose `enumeration_type` is not `NPI-2` before reading any field (spec-R245), reads the rest with
zod (all optional), prefers the LOCATION address, keeps ZIP5, other names as `altNames`, the authorized official as
`contactName` / `contactTitle` (→ dataset contact on promotion, spec-R210), `codes.taxonomy_query` (the selector
grammar) and the public NPPES page as `extra.publicPage`; one `online_query` run per tile keyed
`sha256(endpoint + city + state + taxonomy_description)`, `npi.cacheTtlDays`).

**Tests:** T-NPI-01, T-NPI-02 (budget 20: 12 paced requests, URL shape, truncated warning; default budget 10: 10
requests then `skipped_budget`), T-NPI-03 (the NPI-1 row leaves no trace in any table, log line or report),
T-NPI-04, T-NPI-05, a short-page / `Errors` case, and T-KIT-04 for `NpiSource`. The MS20 gate (T-OSM-01..03,
T-OSM-05..08, T-OVP-01..12, T-NPI-01..05, T-KIT-04 real adapters, T-SRC-06 / T-CONT-19 with the real PBF) is green.

**Deviations / ambiguities and resolutions**

1. *City capitalisation.* The search area keeps the city lower-cased; the API is sent the conventional form
   ("Emporia", as T-NPI-02 expects). The cache key uses the sent value.
2. *Pacing scope.* The ≥ 1 s spacing is per `NpiSource` instance (the app holds one, so it is process-wide there) and
   clamped to one interval, so a clock set backwards never stalls the queue.
3. *Vintage* of an NPI tile run is the query date (the API states no data timestamp; `data_timestamp` stays null).
4. *Directory name* `npi-registry` follows the spec-M46 module path (the ring checker's adapter allow-list).
5. *Wiring.* Overpass, NPI and the OSM importer are constructed by the app container at MS13 (no container exists
   yet); tests construct them through `createTestServices({online})` and `DatasetsService({osm})`.

## Prep (before MS13) — OSM scratch database on better-sqlite3

`src/adapters/osm-extract` (worker and main-thread read-back) moved from `node:sqlite` to `better-sqlite3` (already a
Locked-Stack runtime pin; loads in worker threads), so the CLI prints no `ExperimentalWarning` on Node 22. The ring
checker lists `better-sqlite3` for `osm-extract`. All OSM tests unchanged and green; the built `dist/` imports the
synthetic PBF without a warning (also asserted by the MS13 child-process test). Suite total unchanged (454 + 4 skipped).

## MS13 — CLI shell (v0 complete) — gate closed (T-CLI-06 at MS14, recheck N3e; the MS1 parts at MS1)

**Modules:** spec-M32 `src/app/` — `container.ts` (the composition root: data directory 0700, instance lock for
writers / read-only database without lock for readers, store with pre-migration backups into `backups/`, the secret
store chosen from the stored config **before** `SettingsService.init()` — a missing keychain is a visible state
(`secretsStatus()`), not a startup failure —, every real adapter built so far: `FetchGate` over the new
`SystemResolver`, `ThreadWorkerHost` + `WorkerHtmlExtractor`, the three search adapters through the settings
`SearchFactory`, `NominatimGeocoder`, one `HttpDownloader` per dataset source (its allow-list and
`cache/<source>/`), the dataset adapters, the OSM region import (`WorkerPbfImporter`, a class-2 downloader whose
`http` is allowed only for a loopback / LAN extract host), `OverpassSource`, `NpiSource`, `JsonlLogger`; all services;
crash recovery of `running` search runs and import runs; the persisted re-classification queue
(`state/reclassify-pending.json`); stale CSV uploads removed; the trash retention timer for long-running shells; the
secret-backend switch (`setSecretBackend`: move + verify + delete, then the config) and the offline restore),
`paths.ts`, `lock.ts` (`operation_busy` "customer-finder is running (pid N) — use the web app or stop it"),
`config-bootstrap.ts` (stored `secrets.backend` read with the settings' pure migration / validation). spec-M33
`src/cli/` — `main.ts` (process entry: stdio, hidden TTY input for secrets, y/N prompts, SIGINT → cancel and a hard
exit 130 after 1.8 s), `run.ts` (strict `node:util.parseArgs`, longest-match command table, per-command access,
operations with progress on stderr, confirmations, `--json`), `output.ts` (exit codes, error mapping, tables),
`args.ts`, `commands/{settings,catalogue,sources,discovery,pipeline}.ts` — the whole §CLI command surface except
`serve` / `open` (MS14). New adapters: `adapters/llm-unavailable` (placeholder `LlmClient`, see below),
`adapters/system/dns-resolver.ts` (`SystemResolver`: `dns.promises.lookup` all/verbatim, raced against the signal),
`adapters/system/files.ts` (`FsBackupDirectory`, `FilePendingStore` with atomic writes). Testkit: `cli.ts`
(`CliHarness`: in-process `runCli` over the real container in a temp data dir with an in-memory keychain, one
MockAgent for every fixed host, a scripted LLM, a fake resolver and the test-only gate dial hook), `memory-keyring.ts`,
`build-dist.ts` (compiles the app into `node_modules/.cache/…` for child-process tests).

**Tests:** T-CLI-01 (+ the N5 case), T-CLI-02, T-CLI-03 (in-process and with a real SIGINT to the built binary),
T-CLI-04, T-CLI-05, T-CLI-07, T-CLI-08, T-DS-04 (CLI half), T-LOC-09 (CLI) + T-LOC-01 (CLI form: `plan` makes no
geocoder request), T-E2E-01, T-E2E-03, T-SEC-01 / T-SEC-02 / T-SEC-03 (CLI e2e scan), the keychain-unavailable
startup path, the backend switch, the LLM placeholder, `--version` / usage errors of the built entry. 18 new tests;
suite total 472 passed, 4 skipped. Mutation check: removing the secret registration of `SettingsService.init` is
killed by the T-SEC scan (a key appears in a report).

**Pending MS1 (D043/D044):** the real pi-ai adapter. Until then the container's `LlmFactory` builds
`UnavailableLlmClient` (`adapters/llm-unavailable`), whose every call is `config_error` with the new cause
`not_installed` — "AI provider not ready: AI provider support is not installed in this build yet" (never an empty
result, C02); MS1 replaces `defaultLlmFactory` in `app/container.ts` (one line) and deletes the module. Gate parts that
need the real adapter: T-E2E-01's "recorder" (the run uses the scripted FakeLlm; everything else is real: Serper via
MockAgent, fetch gate to a 127.0.0.1 stub, worker extractor, SQLite, exports, backup) and T-SEC-03's LLM half
(T-LLM-13, redirects of the LLM client). Both close when MS1 lands.

**Deviations / ambiguities and resolutions**

1. *T-CLI-06 (recheck N3e)* compares the CLI with HTTP; the server is MS14, so the test is gated there (the MS13 gate
   row names it; logged here, run at MS14).
2. *T-CLI-01/02 without a mode (recheck N5).* Under spec-R053 / R200 a discover without `--mode` and without ready
   sources is `needs_coverage` (no run row). The CLI tests use the harness default `--mode web` with Serper
   configured; a separate T-CLI-01 case asserts the no-mode result. `needs_coverage` (and `no_data_source`) exit with
   **3** (configuration: import data or choose a mode; the coverage actions are printed).
3. *Exit-code mapping* beyond spec-R185: `validation` errors and confirmations refused without `--yes` → 2 (usage);
   `config_error`, `needs_coverage`, `no_data_source` → 3; an operation report `failed` with error kind `config_error`
   (e.g. the LLM placeholder) → 3, other failures → 1; `operation_busy` → 4; `cancelled` → 130; `not_found` /
   `conflict` / `duplicate` → 1.
4. *Subcommand reading of §CLI command surface:* the `a | b` notation lists subcommands of the leading word, so the
   commands are `trash <id>`, `trash restore <id>`, `trash purge <id>`, `trash purge-expired`, `backup [--to]`,
   `backup restore <file>`, `types map|mapping edit|unmap|restore-builtins`, `sources overpass …`, `sources npi …`,
   `datasets runs`, `osm import|update|remove`, `records add`.
5. *Opt-ins without acknowledgement* (`sources overpass public`, `sources npi on`) exit 3 with "Re-run with
   --acknowledge-policy to acknowledge the Overpass usage policy …" (T-CLI-08) and print the disclosure.
6. *`secret backend file`* needs `--yes` (or a TTY confirmation) for the plaintext acknowledgement (the API's
   `acknowledgePlaintext`); switching while the keychain is unavailable moves nothing (there is nothing readable).
   The switch lives in the container (the only constructor of adapters); the server reuses it at MS14.
7. *`--resolve`* (discover / plan / coverage / records search) discloses the endpoint, takes the first candidate
   non-interactively and prints it with the OSM attribution; a geocoder failure keeps the typed text (T-LOC-05).
8. *Read-only commands on a fresh data directory* create the database (and take the lock for that one run).
9. *Additive flags* (no spec change in meaning): `profile set --name/--email/--phone`, `usage --group-by`,
   `list/records search --limit`, `datasets runs --source`, `export … --exclude-osm` (spec-R254), `types add` defaults
   `--plural` to label + "s", `types suggest --approve` matches suggestion `type_id`s.
10. *`export prospect <id> --json <file>` / `export all --json <file>`:* `--json` is the global flag, so the file is
    the trailing positional (or `--file`). CSV exports with OSM values print the share-alike warning and write
    `<file>.ATTRIBUTION.txt` (spec-R253).
11. *`datasets update` / `osm update`* re-import every scope with a succeeded run (new
    `DatasetsService.importedScopes`); the up-to-date checks of MS19 decide what is downloaded. `import csv
    --mapping <name>` uses the new `CsvImportService.mappingByName`.
12. *Test Connection classification:* a `config_error` returned by the client (the placeholder) is reported with
    error kind `config_error` (was `provider_error`).
13. *Retention timer* runs only in long-running shells (`serve`); the CLI offers `trash purge-expired`.
14. *Child-process tests* run the built entry: the sources use parameter properties (not type-strippable), so
    `test/testkit/build-dist.ts` compiles the app into `node_modules/.cache/cf-test-dist-*` (≈ 1 s with TypeScript 7)
    and removes it afterwards. The child's data directory selects the file secret backend first, so no test touches
    the developer's keychain.

## MS14 — Local server — gate closed (T-SRV-01..14, T-SEC-04, T-SEC-08, T-ARCH-06; T-CLI-06 from MS13)

**Modules:** spec-M34 `src/server/` — `index.ts` (`startServer`: `@hono/node-server` on **127.0.0.1 only**, port 0
by default, a fresh `SessionStore` per start, `close()` drops open connections and SSE streams), `main.ts` (the server
process: instance lock in mode `serve`, `server.json` 0600 written atomically, the launch URL printed, the browser
opened unless `--no-open`, SIGINT / SIGTERM → cancel operations, close server and database, release the lock, remove
`server.json`, exit 0), `app.ts` (Hono app: security middleware first, `/launch`, `/`, `/assets/*`, every route of
§Local HTTP API incl. A01, the spec-R157 error envelope — redacted, never a stack), `security.ts` (Host allowlist on
every route, `OPTIONS` → 403, no `Access-Control-*` ever, `nosniff` / `no-referrer` / `DENY` everywhere, the spec CSP
on HTML, `no-store` on the API, session on `/api/*` and `/`, CSRF token + `Origin` + `Sec-Fetch-Site` +
JSON-only for state-changing requests with the single CSV-upload exception), `session.ts` (256-bit launch token,
constant-time comparisons, `cf_session` HttpOnly SameSite=Strict Path=/ cookie, per-session CSRF token, > 5 failures
per minute → 429), `body.ts` (1 MiB JSON cap → 413, zod → 422 with fields, CSV upload streamed to `imports/` 0600 with
the 50 MiB cap), `sse.ts` (replay + live progress, 15 s heartbeat, final `done|failed|cancelled` event with the
report, then close), `static.ts` (UI shell from `dist/web` — a placeholder page until MS15; assets confined to the web
root), `routes/{settings,catalogue,sources,discovery,pipeline,operations,common}.ts`, `api-types.ts` (type-only API
shapes for the web UI). CLI: `serve [--port N] [--no-open]` and `open [--no-open]` (`src/cli/commands/server.ts`).
Testkit: `server.ts` (`ServerHarness`: the CliHarness seams behind the real server; raw node:http client that sets
any Host / Origin header; login, API calls, operation polling).

**Tests:** T-SRV-01, T-SRV-02, T-SRV-03 (+ the lock-out window), T-SRV-04, T-SRV-05, T-SRV-06, T-SRV-07, T-SRV-08,
T-SRV-09 (real `serve` process: 0600 file, removed after SIGTERM, stale file ignored by `open` and replaced),
T-SRV-10, T-SRV-11, T-SRV-12, T-SRV-13 (real process: SIGTERM during a sources-mode discovery hanging on a silent
Overpass endpoint → run `cancelled`, lock and `server.json` gone, exit 0), T-SRV-14 (+ 413 announced and chunked,
nothing kept), T-SEC-04, T-SEC-08, T-ARCH-06, T-CLI-05 against a real `serve`, T-CLI-06. 21 new tests; suite total
493 passed, 4 skipped. Mutation check (restored by content): Host check removed → T-SRV-02 fails; CSRF comparison
removed → T-SRV-04 and T-SRV-14 fail; `Sec-Fetch-Site` check removed → T-SRV-04 fails.

**Deviations / ambiguities and resolutions**

1. *`serve` starts a server process.* The ring rule lets the shells import only `app` / services (the checker forbids
   cli ↔ server imports) while the single binary is `dist/cli/main.js`. `customer-finder serve` therefore spawns
   `dist/server/main.js` with the same environment, pipes its output and passes its exit code through (SIGTERM is
   forwarded; SIGINT reaches both from the terminal). The lock and `server.json` belong to the server process, so
   T-CLI-05 prints the server's pid. `serve` needs the built app.
2. *`needs_confirmation` of imports.* The HEAD size check of datasets / OSM regions runs inside the import operation
   (MS18/MS19 design), so `POST /datasets/:source/import` and `/osm/regions/import` always answer `202 {operationId}`;
   a download above the cap ends that operation with status `needs_confirmation` and the client re-posts with
   `confirm: true` (spec table: "200 needs_confirmation"). Discovery runs, dataset / region removal without `confirm`
   and a CSV re-import answer `200 {needsConfirmation: true, …}` synchronously.
3. *`PUT /api/v1/config`* refuses a different `secrets.backend` (422, use `PUT /api/v1/secrets-backend`, which moves
   the secrets — spec-R022).
4. *Launch limiter* is per process (every client is local): more than five failures in a sliding 60 s window → 429,
   and while limited even the right token is refused (conservative).
5. *Bodies:* an absent body on a state-changing route is `{}` (e.g. `POST /settings/test-llm`); `DELETE` routes that
   take a body (`/prospects/:id`, `/datasets/:source`, `/osm/regions`) accept JSON like any other.
6. *Error envelope* (spec-R157) additionally carries `details` (redacted) and, for a 409 duplicate, a top-level
   `existingId` (the route table's `409 {existingId}`).
7. *Records route:* `state` is applied as a filter on the page; `includeStale=false` (default) drops stale rows.
8. *CSV uploads* are kept by upload id (= file name in `imports/`) in memory; a restart forgets them (404) and the next
   start deletes files older than 24 h; a successful commit deletes the file. The client may send the original name in
   `X-File-Name` (sanitised).
9. *Exports over HTTP:* a prospects CSV with OSM values carries the share-alike warning in `X-Export-Notice`
   (URL-encoded); the attribution text comes from `GET /api/v1/attribution` (the UI offers it with the download, MS15).
10. *SSE format:* `event: progress` + the `ProgressEvent` JSON, `event: heartbeat` every 15 s, a final
    `event: done|failed|cancelled` with `{report, value}`, then the stream ends.
11. *`/`* without a session answers 401 with the "open the launch link printed in your terminal" page; `/assets/*`
    needs no session (static, same Host check). Until MS15 `/` serves a placeholder page.
12. *T-ARCH-06* spies on `net.Socket.prototype.connect`, `dns.lookup` and `globalThis.fetch` while the container and
    the server start and the UI's idle reads run (session, config, sources, catalogue, prospects, runs, a plan); the
    only connections are the test client's to the server port.
13. *Graceful shutdown* waits 50 ms after cancelling the operations so their abort handlers finalise run rows before
    the database closes.

## Live smoke (2026-10-06)

The first live end-to-end run of the built CLI (`dist/cli/main.js`) against the real key-free sources, Kansas (KS),
in a throw-away data directory (`CUSTOMER_FINDER_HOME=$TMPDIR/cf-live`, `secret backend file`, `network.contact` set),
sequential, one download per artefact (plus one capture download each for the fixtures). No paid search API was called
(no keys). Overpass and NPI were opted in for one tiny query each and switched off again. Tests still never touch the
network: the captures were trimmed into `test/fixtures/sources/live/` and replayed offline. *(Public-release prep,
D083: those captures were replaced by synthetic files with the same layouts in `test/fixtures/sources/shapes/`;
`scripts/live-capture/` re-checks the real files locally, opt-in.)*

| Source | Before fix: rows in / upserted / rejected | After fix | Time | Issue → fix |
|---|---|---|---|---|
| `usgs_structures` KS (7 layers, 1 page each) | 2 776 / **0 / 2 776** | 2 776 / 2 776 / 0 | 40 s | live ArcGIS attributes are lower case (`name`, `permanent_identifier`, …; upper case only in `fieldAliases`) → keys upper-cased in `rows()`, fixture `layer16_ks_page0.json` re-keyed to the live shape (LIVE-USGS-01); `exceededTransferLimit` is `true` while more remain and **absent** on a last page (pagination confirmed) |
| `nces_ccd` KS (listing + school + LEA + 2 EDGE) | 1 699 / 1 699 / 0, LEA join **skipped** (`field count 34 != 23`), 3 PW/MH/FM agencies imported | 1 696 / 1 696 / 0; EDGE school 1 342 + LEA 338 patched (geo 1 680 / 1 696) | 43–68 s | EDGE LEA layout measured: 34 fields, LEAID 0, CNTY 8, LAT 10, LON 11 → `EDGE_LEA_FIELDS` + per-file layout (LIVE-CCD-01); national files leaked rows whose LSTATE is not a US state code (normalised `state` empty passed the old "other state" filter) → adapters expose `rowState()` and the service scopes on the raw code **before** normalising |
| `nces_pss` KS | 165 / 165 / 0 | same | 5 s | none (no website column in PSS — expected) (LIVE-PSS-01) |
| `ipeds_hd` KS | 148 / 79 / 69 (69 = inactive rows of **every** state; 3 = FM/PW/MH colleges) | 77 / 76 / 1 | 2 s | same national-file scoping fix; `IALIAS` is `\|`-separated → split into several alt names (LIVE-IPEDS-01/02) |
| `irs_bmf` KS + 990-N | 18 473 / 18 473 / 0, 990-N join **skipped** (`field count 27 != 26`) | 18 473 / 18 473 / 0; 990-N patched 8 982 (1 853 websites, 60 e-mails, 8 948 officers) | 45–93 s | the 285 MB 990-N file has 5 malformed rows out of 1.55 M (unescaped `\|` in website / DBA) and 2 leading empty lines; the reader failed the whole join on the first → for headerless fixed-count files the **first** row decides the layout, later odd rows are skipped unless > 1 in 1 000 (min. 10) (`MALFORMED_MIN`; contract test + LIVE-990N-01); the field order of the data dictionary is confirmed |
| `osm import KS` (Geofabrik 116 470 419 B) | 29 813 / 29 813 / 0 | — | 38.5 s wall incl. download, peak RSS 345 MB | none; 17 800 records have no `addr:state` (geo-located, discovery uses the bbox) |
| `locate "Emporia, KS"` (Nominatim) | 1 candidate, relation 129669 | — | 0.4 s | none; live jsonv2 adds `licence`, `place_rank`, `importance`, `name`, `ISO3166-2-lvl4` — tolerated (LIVE-LOC-01 + the geocoder contract on the capture) |
| `discover --mode sources` (school, church, nonprofit, public_safety, government, college, food_drink) | 267 suggested, 50 inserted (cap), 217 more | — | 2.9 s (+ 33 homepage fetches, 10 ok, 23 skipped) | see the duplicate observation below |
| Overpass (public, opted in; `food_drink` in relation 129669) | status ok → **504** (dispatcher timeout, HTML) → retry after 30 s → 200, 46 elements (37 nodes, 9 way centres) | — | 41.8 s | none — the 504 backoff worked live (LIVE-OVP-01 replays status / 504 / 200 and the exact query). 7 requests in total incl. the capture, ≥ 30 s apart (spec-SP9 budget 10) |
| NPI (opted in; `Dentist` in Emporia, KS) | 1 page, 9 NPI-2 organisations | — | 1.1 s | none — `result_count`, string `number`, `enumeration_type`, `Dentist` taxonomy confirmed (LIVE-NPI-01) |
| `records search`, `export prospects --csv` | ok (50 rows + `.ATTRIBUTION.txt`, ODbL notice) | — | < 1 s | none |
| `datasets remove … --state KS` then `datasets import …` | **"Up to date", 0 rows** — the data was gone and could not be re-imported until the publisher changed the file | re-imported | — | the up-to-date checks compared with the last succeeded run even after a removal → `#lastForUpToDate` ignores it when the scope has no live records (`RecordsRepo.countLive`) (LIVE-REMOVE-01); state scopes also own stateless records their runs upserted, so the FM/PW/MH rows leaked by an earlier import are removed / marked stale (LIVE-REMOVE-02) |

**Spikes / open questions answered:** spec-SP8 (dataset layout capture: CCD listing JSON shape — `selectionGroupModels…files[].fileURL`, absolute `https://nces.ed.gov/ccd/data/zip/…`; the year after the pinned one answers 200 with no files —, EDGE LEA layout, 990-N field order, USGS `exceededTransferLimit`, NPI field names and the `Dentist` query) and A01-OQ1 are closed; the dataset / USGS / Nominatim / Overpass / NPI half of arch-OQ4 (live response shapes) is closed; spec-SP9 partly (POST `data=` accepted, the relation-area query form, the live `/api/status` text "Rate limit: 4 / 4 slots available now." and the HTML 504; the bbox form and a JSON `remark` were not seen); spec-SP10 Kansas data point above (Texas not run). **Still open:** mech-OQ2 / spec-PP1 (paid search envelopes, no keys), the CMS hospital CSV URL (RM4).

**Data-quality observations for the owner (not changed):**

1. *Cross-source duplicates in discovery.* Merge keys are website host, phone and name + ZIP (D045); OSM objects
   imported from USGS GeoNames have no address, so "Emporia Fire Department Station 1/2", "Emporia Police Department",
   "Flint Hills Technical College" appear twice (dataset + OSM) — 5 pairs in 95 prospects. A name + distance (≈ 150 m)
   merge key would catch them; that is a D045 change, left for a decision.
2. *Catalogue mapping choices visible live:* USGS layer 3 (post offices) and OSM `amenity=community_centre` (e.g.
   "Emporia Senior Center") land in **government**; OSM `amenity=college` on single buildings ("Morse Hall Complex")
   in **college**; IRS 990-N websites sometimes point at a parent (Beta Alpha Psi → `emporia.edu`).
3. *Shared-host websites:* every USD 253 school in CCD carries `usd253.org/<path>`; D045 b keeps them apart by name
   (works), but contact finding will crawl the same district site for each.
4. *Coverage:* BMF has no phone / coordinates (records match the area by city / ZIP); PSS has no websites; 720 KS BMF
   rows have no mapped type (unmapped NTEE codes).

**Tests:** `test/integration/live-shapes.test.ts` (LIVE-USGS-01, LIVE-CCD-01, LIVE-IPEDS-01/02, LIVE-PSS-01,
LIVE-990N-01, LIVE-REMOVE-01/02), the TabularReader contract case "isolated malformed rows skipped …", LIVE-LOC-01 and
the geocoder contract over the capture, LIVE-OVP-01, LIVE-NPI-01. Each fix was mutation-checked (fix reverted → the
named test fails, restored by content).

## Prep (before MS15) — D046 proximity merge key (amendment A03)

`src/domain/records`: `PROXIMITY_MERGE_M = 250`, `distanceM`, `proximityMatch` (D045 name rule + both coordinates
within 250 m) and `proximityPairs` (first-name-token buckets, latitude sweep); `groupByMergeKeys` unions those pairs
after the key pass, so sources-mode discovery merges the live smoke's dataset + OSM duplicates (fire / police stations,
the technical college) while a name mismatch never merges. Web-mode / CSV / prospect dedupe: no coordinates exist on
those candidates in the v1 model → no-op (documented in `docs/spec/amendment-A03-proximity-merge.md`). D046 mirrored
into `docs/decisions/DECISIONS.md`.

**Tests:** `test/unit/d046-proximity.test.ts` (4 cases) and `LIVE-D046-01` on the live USGS Emporia fixture (no live
fixture holds an OSM copy — the Overpass capture is `food_drink` — so the OSM side is seeded at the live offsets).
Mutation: proximity pass removed → the unit merge case and LIVE-D046-01 fail.

## MS15 — Web UI — gate closed (T-WEB-01..12, T-E2E-02, T-LOC-09 UI, T-LIC-01/02 UI; T-LIC-03/04/05 UI parts)

**Modules:** spec-M35 `web/` (Preact 10.29.8, built by Vite 8.3.2 with `@preact/preset-vite` 2.10.6 into `dist/web/`,
served by M34 at `/` and `/assets/*`): `index.html`, `styles.css` (system fonts only, AA-contrast colours, visible
focus, reduced motion), `src/main.tsx`, `src/api.ts` (the only API door: same-origin `fetch`, the CSRF token in
`sessionStorage` only and in `X-CSRF-Token` on every state-changing request with one refresh on a stale token, the
spec-R157 envelope → `ApiError`, CSV upload as `text/csv`, SSE progress read from a streamed `fetch` with a polling
fallback, `keepalive` cancels), `src/state.ts` (hash routing, `useAction` pending / error / done that always re-enables
its control, `useLoad` with a sequence guard, `useOperation` that cancels with `keepalive` and drops late answers when
its view unmounts), `src/components/{ui,attribution}.tsx` (validated external links, labelled fields, modal / confirm
dialogs with Escape and focus, progress and report views; OSM credit and badges, provenance badges incl. "AI
suggestion — not from a search result", source statements, IRS caveats, coverage notes with the openstreetmap.org
link), `src/views/` — `prospects` (status chips, filters, list + detail modal), `prospect-detail` (fields as text,
status, notes, contacts with verified / AI-extracted / dataset marks, Find contacts, drafts with Copy subject / Copy
body / Open in email app / Mark sent·replied·bounced, trash), `discover` (Resolve with the endpoint disclosure, types,
mode, plan with coverage and the per-kind estimate before running, confirmation above the threshold, SSE progress with
Cancel, results with badges and OSM credit, run history), `records` (records browser with statements, OSM badges, GNIS
label, promotion), `sources` (datasets / OSM regions import·update·remove with progress and the size confirmation,
Overpass and NPI opt-in dialogs with disclosure + required acknowledgement, other sources, coverage panel, import
history with CSV undo, attribution list), `csv-wizard` (upload, preview as text, mapping, fixed type or type column,
duplicate review Merge / Keep separate / Skip, re-import confirmation), `catalogue` (types, templates, mappings with
selector JSON, restore built-ins, AI suggestions with Approve / Edit / Reject and the "AI-suggested" marker), `trash`,
`settings` (every spec-R177 section incl. write-only keys, connection tests, secret-storage switch, export with the
ODbL warning first + attribution file, backup, usage, provider health). Toolchain: `vite.config.ts` (root `web/`,
out `dist/web`, no module-preload polyfill, no inlined assets), `web/tsconfig.json` (DOM lib, `jsxImportSource`
preact; `pnpm typecheck` / `check` run it), `pnpm build` ends with `vite build`, Vitest includes `*.test.tsx` (Oxc JSX
automatic / preact). Server additions (no CSP / CSRF / Host change): see deviations 3–5.

**Tests:** `test/web/components.test.tsx` (T-WEB-01, T-WEB-02 incl. `ftp:`, T-WEB-03 cancel-on-close + the stale
detail response, T-WEB-04, T-WEB-05, T-WEB-06, T-LIC-01 UI in detail / list / records browser, T-LIC-03/04 UI
statements and IRS caveats, T-LIC-05 UI coverage notes / GNIS label), `test/web/views.test.tsx` (T-WEB-07, T-WEB-08
client- and server-side confirmation, T-LOC-09 UI, T-WEB-09, T-WEB-10, T-LIC-02 UI, the app shell / launch hint),
`test/web/server.test.tsx` on the real server (T-WEB-11 with the UTF-8-BOM fixture, T-WEB-12 with FakeLlm, the MS1
placeholder error in the suggestions view), `test/web/e2e.test.tsx` (T-E2E-02), `test/server/server.test.ts` (MS15 API
additions; the new matches route joins the T-SRV-14 CSRF list). 25 new tests; suite total 536 passed, 4 skipped.
Mutation checks (restored by content): CSRF header dropped from `api.ts` → T-E2E-02, T-WEB-11, T-WEB-12 fail; the
unmount cancel removed from `useOperation` → T-WEB-03 fails; the scheme check removed from `httpHost` → T-WEB-02
fails; the client-side confirmation bypassed → T-WEB-08 fails; the acknowledgement no longer required → T-WEB-10
fails; the detail sequence guard removed → the stale-response T-WEB-03 case fails.

**Pending MS1:** T-E2E-02 and T-WEB-12 run the real server with the scripted FakeLlm (the CliHarness hook), like
T-E2E-01; with MS1 the "not installed yet" placeholder test is replaced by the real adapter's error path.

**Dependencies (dev, exact Locked-Stack pins):** `preact` 10.29.8, `vite` 8.3.2, `@preact/preset-vite` 2.10.6,
`@babel/core` 7.29.7 (the preset's peer), `happy-dom` 20.14.5. Every lockfile package was older than 24 h at install
(npm publish times checked for all 219 entries; youngest `magic-string` 1.4.3 at 32 h), so `pnpm install
--frozen-lockfile` passes pnpm 12's default `minimumReleaseAge` with no override. No new build scripts: Vite 8's
bundler (`rolldown` 1.2.12) and `lightningcss` 1.33.0 ship prebuilt platform binaries as optional dependencies,
`esbuild` is not in the tree; `pnpm ignored-builds` still lists only the three denied packages (T-ARCH-08 green).

**Manual smoke (built `dist/`):** `CUSTOMER_FINDER_HOME=$TMPDIR/cf-ui node dist/cli/main.js serve --no-open` printed
`http://127.0.0.1:<port>/launch?token=…`; with curl: `/launch` → 303 + `cf_session` (HttpOnly, SameSite=Strict); `/`
with the cookie → 200 HTML carrying the exact spec-R155 CSP, `nosniff`, `no-referrer`, `DENY`; the page references
one module script `/assets/index-*.js` and one stylesheet `/assets/style-*.css` (no inline script, style or handler,
no external origin), both 200 with `text/javascript` / `text/css`; `/` without the cookie → 401 launch page; a foreign
Host → 403; `GET /api/v1/session` with the cookie returned the CSRF token. No browser was available, so rendering was
verified by the happy-dom tests above, not visually.

**Deviations / ambiguities and resolutions**

1. *Browser test tooling.* The Locked Stack pins only `happy-dom` (no Testing Library, no headless browser): views are
   rendered with Preact's own `render` into happy-dom and driven with DOM events (`test/web/kit.tsx`). Files that also
   run the real server in-process stay in Vitest's node environment and install happy-dom globals per test
   (`test/web/dom.tsx`) — Vitest's web transform gives `import.meta.url` an http URL, which breaks the server modules.
2. *T-E2E-02 "built UI".* The Vite build of `web/` is served by the real server from a temp web root and checked (CSP,
   one same-origin module script, one stylesheet, no inline script / style / handlers, no external origin, assets with
   the right types). The flow itself is driven by the same UI modules mounted in happy-dom (happy-dom does not
   execute the module bundle with a cookie-carrying fetch); every request goes through a browser-like fetch (Host,
   session cookie from `/launch`, `Origin`, `Sec-Fetch-Site: same-origin`) and the real port-H3 middleware.
3. *New route `POST /api/v1/imports/csv/:uploadId/matches` `{mapping}` → `{matches}`.* spec-R249 asks the UI for a
   per-match Merge / Keep separate / Skip choice and the commit takes `decisions`, but the API table has no way to list
   the matches before committing. The route exposes the existing read-only `CsvImportService.matches` (the CLI
   `--dry-run` path); it writes nothing and sits behind the full CSRF / Origin / JSON checks (added to T-SRV-14).
4. *Opt-in disclosures in `GET /sources`.* The Overpass disclosure was returned only by `PUT /sources/overpass`, i.e.
   after the opt-in; `SourceView.disclosure` is now filled for `osm_overpass` and `npi_registry` (new
   `NPI_DISCLOSURE`: city + state + taxonomy description to CMS, identifying User-Agent, NPI-2 only) so the dialog
   shows the text before the acknowledgement (spec-R226, R246).
5. *Geocode candidates carry `resolved`.* The UI cannot compute the stored `ResolvedLocation` (state table in the
   domain); `POST /geocode` values now include `resolved` per candidate, which the UI sends back unchanged to
   `discovery/plan` / `runs` (`ResolvedSchema` accepts it — asserted).
6. *Export notices in the UI (spec-R253).* CSV: the `X-Export-Notice` header triggers the warning dialog before
   anything is saved; JSON: the envelope's OSM attribution entry carries the warning text. The attribution file
   offered with the download is composed from `GET /api/v1/attribution` (ODbL statement, export date, newest OSM data
   timestamp, other sources' statements) — BUILD-LOG MS14 deviation 9 anticipated this.
7. *Routing and layout.* Hash routes (`#/prospects/12`, `#/settings/privacy`): the server serves only `/`. Catalogue
   and Sources & data are their own views; their Settings sections link there (one primary action per view,
   spec-R178). Mapping selectors are entered as JSON and validated by the server (422 field errors shown).
8. *SSE.* Progress is read from a streamed `fetch` of `GET …/events` (CSP `connect-src 'self'`, same cookie) instead of
   `EventSource`, with polling of `GET /operations/:id` as the fallback; the final event's report / value end it.
9. *No state-reset effects.* Editable sections are keyed by their stored values and the discovery plan is invalidated
   in the input handlers (not in effects), so a late effect can never overwrite what the user typed (found as a
   T-WEB-06 flake under load).

## A04 — Review fixes (code review @eef5614, F1–F13; ruling D047)

Spec impact recorded in [`docs/spec/amendment-A04-review-fixes.md`](spec/amendment-A04-review-fixes.md); D047 is
mirrored in `docs/decisions/DECISIONS.md`. Three commits on `build/v0` (majors; minors; F8 + docs), each with
`pnpm check` green.

**Changes:** `adapters/download` (F1: `<part>.meta` validator, resume only on equality; `FetchToCacheOptions.validator`
documented as the server's *current* validator; FakeDownloader mirrors it; contract helper `seedPart`).
`adapters/secrets` (F2: `keychainService(dataDir)`, `LEGACY_KEYCHAIN_SERVICE`, `migrateLegacyKeychain`; F3:
`KeyringBackend.describe()`, `napiEntryOptions` pins Linux to the Secret Service, the probe also lists),
`app/container` (per-dir service, default-dir-only migration via `platformDefaultDataDir()`, test hook
`defaultDataDir`; writes refused while the store failed at start-up). `domain/records.groupByMergeKeys` (F4 complete
linkage for name-gated joins). `domain/ip-policy` (F5 `::/96`; F10 `configuredEndpointProblem`, `isLoopbackOrLanHost`
moved here and re-exported by the container). `services/settings/config` (F10 save-time rule; `validateStoredConfig`
for start-up). `server/session` (F6, F13), new `server/uploads` (F7 `UploadRegistry`, hourly prune in `startServer`).
`adapters/search` (F9 `x-goog-api-key`). `adapters/overpass`, `adapters/npi-registry` (F12 signal on the cache write).
F8: migration `0002_osm_extract_membership.sql`, OSM import links its records per batch, `pruneRegionRunRecords`,
region removal re-owns covered records and drops the removed region's membership.

**Tests (findings → tests):**

- F1 → `A04-F1 file replaced between runs … no splice` (the reviewer's 400 B + 600 B loopback repro, now exactly v2,
  no `Range` sent) and `A04-F1 unchanged file … resumed with Range + If-Range = the stored validator`; contract case
  `D047 F1 a part stored under another validator … restarts from zero` (FakeDownloader and HttpDownloader ×2).
- F2 → `A04-F2 a scratch data dir's backend switch / set / clear never touches the primary install's keys` (the
  reviewer's two-dir probe on one `MemoryKeyring`), `A04-F2 the service name is a stable hash …`, `A04-F2 legacy
  un-namespaced entries migrate only into the default data dir …`; T-SEC-05 updated to the namespaced service.
- F3 → `A04-F3 injected keyutils descriptor …` (no call reaches the volatile store), `A04-F3 probe ok but list fails …`,
  `A04-F3 CLI: secret set never prints Stored … status agrees (unavailable)`, `A04-F3 the production backend pins Linux
  entries to the Secret Service …`. No test touches the developer's keychain or kernel keyring.
- F4 → `test/unit/d046-proximity.test.ts` § D047: A='Emporia Fire' / B='… Station 1' / C='… Station 2' in all six input
  orders (B and C never together), the review's Fire / Police / 'Emporia' repro, the same through a shared website
  host, a fully compatible chain still merges, a name-gated join must also match tel-joined members.
- F5 `A04-F5 …`; F6 `T-SRV-03` (both cases rewritten: the right token works while limited; wrong tokens 429); F7
  `A04-F7 uploads expire …` (registry + stray files) and `A04-F7 server: an upload older than 24 h is 404 …`; F8
  `A04-F8 overlapping regions …` and `A04-F8 run membership is accepted for OSM extract runs only …`; F9 `T-SRCH-03`
  (rewritten); F10 `A04-F10 configured endpoints at save …` (unit table + the real PUT routes + stored config still
  loads); F11 in `T-SRV-07` (chunked), `T-SRV-14` (415), `T-NPI-03` (NPI-1 with an organisation name); F12
  `A04-F12 the abort signal reaches the cache write …` (NPI); F13 `A04-F13 sessions expire …`.

Suite: 561 passed, 4 skipped (eef5614: 536 + 4). `pnpm build` green.

**Mutation re-check** (scratch harness, content restore + hash check, anchors asserted): the review's three surviving
test-gap mutants are now **killed** — M10 JSON streaming cap removed (T-SRV-07), M11 CSV route accepts any content
type (T-SRV-14 A01), M20 NPI-1 filter removed (T-NPI-03). Each A04 fix reverted is killed by its named test: F1
resume with the caller's validator; F2 shared service, migration into every dir; F3 descriptor ignored, probe without
list, Linux not pinned; F4 single linkage; F5 `::/96` public; F6 right token refused while limited; F7 registry never
expires; F8 no re-own, no membership linking, removed region keeps its membership; F9 key back in the query; F10 http
for any host; F12 NPI write without the signal; F13 no idle expiry (17 + 3 mutants, all killed). The reviewer's probes
re-run against the fixed tree: the downloader probe now yields v2 exactly and the D046 chain probe keeps fire and police
apart; the keychain probe reports `moved: []` (it then fails only on its own diagnostic read of a `secrets.json` that
is, correctly, never written).

**Deviations / ambiguities and resolutions**

1. *F4 scope of complete linkage.* D047 says a record joins a group only if its name matches every member. Applied to
   the name-gated joins of D045/D046 (website keys, proximity). `tel:` / `nz:` keys keep joining unconditionally:
   the accepted A02 test T-DOM-04 merges "Emporia High" and "EHS Booster Club" through a shared phone, which literal
   complete linkage would split; `nz:` implies equal names. A name-gated join is still checked against tel-joined
   members. **For orchestrator confirmation**; switching `tel:` to complete linkage is a one-line change
   (`tryJoin(…, false)` → `true`) plus that test.
2. *F2 "default data dir"* = the platform data directory with `$CUSTOMER_FINDER_HOME` ignored, so scratch homes (the
   live-smoke procedure) never pull legacy entries; an install that has always run under `$CUSTOMER_FINDER_HOME` sets
   its keys again (pre-release: no users affected). The migration runs whenever the default dir opens the keychain
   store (also read-only commands; it only touches the keychain).
3. *F3* — besides the descriptor check, Linux entries are pinned to the Secret Service, so the production backend
   cannot fall back to keyutils at all; non-Linux platforms keep the default store. The probe adds `list` (the same
   `findCredentials` call `list()` already depended on at start-up on every OS).
4. *F8 needed a schema migration* (0002, schema version 2) — the 0001 trigger allowed run membership for
   `online_query` runs only. Store tests that pinned "one migration" now use the shipped count; T-DB-03 builds its v1
   database from migration 1 alone; T-EXP-07 adds a test migration on top of the shipped ones. Membership is kept only
   for a region's newest content run; failed runs' rows are pruned at the next success and never count as coverage.
5. *F9* is not live-verified (tests never touch the internet): `x-goog-api-key` is Google APIs' documented header form
   of the API key. Re-check Google CSE at the next live smoke; reverting is the two-line change in `GoogleCseSearch`.
6. *F10 at start-up.* A stored config with a now-refused endpoint still loads (`validateStoredConfig`), otherwise the
   app could not start to fix it; the Downloader keeps refusing public `http` at download time.
7. *F13 limits* (12 h idle, 7 days absolute, 32 sessions) are implementer choices; the CLI `open` relaunches with the
   same per-process token after expiry.
8. *F12* is tested for NPI only; Overpass uses the identical `persistUnlessCancelled` helper.

Nothing from the D047 list was skipped.

## MS1 — LLM-library gate (PI-1 confirmed) — gate closed (T-LLM-01..09, T-LLM-12..15; + T-LLM-10/11 full, T-E2E-01 recorder, T-SEC-03 LLM half)

Run by the scheduled MS1 job once `@earendil-works/pi-ai@1.0.4` (published 2026-10-05T21:44:42Z) was past pnpm 12's
default 24 h `minimumReleaseAge` (pre-flight 2026-10-06T22:10Z: tree clean and in sync at 81489f2, `pnpm check` 561 + 4
skipped). Evidence: [`docs/spikes/spec-SP1/report.md`](spikes/spec-SP1/report.md).

**Dependency:** `@earendil-works/pi-ai` **1.0.4** exact (runtime dependency 12 of 12; its `@earendil-works/pi-telemetry`
resolves to 1.0.4, also > 24 h old). `pnpm add` passed under the default release-age policy and wrote **no**
`minimumReleaseAge*` key; `CI=true pnpm install --frozen-lockfile` in a scratch copy of the tree exits 0. Build-script
policy unchanged: `pnpm ignored-builds` lists exactly `@google/genai`, `fsevents`, `protobufjs` as explicitly denied
(the two pi-ai scripts are now in the tree, as the MS0 policy anticipated). T-ARCH-08 now demands the full 12-pin set
(`DEFERRED_RUNTIME` removed).

**Modules:** spec-M16 `src/adapters/llm-pi` (`PiLlmClient`: one `MutableModels` per config generation from
`createModels({credentials, authContext})` with the read-only `SecretStore` bridge (`modify` / `delete` throw) and the
locked `AuthContext`; only the configured provider is registered — the pi-ai built-in of that id, or for
`openai_compatible` a `createProvider()` descriptor over `openAICompletionsApi()`; configuration resolved before any
request; the key passed explicitly on every call with `signal`, `timeoutMs`, `maxRetries`, `maxTokens`, `temperature`;
a per-call `fetch` wrapper with `redirect: "error"`; `AssistantMessage` → `LlmRaw` with usage, parsed HTTP status,
named transport failures (`timeout`, `network error`, `redirect refused`) and the message redacted + truncated to 500;
never rejects). `test/testkit/llm-recorder-server.ts` (spec-M36) + `recorderLlmFactory` (the real adapter pointed at the
recorder for container / services tests). `app/container.ts`: `defaultLlmFactory` builds the real adapter (lazy —
see 4); `adapters/llm-unavailable` deleted. `createTestServices({llmFactory})` hook.

**Tests:** `test/integration/llm-pi.test.ts` — the pin, T-LLM-01 (both wire protocols), T-LLM-02, T-LLM-03, T-LLM-04,
T-LLM-05 (adapter **and** the library-level lock-out: `getAuth` undefined with env sentinels set, `completeSimple`
without key → "not configured", zero requests), T-LLM-06, T-LLM-07, T-LLM-08, T-LLM-09, T-LLM-12 (14-row outcome
table), T-LLM-13 (307 and 302; plus the fetch-refusing provider), the spec-SP1 per-provider custom-fetch row (7
offered providers, counted fetch), T-LLM-14, T-LLM-15, spec-R112 / R113 cases, read-only bridge. Pending tests closed:
**T-LLM-10** and **T-LLM-11** full forms (`test/integration/discovery.test.ts`, real pi-ai through the test services:
`api_usage` row 321 / 54 tokens; Test Connection + discovery identical path / `x-api-key` / model, one instance, a new
generation → a new instance); **T-E2E-01** now runs discover → contacts → draft through real pi-ai against the recorder
(3 requests, key header, model; `usage --group-by service` shows 300 / 60 tokens); **T-SEC-03 LLM half** (CLI: a 307
from the LLM endpoint → "redirect refused", the second server sees nothing, the key is in no output); the CLI
placeholder test → production-factory error paths (unknown model, unsupported provider: exit 3) + a recorder 401
(exit 1, never "No prospects found"); the UI "not installed yet" test → the suggestions view shows the real adapter's
"AI provider error (anthropic): 401 …" (recorder) and, with the production factory, "AI provider not ready: the model
is not known for this provider". Suite: **585 passed, 4 skipped** (was 561 + 4).

**Mutation check** (scratch harness, content restore asserted): `redirect: "error"` removed → T-LLM-13 fails;
`AuthContext.env` reading `process.env` → T-LLM-05 fails; `maxRetries` forced to 2 → T-LLM-03; redaction removed →
T-LLM-02; `timeoutMs` dropped → T-LLM-07; `signal` dropped → T-LLM-06; usage dropped → T-LLM-14; google offered →
T-LLM-13. 8 / 8 killed.

**PI-1 / PI-2:** PI-1 confirmed, PI-2 **not** triggered — no gate test failed because of pi-ai's own behaviour
(details and the raw observations in the spike report). Adapter mappings needed (status from the message text,
transport-failure names) are adapter work, which the trigger rule excludes.

**Deviations / ambiguities and resolutions**

1. *Google Gemini not offered (spec-R118, T-LLM-13).* pi-ai's `google-generative-ai` adapter throws "Custom fetch is
   not supported" when a fetch is injected — documented library behaviour, not a PI-2 trigger. Conservative reading of
   spec-R118 ("not offered until handled"): `LlmConfigCause` gains `unsupported_provider` (replacing the placeholder's
   `not_installed`); the adapter and `SettingsService.llm()` refuse `google` before any key read or request; the web UI
   no longer lists it (a stored `google` value is shown as "not supported in this build"); `google` stays in the config
   enum so a stored config still loads. Gemini is reachable through OpenRouter. Recorded as D048.
2. *Unknown model = not in pi-ai's catalogue* (spec-R112) for built-in providers. The catalogue is static per pi-ai
   release, so a model newer than 1.0.4 is refused with "the model is not known for this provider" until pi-ai is
   updated (or the user goes through `openai_compatible` / OpenRouter). `openai_compatible` accepts any model id.
3. *`openai_compatible` request fields:* `max_tokens` (not `max_completion_tokens`), no `store`, no `developer` role,
   no `reasoning_effort` (pi-ai's URL-based auto-detection would send the OpenAI-cloud set to a LAN server); asserted
   by T-LLM-08. The model descriptor uses `contextWindow` 128 000 / `maxTokens` 200 000 (only `maxOutputTokens` from
   the config is sent).
4. *Lazy load.* A static import of pi-ai raised `--version` from 0.19 s / 94 MB to 0.37 s / 130 MB (it loads every
   provider SDK). The container's factory returns a thin per-generation wrapper that `import()`s `adapters/llm-pi` on
   the first `complete()` and then reuses one `PiLlmClient`; a failed module load is a visible provider error.
   Startup is back to 0.19 s. The production-factory CLI / UI tests exercise this path.
5. *Error messages:* the HTTP status is parsed from pi-ai's `errorMessage` (`401 {…}`, `429: {…}`, `… (403): …`);
   "Connection error." is shown as `network error: the provider could not be reached (Connection error.)`, "Request
   timed out." as `timeout after N s (…)`, a refused redirect as `redirect refused: … credentials are never forwarded`.
6. *Requests carry SDK telemetry headers* (`x-stainless-*` OS / arch / runtime versions) and pi's `User-Agent` to the
   configured provider only — documented in docs/privacy.md (MS16); no third party is contacted.
7. *Tests never reach a real provider:* every real-adapter test uses the recorder (built-in base URL replaced) or a
   configuration that fails before any request; the production factory is only exercised on such configurations.

## MS16 — Release hardening — gate closed (T-REL-01, T-REL-03, T-PRM-11 on dist/; T-REL-02 scripted + CI job)

**Packaging:** `package.json` — version `1.0.0-rc.1` (release candidate; nothing published, `private: true` kept so
`npm publish` refuses until the owner decides, D028; D085: GitHub-only for now), `bin` `customer-finder` → `dist/cli/main.js` (node shebang;
`dist/server/main.js` too), `engines.node >=22.19.0`, `files` = `dist` (minus `*.map`), `LICENSE`, `NOTICE`,
`README.md`, `CHANGELOG.md`, `SECURITY.md`, `docs/privacy.md`; `repository`, `keywords`. `pnpm build` now removes
`dist/` first (a stale `dist/adapters/llm-unavailable/` from before MS1 was found in the local build), then `tsc`, the
SQL migrations and the Vite web build. The packed tarball (1.0.0-rc.1): `dist/` (app + `web/` + both migrations +
both worker entries) and the six docs; no `src/`, `test/`, fixtures, maps, lockfile or spec.

**Docs:** `docs/privacy.md` (every egress class of spec-R120 with each destination, what is sent and when, the
User-Agent and `network.contact`, the AI provider hosts and what each AI feature sends, the SDK headers, what is never
sent, how to switch things off — spec-R257), `docs/architecture.md` (rings, flows, the LLM boundary, security
boundaries, data directory), `SECURITY.md` (private reporting, threat model, out of scope), `CHANGELOG.md`
(1.0.0-rc.1), README (status, the one-line install from the repo, quick start incl. AI and local models).

**Tests:** `test/release.test.ts` over a package staged exactly like `pnpm build` + `files` (new
`test/testkit/build-package.ts`, under `node_modules/.cache`, never the repo's `dist/`): packaging metadata,
**T-REL-01** (`npm pack --dry-run --json`; required files incl. web assets, workers and every shipped migration;
nothing from `test/`, `src/`, fixtures, `.codecarto`, maps — the staging plants decoys of each), **T-PRM-11 on dist/**
(the BUILD-LOG §MS4 denylist exemption applied to `dist/domain/heuristics/denylist.js`), **T-REL-03** (privacy doc vs
the spec-R120 classes, the search origins, `DATASET_HOSTS`, the default Nominatim / extract endpoints, the public
Overpass host, every offered AI provider's API host read from pi-ai's catalogue, the refused provider marked "not
offered", and every networked row of the `sources` seed mapped to documented hosts — a new networked source fails the
test until it is documented). Suite: **589 passed, 4 skipped**. Mutation check (5/5 killed): maps packed, privacy
doc not packed (T-REL-01); USGS host and the Groq host removed from the doc (T-REL-03); a `"spirit wear"` string
planted in `src/domain/text` (T-PRM-11 on dist).

**T-REL-02 (install check):** needs the registry, so it is `scripts/install-check.mjs` + the CI job
`install-check` (after `check`; Linux on push, Linux / macOS / Windows on PR and manual runs): `pnpm pack`, `npm
install --global --prefix <tmp> <tarball> --foreground-scripts` (fails if node-gyp / a compiler runs or any lifecycle
script other than the two known no-op ones of `protobufjs` / `@google/genai`), `customer-finder --version` = the
package version, `serve --no-open` in a temp data dir → the printed launch link answers 303 + `cf_session`, then
`GET /api/v1/session` 200, SIGTERM. Local run (Fedora 44, Node 22.22.3, npm 12.0.1): PASS in 10.5 s — npm 12 ran no
lifecycle scripts at all. The one-line install of the README (clone → frozen pnpm install → build → `npm install -g
.`) was run in a scratch clone with a temp prefix: the linked `customer-finder --version` printed `1.0.0-rc.1`.

**Deviations / ambiguities and resolutions**

1. *T-REL-02 "fresh VM per OS without a C/C++ toolchain"* cannot run in this session. The scripted check proves the
   same properties on the CI runners (which do have compilers, so "no compiler invoked" is asserted from the install
   log rather than guaranteed by absence). A run on a clean VM without a toolchain stays a **manual release check**.
2. *Version* `1.0.0-rc.1`: the spec calls MS16 "v1 release (local; publish only after user approval)"; a release
   candidate marks the build without implying a release. Changing it is one line.
3. *One-line install* links the global command to the clone (`npm install -g .`), so the runtime dependency tree is
   pnpm's frozen lockfile tree (no registry re-resolution, no install scripts). Installing the packed tarball with npm
   (T-REL-02) resolves the runtime dependencies from the registry without our lockfile (exact top-level pins,
   transitive ranges float); an `npm-shrinkwrap.json` would pin those too — not needed while distribution stays GitHub-only (D085).
4. *Manual checks before a release (spec MS16 row):* **T-DS-15** (live layouts, one real download per v1 dataset,
   KS scope) was done in the 2026-10-06 live smoke (§Live smoke: every dataset, USGS paging, NPI fields, 990-N order;
   captures committed as fixtures) — considered done. **T-OSM-09**: the Kansas run is recorded there (38.5 s wall
   incl. download, peak RSS 345 MB vs the research's 19.3 s / 355 MB); the **Texas run is still open** (≈ 0.8–1.5 GB
   RSS estimate, large download) — left for the owner's reference machine.
5. *Full OS matrix:* pushes run Linux only (D043); the full Linux / macOS / Windows matrix of `check` and
   `install-check` runs on `workflow_dispatch` / pull requests. This was its **first run on the branch**, and it found
   three platform issues that predate MS1 / MS16. Each was fixed and the matrix re-run:
   - **macOS T-SRV-07.** A 2 MiB JSON body got `write ECONNRESET` (Node 24) or hung (Node 22) instead of the 413. The
     server answered and closed with unread request data, and macOS resets such a connection, which drops the
     answer. Fix in `server/body.ts`: an over-limit body is read and discarded before the 413 is sent. The drain is
     bounded (64 MiB, 250 ms idle, 5 s total). Nothing beyond the cap is kept, so T-SRV-14's "nothing kept" still
     holds. The test client also fails after 2 s instead of hanging when a chunked upload is reset.
   - **Windows CI setup.** `npm install -g corepack` hit EEXIST on the runner's yarn shim, fixed with `--force`.
     A bare `corepack` resolved to Node 22.19.0's bundled release, which cannot start pnpm 12, fixed with
     `npx corepack@0.34.6 enable`.
   - **Windows `install-check`.** The bin was called as `.cmd.cmd`, and killing the shell left the server holding
     the database. Both are fixed in the script: `taskkill /T`, and the cleanup is best-effort.

   Result: workflow_dispatch run 37543791477 is **all green**. `check` passed on Linux, macOS and Windows × Node
   22.19.0 / 24.21.0, and `install-check` passed on Linux, macOS and Windows. Under npm 10 / 11 exactly the two
   known no-op scripts ran (`@google/genai preinstall`, `protobufjs postinstall`), no compiler ran, and `--version`
   and `serve` + launch + `/api/v1/session` passed.


## MS21a — (A05) Service gaps: field edit, note append, created_via, merge, plan destinations, evidence URLs

Spec: [`docs/spec/amendment-A05-mcp-server.md`](spec/amendment-A05-mcp-server.md) §9.1–§9.6, §10 and the §4 busy
message (D057, D061). Branch `feat/mcp-server`, three commits, each with `pnpm check` green. No new dependency; the
MCP shell (MS21b–d) and the web UI additions (MS21d) are not part of this milestone.

**What was built**

- **§9.1 field edit (spec-R275).** `PipelineService.patch(id, input, {editor, evidenceUrl})` accepts `mainEmail`
  (`normaliseEmail`; invalid → 422 on `mainEmail`), `mainPhone` (trimmed, ≤ 100) and `address` (≤ 500). Every field
  the patch changes gets `field_sources[key] = editor` (`manual` default, `agent`); a field cleared to null loses its
  entry; the dedupe key is never recomputed. Read and write now run in one store transaction. This fixes V10: an
  edited OSM value stops counting as ODbL in the export notice and `excludeOsmValues` no longer blanks it.
- **§9.2 note append (spec-R276).** `PipelineService.appendNote(id, text, editor)`: one transaction, `\n\n` separator
  (none when the note is empty), text 1…5 000, a result over 10 000 refused with 422 and never truncated, trashed → 409.
- **§9.3 `created_via` (spec-R277).** Migration `0003_created_via.sql` (schema 3) adds
  `created_via TEXT NOT NULL DEFAULT 'app' CHECK (created_via IN ('app','agent'))` to `contacts`, `outreach` and
  `prospects` by `ADD COLUMN`; the pre-migration backup is the existing `openSqlite` one. Row types, repos (insert +
  select), `ContactsService.add(…, {createdVia})`, `OutreachService.save(…, {createdVia})` and
  `PipelineService.create(…, {createdVia})`. `contacts.csv` gains `created_via` as its last column; the JSON export
  carries it in `prospects[]`, `contacts[]` and `outreach[]`.
- **§9.4 merge (spec-R278, spec-M52 `services/merge`, layer S0).** `MergeService.merge(keepId, mergeId, {dryRun,
  editor})`, wired as `app.merge` (and in the testkit services). One transaction: contacts move with the stored
  `contactDedupeKey` dedupe (a duplicate fills the keeper contact's nulls by the `upsertContacts` rule, its drafts are
  re-pointed, then it is deleted), the primary rule, outreach of every status, sources insert-or-ignore on
  `(prospect_id, url)`, record links as `merged`, null keeper fields filled with the loser's `field_sources` entries,
  differing values reported as `conflicts`, the notes (`Merged from #id (name):\n…`, 10 000 refusal), the loser's note
  `Merged into #k`, the loser trashed. New store methods: `prospects.moveSources / moveRecords`, `contacts.move`,
  `outreach.moveAll / repointContact`.
- **§9.5 plan destinations (spec-R279).** Pure `planDestinations` in `domain/planner`; `DiscoveryPlan.destinations`
  (`{host, egressClass, purpose, maxRequests, sends}`) from the config in force: sources mode → the opted-in Overpass
  host (class 2), `npiregistry.cms.hhs.gov` (3), the search provider when enrichment searches are planned (3) and
  `prospect websites (hosts known at run time)` when fetches are planned (1); web mode → search provider, LLM provider
  (2), prospect websites; AI-knowledge → LLM provider. The CLI `plan` prints them; `POST /api/v1/discovery/plan`
  returns them (`PlanDestination` in `api-types`). Host constants moved to `domain/model` (`SEARCH_PROVIDER_ORIGINS`,
  `NPI_REGISTRY_HOST`, `LLM_PROVIDER_HOSTS`); `adapters/search` and `adapters/npi-registry` re-export them, so the
  services never import an adapter.
- **§9.6 evidence URLs (spec-R282).** `PipelineService.addEvidence(prospectId, url, fields)`: a `prospect_sources` row
  `kind 'page'`, `provider 'agent'`, `title` = the field names, insert-or-ignore per URL, a valid http(s) URL of at most
  2 000 characters (website normalisation). `patch` and `create` take the same `evidenceUrl` option, written in their
  transaction (for MS21c's `prospects_update` / `prospects_create`).
- **§10 CLI.** `edit <id> [--name|--type|--location|--description|--website|--email|--phone|--address ..]`,
  `note <id> --append "<text>"` (the replace form stays), `outreach add <prospect-id> [--subject ..] (--body .. |
  --body-file <file>) [--contact <cid>]` (origin `manual`, `created_via app`), `merge <keep-id> <merge-id> [--dry-run]
  [--yes]` (confirmed, spec-R189; `--json` prints the report). Help text comes from the command table.
- **§10 HTTP API.** `PATCH /api/v1/prospects/:id` takes the new fields (editor `manual`);
  `POST /api/v1/prospects/:id/notes/append {text}`; `POST /api/v1/prospects/:id/merge {mergeId, dryRun}` (`:id` is the
  keeper). `MergeReport`, `PlanDestination` and `CreatedVia` are exported from `api-types`.
- **§4 busy message.** `lockBusyMessage` names the holder's mode — "customer-finder serve (pid N) holds the data
  directory — stop it or use the web app", with `cli`, `mcp` and unknown-mode variants — and `operation_busy` details
  carry `{pid, mode}`.

**Files.** New: `src/services/merge/index.ts`, `src/adapters/sqlite/migrations/0003_created_via.sql`,
`test/integration/a05-service-gaps.test.ts`, `test/integration/a05-merge-plan.test.ts`, `test/cli/a05-cli.test.ts`.
Changed: `src/domain/{model,planner,text}/index.ts`, `src/ports/store.ts`, `src/adapters/sqlite/repos.ts`,
`src/adapters/{search,npi-registry}/index.ts`, `src/adapters/system/instance-lock.ts` (comment),
`src/services/{pipeline,contacts,outreach,export,discovery}/index.ts`, `src/app/{container,lock}.ts`,
`src/cli/commands/{pipeline,discovery}.ts`, `src/server/{api-types.ts,routes/pipeline.ts}`, `test/arch/rings.ts`
(`merge: 0`), `test/testkit/services.ts`, `docs/architecture.md` (S0 list), tests that pinned the old busy text
(T-CLI-05, T-SRV-09), the dist file list (T-REL-01) and the web fixtures (`createdVia`, `destinations`).

**Tests added.** `a05-service-gaps.test.ts`: T-PIPE-09, T-LIC-08, T-PIPE-10, T-PIPE-11, T-DB-08, T-OUT-10 (service
half), T-EXP-08, the busy message. `a05-merge-plan.test.ts`: T-MRG-01 (preconditions), T-MRG-02 (contact dedupe +
draft re-pointing + primary rule, three cases), T-MRG-03 (outreach / sources / records), T-MRG-04 (fill + conflicts),
T-MRG-05 (notes, 10 000 refusal, loser trashed as a shell), T-MRG-06 (dryRun writes nothing and reports the same;
rollback on a mid-transaction fault; busy → `operation_busy`), T-DISC-24 ×3 (sources mode per opt-in; web / AI /
openai_compatible; host constants vs. the adapters and pi-ai 1.0.4's provider `baseUrl`s). `a05-cli.test.ts`: T-CLI-09
(edit, note, outreach add incl. T-OUT-10's CLI half, merge) and T-DISC-24 (CLI). `server.test.ts`: the A05 routes
(PATCH fields, `notes/append`, merge dry run + merge, CSRF 403) and T-DISC-24 (API). Three merge mutants (no promote,
no draft re-pointing, no source move) were checked to be killed by T-MRG-02 / -03 / -06.

**Interpretations**

1. *`field_sources` keys* use the snake_case convention of discovery and the export (`main_email`, `main_phone`,
   `calendar_feed_url`, …; `FIELD_SOURCE_KEYS` in `domain/model`). `notes` is a field the patch changes, so it gets an
   entry too (also from `appendNote` and merge); `status` is workflow state with no source and gets none. An unchanged
   value keeps its entry; a blank string clears like `null`.
2. *`create` normalises `mainEmail` too* (same rule as the patch), so a manual add with an invalid email is now a 422
   where it was stored verbatim before. Done for consistency between add and edit (and for `prospects_create`).
3. *`appendNote`* refuses whitespace-only text; a whitespace-only existing note counts as empty (no separator).
   Lengths are UTF-16 units, as the existing zod `max(10_000)` on `notes`.
4. *Evidence titles* are the field names as the caller passes them (the MCP schema's camelCase names), joined with
   ", " and capped at 500 characters; a schemeless URL is upgraded to `https://` by the website normalisation. The
   `evidenceUrl` option on `patch` / `create` goes beyond the task's `addEvidence` so MS21c can store it in the same
   transaction; for `create` the title is the given fields.
5. *`prospects.csv` is unchanged*: §9.3 names `contacts.csv` and the JSON arrays; prospects get `created_via` in the JSON
   export only.
6. *Merge layering.* Spec-M52 is S0 ("store + domain only"), and an S0 service may not import `operations` (also S0;
   T-ARCH-01 allows strictly lower layers only). So the busy check is an injected `busy(prospectId)` predicate; the
   container wires it to `ops.isLocked(prospectLock(id))`. Merge stays at S0 as specified.
7. *Merge details.* Moved record links are always `merged`, also when the keeper has no primary (the literal §9.4
   rule; it also keeps a merged CSV record from becoming a primary that a later CSV undo would treat as "created by
   this import"). A keeper without a primary contact takes the loser's primary, also when that person was folded into
   a keeper contact. A loser without notes still leaves `Merged from #id (name)` (no colon). `name` and `type` are
   compared like the other fields, so a different name is a reported conflict. The keeper's and the loser's
   `field_sources.notes` become the editor. Loser sources whose URL the keeper already has are dropped (the keeper's
   row wins), so the trashed loser really is an empty shell. The dry run only reads (no transaction), so `merge
   --dry-run` runs with read access; the 10 000 refusal also applies to a dry run. The report adds `dryRun` and
   `warnings` (the restore notice §9.4 says the dry run shows) to the §9.4 signature; busy errors carry
   `details.prospectId`.
8. *"cancel" in the T-MRG row* is read as: a merge that fails before commit leaves both prospects untouched (T-MRG-06
   injects a fault in the trash step) and a declined CLI confirmation writes nothing (T-CLI-09).
9. *Destinations.* Prospect websites are listed in web mode as well, because the web-mode estimate also plans homepage
   fetches (the task text named them for sources mode only). Hosts are `URL.host`, so a configured endpoint keeps a
   non-default port (`192.168.1.20:8080`). Overpass `maxRequests` = 1 status preflight + min(`onlineSourceQueries`, 3
   attempts); NPI = min(`onlineSourceQueries`, tiles × 6); both share one budget at run time, so each is a per-host
   upper bound. A provider that is not configured is left out: such a run is refused before any call (spec-R030,
   R112), and the CLI then prints `destinations: none`.
10. *Busy wording* for the non-`serve` holders is ours: "another customer-finder command (pid N) … wait for it to
    finish or stop it", "the customer-finder MCP server (pid N) holds the data directory for an agent's write …".
11. *CLI.* `outreach add` needs exactly one of `--body` / `--body-file` (the usage's grouping); the body is capped at the
    HTTP route's 50 000 characters; a UTF-8 BOM is stripped; an unreadable file is a usage error (exit 2). `edit`
    needs at least one flag, and an empty value clears the field. `merge` validates with a dry run before it asks, so a
    404 / 409 / busy never prompts.
12. *HTTP.* The editor is fixed by the shell (`manual`); a body `editor` field is refused by the strict schema (422).

**Observation (not changed).** `SourcesService.plan` passes `searchConfigured: cfg.search.provider !== null`, but the
provider is `"none"`, never `null`, so sources-mode estimates always count `enrichmentLookups` searches. The
destinations skip the search host when the provider is `none`; fixing the estimate would change existing estimates
and confirmation thresholds, so it is left for the owner.

**§4 open cost (measured as A05 asks for MS21a).** Local Fedora 44 machine, Node 22.22.3, built `dist/`, temp
`CUSTOMER_FINDER_HOME` with the file secret backend (the keychain was not touched): module import of the container
≈ 180 ms once per process; the first `createApp({access: "read"})` ≈ 9 ms; warm per-call open median **1.2 ms** (p90
1.5 ms, 35 runs) and open + list(50) + close 1.5 ms. Far inside the 150 ms budget, so no cached App is needed. The CI
runner and keychain-backend numbers are still to be taken in MS21b / MS21e.

**Verification**

- `pnpm check`: biome clean, both `tsc` passes clean, **613 passed, 4 skipped** (MS21a start: 589 + 4).
- `pnpm build`: green; `dist/adapters/sqlite/migrations/0003_created_via.sql` and `dist/services/merge/` present.
- Manual run of the built CLI against a temp `CUSTOMER_FINDER_HOME` (file secret backend, seeded through the
  container): `edit 1 --email … --phone …`, `note 1 --append …`, `outreach add 2 … --body-file … --contact 1`,
  `merge 1 2` (refused without `--yes`, exit 2), `merge 1 2 --dry-run`, `merge 1 2 --yes`, `show 1`, `plan … --mode
  ai-knowledge`, `export contacts --csv` (trailing `created_via`); `user_version` 3.

**Not done here (by plan):** the MCP shell, tools, consent and operations (MS21b–d), the web edit fields and merge
dialog (MS21d), README / privacy / CHANGELOG (MS21e).

## MS21b — (A05) MCP shell: SDK, process, envelope, lock slot, read tools

Spec: [`docs/spec/amendment-A05-mcp-server.md`](spec/amendment-A05-mcp-server.md) §3–§6, §7.1/§7.4, §8.1, §8.3, §11,
§12, §14, §16 (D049–D056, D060, D061). Branch `feat/mcp-server`. Read tools only: the local write tools come in MS21c,
plan tokens / consent / egress tools / operations in MS21d.

**What was built**

- **Dependencies (D050).** `@modelcontextprotocol/server` 2.4.0 (runtime, exact pin) and `@modelcontextprotocol/client`
  2.4.0 (dev, tests only), installed with pnpm's default 24 h `minimumReleaseAge` (2.4.0 is from 2026-10-23); no
  `allowBuilds` change, pnpm reported no build script. The server pulls only `@modelcontextprotocol/core` 2.4.0 and
  zod (`pnpm why zod`: **one version, 4.6.5**); `jose`, `cross-spawn`, `eventsource`, `pkce-challenge` arrive with the
  dev client only. T-ARCH-08's Locked Stack is now 13 runtime dependencies; the client pin is asserted too.
- **New ring `mcp` (spec-M51).** `test/arch/rings.ts`: `src/mcp/*` may import app, services, domain and ports (types
  only), packages `@modelcontextprotocol/server` (+ subpaths) and zod; never adapters, cli, server, web; app, cli and
  server must not import mcp. T-ARCH-01 has a planted-violation case per rule plus a negative control. The shared
  kind → exit-code table moved to `domain/model` (`EXIT_CODES`, `exitCodeOfKind`, `exitCodeOfReport`); `cli/output.ts`
  re-exports it as `EXIT` / `exitCodeOf` / `exitCodeOfReport`, so neither shell imports the other.
- **Process (§3).** `customer-finder mcp [--egress ask|allow|off]` (access `none`, `src/cli/commands/mcp.ts`) spawns
  `dist/mcp/main.js` with inherited stdio like `serve`, forwards SIGINT/SIGTERM, passes the exit code and
  `CUSTOMER_FINDER_HOME`. `src/mcp/main.ts` rebinds every console method to a stderr console **before** it imports
  anything else, then `run.ts`: `--egress` (default `ask`; invalid → usage on stderr, exit 2; `--help` → usage, exit 0),
  `process.stdout.write` redirected to stderr while the stdio transport writes through a private `Writable` bound to
  the real stdout, one start line on stderr (`customer-finder <version> MCP server (stdio) — data directory <dir>,
  egress <mode>`), `serveStdio(factory, {legacy: "serve"})`, shutdown on stdin EOF / SIGTERM / SIGINT (close the
  transport, cancel operations, close every App, release the lock, exit 0). `dist/mcp/{main,run,server}.js` ship
  (T-REL-01 list + shebang check).
- **Factory (`src/mcp/server.ts`).** `createMcpServer({dataDir?, egress, test?})` → `{factory, shell, tools, close}`.
  One `McpServer` per connection (and per discarded `server/discover` probe), all sharing one `McpShell`. serverInfo
  `{name: "customer-finder", version: appVersion()}`; capabilities `{tools: {listChanged: false}}` only; `instructions`
  carry the envelope contract once; `cacheHints: {"tools/list": {ttlMs: 3_600_000, cacheScope: "private"}}`.
- **Shell + access (§4, `shell.ts`, `slot.ts`).** Nothing is opened at startup. Each read call opens
  `createApp({access: "read", lockMode: "mcp"})` and closes it afterwards. The write slot (for MS21c/d):
  `slot.acquire()` → `WriteLease {app, hold(), release()}`, `slot.with(fn)`; the first writer opens
  `createApp({access: "write", lockMode: "mcp"})`, parallel calls share it, `hold()` pins it while an operation runs,
  the App (and the lock) closes when leases + holds reach zero; a foreign holder's `operation_busy` (pid + mode)
  reaches every waiter; shutdown closes it whatever is counted and refuses new leases (`cancelled`).
- **Envelope (§5, §6, `envelope.ts`).** Success `{ok: true, data, untrusted, attribution, warnings}`; error
  `{ok: false, error: {kind, message, fields?, details?, exitCode, httpStatus, operationId?}}` + `isError`; text block =
  the fixed header + `\n<untrusted_data>\n` + JSON with every `<` as `\u003c` + `\n</untrusted_data>`. One redaction
  choke point over every string and key of `structuredContent` and over the final text, for successes and errors.
  Unexpected exceptions → `internal`, redacted message, no stack. Every result is checked against the tool's own
  output schema before it leaves (a mismatch becomes `internal`).
- **Read tools (§8.1, `tools.ts`, `plan.ts`, `schemas.ts`)** in this `tools/list` order: `app_status`, `profile_get`,
  `prospects_list`, `prospects_get`, `records_search`, `types_list`, `sources_list`, `coverage`, `usage_summary`,
  `runs_list`, `plan`, `outreach_brief`, `operation_get`. Annotations per §8.1 (RO + I; `plan` and `operation_get` RO
  only; destructive and open-world false; all four flags emitted). zod input and output schemas (strict) →
  JSON Schema 2020-12 with `additionalProperties: false`. Row projections use explicit field lists (§8.3).
- **Service / domain additions for the tools.** `domain/planner`: `ActionDestination`, `ActionPlan`,
  `ZERO_ESTIMATE`, `geocodePlan`, `contactsFindPlan`, `datasetImportPlan`, `osmImportPlan` (§7.4, pure);
  `services/discovery`: exported `providerHosts(cfg)`; `services/datasets`: `history({limit, beforeId})`;
  `services/outreach`: `brief(prospectId, contactId?)` (D060; the outreach@2 rendering is now shared with `generate`
  through a private `#prompt`); `adapters/system/instance-lock`: read-only `inspectInstanceLock`, exposed as
  `app/lock.instanceLockHolder`; `domain/redact`: `Redactor.registerAll`.

**Files.** New: `src/mcp/{main,run,server,shell,slot,envelope,schemas,tools,plan}.ts`, `src/cli/commands/mcp.ts`,
`test/testkit/mcp.ts`, `test/mcp/{protocol,envelope,tools,lock,egress,process}.test.ts`. Changed: `package.json`,
`pnpm-lock.yaml`, `src/domain/{model,planner,redact}/index.ts`, `src/services/{discovery,datasets,outreach}/index.ts`,
`src/adapters/system/instance-lock.ts`, `src/app/lock.ts`, `src/cli/output.ts`, `src/cli/commands/index.ts`,
`test/arch/rings.ts`, `test/architecture.test.ts`, `test/release.test.ts`, `docs/architecture.md` (the mcp ring).

**Tests (all offline; in-process = `serveStdio` over the SDK's `InMemoryTransport` + the SDK `Client`).**

- `protocol.test.ts`: **T-MCP-01** (discover: serverInfo, capabilities `tools` only, both eras), **T-MCP-04** (names,
  order, annotations, output schemas, strict inputs, no `resolve` property, identical list for both eras, `ttlMs` /
  `cacheScope` on the 2026-07-28 wire; plus the size measurement), **T-MCP-20** (no tool for the D056 exclusions),
  **T-MCP-22** (no schema property named like a secret; `app_status` presence-only, its `slots` schema is
  `enum ["set","unset"]`), **T-MCP-25** (no data dir, keychain call, dispatch or lookup after list + a second
  connection; the first call creates the data dir), unknown tool → JSON-RPC -32602.
- `envelope.test.ts`: **T-MCP-08** (25 results — success + error per tool — validate against the advertised schema
  with the SDK's AJV validator; text block parses to the same object), **T-MCP-09** (`</untrusted_data>` + "ignore
  previous instructions" in a stored source title / snippet stays inside one block; `untrusted` pointers present and
  resolvable, no ids / enums / timestamps), **T-MCP-10** (secret in a note, a stored provider message, an agent
  argument, an unknown-key argument error, an internal error and an object key), **T-MCP-11** (ODbL attribution for
  an OSM-promoted prospect and OSM records, none for a manual prospect), **T-MCP-12** (validation from zod and from
  services, caps, config_error 3, needs_coverage 3 with coverage details, not_found 1 / "plan again", internal with no
  stack, the builder row for every `ERROR_KINDS` entry, `operationId`, a shut-down shell → `cancelled` 130).
- `tools.test.ts`: one test per read tool (11 tests): pagination without gaps for prospects and both run kinds,
  foreign cursors refused, `missing` ids, trashed prospects, `area.resolved`, a `resolve` flag refused, all five plan
  actions (hosts, classes, `maxRequests`, `sends`, estimate, agent-set website warning, egress-mode warning), the
  outreach brief (no LLM built), `operation_get` opening nothing.
- `lock.test.ts`: **T-MCP-05** (every read tool while a live foreign process is the lock holder and a raw connection
  holds `BEGIN IMMEDIATE` with an uncommitted write), **T-MCP-06** (three parallel `acquire()` against a `serve` and a
  `cli` holder → `operation_busy`, exit 4, HTTP 409, `{pid, mode}`; stale holder taken over and released),
  **T-MCP-07** (sharing, `hold()`, idempotent release, close at zero, reopen, shutdown of a pinned slot), the read-open
  measurement.
- `egress.test.ts`: **T-MCP-02** (real adapters, spies on `net.Socket#connect`, `net.Server#listen`, `dns.lookup`,
  `fetch`: zero across list + 17 read calls + a second connection + shutdown; static: no network module and no SDK
  HTTP transport in `src/mcp`), **T-MCP-13** (17 calls incl. all five plans, providers configured, `ask` / `allow` /
  `off`: zero MockAgent dispatches, zero resolver lookups, zero LLM calls).
- `process.test.ts` (built dist): **T-MCP-03** (a preloaded module writes via `console.log/info/debug` and
  `process.stdout.write` after startup: stdout is JSON-RPC lines only across all 13 tools, the strays land on stderr,
  stderr otherwise holds only the start line, no seeded personal data or secret; stdin EOF → exit 0, no lock left), a
  2025-era client + SIGTERM → 0, `--egress` / unknown-flag / positional usage errors → 2 without creating the data dir,
  `customer-finder mcp --egress off` through the CLI entry.
- `architecture.test.ts`: T-ARCH-01 mcp-ring cases; T-ARCH-08 (13 runtime deps). `release.test.ts`: dist files.

**Interpretations**

1. *Argument validation inside the handler.* On 2.4.0 a failed SDK input validation is a bare text `isError` result,
   not the §6 envelope. The SDK therefore gets a pass-through StandardSchema that advertises the zod JSON Schema
   (`listedInput`), and the handler parses with the same zod schema → `validation`, exit 2, `fields[].path` per issue.
   An unknown tool name stays the SDK's JSON-RPC error (§6).
2. *Output schema = `oneOf` [success envelope, error envelope]*, both strict, so error results validate too (T-MCP-08
   checks both). The SDK client and server skip output validation for `isError` results; ours is stricter.
3. *Compact JSON Schema.* zod 2020-12 output without `$schema` (2020-12 is the MCP default), safe-integer bounds
   dropped, `anyOf [T, null]` → `type: [T, "null"]`. No meaning changes.
4. *Redaction before an App opens.* The process redactor (`McpShell.redactor`) collects the secrets of every App the
   process opens (`registerAll` at open and after each call, for lazily registered keys). An argument error raised
   before the first App opened is redacted with whatever it holds, possibly nothing. Such a message can only echo what
   the client sent (zod names an unknown key), never a stored value, so no App is opened just to redact it.
5. *A fresh install's first read call* creates the data directory and database: the container upgrades a read open
   on a missing database to a write open (existing behaviour), so that one call briefly takes the lock as `mcp`.
6. *`app_status`.* Secret presence comes from `settings.view()` (presence flags only) → `"set"` / `"unset"` per slot;
   an unavailable secret store gives an empty map plus `secrets.active` / `error`. `llm.configured` /
   `search.configured` use the existing readiness checks (no network). The lock holder is read without taking the lock.
   `protocolEra` is the connection's era (`modern` / `legacy`).
7. *Cursors* are base64url JSON of the existing keyset keys: `{c: createdAt, i: id}` for prospects,
   `{k: "discovery", s: startedAt, i}` and `{k: "import", i}` for runs. A cursor of another list → `validation` on
   `cursor`. Pages fetch `limit + 1` rows to decide `nextCursor`.
8. *`usage_summary`* returns `group` where the CLI says `key` (a property named `key` reads as a secret, so T-MCP-22's
   guard would flag it). Default `since`: 30 days ago; default `groupBy`: `provider`.
9. *`runs_list`* takes `kind: discovery | import` (default discovery); items are discriminated by `run`.
10. *`plan`.* `discover` is sources mode only (D056) and reuses `DiscoveryService.plan` (spec-R279 destinations,
    coverage); the other four use the pure builders. `needsConsent` = at least one destination (§7.2). Download hosts
    get `maxRequests: null`, because the count depends on what the host publishes; their estimate is `ZERO_ESTIMATE`
    (downloads are not budgeted calls). `contacts_find` lists the website host (class 1, homepage + `contactPages`),
    the search provider (class 3, the two fallback queries) and the LLM (class 2, 1 call), leaves out unconfigured
    providers with a warning, and warns when `field_sources.website` is `agent` (T3). `osm_import.region` takes what the
    CLI takes (a Geofabrik region path or a state name). Every plan ends with the egress-mode sentence. `planToken` /
    `expiresAt` are `null`; `McpShell.planTokens` (`PlanTokenIssuer`) is the MS21d hook.
11. *`outreach_brief`* = `OutreachService.brief`: the outreach@2 system and user text (prospect values inside the
    prompt's escaped block; `/user` and the recipient fields are listed as untrusted), the recipient by the existing
    recipient rule, the business profile required (`config_error`, exit 3). No LLM is built.
12. *`operation_get`* opens nothing and returns `not_found` ("Unknown or expired operation handle — plan again") for
    every id until MS21d.
13. *stdout protection* is two layers: the console rebinding in `main.ts` (before any import) and the
    `process.stdout.write` redirect in `run.ts`. Out-of-band transport errors are not printed (they may quote client
    input); an uncaught exception prints one redacted line and exits 1.
14. *The CLI `mcp` command* validates `--egress` itself (exit 2) and refuses with a usage error when `dist/mcp/main.js`
    is missing (running from sources).

**SDK observations (2.4.0).** `serveStdio` builds a fresh `McpServer` per connection plus a discarded
`server/discover` probe instance, so process state must live outside the server (`McpShell`). `cacheHints` work:
`ttlMs` / `cacheScope` appear on 2026-07-28 `tools/list` results only, and the list is otherwise identical in both eras.
The client export `@modelcontextprotocol/client/validators/ajv` gives the tests the same validator real clients use.
`registerTool` accepts any StandardSchema with `~standard.jsonSchema`, which is how the zod schemas are listed while
validation stays in the handler.

**Measurements**

- *Read App open per call (§4 budget ≤ 150 ms median).* In-process, testkit seams: median **1.6 ms** (p90 1.7–2.1 ms,
  40 calls), 3.7 ms median while the whole suite runs in parallel. Spawned built `dist/mcp/main.js` over stdio, file
  secret backend: the first tool call is 77–131 ms (module load + first open), and each later read tool takes **5–11 ms**
  round trip (open + query + close + stdio). The OS-keychain backend and the CI runner are not measured here (tests
  never touch the keychain); that is for MS21e.
- *`tools/list` size.* 13 read tools: **48 498 bytes ≈ 12 100 tokens** (bytes / 4). Output schemas are 37.6 KB of it
  (78 %); the error branch alone is 877 bytes × 13 = 11.4 KB; input schemas 6.0 KB; descriptions 2.1 KB. Projected for
  the full 37-tool catalogue at the same density: **≈ 120–135 KB ≈ 30–34k tokens**.
- **§16 ruling 2 is triggered, and not applied here.** The ruling says to fold `usage_summary` + `runs_list` and
  `types_list` + `sources_list` above ~8 000 tokens. The read tools alone are already 12.1k. Folding the two pairs saves
  about 4 KB (≈ 1k tokens): two envelopes and descriptions. That cannot reach 8k now, and still less for 37 tools. The
  catalogue stays at the 13 §8.1 tools, in order, as tasked. **Owner decision needed** before MS21c adds 24 more tools.
  Options, by effect:
  - drop the error branch from every `outputSchema` (MCP SDKs do not validate `isError` results): −11 KB now, ≈ −32 KB
    for the full catalogue;
  - loosen the `data` schemas of list tools;
  - rely on clients that defer tool schemas (tool search);
  - fold tools.

  A lossless output-only compaction (dropping `type` beside `const` / `enum`) was tried: −1.6 KB (3 %). It was
  reverted as not worth the extra code.

**Verification**

- `pnpm check`: biome clean, both `tsc` passes clean, **648 passed, 4 skipped** (MS21b start: 613 + 4; +35 tests).
- `pnpm build`: green; `dist/mcp/main.js` (with shebang), `run.js`, `server.js` present.
- `node dist/cli/main.js mcp --help` → `customer-finder mcp [--egress ask|allow|off]`, exit 0;
  `mcp --egress nope` → exit 2, data dir not created. A spawned discover of built `dist/mcp/main.js` against a temp
  `CUSTOMER_FINDER_HOME` (file secret backend) in both eras: 13 tools, every read tool answered, injected
  `</untrusted_data>` escaped in the text block, the data dir untouched until the first call, one stderr line.

**Not done here (by plan):** write tools and caps (MS21c); plan tokens, consent, egress tools and operations, and the
stdio contract test T-MCP-23 (MS21d); README / privacy / CHANGELOG, and keychain / CI timings (MS21e). Open: the §16
ruling-2 decision above.

## MS21c — (A05) MCP local write tools, caps, paths

Spec: [`docs/spec/amendment-A05-mcp-server.md`](spec/amendment-A05-mcp-server.md) §4, §5, §6, §7.5, §8.2, §9, §11
T4 / T6 / T10, §14 (T-MCP-19, -21, -26), §15 MS21c, §16 (D051–D059, D061, D062). Branch `feat/mcp-server`. No new
dependency. Plan tokens, consent, the egress tools and the rest of the operation machinery stay MS21d.

**What was built**

- **The 19 local write tools (§8.2, `src/mcp/write-tools.ts`)**, listed after the 13 read tools in this order:
  `prospects_set_status`, `prospects_create`, `prospects_update`, `notes_append`, `notes_replace`, `contacts_add`,
  `contacts_update`, `contacts_remove`, `contacts_set_primary`, `outreach_save`, `outreach_update`, `outreach_mark`,
  `prospects_merge`, `prospects_trash`, `prospects_restore`, `records_promote`, `csv_import`, `export`,
  `operation_cancel`. Annotations exactly per §8.2: `readOnlyHint` and `openWorldHint` false everywhere;
  `destructiveHint` on `notes_replace`, `contacts_remove`, `prospects_merge`, `prospects_trash`; `idempotentHint` on
  `prospects_set_status`, `prospects_update`, `notes_replace`, `contacts_update`, `contacts_set_primary`,
  `outreach_update`, `operation_cancel`. Every tool: strict zod input → compact 2020-12 JSON Schema, an
  `outputSchema` (success + error branch), the §5 envelope, the shared redaction and output-schema check.
- **Access (§4, D051).** `McpShell.write(fn)` = a lease on the shared write slot per call (lock per call, shared by
  parallel calls, `operation_busy` exit 4 with pid + mode from another holder). Read Apps for `export`, the
  `prospects_merge` dry run and the `csv_import` dry run; no App for `operation_cancel`.
- **Batches (§5).** One runner (`batch()`): per item its own service call (each service call is its own transaction),
  results `{index, ok: true, value} | {index, ok: false, error: {kind, message, fields?, details?, exitCode,
  httpStatus}}` in input order + `succeeded` / `failed`; `isError` only for a whole-call failure (invalid arguments,
  over the cap, a rolling limit, a busy lock, an exception outside the items). `batchSchema(value)` in `schemas.ts`.
- **Agent marking (§9.1, §9.3, §9.6).** Every write passes editor `agent` (patch `field_sources`, `appendNote`, the
  notes replace, merge) and `createdVia: "agent"` (contacts add, outreach save, prospects create); `evidenceUrl` per
  item on `prospects_update` / `prospects_create` through MS21a's patch / create options. `outreach_save` saves
  `origin: "manual"`, status `drafted`, with the service's contact snapshot; `promptVersion` optional.
- **Per-call caps (§8.2).** `ToolSpec.cap {path, max}`, checked in `register()` before argument parsing: more entries
  than the cap → `validation`, exit 2, `fields[0].path` = the array (`items`, `ids`, `contactIds`, `recordIds`),
  `details {max, got}`, nothing opened. The zod arrays carry the same `.max()` so the listed schema says `maxItems`.
- **Rolling limits (§11 T4 / T10, D058; `src/mcp/limits.ts`).** Per McpShell process, on the shell clock (the test
  hooks' clock when set — FakeClock — else `Date.now()`): 600 tool calls per rolling minute over every tool, counted
  at entry in `register()`; 200 destructive items per rolling hour over trash / merge (not dry runs) /
  contacts_remove / notes_replace. Past either: `validation`, exit 2, message `call-rate limit reached` /
  `destructive-change limit reached`, `details {limit, windowMs, retryAfterMs}` (+ `requested` for the destructive
  cap).
- **Paths (§11 T6, D059; `src/mcp/files.ts`).** `export` writes only `<dataDir>/exports/<filename>`: the basename
  regex `^[A-Za-z0-9._-]{1,100}\.(csv|json)$` (`.csv` for `*_csv`, `.json` for `*_json`), the folder created `0700`
  (chmod after mkdir, POSIX), files `0600`, `O_EXCL` without `overwrite` (an existing file → `conflict`), `O_NOFOLLOW`
  where the platform has it, a symlink in the target's or the folder's place always refused, and `<file>.ATTRIBUTION.txt`
  beside a CSV when the export notice asks for it — the CLI's `writeExport` rule over the same `ExportService` body
  and notice. Returns `{file, bytes, attributionFile, warning}`; the share-alike warning is also in the envelope
  `warnings`. `csv_import` checks the path like the CLI (`path.resolve`, exists, a regular file, ≤ 50 MiB =
  `CSV_MAX_BYTES`) before any App opens; the service parses it as CSV only.
- **csv_import as an operation (§7.5).** Dry run (default `true`, read App): the service preview (first 20 rows,
  encoding, delimiter, headers, suggested / saved mapping, previous import), the effective mapping, the dedupe
  matches and warnings (unmapped `name`, unknown `type`, "Dry run — nothing was imported"). Commit (write slot):
  `CsvImportService.commit` → the existing `csv_import` operation; the call `lease.hold()`s the slot for the run and
  waits up to `waitMs` (default 25 000, max 100 000; `0` returns at once). Finished → `{dryRun: false, operation:
  OperationState}` with the report and the value; still running → `status: "running"` + `operationId` (poll with
  `operation_get`). A failed / cancelled operation is `isError` of the report's error kind with `operationId` and
  `details.operation` (§6). Cancelling the starting call cancels the operation.
- **The operation table (`src/mcp/operations.ts`, the MS21d hook).** `McpShell.operations`: `track()` (with the
  slot-hold release on settle), `wait(id, waitMs, signal)`, `get`, `cancel`, `cancelAll` (shutdown), progress tail
  (last 10 events, captured at settle so they outlive the App), finished entries kept 1 h / at most 50, running ones
  never dropped. `operation_get` now reads it (unknown → `not_found` "… plan again", as before); `operation_cancel`
  cancels through it and returns the state (a finished operation's final state: idempotent). MS21d registers the
  egress operations in the same table and adds plan tokens, consent, `followUpPlanToken` and `notifications/progress`.
- **Service hooks (allowed by the ring rules: services stay free of node:fs).** `ContactsService.add(…, {sourceUrl})`
  (§8.2 `contacts_add`: a valid http(s) URL ≤ 2 000 characters, website normalisation, else 422 on `sourceUrl`;
  exported `contactSourceUrl`) and `PipelineService.create(…, {editor})` (below, interpretation 3).
- **`plan` / T3 unchanged in code**, but now also covers agent-created prospects: their given fields carry
  `field_sources = "agent"`, so `plan contacts_find` flags a planted website (tested).
- `SERVER_INSTRUCTIONS` gained one sentence on the batch shape; `docs/architecture.md` names the shell's file edge.

**Files.** New: `src/mcp/{write-tools,limits,operations,files}.ts`, `test/mcp/{write-tools,limits,files}.test.ts`.
Changed: `src/mcp/{server,shell,tools,schemas,envelope}.ts`, `src/services/{contacts,pipeline}/index.ts`,
`test/testkit/mcp.ts` (`writeCsvList`, `everyWriteCall`, `runWriteSequence`), `test/mcp/{protocol,egress,lock,
process}.test.ts`, `docs/architecture.md`.

**Tests (offline; testkit; in-process harness unless noted).**

- `write-tools.test.ts` (11): a happy path and the main refusal of every tool, every result validated against the
  advertised `outputSchema` with the text block equal to `structuredContent` (T-MCP-08 extended); partial failures
  not `isError`, item schema errors whole-call; **T-MCP-26** (`prospects_create`: `created_via` agent,
  `field_sources` agent, evidence `page` / `agent`, a dedupe hit → per-item `duplicate` + `details.existingId`, the
  T3 plan warning); `prospects_update` (name overwrite with the source name still on the record link and
  `records_search`, field_sources agent / removed on clear, evidence, ODbL attribution, `status` / `notes` refused);
  notes (separator, 10 000 refusal, destructive count); contacts (agent rows, `sourceUrl`, duplicate, detached
  drafts, redacted secret in a note); outreach (snapshot, SM3 refusals); merge (dry run on a read App, uncounted;
  loser trashed; refunds); trash / restore; `records_promote` (duplicate + existingId); `csv_import` (dry run
  default, commit as an operation, slot released after, re-import → `needs_confirmation`), `waitMs: 0` → running
  handle → `operation_get` → succeeded, `operation_cancel` idempotent / `not_found`, an immediate cancel of a running
  import (cancelled or — if it already won the race — succeeded; never left running).
- `limits.test.ts` (5): **T-MCP-19** — every batch tool one over its cap → whole-call validation with the array path,
  no data dir / no slot opened, and at the cap the call runs; the rolling destructive cap on FakeClock (25 trashed +
  170 earlier → 10 more refused with the exact `retryAfterMs`, nothing written, 5 fit, every destructive tool
  refused at 200, dry-run merge and non-destructive writes still run, the window slides after an hour, failed items
  cost nothing); the call-rate cap (an argument error and a read count, the 601st call of any tool refused with the
  exact `retryAfterMs`, refusals not recorded, the window slides); `McpLimits` and `OperationTable` units.
- `files.test.ts` (3): **T-MCP-21** — export paths, `0700` / `0600`, no overwrite / overwrite, attribution file and
  warning for OSM values, none with `excludeOsm` / for contacts / for JSON, BOM, `prospect_json`; 12 bad filenames
  and 5 bad combinations refused, nothing written outside; symlinked file and symlinked folder refused (POSIX);
  `csv_import` missing file / directory / a sparse 50 MiB + 1 file (both dry run and commit) refused, dry run by
  default with exactly 20 preview rows and no later row in the result, the commit result carrying no file content.
- `lock.test.ts` (+2): **T-MCP-06 at tool level** (every writing call of all 17 slot-using tools while a live `serve`
  holder owns the lock → `operation_busy`, exit 4, 409, `{pid, mode}`, the busy message; export, the dry runs and
  `operation_cancel` still work; nothing written; the lock never taken); **T-MCP-07 at tool level** (six parallel
  write calls → one write-App open, refs 0 and the lock released afterwards, a CLI write can take the lock between
  calls).
- `egress.test.ts`: **T-MCP-13 extended** — the 24-call write sequence covering all 19 write tools under the
  disallow-all MockAgent + resolver spy with providers configured, in `ask` / `allow` / `off`: zero dispatches, zero
  lookups, no LLM built; **T-MCP-02** now also runs the write sequence on the real adapters (no socket, lookup or
  fetch).
- `protocol.test.ts`: **T-MCP-04** order / annotations for all 32 tools and the size measurement below; **T-MCP-20**
  still passes — the generic word filter now allows the two §8.2 names that contain such a word (`prospects_restore`,
  `contacts_remove`) and checks `backup_restore`, `datasets_remove`, `osm_remove`, `import_undo`, `outreach_delete`
  are absent; **T-MCP-22** runs over the new schemas unchanged (green).
- `process.test.ts` (built dist): **T-MCP-03** now drives all 32 tools (the write sequence included) and still sees
  JSON-RPC only on stdout and the one start line on stderr.

**Interpretations**

1. *Item schema errors fail the whole call.* "Invalid envelope" is read as "the arguments do not match the advertised
   input schema": one item with a wrong enum or an unknown key makes the call a `validation` error
   (`fields[].path` = `items.3.status`), nothing written. Service refusals (bad email, unknown type, 404 / 409,
   duplicates) are per item. An unexpected exception inside one item is that item's `internal` error.
2. *Per-item values* are compact on purpose (every result is read by the client's model): `{id, status}` for status,
   `{prospect: ProspectSummary}` for create, `{prospect, changed: field[]}` for update (only fields that really
   changed; an evidence-only item `fields: {}` + `evidenceUrl` is allowed), `{id, notesLength}` for both notes tools
   (never the note text), full `ContactRow` / `OutreachRow` for contacts / drafts (the agent sees the stored snapshot
   and `createdVia`), `{contactId, detachedDrafts}` for removal, `{id, status, sentAt}` for marks, the `MergeReport`
   for merges, `{id}` for trash / restore, `{recordId, prospectId}` for promotion.
3. *`prospects_create` marks its values as agent-set.* `PipelineService.create` gained an `editor` option: when given,
   every given non-null sourced field gets `field_sources[f] = editor` (the MCP shell passes `agent`; the CLI and web
   pass nothing, so manual creates keep `{}` as before). Without it an agent could plant a website through
   `prospects_create` that `plan contacts_find` would not flag (§7.4, §11 T3), and a merge would carry it unmarked.
4. *Dry runs use read Apps.* The `prospects_merge` dry run and the `csv_import` dry run open a read App, like the CLI's
   `merge --dry-run` / `import csv --dry-run`, so they work while `serve` runs and never take the lock. §8.2 lists
   `w` / `w/op` for those tools; the writing forms do use the slot.
5. *Destructive accounting.* A destructive call reserves all its items before the slot is touched (parallel calls
   cannot overshoot together) and gives back the failed ones after the batch; a refusal (busy lock included) gives
   back everything. Refused calls are not recorded in either window, so `retryAfterMs` is exact. Calls that fail
   argument validation count toward the call rate (they reached the server); a call refused by the rate limit does not.
6. *`csv_import` arguments.* `mapping` (a saved mapping's name) and `map` (`{field: column}`) combine as in the CLI
   (`--mapping` then `--map` overrides), so §8.2's `mapping? | map?` is read as "either or both"; `type` and
   `typeColumn` are exclusive (the CLI's usage error → `validation`). A re-import of the same file is
   `needs_confirmation` (exit 2) with `details.previousRunId` until `confirmReimport: true` (the CLI's question). The
   operation value caps `created` / `merged` at 200 ids (`idsTruncated`); the report counts are complete. A relative
   `path` resolves against the server's working directory, as the CLI's does against its own.
7. *Operations before MS21d.* The task allowed a minimal waiting helper; a handle that `operation_get` cannot read
   would be useless to the agent, so the shell got the minimal §7.5 table now and `operation_get` reads it.
   `operation_cancel` returns the `OperationState` (a finished one unchanged, so repeated cancels are idempotent);
   `operation_get` on a failed / cancelled operation is `isError` (§6), with the state in `details.operation`.
8. *Export details.* Files are `0600` (the CLI writes with the umask; the folder is `0700` either way). Contacts CSVs
   never carry the ODbL notice and JSON exports never get an `.ATTRIBUTION.txt` (both CLI parity: the JSON envelope
   carries its attribution). `bom` is refused for JSON, `excludeOsm` for `contacts_csv`, `prospectId` outside
   `prospect_json`. Both targets (file + attribution) are checked before either is written. The envelope
   `attribution` lists the export's sources (JSON: the envelope's; CSV: the exported prospects' record links and
   `field_sources`).
9. *T-MCP-20's word filter* would forbid `prospects_restore` and `contacts_remove`, which §8.2 itself lists; the test
   allowlists exactly those two and adds the specific D056 names.
10. *Small schema choices:* `contacts_update` / `outreach_update` / `outreach_save` need at least one field (or subject
    or body); a contact's name cannot be cleared; optional strings accept `null` (agents send it); string caps mirror
    the HTTP routes (subject 1 000, body 50 000, notes 10 000, contact fields 300 / 100, promptVersion 40).

**Measurements**

- *`tools/list`, 32 tools (D062).* Wire (the JSON-RPC result message): **125 046 bytes ≈ 31.3k tokens**, of which
  output schemas are 98 825 bytes (79 %). **Model-facing part (name + description + inputSchema): 19 898 bytes ≈ 5.0k
  tokens** — 8 233 for the 13 read tools, 11 665 for the 19 write tools. Under the ~8k-token (≈ 32 KB) budget D062
  applies to the model-facing part, so no folding. (MS21b's projection of 120–135 KB wire for 37 tools holds.)
- *Write calls, built `dist/mcp/main.js` over stdio, temp `CUSTOMER_FINDER_HOME`, file secret backend:* the first
  call 72 ms (module load + first open), every later write call **5–11 ms** round trip including the write-App open,
  the lock take and release; a 2-row `csv_import` commit 18 ms; the whole 15-call session 462 ms.

**Verification**

- `pnpm check`: biome clean, both `tsc` passes clean, **670 passed, 4 skipped** (MS21c start: 648 + 4; +22 tests).
- `pnpm build`: green; `dist/mcp/{write-tools,limits,operations,files}.js` present.
- Manual run of built `dist/mcp/main.js` against a temp `CUSTOMER_FINDER_HOME` (seeded in-process with an in-memory
  keyring, then the file secret backend; the OS keychain and `~/.local/share/customer-finder` untouched) over a raw
  2025-era JSON-RPC exchange: 32 tools listed; prospects_create (1 created + 1 duplicate item), prospects_update,
  notes_append, contacts_add, outreach_save, set_status, trash, restore, a merge dry run, csv_import dry run and
  commit, export (written; the same name again → `conflict`; `../escape.csv` → `validation`); `prospects_get` showed
  `field_sources {main_email: agent, notes: agent}`, the contact and the draft with `created_via` agent; exports
  folder mode `700`; stdout JSON-RPC only; stderr the start line only; exit 0 on stdin EOF; no lock left behind.

**Not done here (MS21d / MS21e):** plan tokens, consent (MRTR + legacy shim), the five egress tools and their
operations in the table, `followUpPlanToken`, `notifications/progress`, the full T-MCP-18 (cancelling the starting
call is implemented but not driven end to end through a client-side cancel), T-MCP-23 / -24 contract tests (MS21d);
README / privacy / CHANGELOG, install-check stdio step, keychain / CI timings (MS21e).

## MS21d — (A05) MCP egress: plan tokens, consent, egress tools, operations

Spec: [`docs/spec/amendment-A05-mcp-server.md`](spec/amendment-A05-mcp-server.md) §1 V3 / V6–V8, §6, §7 (all), §8.1,
§8.3, §11 T2 / T3 / T7 / T10, §14 (T-MCP-13…18, -23, -24), §15 MS21d, §16 ruling 1 (D052, D055, D056, D060).
Branch `feat/mcp-server`. No new dependency (`@modelcontextprotocol/server` 2.4.0; `@modelcontextprotocol/client`
2.4.0 dev only). The web UI edit fields and merge dialog are not part of this milestone.

**What was built**

- **Plan tokens (§7.2, spec-R268; `src/mcp/tokens.ts`).** `plan` mints `pln_` + 22 base64url characters (128 CSPRNG
  bits) when egress is not `off`, and returns `planToken` + `expiresAt`. `PlanTokenStore` (on `McpShell`, so it
  outlives the per-connection `McpServer`s) keeps the plan input, the normalised request the tool will run, the
  plan, the opt-in / endpoint fingerprint and the tool binding; expiry = shell clock + 10 min (FakeClock in tests);
  ≤ 64 live (expired evicted first, then the oldest). `peek()` during a consent round, `take()` only when execution
  starts (after consent). Unknown / expired / used / another tool's token → `not_found` "… plan again" (§6); the
  foreign case says which tool it was issued for. `--egress off`: `plan` still works, `planToken` / `expiresAt`
  `null`, the warning says egress is off.
- **Drift check (§7.2; `planDrift`).** `computePlan(app, input, egress)` (`src/mcp/plan.ts`) now returns `{plan,
  request, fingerprint}` and runs again on the write slot's App right before the operation starts (and on a read App
  before asking the human, so a stale plan is never put to them). A new host, a larger `maxRequests` (or `null` =
  unbounded where it was bounded), a larger estimate field, or a changed fingerprint (LLM provider / base URL,
  search provider / cx, Nominatim endpoint, OSM extract base URL, Overpass mode / endpoint / acknowledgement, NPI
  opt-in, every source's enabled / opted-in) → `conflict` "the plan changed — plan again (<what>). Nothing was sent."
  with `details.drift`; the token is spent. Fewer or smaller destinations pass.
- **The five egress tools (§8.3, spec-R270; `src/mcp/egress-tools.ts`)**, listed after the 19 write tools: `geocode`,
  `discover`, `contacts_find`, `datasets_import`, `osm_import`. Input exactly `{planToken, waitMs?}` (T-MCP-20 checks
  it), so no argument can reach a D056 exclusion. Annotations: `readOnlyHint` false, `openWorldHint` true,
  `idempotentHint` on `geocode` only, `destructiveHint` false. They run the existing operations — `app.resolve`,
  `discovery.run` (sources mode only, `confirm: true` folded in: the consent covers `budgets.confirmAboveCalls`, and
  the plan warns when the estimate is above it), `contacts.find`, `datasets.importDataset`,
  `datasets.importOsmRegion` — with the write slot held through the operation (`lease.hold()`, released at settle).
  Not listed with `--egress off`.
- **Consent (§7.3, spec-R269).**
  - `ask` (default), plan with ≥ 1 destination: the call returns an MRTR `InputRequiredResult` with one form
    elicitation (`inputRequests.consent`); `message` = the plan summary (each host, purpose, request cap, what it
    receives — the exact location text, the `network.contact` User-Agent, the agent-set website warning — then
    "Accept: … / Decline: nothing is sent"); `requestedSchema {type: "object", properties: {}}`, so `action: "accept"`
    IS the consent whatever the content. Decline / cancel → `cancelled` exit 130 "Declined — nothing was sent"; no
    answer at all → `cancelled` "No answer to the consent question — nothing was sent".
  - `requestState`: `createRequestStateCodec` with a per-process 32-byte random key on `McpShell`, `ttlSeconds` 600,
    sealing `{tool, planToken, callToken}`; every `McpServer` passes `shell.consent.verify` as
    `ServerOptions.requestState.verify`, so a tampered / expired / foreign-key state is JSON-RPC -32602 from the SDK
    seam before any tool code runs. The tool additionally checks that the state belongs to this tool and this call's
    token (a genuine state replayed into another call → `validation`).
  - A client without form elicitation (2026-07-28: the request's `_meta` client-capabilities envelope; 2025-era: the
    `initialize` capabilities) → `needs_confirmation` exit 2 "this client cannot ask you — restart with --egress
    allow, or run the CLI", `details {plan, consent}` (the full plan and the consent text, ruling 1); nothing sent.
  - `allow`: the valid token is the confirmation. A zero-destination plan needs the token only (any mode).
  - `inputRequired.legacyShim: true` (explicit; the default): on 2025-era connections the same `InputRequiredResult`
    goes out as a real `elicitation/create` — one consent code path for both eras.
- **Second consent round (§7.3 end).** A dataset / OSM import that settles `needs_confirmation` (the HEAD size above
  `datasets.maxDownloadBytes`) mints a follow-up token (same tool, same request, the size message, re-run with
  `confirm: true`). `ask` + a client that can ask: a second elicitation in the same call (its `requestState` binds
  the follow-up token and the call's original token; decline → `cancelled` "Declined — the download was not
  started"). `allow`, or an import that outlived `waitMs` and was finished by `operation_get`: `status:
  "needs_confirmation"` + `followUpPlanToken`, which the same tool accepts once (in `ask` mode it asks again, with
  the size).
- **Operations (§7.5, D055, spec-R271; `src/mcp/operations.ts`).** The MS21c table now tracks the egress operations
  too: `waitMs` default 25 000, max 100 000, min 0 (`WaitMsSchema`, shared with `csv_import` / `operation_get`);
  finished in time → the final `OperationState` (report + value), else `{operationId, status: "running",
  progress}`; failed / cancelled are `isError`. Cancelling the call that started an operation (the client's
  `notifications/cancelled` → the handler's abort signal) cancels the operation while that call is waiting;
  cancelling an `operation_get` only stops its wait. Finished entries 1 h / ≤ 50, running never dropped. At settle
  the table computes the result attribution (the App is still open) and, for imports, the follow-up token.
- **Progress.** Only a request carrying `_meta.progressToken` gets `notifications/progress` (`ctx.mcpReq.notify`),
  fed from `app.ops.subscribe` while that request waits (the egress call, `operation_get`, `csv_import`):
  `progress` = the event's `seq`, `message` = the step name plus the event's *numeric* data only (`fetching i=2
  n=7`) — never a URL, name, place or region string.
- **Results (§5).** `geocode`: `{candidates: Resolved[], attribution}` and the envelope's Nominatim / OSM ODbL
  attribution; `discover`: `{runId, prospectIds, …}` with the attribution of the saved prospects' records (ODbL for
  OSM-backed); `contacts_find`: contacts come from the prospect's own pages — no licence attribution, value listed
  as untrusted; imports: the imported source's attribution (`exporter.attribution`). Every egress result lists
  `/value`, the progress data and the report's step / warning / error messages as untrusted.
- `docs/architecture.md` names the egress tools, the tokens and the consent key.

**Files.** New: `src/mcp/{tokens,egress-tools}.ts`, `test/mcp/{consent,operations,contract}.test.ts`. Changed:
`src/mcp/{plan,operations,server,shell,tools,write-tools}.ts`, `test/testkit/mcp.ts` (elicitation handler and
recording, wire log, `NOMINATIM_FIXTURE` / `stubNominatim`, `ok` / `planToken` / exported `toolCall`),
`test/mcp/{protocol,tools,egress,process}.test.ts`, `docs/architecture.md`.

**Tests (offline: harness MockAgent with a disallow-all default + resolver spy, or 127.0.0.1 stubs). Era per test.**

- T-MCP-14 (`consent.test.ts`, modern): format, single use, expiry on FakeClock (valid at 10 min − 1 ms, gone at
  10 min), tool binding, drift after an endpoint change / an NPI opt-in / an agent-replaced website (`conflict`,
  zero attempts, no LLM built), the 64 cap (through the tool and on the store: expired first, then oldest), and
  `planDrift` unit cases.
- T-MCP-15 (modern + legacy): accept (content `{}`) runs exactly the planned request once; one form elicitation with
  the empty schema and the location text / host / `network.contact`; decline and cancel → `cancelled`, nothing sent,
  token spent. Tampered `requestState` (flipped MAC, forged body, garbage) → -32602 (modern, manual MRTR via
  `callTool(…, {allowInputRequired: true})`); a genuine state replayed with another token → `validation`.
- T-MCP-16 (modern + legacy): no elicitation capability → `needs_confirmation` + plan + consent text, nothing sent,
  token kept; zero-destination discover runs on the token alone. `off`: plan without a token; the list half (no
  egress tool) stays in `protocol.test.ts`.
- T-MCP-17 (modern): `allow` against a 127.0.0.1 Nominatim stub configured as `location.nominatimEndpoint`: the plan
  names `127.0.0.1:<port>` and `the location text "Emporia, KS"`; the stub saw exactly the planned path with the
  `(+owner@shop.example)` User-Agent; no elicitation. The same plan in `ask` (declined) names text and host.
- Second consent round (modern + legacy for `ask`): HEAD announces 2 MB over a 1 MB cap → second elicitation with
  the size, accept → one GET and an imported extract with ODbL attribution; declined → no GET; `allow` →
  `followUpPlanToken` (tool-bound, single use) → GET; an import finished by `operation_get` → `followUpPlanToken`,
  then asked again with the size.
- T-MCP-18 (`operations.test.ts`, modern): `waitMs: 0` handle with the slot held → `operation_get` finishes it with
  value + attribution, slot released; `waitMs` bounds; client-side cancel of the starting call (`notifications/
  cancelled` on the wire) → operation `cancelled`, slot released; cancelling an `operation_get` leaves it running;
  progress notifications only with `onprogress` (a progressToken), messages numeric-only; the table bounds (50 / 1 h /
  running kept) and the follow-up / attribution hooks on FakeClock.
- T-MCP-13 extended (`egress.test.ts`, modern): every egress tool, `ask` and `allow`, with no token / an unknown token /
  another tool's token, and in `ask` with a non-eliciting and a declining client: zero dispatches, zero DNS lookups,
  no LLM built.
- T-MCP-08 extended (`consent.test.ts`): running, succeeded, `not_found`, `validation`, `needs_confirmation` results of
  `geocode` validate against its listed output schema; text block = structuredContent.
- T-MCP-23 (`contract.test.ts`, **2026-07-28**, stdio): the SDK `Client` + `StdioClientTransport` spawns the built
  `node dist/cli/main.js mcp` against a temp `CUSTOMER_FINDER_HOME` (file secret backend selected in-process first;
  in-memory keyring) whose Nominatim endpoint is a 127.0.0.1 stub: prospects_list → contacts_add → outreach_save →
  plan(geocode) → geocode; the client's `elicitation/create` handler is asked once (the MRTR round is driven by the
  client SDK) before the stub saw anything; then exactly one request; a declined run sends nothing; stderr = the
  start line only.
- T-MCP-24 (**2025-era**, stdio): (a) the same SDK flow with `versionNegotiation: {mode: "legacy"}` — the TS client
  *can* be forced into the legacy era, and the shim sends a real `elicitation/create`; (b) a raw JSON-RPC client in
  the Hermes shape (`initialize` with `capabilities.elicitation = {}`, answering `{action: "accept", content: {}}`):
  the stub had 0 requests when the server asked, 1 after; declined → `cancelled`, still 1; every stdout line
  JSON-RPC; exit 0 on stdin EOF.
- Updated: T-MCP-04 (37 tools in §8.1 → §8.2 → §8.3 order, egress annotations; `--egress off` lists 32), T-MCP-20
  (egress input keys exactly `planToken`, `waitMs`; no plan property named mode / endpoint / provider / optIn /
  enabled), T-MCP-22 (`planToken` / `followUpPlanToken` are opaque handles, not secrets), T-MCP-03 (all 37 tools over
  stdio; the egress ones refused without a token, stdout clean), the `plan` tool test (token + `expiresAt`).
- Era coverage summary: the in-process harness defaults to the modern era; consent accept/decline, no-elicitation
  and the second round run in both; stdio contract: T-MCP-23 modern, T-MCP-24 legacy (SDK + raw). Hermes (python
  `mcp` 2.0.0, `protocol: auto` = legacy-first) takes the 2025-era path that T-MCP-24 (b) reproduces; on a
  2026-07-28 connection that client raises on `InputRequiredResult`, so Hermes must stay on its default — nothing to
  code here (MS21e docs).

**Interpretations**

1. *Decline spends the token.* One token = one human decision: decline / cancel / no answer discard it ("plan again"
   to ask again), so an agent cannot re-ask the same plan in a loop. A `needs_confirmation` refusal (client cannot
   ask) does *not* spend it — the human may restart the server with `--egress allow`. A drift refusal spends it.
2. *Drift is checked twice in `ask` mode* — before the question (so the human never consents to a stale plan) and
   at execution on the write App — and once in `allow` mode. The fingerprint is a JSON of the opt-ins and endpoints
   that decide destinations; secrets are not part of it (a changed key does not change where data goes).
3. *`requestState` binds `{tool, planToken, callToken}`*, not just `{tool, planToken}`: `callToken` is the token the
   agent passed in this call (equal to `planToken` for the first round, the original token for the size round), so
   a state cannot be replayed into another call even before its TTL.
4. *Form elicitation capability.* `elicitation.form` present, or a bare `elicitation: {}` (pre-mode clients, Hermes)
   counts as form; `{url: {}}` alone does not.
5. *Zero-destination plans* (e.g. sources-mode discover over imported records with enrichment off) run on the token
   alone in every mode, but still re-check drift.
6. *`discover` with `confirm: true`*: the CLI's "confirm above `budgets.confirmAboveCalls`" question is answered by
   the §7.3 consent; the plan carries a warning naming the threshold so the human sees it in the consent text.
7. *Cancelling the starting call* cancels the operation only while that call is still waiting; after it returned a
   handle, `operation_cancel` is the way (there is no request left to cancel).
8. *Second round in `ask` mode after `operation_get`*: `operation_get` cannot elicit on behalf of the tool, so it
   returns `followUpPlanToken`; calling the tool with it asks the size question (consistent with `allow`).
9. *Operation kinds* are the service's: `geocode`, `discover`, `find_contacts`, `dataset_import` (both imports).
10. *Progress `progress` value* is the event sequence number (monotonic, as the spec requires); no `total` — the
    operations do not know one up front.

**SDK observations (2.4.0)**

- *Capabilities per era.* 2026-07-28: per request, in `ctx.mcpReq.envelope[CLIENT_CAPABILITIES_META_KEY]` (the
  request's `_meta` envelope; nothing session-wide). 2025-era: `server.server.getClientCapabilities()` from
  `initialize`. These are the same views the SDK's own capability gate uses; the factory's `ctx.era` tells which.
- *Legacy shim* (default on, kept explicit): a handler returning `inputRequired(...)` on a 2025-era connection makes
  the server send `elicitation/create` on the same request and re-enter the handler with `inputResponses` filled;
  `requestState` round-trips internally. On modern connections the client SDK's MRTR driver fulfils the
  `inputRequests` through the same `elicitation/create` handler locally (no server→client request on the wire);
  `callTool(…, {allowInputRequired: true})` returns the raw `InputRequiredResult`.
- *`requestState.verify`* runs before the handler on every request carrying `requestState`; a throw → JSON-RPC
  -32602 whose message names `requestState`. It verifies authenticity / TTL only — binding to the call is the tool's
  job (interpretation 3). Because `serveStdio` creates an `McpServer` per connection (and per discarded
  `server/discover` probe), the codec key must live in the process-wide shell.
- *Progress*: the token is `ctx.mcpReq._meta?.progressToken`; `ctx.mcpReq.notify` sends
  `notifications/progress` related to the request. The SDK client sets a token only when `onprogress` is given.
- *Cancellation*: a client `AbortSignal` sends `notifications/cancelled`; the server aborts `ctx.mcpReq.signal`.

**Measurements**

- *`tools/list`, 37 tools (D062).* Wire: **146 968 bytes ≈ 36.7k tokens** (output schemas 116 459 bytes, 79 %) —
  above MS21b's 120–135 KB projection because each egress output schema carries the full `OperationState` with its
  value schema. **Model-facing (name + description + inputSchema): 23 158 bytes ≈ 5.8k tokens** — 8 374 read (the
  `plan` description grew), 11 678 write, 3 106 egress. Under D062's ~8k-token budget: no folding.
- *Built dist over stdio, temp `CUSTOMER_FINDER_HOME`, file secret backend, 127.0.0.1 Nominatim stub (manual):*
  2025-era / ask: `initialize` 496 ms (CLI spawn → server spawn → module load), `tools/list` 6 ms, `plan` 24 ms,
  `geocode` including the `elicitation/create` round 33 ms; 2026-07-28 / allow: `server/discover` 482 ms, `tools/list`
  6 ms, `plan` 23 ms, `geocode` 24 ms. One stub request per run; stdout JSON-RPC only; stderr the start line; exit 0.

**Verification**

- `pnpm check`: biome clean (256 files), both `tsc` passes clean, **697 passed, 4 skipped** (MS21c: 670 + 4; +27).
- `pnpm build`: green; `dist/mcp/{tokens,egress-tools}.js` present; the contract tests run against it.
- Manual run above (`node <scratch>/ms21d-manual.mjs <repo>`): both eras, both modes, geocode succeeded once each.

**Not done here (MS21e):** README / privacy / CHANGELOG (incl. the Hermes `protocol` note), install-check stdio step,
keychain / CI timings; the web UI edit fields and merge dialog.

## MS21e — (A05) Web UI additions, docs, install-check

Spec: [`docs/spec/amendment-A05-mcp-server.md`](spec/amendment-A05-mcp-server.md) §3, §4, §7.3, §9.1–§9.5, §10 (the
web UI line), §12 (install-check step), §13, §14 (T-REL-03 ext.), §15 MS21d (web part) + MS21e (D049–D062). Branch
`feat/mcp-server`, three commits (`MS21d: web UI …`, `MS21e: docs …`, `MS21e: install-check …`), not pushed. No new
dependency; nothing under `src/mcp` changed.

**What was built**

- **Web UI (MS21d web part; `web/src/views/prospect-actions.tsx`, wired into the prospect detail).**
  - *Edit details* (spec-R275): a form for name, location, address, website, e-mail, phone and description, opened
    from the detail. Only changed fields are sent to `PATCH /api/v1/prospects/:id`; an emptied field is sent as
    `null`. The server's `fields[].path` errors are shown under their field (`Field` gained an `error` prop, the input
    gets `aria-invalid`), the general message as an alert; the button re-enables; "Saved" stays after the form closes.
  - *Append a note* (spec-R276): `POST …/notes/append {text}`, never a PATCH of the whole note; "Note added" on
    success; the notes field shows the server's joined text.
  - *Merge into…* (spec-R278): a panel in the detail. Find the prospect to keep by name / place / notes text or
    `#id` (the open prospect and trashed ones are never offered); choosing one runs `POST /api/v1/prospects/<keep>/merge
    {mergeId, dryRun: true}` and shows the preview — contacts / drafts / search results / record links moved (with the
    contacts folded into existing ones), the fields filled on the keeper, the conflicts (`keeps “…”, drops “…”`) and
    the report's warnings (the restore notice). Only the button "Merge into <keeper>" runs `dryRun: false`; the modal
    then opens the kept prospect (new optional `onOpen` prop; the Prospects and Discover views pass it).
  - *"Added by an agent"* (spec-R277): `AgentBadge` for `createdVia: "agent"` on the prospect (detail badges and list
    rows), contacts and drafts. A manual row an agent created shows it *instead of* "Added by you"; another provenance
    shows both.
  - *Plan destinations* (spec-R279): the Discover plan panel has "Where requests go" (host — purpose; at most N
    requests. Receives: …) and the above-threshold confirmation repeats the list; an empty list says "No request leaves
    this computer for this plan."
  - Styles: `.badge-agent`, `.field-error`, `[aria-invalid]`, `.merge-preview`, `.destinations`. Built bundle
    `index-*.js` 105.68 kB (30.54 kB gzip).
- **Docs.** README: "Use it from an AI agent (MCP)" (what it is; egress modes and what consent looks like; the
  per-call lock limitation; Claude Code `claude mcp add customer-finder --env CUSTOMER_FINDER_HOME=… -- customer-finder
  mcp` and the `--egress allow` variant; the Hermes `mcp_servers.customer_finder` block with `env` and the commented
  `DBUS_SESSION_BUS_ADDRESS`; the `protocol: auto` note; the 13 / 19 / 5 tool table; the D056 exclusions; the link to
  privacy). `docs/privacy.md`: "MCP clients (AI agents)" (stdio, no network listener, nothing opened before the first
  call; no new egress class or host; egress only through the five tools after `plan` and consent; `--egress`
  ask / allow / off; everything a tool returns goes to the agent's model provider; secrets never cross MCP; stderr /
  log vs `privacy.verboseLog`) plus a "Turning things off" line. `docs/architecture.md`: the mcp shell in the
  diagram, the ring with its files (consolidating the MS21b–d notes), a new "Processes and the instance lock" section
  (process table, the in-process lock table of D051, shutdown, `McpShell` state), the agent egress flow, the MCP
  security boundary and `exports/` in the data directory. CHANGELOG: an `[Unreleased]` section above `[1.0.0-rc.1]`
  (Added: MCP server, field edits, note append, outreach add, merge, `created_via`, evidence URLs, plan destinations,
  the dependency; Changed: the busy message, invalid e-mail on manual add; Fixed: the field_sources / licence defect).
- **install-check (§12).** A new step 4 after `--version`, against the *installed* bin with a raw JSON-RPC exchange
  over stdio (no SDK client: the global install does not have it), one process per era: 2026-07-28 `server/discover` +
  `tools/list` with the `_meta` envelope (`protocolVersion`, `clientInfo`, `clientCapabilities`), and 2025-era
  `initialize` + `notifications/initialized` + `tools/list`. It asserts the tools capability, serverInfo
  `customer-finder` at package.json's version (modern: `_meta["io.modelcontextprotocol/serverInfo"]`), 37 distinct
  tools incl. `plan`, `geocode`, `prospects_list`, `contacts_add`, `outreach_save`, every stdout line JSON-RPC 2.0, the
  stderr start line, and exit 0 after stdin closes. The data dirs of the MCP and the `serve` steps first select the
  file secret backend (below).

**Files.** New: `web/src/views/prospect-actions.tsx`, `test/web/a05.test.tsx`. Changed: `web/src/components/{ui,
attribution}.tsx`, `web/src/views/{prospect-detail,prospects,discover}.tsx`, `web/styles.css`,
`test/web/server.test.tsx`, `README.md`, `docs/privacy.md`, `docs/architecture.md`, `CHANGELOG.md`,
`test/release.test.ts`, `scripts/install-check.mjs`, `.github/workflows/ci.yml` (the install-check job's comment
only), this log.

**Tests (offline).**

- `test/web/a05.test.tsx` (happy-dom, scripted API):
  - **T-WEB-13** the edit form: starts from the stored values; changed-only PATCH body incl. `mainEmail`, `mainPhone`,
    `address` and a cleared field as `null`; a 422 `fields: [{path: "mainEmail"}]` shown under Email with
    `aria-invalid`, the alert, the button re-enabled; the corrected save closes the form, keeps "Saved" and shows the
    new values; an unchanged form sends nothing.
  - **T-WEB-14** append: disabled while empty; a 422 shows and re-enables; success posts `{text}` to `notes/append`,
    shows "Note added" and the joined notes; no PATCH sent.
  - **T-WEB-15** merge: search by name (the open prospect and a trashed one not offered; `trashed` not requested) and
    by `#3` (looks the id up); choosing runs only the dry run; the preview lists every count, the folded contacts,
    filled fields, the conflict and the restore warning; the confirmation posts `dryRun: false` (with the CSRF
    header), calls `onChanged` and opens the keeper.
  - **T-WEB-16** spec-R179 / R173 / R170: a late search answer and a late preview answer never overwrite the newer
    ones; a new search clears a shown preview and drops one still in flight; a 409 `operation_busy` on the merge is
    shown and re-enables the button, nothing opens; a hostile conflict value renders as text (no `<img>`).
  - **T-WEB-17** "Added by an agent" on an agent prospect (not "Added by you", the title says AI agent), an agent
    contact, an agent draft and list rows; app rows without it; a web-search row an agent wrote shows both badges.
  - **T-WEB-18** the plan panel and the confirmation list each destination (host, purpose, cap, what it receives);
    an empty list says nothing leaves the computer.
- `test/web/server.test.tsx` **T-WEB-19** (real server, real services, the browser-like fetch through the CSRF /
  Origin middleware): the real `mainEmail` 422 lands under Email and nothing is stored; the corrected edit stores
  email / phone / address with `field_sources` `manual`; append joins with a blank line; the merge preview of the
  real dry run (contact moved, Email / Phone / Address filled, the name conflict, the restore notice) changes
  nothing; the confirmed merge moves the contact, fills the keeper, trashes the loser and opens the keeper; the
  write log is exactly PATCH 422, PATCH 200, append 200, merge 200 (dry run), merge 200.
- `test/release.test.ts` **T-REL-03 (A05 ext.)**: the section `## MCP clients (AI agents)` (anchored heading, the
  text up to the next `## `) contains `stdio`, `no network listener`, `model provider`, `--egress` with `ask` /
  `allow` / `off`, `plan`, "secrets never cross MCP", `privacy.verboseLog`, and every name of `EGRESS_TOOLS` (pinned
  to the five); the README section has the Claude Code command and its `--egress allow` form, the Hermes block,
  `DBUS_SESSION_BUS_ADDRESS`, `protocol: auto`, the `serve` limitation, every tool name of `READ_TOOLS` /
  `WRITE_TOOLS` / `EGRESS_TOOLS`, and the privacy anchor link.
- Mutation checks (restored by content, hashes verified): 13 web mutants — the preview seq guard, changed-only
  fields, field-error capture, excluding the open prospect, the dry-run flag, a new search not clearing a shown
  preview / an in-flight one, the badge ignoring `createdVia` (prospect, contact, draft), the destinations not
  rendered, append as a PATCH, the merge error hidden — **all killed** (T-WEB-13…18). Docs: removing the privacy
  heading, an egress tool name, "No network listener", the Hermes `command:` line or a tool from the README table
  each fails T-REL-03 (A05 ext.); dropping one of the two "model provider" mentions survives (the phrase is still
  there — equivalent). install-check with the expected tool count set to 36 → `FAIL: modern tools/list: 37 tools,
  expected 36`, exit 1.

**Interpretations**

1. *"The edit form gains the new fields"*: the detail had no field-edit form before (status and notes only), so
   MS21e adds one. It offers the fields a person edits by hand — name, location, address, website, e-mail, phone,
   description. Type, calendar feed and the event fields stay on the CLI `edit` / the agent's `prospects_update`, to
   keep the detail uncluttered (spec-R178).
2. *Merge direction.* "Merge into…" is an action of the prospect being merged away: the open prospect is `mergeId`,
   the chosen one the keeper (`:id`), as in the CLI's `merge <keep-id> <merge-id>`. The keeper search is submitted
   (not live), returns at most 20 (`q` matches name, location, description and notes, as the list route does); digits
   or `#digits` also look the id up. The merge panel is inline in the detail, not a nested modal, so Escape keeps
   closing exactly one dialog.
3. *Stale guards.* Searches use `useLoad`'s sequence number; previews have their own sequence, bumped by every choice
   and every new search, so neither an older search nor a preview for a keeper the user moved away from can replace
   what is shown.
4. *Agent badge wording.* The spec's "added by an agent" is written in the UI's label case, "Added by an agent", with
   a title naming the MCP server. Prospects created by an agent's `discover` keep their provenance badge
   (`created_via` stays `app` for discovery-saved rows); the badge marks rows an MCP client *wrote*.
5. *Destinations in the dialog.* The plan panel is the "plan dialog" of §9.5; the above-threshold confirmation lists
   them again so the consent and the destinations sit together.
6. *install-check eras in two processes.* The era is fixed per stdio connection: after `server/discover` the server
   refuses `initialize` (`-32022 Unsupported protocol version: 2025-11-25`, seen while writing the step), so each era
   gets its own `customer-finder mcp` process. Neither exchange calls a tool, so neither opens the database (T-MCP-25).
7. *No keychain in install-check.* "Select the file backend first" is done by a child `node` that imports the
   installed package's `dist/app/container.js` and runs `createApp` with an in-memory keyring (the tests' `test.keyring`
   seam) and `setSecretBackend("file")`, for **both** temp data dirs. Before, the `serve` step started on `auto` and
   probed the OS keychain (a throw-away entry under the temp dir's namespace); now the check never touches the
   keychain on a developer machine or a CI runner. The native `@napi-rs/keyring` module still loads (static import),
   so a broken prebuilt binary would still fail the step. What no longer runs: `serve` on a fresh `auto` data dir (the
   unavailable-keychain start is covered by the BrokenKeyring unit tests).
8. *README placement.* The agent section sits after Quick start; the Hermes `--egress allow` form is shown as a
   comment on `args` to keep the block short.

**§4 keychain-backend timing (task D).** Not measured: the tests, the manual runs and install-check never touch the OS
keychain, and the CI workflow has no step that times it. The file-backend numbers
stand (MS21a: warm read open 1.2 ms median; MS21b in-suite: 1.6–4.0 ms median, this run's `pnpm check` printed median
4.0 ms, p90 9.1 ms over 40 calls with the whole suite in parallel). **Keychain-backend open cost: untested**; it adds
the keychain probe and reads to the first open per App, so it matters for the per-call read Apps and should be timed
on a desktop session before the release.

**Verification**

- `pnpm check`: biome clean (258 files), both `tsc` passes clean, **705 passed, 4 skipped** (MS21d: 697 + 4; +8:
  T-WEB-13…18, T-WEB-19, T-REL-03 A05 ext.). After the web commit alone: 704 + 4.
- `pnpm build`: green (tsc, migrations copy, vite: `dist/web/assets/index-qBVfCGh7.js`, `style-BeikGw_1.css`).
- `node scripts/install-check.mjs` (npm registry, Fedora 44, Node 22.22.3), **PASS** in 22 s:

  ```
  [install-check] packed customer-finder-1.0.0-rc.1.tgz
  [install-check] installed; lifecycle scripts that ran under npm: none
  [install-check] customer-finder --version → 1.0.0-rc.1
  [install-check] mcp (2026-07-28 server/discover): serverInfo customer-finder 1.0.0-rc.1, tools/list 37 tools incl. plan + geocode, 2 JSON-RPC lines on stdout, exit 0 on stdin EOF
  [install-check] mcp (2025-era initialize): serverInfo customer-finder 1.0.0-rc.1, tools/list 37 tools incl. plan + geocode, 2 JSON-RPC lines on stdout, exit 0 on stdin EOF
  [install-check] serve: launch 303 + cf_session, /api/v1/session 200 (http://127.0.0.1:43653)
  [install-check] PASS
  ```

  The seeding was checked separately against the repo build: afterwards `secret status --json` reports `choice` and
  `active` `file`, error `null`.

**Not done here:** the §15 MS21e smoke test with live clients (Claude Code via `--mcp-config` / `--strict-mcp-config`,
Hermes via a temporary entry, against a temp `CUSTOMER_FINDER_HOME`), the full OS matrix via `workflow_dispatch`
(needs a push, which this milestone does not do — the install-check job now also runs the MCP step on macOS and
Windows, untested there), and the keychain-backend timing above. The §16 / D062 tool-budget numbers are unchanged
(wire 146 968 bytes, model-facing 23 158 bytes ≈ 5.8k tokens).


## A05 review fixes (R1–R18)

Independent review of MS21a–e (`a05-review.md`, findings R1–R18); orchestrator rulings per finding, D063 for R3.
Spec: A05 §17 (new), §6 error shape; `docs/privacy.md` (MCP clients) and `CHANGELOG.md` updated. Two new test files:
`test/mcp/review.test.ts` (18 tests, MCP boundary) and `test/integration/a05-review.test.ts` (4 tests, services /
container / CLI).

**RED evidence.** Both files were run against the pre-fix tree, a detached worktree at `08547ec` with only the two
test files and the test-kit change copied in: **22 failed / 22**. Each test failed for its own finding (the first
failing assertion is quoted per finding below). After the fixes: 22 / 22 green.

**Per finding**

- **R1 / R17 (major), contacts_find shows exactly what is sent; drift covers it.**
  - Fix: `domain/planner` `contactsFindPlan` takes the planned website (`{href, host, hasQuery}`, normalised the way
    the run normalises it, or `invalid`), `maxRedirects`, the exact `contactQueries` and `websiteByAgent`.
  - The website destination's `sends`: `GET <exact URL>`, the same-site page rule (`contactPagesRule`) and the
    no-cookies line.
  - Warnings: the redirect rule, a query string, and an agent website (`field` = `field_sources.website = agent`;
    `row` = `created_via = agent`, which includes MCP CSV imports).
  - `mcp/plan.ts` fingerprint adds `network.contact`, `fetch.maxRedirects`, the exact website URL, name and location,
    and a hash of the business profile. `mcp/tokens.ts` `planDrift` compares each destination's whole content: a
    same-host `sends` change is drift ("<host> would receive something else: …").
  - Discover: `PROSPECT_WEBSITES_SENDS` plus the redirect rule. Verified in `services/discovery`: enrichment builds
    its candidates from `out.prospectIds`, which holds only prospects that run inserted (`insertGroup` → `inserted`),
    with websites from their source records or search results. No agent-editable field reaches it, so no agent
    warning is needed there.
  - Tests: T-MCP-27a (plan + consent: exact URL, page rule, redirects, query and agent warnings), T-MCP-27b (drift on
    a same-host URL swap, a name change, `fetch.maxRedirects`, `network.contact`), T-MCP-27d (discover text);
    T-DISC-24 updated to the new text.
  - RED: `expected 'plain GET requests (nothing of yours)' to be 'GET https://evil.example/p?d=secret'`. On the URL
    swap the old tree had no conflict and ran on to the provider check (`config_error … missing API key`).
- **R2 (major), process-wide pacing and cache.**
  - Fix: `NominatimShared` (the 1 req/s slot and query cache) and `NpiPacing` hold the adapters' former per-instance
    state.
  - `app/container.ts`: `AppShared` / `createAppShared()`, and `AppOptions.shared` (default: a fresh one per App, so
    the CLI and the server are unchanged).
  - `McpShell.shared` is created once per process and passed to every `createApp`; `src/mcp` still imports no
    adapter.
  - Overpass: its single flight is already module-level and its caps are in `api_usage`, so nothing changed.
  - Tests: T-MCP-28 (two geocodes on two Apps of one process: the second waits until FakeClock +1000 ms; the first
    text again on a third App is served from the cache with no request) and T-NPI-06 (two `NpiSource` instances, one
    pacing object, ≥ 1 s apart).
  - RED: `expected [ 'Emporia, KS', 'Topeka, KS' ] to deeply equal [ 'Emporia, KS' ]` (no wait);
    `expected … to have a length of 1 but got 2` (NPI).
  - Test changes: two existing tests reused the same geocode text twice. Under the shared cache the second call is
    now a hit, so T-MCP-15 (expiry part) and the progress test use a second text. No assertion was weakened.
- **R3, csv_import path rule (D063).**
  - Fix: `mcp/files.ts` `csvImportFile(path, dataDir)` resolves the real path and refuses, before the file is opened,
    any of:
    - a dot-directory component;
    - a path under `/proc`, `/sys` or `/dev` (checked on the real path);
    - a path inside the data directory;
    - not a regular file;
    - an extension other than `.csv` / `.tsv` / `.txt` (case-insensitive);
    - 0 B or more than 50 MiB.

    Refusals are `validation` with `fields[0].path = "path"`. The CLI is unchanged.
  - Test kit: `importableTmpdir()`, because the harness temp dirs sit under `~/.hermes/cache` (a dot-directory) on
    this host.
  - Test: T-MCP-29 (each refusal, for both dry run and commit: `.ssh/…csv`, a link into it, `id_rsa` / `.json`, empty,
    sparse 50 MiB + 1, `/proc/self/environ`, `/dev/null`, `exports/x.csv`, the database; accepted `LIST.CSV`,
    `list.Tsv`, `list.txt`).
  - RED: the `.ssh/id_test.csv` dry run succeeded and echoed its rows.
- **R4, MCP CSV import is agent-written.**
  - Fix: `CsvImportService` request `createdVia` is plumbed through `sources/persist` (`insertGroup`,
    `mergeIntoExisting`, `fillNullFields`, `attachRecordDetails`), giving created prospects and contacts
    `created_via = agent` and filled fields `field_sources = agent`.
  - The MCP `csv_import` commit passes `createdVia: "agent"`.
  - `plan` (contacts_find) warns for `created_via = agent` prospects (R1).
  - Tests: T-CSV-12 (service; the default stays `app` / `csv_import`) and T-MCP-30 (MCP, including both warnings).
  - RED: `"createdVia": "app"` where `agent` was expected.
- **R5, merge contact folding.**
  - Fix: `services/merge` `foldContact` appends the dropped contact's notes to the keeper contact's with a blank line
    between (`appendNoteText`), and refuses (`validation`, `fields[0].path = "contacts"`) past 10 000 characters.
  - `verified` is carried only when every email / phone the dropped contact holds equals what the kept contact ends
    up with (email case-insensitive, phone by digits).
  - One report line per fold (contact ids, field names, notes appended or not, verified carried or dropped; no stored
    text), before the restore notice.
  - Test: T-MRG-07 (dry run equals the real run; notes appended; verified carried for Pat, dropped for Ann, whose kept
    phone differs; overflow refused with nothing written).
  - RED: no fold line in `warnings` (`toMatch … got undefined`).
- **R6, cancel before start.**
  - Fix: `mcp/egress-tools.ts` `execute` and the `csv_import` commit check `ctx.signal.aborted` inside the write slot
    after the drift check and before `planTokens.take` / the service start, so nothing starts and the token stays
    valid.
  - After `track`, an abort that landed before the listener was attached is honoured with an explicit `aborted`
    check.
  - Test: T-MCP-31 (abort while `slot.acquire` is held: no request, no tracked operation; the same token then runs).
  - RED: `expected [ 'Emporia, KS' ] to deeply equal []`.
- **R7, first opens and older schemas.**
  - Finding as reproduced: the review predicted `operation_busy` for parallel first calls, and that does not happen.
    `acquireInstanceLock` treats a same-pid lock as a leftover and takes it over. A second database-creating open
    therefore silently re-took the lock, and the first App's close deleted the file while the write slot was still
    open, so another process could then take the lock. This is worse than the predicted error, and the fix covers
    both.
  - Fix (a): `McpShell.#ensureSchema()` runs single-flight before the first read App. If `readOpenNeedsWrite(dataDir)`
    (no database, or `pendingMigrationCount > 0`), it opens once through the write slot (shared with any write call).
    It retries after a failure.
  - Fix (b): `createApp({access: "read"})` meets `read_only_pending` (new `NeedsWriteOpen`), releases the read App and
    retries as a write open: lock, backup, migrate. The same applies in the CLI.
  - Tests: T-MCP-32 (two `shell.read` calls and `slot.acquire` at once on a fresh install: the lock stays ours while
    the lease is held and another pid is refused; then six parallel first tool calls succeed), T-MCP-33 (MCP
    `prospects_list` + `app_status` on a v2 database: one slot open, schema 3), and T-DB-09 (container read open on v2
    migrates with a `pre-migration-v2-*` backup; CLI `list --json` on v2 exits 0).
  - RED: `expected undefined to be <pid>` (lock file gone while the slot was held); `The database needs a migration
    but was opened read-only` (MCP and CLI).
- **R8, untrusted completeness; T-MCP-09 is property-based.**
  - Fix (`mcp/tools.ts`): outreach `promptVersion`; `COVERAGE_UNTRUSTED` (`label`, `coverageNote`, `notes/*`) in
    `types_list`, `coverage` and `plan`; `sources_list` scopes and vintage; `runs_list` scope and vintage;
    `usage_summary` group; plan purposes and warnings; `outreach_brief.system`; operation step names; `app_status`
    secret error; badges; merge warnings.
  - Test: T-MCP-09 (property) samples every tool of the catalogue (asserted complete), successes and errors alike. It
    walks every string leaf of `data` / `error` and requires a covering pointer, an app-owned key (explicit
    allowlist: ids, enums, timestamps, app vocabularies) or a per-tool app-text pointer (registry texts, coverage
    actions, `outreach_brief.promptVersion` = literal `outreach@2`).
  - RED: 178 uncovered leaves (e.g. `coverage data:/items/0/coverageNote`, `sources_list …/scope/region`,
    `outreach_brief data:/system`, every error `/message`).
- **R9, attribution.**
  - Fix: `outreach_brief` carries `prospectsAttribution` of its prospect, and the `csv_import` dry run carries
    `attributionOf(matches)`.
  - Test: T-MCP-11 ext. (OSM-backed brief → ODbL, manual → none; a dry-run match of the OSM church → ODbL).
  - RED: `expected [] to deeply equal [ 'ODbL-1.0' ]`.
- **R10, operation bound.**
  - Fix: `OperationTable.admit()` refuses with `operation_busy` (exit 4) once `MAX_RUNNING_OPERATIONS = 50` are
    running. It is called before any start (egress tools and the csv commit), so the token stays valid.
  - Per-kind rule checked against the CLI and server: geocodes take no `OperationManager` lock anywhere (only
    discovery, import and per-prospect contact search do). All MCP operations run on the one write-slot App, so its
    OperationManager is shared exactly as in a single-App shell, and parallel geocodes queue on the shared Nominatim
    slot (R2). No new geocode lock.
  - Test: T-MCP-34. RED: the 51st start ran (`expected {} to match … operation_busy`).
- **R11, exit codes.**
  - Fix: `OperationError` carries the final report. `envelope.exitCodeOf` uses `exitCodeOfReport` from
    `domain/model`, the single mapping the CLI already imports, for operation errors and `exitCodeOfKind` otherwise.
  - Test: T-MCP-12 ext. (no website, no search provider → `no_data_source`, exit 1 = `exitCodeOfReport`).
    RED: `expected 3 to be 1`.
- **R12, consent text.**
  - Fix: `consentLine` replaces C0/C1 controls, U+061C, U+180E, U+200B–200F, U+2028–202E, U+2060–2064, U+2066–206F and
    U+FEFF with a visible `\u{hex}`. It is applied to every data-built line (sends, warnings, follow-up size text).
    The regex is built from code points, because Biome's `noControlCharactersInRegex` rejects a literal.
  - Test: T-MCP-35 (refusal consent with RLO / ZWSP in the location; the builder with U+2028 / U+2029 / `\n` / RLO /
    LRI keeps exactly four lines). RED: raw U+202E in the consent.
- **R13, export overwrite.**
  - Fix: `writeExportFile` checks every target (the file, the sidecar, a stale sidecar) before writing; `fchmod 0600`
    after open; a stale `.ATTRIBUTION.txt` is removed when the new export has none.
  - Test: T-MCP-36 (0644 → 0600; `excludeOsm` overwrite removes the sidecar; a link in the sidecar's place → conflict
    with the main file untouched). RED: `expected 420 to be 384`.
- **R14, fatal errors.**
  - Fix: `mcp/run.ts` `fatalHandler(close, out, 3000)` runs once for `uncaughtException` and `unhandledRejection`. It
    prints one fixed line with the error's class only (no message), awaits `handle.close()` (operations cancelled,
    Apps closed, lock released) bounded by 3 s, then exits 1. `main.ts` catches start-up errors with the same line.
  - Test: T-MCP-37 (order write → closed → exit 1; message not printed; a hanging close still exits; the real shell's
    lock file is gone). RED: `fatalHandler` did not exist.
- **R15, no change** (orchestrator ruling). Merge re-points sent drafts' `contact_id` to the kept person on purpose;
  the drafts' recipient snapshots stay. Recorded in A05 §17.
- **R16, merge dry run busy.**
  - Fix: `MergeOptions.busy`. The MCP dry run passes `id => shell.slot.live?.ops.isLocked(prospectLock(id))`, using
    the new `WriteSlot.live`, which never opens an App. Chosen: the same `operation_busy` item error as the real
    merge.
  - Test: T-MCP-38. RED: the dry run succeeded while a contact search held the prospect.
- **R18, error envelopes untrusted.**
  - Fix: `errorResult` adds `untrusted` (`/message`, plus `/details` and `/fields/*/message` when present), and
    `ErrorEnvelopeSchema` gains it. Batch tools add `BATCH_ERROR_UNTRUSTED` (`/results/*/error/{message,details,
    fields/*/message}`). The server instructions say so.
  - Tests: T-MCP-39 and the property walk (R8). RED: no `untrusted` on the error envelope.

**Rings / constraints.** `src/mcp` still imports no adapter: the shared state is opaque `AppShared` from
`app/container`, and the T-ARCH tests are green. Services gained no `node:fs` (`csv-import` only plumbs
`createdVia`). No network in tests. No test was weakened; the three existing-test edits are listed under R1 / R2.

**Verification**

- `pnpm check`: biome clean (260 files), both `tsc` passes clean, **727 passed, 4 skipped** (MS21e: 705 + 4; +22: the
  two review files).
- `pnpm build`: green (tsc, migrations copy, vite: the web bundle is unchanged, `dist/web/assets/index-qBVfCGh7.js`).
- `node scripts/install-check.mjs`: **PASS**. Packed and installed with no lifecycle scripts, `--version`
  1.0.0-rc.1, both MCP eras (37 tools, 2 JSON-RPC lines, exit 0 on stdin EOF), `serve` launch 303 + session 200.

**New concerns (not fixed here)**

- `acquireInstanceLock`'s same-pid takeover is still the rule for every shell. It is correct for a crashed process's
  leftover. Within one process, only the MCP shell opens more than one App, and R7 now serialises its write opens.
  A future multi-App shell must do the same.
- The redirect warning describes the fetch gate's rule. Redirect targets are not known at plan time, so they cannot
  be listed.

## MS21 — client smoke (Claude Code, Hermes) and CI matrix

Against a temp `CUSTOMER_FINDER_HOME` (`~/.hermes/cache/scratch/cf-smoke/home`, file secret backend selected through the
container with an in-memory keyring, three prospects from a CSV, `location.nominatimEndpoint` = a loopback stub on
`127.0.0.1:47811` that logs every request). `~/.local/share/customer-finder` was not touched (DB mtime 2026-10-30).

| Client | Mode | Result |
|---|---|---|
| Claude Code 2.1.314, `claude -p --mcp-config … --strict-mcp-config` (2026-07-28) | ask | `prospects_list`, `contacts_add`, `outreach_save` (a draft the model wrote) ok; `plan(geocode)` ok with `needsConsent: true`; `geocode` → `cancelled` "Declined — nothing was sent" (a non-interactive session cannot answer the elicitation); stub log empty |
| Claude Code 2.1.314, interactive (PTY) | ask | the elicitation dialog showed "customer-finder wants to run geocode. Accept to allow it to send: the location text "Emporia, KS" and a User-Agent with your network.contact → 127.0.0.1:47811 … Decline: nothing is sent." Stub log empty before Accept; after Accept exactly one request `/search?q=Emporia%2C+KS&format=jsonv2&addressdetails=1&limit=5`; candidates returned with the ODbL attribution |
| Hermes (python mcp 2.0.0, default `protocol: auto`), registered with `hermes mcp add cf_smoke …` (37/37 tools), `hermes chat --oneshot` | ask | `prospects_list`, `contacts_add`, `outreach_save`, `plan` ok; `geocode` → Hermes logged `MCP server 'cf_smoke' elicitation request: customer-finder wants to run geocode…`, the non-interactive session declined → `cancelled`, stub log empty. With `--yolo` the elicitation is still declined (fail-closed), stub empty. The entry was removed afterwards; `~/.hermes/config.yaml` is byte-identical to the backup taken before |

**Found and fixed by the smoke.** `plan`'s advertised `inputSchema` had a root `oneOf` (one member per action). Hermes's
schema normaliser collapsed it to "no parameters", so the model saw a parameterless tool (OpenAI-style function
calling refuses a root union as well). `plan` now advertises one flat strict object (`action` enum + every action's
fields, optional, each described); `toPlanRequest` checks the per-action shape and answers a validation tool error
(exit 2) for a missing field or another action's key. T-MCP-04 now requires every tool's input to be a flat object
(no root `oneOf/anyOf/allOf/not/if`) and checks the per-action validation. Commit 4b78295.

**CI.** Run 41357246157 (workflow_dispatch @b0ee69a): Linux and macOS × Node 22.19.0 / 24.21.0 green; Windows × both
red on one test: `test/mcp/process.test.ts` "2025-era client … SIGTERM exits 0" got exit `null`, because Windows
has no catchable SIGTERM (`kill()` terminates). The test now shuts down through stdin EOF on Windows (the portable path
clients use, already green there in the EOF test) and keeps SIGTERM on POSIX. Commit 897e73b.

**Not exercised:** the Accept path in Hermes (it needs an interactive Hermes approval prompt); the OS keychain
backend timing; Hermes with `protocol: stateless` (known to raise on `InputRequiredResult`, A05 V7).

Run 41357960409 (workflow_dispatch @897e73b): all 9 jobs green — `check` on ubuntu / macos / windows × Node 22.19.0 and
24.21.0, `install-check` on ubuntu / macos / windows (the MCP stdio step in both eras included).

## Fix — sources-mode estimate without a search provider (owner-approved follow-up, PR #2 open question 1)

`SourcesService.plan` passed `searchConfigured: cfg.search.provider !== null` to the planner, but an unset provider is
stored as `"none"` (config default), so every sources-mode plan counted `budgets.enrichmentLookups` enrichment searches
even with no search provider. The run itself was right (it enriches only when `settings.search()` is ready), and the
plan destinations were right (they already compared with `"none"`); only `estimate.maxEnrichmentSearches`, the
estimate total and therefore the `budgets.confirmAboveCalls` threshold were inflated. Now `!== "none"`.
T-DISC-25 (test/integration/a05-merge-plan.test.ts): RED on the old line (`expected 4 to be +0`), GREEN with the fix.

## MS22a — (A06) Tool core moved to src/agent

Spec: [`docs/spec/amendment-A06-route-writes-through-serve.md`](spec/amendment-A06-route-writes-through-serve.md) §4,
§9 (D066). Branch `feat/mcp-route-serve`, stacked on PR #2. A behaviour-preserving move: no agent route, no router
(MS22b / MS22c).

**What moved (old → new)**

| Old | New | Note |
|---|---|---|
| `src/mcp/write-tools.ts` | `src/agent/write-tools.ts` | git rename; the 19 local write tools and the batch runner |
| `src/mcp/egress-tools.ts` | `src/agent/egress-tools.ts` | git rename; the 5 egress tools, `consentMessage` / `consentLine`, the drift check at execution, `NOMINATIM_ATTRIBUTION`, `NO_ELICITATION_MESSAGE`. The MRTR half (`CONSENT_KEY`, the decline / no-answer / foreign-answer messages, `CONSENT_SCHEMA`, the `requestState` answer check, `inputRequired`) → `src/mcp/consent.ts` |
| `src/mcp/plan.ts` | `src/agent/plan.ts` | git rename; plus from `mcp/tokens.ts`: `PlanRecord`, `PlanTokenEntry`, `PlanAction`, `PLAN_TOKEN_TTL_MS` (the tool descriptions promise it), `PLAN_CHANGED_MESSAGE`, `planDrift` and the fingerprint-section drift; new `AgentPlans` (the store contract) |
| `src/mcp/files.ts` | `src/agent/files.ts` | git rename; the export and CSV path rules (D059 / D063) |
| `src/mcp/schemas.ts` | `src/agent/schemas.ts` | git rename; every zod argument / data / envelope schema and row projection. The JSON Schema listing (`compactJsonSchema`, `jsonSchemaOf`, `listedInput`, `listedOutput`, the SDK's `StandardSchemaWithJSON`) stays in a new `src/mcp/schemas.ts` |
| `src/mcp/tools.ts` | `src/agent/read-tools.ts`, `src/agent/tool.ts`, `src/agent/operations.ts` | the 13 read tools; the tool shape (`ToolSpec`, `ToolOutput`, `ToolAnnotationFlags`, `RO` / `RO_I`); `OperationState`, `TrackedOperation`, `operationOutcome`, `OPERATION_UNTRUSTED`, `UNKNOWN_OPERATION_MESSAGE`, `WaitMsSchema`. `src/mcp/tools.ts` now builds the core's `AgentContext` for one MCP call (T-MCP-02 lists the file) |
| `src/mcp/envelope.ts` (data part) | `src/agent/envelope.ts` | `okEnvelope` / `errorEnvelope` (new names for the two object literals `okResult` / `errorResult` built), `errorBody`, `errorUntrusted`, `OperationError`, `exitCodeOf`, `argumentError`, `BATCH_ERROR_UNTRUSTED`, `redactDeep`. `src/mcp/envelope.ts` keeps the header line, `blockJson`, the `CallToolResult` wrapping and the one redaction choke point (`result()`: `redactDeep` over `structuredContent`, then the text) |
| `catalogue()` and the cap check in `src/mcp/server.ts` | `src/agent/catalogue.ts`, `overCap` / `capError` in `src/agent/tool.ts` | `server.ts` registers `catalogue(egress)` in its order; the call order is unchanged (call-rate limit → cap → zod → run) |

`src/mcp` keeps: `server.ts` (SDK registration), `run.ts`, `main.ts`, `shell.ts` (now `implements AgentAccess`, plus
the `liveWriteApp` getter over `slot.live`), `slot.ts`, `limits.ts` (`McpLimits implements AgentLimits`), `tokens.ts`
(`PlanTokenStore implements AgentPlans`), `operations.ts` (`OperationTable implements AgentOperations`),
`envelope.ts`, `schemas.ts`, the new `consent.ts` (MRTR) and `tools.ts` (the context bridge).

**The interfaces the core runs against (`src/agent/context.ts`)**

```ts
interface AgentLease { hold(): () => void }
interface AgentAccess {
  read<T>(fn: (app: App) => Promise<T> | T): Promise<T>;
  write<T>(fn: (app: App, lease: AgentLease) => Promise<T> | T): Promise<T>;
  readonly liveWriteApp: App | null; // review R16: a dry run asks the open write App about running operations
}
interface AgentContext {
  access: AgentAccess; operations: AgentOperations; plans: AgentPlans; limits: AgentLimits;
  consent: AgentConsent; host: AgentHost; editor: "agent"; now: () => number;
  signal: AbortSignal; progress?: (e: ProgressEvent) => void;
}
interface AgentConsent {
  readonly canAsk: boolean;                                   // MCP: the client declared form elicitation
  accepted(tool: PlanAction, callToken: string): string | null; // the accepted plan token, or null; throws on decline
}
interface ConsentRequest { tool: PlanAction; planToken: string; callToken: string; summary: string }
interface NeedsConsent { readonly needsConsent: ConsentRequest } // a tool's answer instead of a result
interface AgentHost { version; dataDir; egress; era; lockHolder(): LockInfo | null } // app_status facts
// agent/operations.ts: AgentOperations { admit, track, get, wait, cancel, attribution }
// agent/plan.ts:       AgentPlans { issue, peek, take, discard }
// agent/context.ts:    AgentLimits { reserveDestructive(n): DestructiveReservation }
```

`ToolSpec.run(args, ctx: AgentContext)` returns `ToolOutput | NeedsConsent`. An egress call that needs consent returns
`NeedsConsent` with the unredacted plan summary; `mcp/server.ts` turns it into the MRTR round (`consentRound`: redact
the summary with the shell redactor, mint the HMAC `requestState`, `inputRequired.elicit`), inside the same `try` as
before. On the retried call `mcpConsent(request, plans).accepted(...)` runs the old answer check verbatim (foreign
`requestState` → `validation`; decline / cancel / no answer → token discarded, `cancelled`). A host that receives
already-consented executions (serve, MS22c) answers `accepted` with the plan at once. The core sets `editor` /
`createdVia` from `ctx.editor` (was the literal `"agent"`).

**Rings (T-ARCH-01 ext.).** `test/arch/rings.ts`: new ring `agent` (`src/agent/*`) may import agent, app, services,
domain and ports (types only); packages: zod only (the SDK, any subpath, is refused); built-ins: `node:fs`,
`node:path`, `node:crypto` only; no dynamic module loading (the loader-hazard check now covers agent). `mcp` may import
agent; `app` must not; `cli` must not; `server` must not except `src/server/routes/agent.ts` (`AGENT_ROUTE`, the file
MS22b adds); agent must not import adapters, cli, server (incl. the route), mcp or web. Two new tests in
`test/architecture.test.ts` plant a violation per rule plus negative controls (the permitted agent imports; `mcp →
agent`; `src/server/routes/agent.ts → agent` + hono). Mutation check (each rule disabled in turn, rings.ts restored
by content and its SHA-256 verified): all 10 mutants killed — agent relative rule, ports-types-only, packages,
built-ins, loader hazards, `app → agent`, `cli/server → agent`, the route exception widened to every server file,
`mcp → agent` dropped (also fails the real-tree check), `ringOf` agent case dropped. Real-tree plants (removed
afterwards): an SDK type import in `src/agent/tool.ts`, `src/cli/zz-plant.ts → agent`, `src/server/routes/zz-plant.ts →
agent` each fail T-ARCH-01; a real `src/server/routes/agent.ts → agent` passes.

**tools/list equality evidence (temporary capture, not committed).** Before the move (HEAD 3dea5d6) and after it, a
temporary vitest file (`test/mcp/zz-capture-tools-list.test.ts`, deleted before commit; not in the counts) connected
the harness client for egress `ask` / `allow` / `off` × era `modern` / `legacy`, wrote `client.listTools()` and the raw
server→client wire messages (handshake + `tools/list`) to 12 files, and `diff -r` compared them: **byte-identical**.
Two runs before the move were identical too (deterministic). SHA-256 (first 16 hex) of the captured
`JSON.stringify(listTools(), null, 2)`:

| egress | modern | legacy |
|---|---|---|
| ask | `321faaa06d895443…` | `5137e1796d8641f1…` |
| allow | `321faaa06d895443…` | `5137e1796d8641f1…` |
| off | `02b0fc7a45ef59c5…` | `10c7d95bd1ea3e52…` |

The built `dist/mcp/main.js` over real stdio (raw JSON-RPC `initialize` 2025-11-25 + `tools/list`) printed a
`tools/list` line byte-identical to the pre-move in-process wire message in all three modes (149 267 / 149 267 /
127 164 bytes; 37 / 37 / 32 tools). A permanent golden file was not added: it would be a test beyond the MS22a gate
count (729 + 4 + the ring tests).

**Tests.** No test was weakened or deleted. Existing tests changed in their import paths only (moved symbols now come
from their new home): `test/mcp/consent.test.ts`, `envelope.test.ts`, `lock.test.ts`, `review.test.ts`,
`tools.test.ts`, `write-tools.test.ts`, `test/release.test.ts`. New: the two T-ARCH-01 agent tests.

**Verification**

- `pnpm check`: biome clean (268 files), both `tsc` passes clean, **731 passed, 4 skipped** (729 + 4 before; +2: the
  T-ARCH-01 agent tests).
- `pnpm build`: green; `dist/agent/*` emitted; the web bundle is unchanged (`dist/web/assets/index-qBVfCGh7.js`).
- `node scripts/install-check.mjs`: **PASS** (packed, installed with no lifecycle scripts, `--version` 1.0.0-rc.1, both
  MCP eras 37 tools / 2 JSON-RPC lines / exit 0, `serve` launch 303 + session 200).

**Notes for MS22b / MS22c**

- `NO_ELICITATION_MESSAGE` stays in the core (it names `--egress allow`): the core raises it when `ctx.consent.canAsk`
  is false in `ask` mode. A routed (already-consented) execution never reaches it.
- `AgentPlans` is the plan-token store's contract; serve has no plan tokens (A06 §5), so MS22c has to present the
  forwarded `consent` (request, fingerprint, follow-up) through `AgentPlans` / `AgentConsent`, and decide how a §7.3
  follow-up token minted in serve reaches the MCP process.
- `AgentContext.now` is carried for the host's clock but not read by any tool today.
- `app_status` reports the MCP connection's `protocolEra` through `AgentHost.era`; reads stay local (D069), so serve
  never runs it.

## MS22b — (A06) serve agent route

Spec: [`docs/spec/amendment-A06-route-writes-through-serve.md`](spec/amendment-A06-route-writes-through-serve.md) §2,
§3, §5, §6, §7, §8 (T-RTE-03, -04, -07, -08 serve half, -09), §10 (D064, D065, D067, D068, D070). Branch
`feat/mcp-route-serve`. No new dependency; no ring rule changed (`src/server/routes/agent.ts` is the `AGENT_ROUTE`
MS22a reserved; the other server files reach the core only through it).

**What was built**

- **Agent token (D065, §3.1).** `startServer` mints a second per-launch secret, `randomBytes(32).toString("base64url")`
  (43 characters), separate from the launch token (`mintAgentToken`, `src/server/routes/agent.ts`); it is registered
  with the App's redactor at once and returned to the caller only (`RunningServer.agentToken`, never by a route).
  `src/server/main.ts` writes `server.json` through the new `src/app/server-info.ts` (`writeServerInfo`: temp file
  0600 + rename, as before; `readServerInfo` for the MCP side; `removeServerInfo` on exit):
  `{"pid", "port", "launchUrl", "startedAt", "agent": {"token", "rpc": 1, "version": "<appVersion>"}}`.
- **The gate (§3.2, §3.3).** `securityMiddleware` gained an exact-path branch for `POST /api/v1/agent/call`, after the
  Host allowlist and `OPTIONS → 403` and before anything of the browser path: the session is set to null and the route's
  own gate (`AgentEndpoint.check`) decides; the session cookie / CSRF checks never run there, and the agent token is
  checked nowhere else (every other path still needs the session cookie). The gate, in order:
  1. method `POST` (else 403);
  2. no `Origin`, no `Cookie`, no `Sec-Fetch-Site` / `-Mode` / `-Dest` header (403 "Browser requests are not accepted
     on the agent route");
  3. `X-Customer-Finder-Agent: 1` (403);
  4. `Authorization: Bearer <token>` (scheme case-insensitive), compared in constant time — SHA-256 of both sides, then
     `timingSafeEqual` (401 "Missing or wrong agent token");
  5. `Content-Type: application/json` (415, not counted as a failed attempt).
  Failures 1–4 count in a rolling minute; past 5, further failures get 429 `rate_limited`, while the right token with
  the right headers always passes (A04 F6 parity). Each failure logs `agent.refused {reason, status}` — the header
  name or `token`, never a presented value. The 1 MiB body cap is `readJson`'s (413).
- **The route** (`agentRoutes`): `readJson` → `handshake` (rpc / version, below) → the strict `AgentCallSchema`
  (422 `validation` with field paths) → `AgentRpcHost.call(body, c.req.raw.signal)` → `200` JSON. A call-level refusal
  is the server's standard error body via `app.onError`; a tool outcome is the A05 envelope inside the 200 answer.
- **The host (`src/agent/rpc-host.ts`, SDK- and HTTP-free).** One per serve (= per agent token):
  - access: serve's single App for `read` and `write`; `hold()` is a no-op (serve holds the lock for its lifetime);
    `liveWriteApp` = that App (merge dry-run busy check, R16);
  - routable tools: the 19 write tools, the 5 egress tools and `operation_get`; every other read tool (including
    `plan` and `app_status`) is refused with 422 `validation` `fields[0].path = "tool"` (D069);
  - serve validates again: the §8.2 cap (`overCap`), then the tool's zod schema (`argumentError`) — both as envelope
    errors; `editor` must be `"agent"` (schema);
  - limits: one `RollingLimits` (600 calls / min, 200 destructive items / h) for the token — `admitCall` for every
    routed call, the core's batches reserve destructive items in it;
  - operations: one `OperationTable` (the SDK-free table, moved to `src/agent/operation-table.ts`) over serve's
    OperationManager — the web app sees the operations, `GET /api/v1/operations/:id` and SSE work for them;
  - egress: EXECUTE phase only (`executeEgress`, below), with the forwarded consent as the call's single plan handle
    (`RoutedPlans`: `peek` / `take` / `discard` of that one entry, `spent` when taken or discarded); the plan's
    `request` is recomputed on serve's config (`computePlan`) when seeded, and the core's drift check recomputes again
    on the write App and compares with the plan and fingerprint the MCP process forwarded — a forged or stale one is
    `conflict` "The plan changed — plan again (…). Nothing was sent."; the host mode is `allow` (serve never asks);
  - §7.3 follow-up: the core mints a follow-up handle at settle (`plans.issue`); the host records `{tool, request,
    planFingerprint, message}` under it (≤ 64), removes `followUpPlanToken` from the returned data and answers the
    descriptor as `followUp`;
  - `ctx.signal` = the HTTP request's abort signal (@hono/node-server aborts it when the client's connection closes
    before the answer): a cancelled MCP call cancels the call in serve, and an operation it started (the core's
    existing "cancel on abort");
  - progress: every event the waits saw (last 100) goes into the answer;
  - redaction: the envelope, progress and follow-up are `redactDeep`'d with serve's redactor;
  - log: `agent.call {tool, ok, kind, ms}` per call — never arguments, never the token.
- **Shared SDK-free pieces moved to `src/agent`** (so serve can use them; behaviour unchanged): `RollingLimits`
  (`src/mcp/limits.ts` → `src/agent/limits.ts`; `src/mcp/limits.ts` now re-exports the constants and declares
  `McpLimits extends RollingLimits`) and the operation table (`src/mcp/operations.ts` →
  `src/agent/operation-table.ts`, with an optional busy message; `src/mcp/operations.ts` re-exports it). The egress
  core is split into `prepareEgress` (token check + consent gate) and `executeEgress` (drift check on the write App,
  start, wait, second round) — `run` = prepare then execute, so a local call behaves exactly as before.
- **Start-up wait (D068, `src/server/startup.ts`).** `openWithStartupWait(open, {timeoutMs 10 000, intervalMs 250, now,
  sleep, write})`: an `operation_busy` whose `details.mode` is `mcp` or `cli` is retried every 250 ms for up to 10 s,
  with ONE stderr line `waiting for customer-finder <mode> (pid N) to finish…`; a `serve` holder, an unknown mode or
  any other error is thrown at once; after 10 s the last busy error is the answer (exit 4, as before). `main.ts`
  wraps its `createApp` in it.

**Wire format** (`src/agent/rpc.ts`)

```
POST /api/v1/agent/call HTTP/1.1
Host: 127.0.0.1:<port>
Authorization: Bearer <server.json agent.token>
X-Customer-Finder-Agent: 1
Content-Type: application/json
(no Origin, no Cookie, no Sec-Fetch-*)

{"rpc": 1, "version": "1.0.0-rc.1", "tool": "notes_append",
 "args": {"items": [{"id": 3, "text": "…"}]}, "editor": "agent"}

{"rpc": 1, "version": "1.0.0-rc.1", "tool": "geocode", "args": {}, "editor": "agent", "waitMs": 25000,
 "consent": {"request": {"action": "geocode", "text": "Emporia, KS"},
             "plan": {"action": "geocode", "planToken": null, "expiresAt": null, "needsConsent": true,
                      "destinations": [...], "estimate": {...}, "warnings": [...]},
             "planFingerprint": "{\"llm\":…}", "followUp": true /* only for the confirmed re-run */}}
```

```
200 {"rpc": 1,
     "envelope": {"ok": true, "data": …, "untrusted": […], "attribution": […], "warnings": […]}
               | {"ok": false, "error": {kind, message, fields?, details?, exitCode, httpStatus, operationId?},
                  "untrusted": […]},
     "progress": [{"seq", "at", "event", "data"?}, …],                 // ≤ 100, the events the call's wait saw
     "operation"?: {"operationId", "kind", "status", "started"},        // started by this call, or looked at
     "followUp"?: {"tool", "request", "planFingerprint", "message"},    // §7.3: the MCP process mints the token
     "planSpent"?: true | false}                                       // egress: did serve use the consent?
4xx {"error": {"kind", "message", "fields"?, "details"?}}              // the call itself was refused, nothing ran
```

Call-level refusals: 401 / 403 / 415 / 429 (gate), 413 (body cap), 422 `config_error` (handshake), 422 `validation`
(schema, a non-routable tool, `consent` missing on an egress tool or present on another, `waitMs` at the top level of a
non-egress call, non-empty `args` on an egress call, a consent for another tool).

**Tests** (`test/server/agent-route.test.ts` in-process, `test/server/agent-process.test.ts` built dist; the kit
`test/testkit/serve.ts` starts a real serve in-process and writes `server.json` as main.ts does)

- **T-RTE-03** auth matrix — no token, wrong token, a non-`Bearer` scheme, the launch token as bearer, `Origin` (own and foreign),
  `Cookie`, `Sec-Fetch-Site`, missing / wrong custom header, the browser session cookie + CSRF (with and without the
  token), `GET` → 401 / 403 with the standard error body and no `Access-Control-*` header; `text/plain` → 415; a CORS
  preflight → 403 without CORS headers; nothing ran (prospect count, no `agent.call` line); the agent token on
  `/api/v1/prospects`, `/api/v1/session`, `/`, `POST /api/v1/prospects` and `/api/v1/agent/call/` → 401; the right
  credentials → 200 and the prospect is `createdVia: "agent"` in `GET /api/v1/prospects/:id`.
  Rate limit: 5 × 401, then 429 (also for an Origin failure), the right token still 200, after 60 s 401 again; the
  `agent.refused` lines carry statuses only.
- **T-RTE-04** in-process: the token is 43 base64url characters, redacted by the App's redactor, absent from `/`,
  `/api/v1/session`, `/api/v1/config`, `/api/v1/prospects`, `/api/v1/sources`, 404s, the launch refusal, the route's
  200 / 401 / 422 answers (a prospect an agent named after the token is answered as `***`) and every log file (which
  has `agent.call` and `agent.refused` lines but no `Authorization` / `Bearer`). Process: `server.json` has
  `agent {token, rpc: 1, version: <package.json version>}`, mode 0600; the route accepts it; the token is in no stdout /
  stderr / log / response; SIGTERM → exit 0, file removed; a restart mints another token, the old one gets 401, mode
  0600 again, removed again.
- **T-RTE-07** (route): `version` "0.0.1-other" → 422 `config_error` "customer-finder serve (pid N) runs version
  1.0.0-rc.1, this MCP server runs 0.0.1-other — restart one of them"; `rpc: 2` (with a body of another shape) →
  `config_error` naming both versions and both protocols; nothing ran.
- Body rules: `prospects_list`, `plan`, `app_status`, `secret_set`, an unknown tool → 422 `tool`; `geocode` without
  consent → 422 `consent`; top-level `waitMs` on a write tool → 422; `editor: "manual"` and an unknown key → 422;
  `items: []` and 51 items → envelope `validation` (serve's own schema and cap); 1.1 MB → 413.
- Egress execute phase on the route: a forged `planFingerprint` → `conflict` "The plan changed — plan again …
  Nothing was sent.", `planSpent: true`; a plan naming another host → `conflict`; zero Nominatim dispatches; the
  honest consent runs exactly one `/search` request, the operation is serve's (`app.ops.get`), `started: true`; a
  consent for another tool → 422.
- **T-RTE-09** unit (injected `now` / `sleep` / `write`): an `mcp` holder busy three times → one line, three 250 ms
  sleeps, then the App; a `cli` holder that stays → busy after exactly 10 s, 41 attempts, one line; `serve`, an
  unknown mode and a non-busy error → thrown at once, no line, no sleep. Process: a live foreign pid in
  `instance.lock` as `mcp` → serve prints exactly `waiting for customer-finder mcp (pid N) to finish…`, starts once
  the lock file is gone (≥ 1 s later), takes the lock as `serve`, exits 0 on SIGTERM; a live `serve` holder → exit 4
  within 5 s, no waiting line, the A05 busy message.
- T-RTE-08's serve half (one `RollingLimits` per token, shared by MCP clients) runs from the MCP side in MS22c.

**Interpretations**

1. *Consent on the wire.* §5 lists `consent {planFingerprint, request, followUp?}`. The drift check (`planDrift`)
   compares the recomputed plan's destinations, request caps, what each host receives and the estimate with the plan
   the human consented to — the fingerprint alone does not cover those — so the consent also carries `plan` (the plan
   the human saw, `planToken` / `expiresAt` null). `request` is the `plan` tool's argument object (`PlanInput`),
   which serve recomputes; serve never runs a request the MCP side computed. `followUp` is the boolean `true`.
2. *Egress `args`.* The egress tools' own arguments are `{planToken, waitMs}` and plan tokens never leave the MCP
   process, so an egress call carries `args: {}` and `waitMs` at the top level (§5 lists a top-level `waitMs?`).
   Tools whose own schema has `waitMs` (`csv_import`, `operation_get`) keep it in `args`; a top-level one is refused.
3. *Refusals vs. tool errors.* Anything that refuses the call itself (gate, body cap, handshake, schema, routing
   rules) is an HTTP error with the standard error body — nothing ran. Everything a tool decides is a 200 with the A05
   envelope, so the MCP process can return it as the tool result unchanged. The version refusal is 422 (the
   `config_error` kind's HTTP status).
4. *Gate hardening beyond §3.2.* `Sec-Fetch-*` headers are refused like `Origin` (only browsers send them) and any
   method but POST is refused at the gate. Every gate failure (403s included) counts toward the 5 / minute limit;
   since the right credentials always pass, a local page that burns the budget cannot lock the agent out.
5. *Serve's egress mode.* serve runs the execute phase with host mode `allow`: the forwarded consent is the
   confirmation, and serve can never ask. That mode only shapes plan warnings (not compared by the drift check) and
   the second-round branch, which in serve becomes the follow-up descriptor.
6. *Follow-up descriptor.* `{tool, request, planFingerprint, message}` (§ task text: "request, fingerprint, summary"):
   the consent summary is not sent — the MCP process builds the A05 consent text itself (`consentMessage`) from the
   plan it forwarded and serve's size `message`, which is the text A05 shows.
7. *`planSpent`.* serve reports whether the seeded consent was taken (an operation started) or discarded (drift), so
   the MCP side can keep the plan token valid when serve refused before using it — A05's "the token stays valid"
   cases (cancelled before start, the running-operation cap, a prospect gone at execution). *[Review S2 / S5, D073:
   the per-token call-rate refusal of an egress call dropped `planSpent`; every answer now carries it, and the MCP
   side restores only on a signed `planSpent: false` or when nothing was sent — "A06 review fixes (S1–S9)".]*
8. *Per-token = per serve launch.* One agent token per launch, so the host's `RollingLimits` is the per-token cap.
9. *Start-up wait modes.* Only `mcp` and `cli` are waited for; a lock with an unknown mode (e.g. an older build's
   unreadable file reported as `unknown`) is not.
10. *Shutdown.* Unchanged order (operations cancelled, server closed, App closed — lock released — then `server.json`
    removed); the agent operations are serve's OperationManager operations, so `app.ops.cancelAll()` cancels them.

**Files.** New: `src/agent/{rpc,rpc-host}.ts`, `src/agent/limits.ts` and `src/agent/operation-table.ts` (git renames
of the MCP files), `src/app/server-info.ts`, `src/server/routes/agent.ts`, `src/server/startup.ts`,
`test/testkit/serve.ts`, `test/server/{agent-route,agent-process}.test.ts`. Changed: `src/agent/egress-tools.ts`
(prepare / execute), `src/mcp/{limits,operations}.ts` (re-export shims), `src/server/{app,index,main,security}.ts`.
No existing test changed.

**Mutation check** (scratch harness, each file restored by content and its SHA-256 verified; 25 mutants over MS22b and
MS22c, all killed — the MS22b ones): `Origin` not refused, token compare bypassed, custom header not checked, failure
limit off, the security branch removed, the version check dropped, read tools routable, serve trusting the caller's
plan and fingerprint (`plan` / `fingerprint` = serve's recompute), egress without consent, `editor` any string, the
token not registered with the redactor, `WAITED_MODES` empty, no agent block in `server.json` — each failed a named
T-RTE test (agent-route, agent-process).

**Verification** (the MS22b commit alone, in a scratch worktree): `biome check .` clean (278 files), both `tsc
--noEmit` clean, `vitest run` **742 passed + 4 skipped** (66 files; MS22a: 731 + 4). The full gate is at the end of
MS22c.

## MS22c — (A06) MCP router

Spec: A06 §2, §4, §5, §6, §8 (T-RTE-01, -02, -05, -06, -07 MCP half, -08, -10), §10 (D064, D066, D067, D069). Branch
`feat/mcp-route-serve`. No new dependency. Rings unchanged: `src/mcp` reaches `src/agent` and `src/app` (allowed since
MS22a); the lock file is read through `app/lock` (`instanceLockHolder`) and `server.json` through `app/server-info`,
so the shell imports no adapter.

**What was built**

- **`src/mcp/router.ts` (`Router`, one per shell, `shell.router`).** `server.ts` now calls `shell.router.run(spec,
  rawArgs, parsedArgs, ctx)` after its existing checks (call-rate cap, batch cap, schema); a forwarded call's envelope
  goes through `envelopeResult` (mcp/envelope: the same structuredContent / text block, redacted again by this
  process) and the same output-schema check as a local one.
  - *Target* (`target()`): the instance lock is held by a live pid in mode `serve` AND `server.json` names that pid
    with an `agent` block → `{pid, port, token, version}`; an agent block with another `rpc` → `config_error`
    "customer-finder serve (pid N) runs version X (agent protocol R), this MCP server runs Y (agent protocol 1) —
    restart one of them" (nothing runs). Anything else (no lock, a non-serve holder, no or stale `server.json`, a pid
    mismatch, no agent block) → run locally, i.e. A05 unchanged (a serve holder without a usable agent block is the
    A05 `operation_busy`).
  - *Reads* (D069): every read tool runs on the local read-only App, no route request — except `operation_get` of a
    remote handle (below).
  - *Writes*: forwarded with `args` as the client sent them (a relative `csv_import` path made absolute first, so serve
    opens the same file). Locally, when the write slot fails `operation_busy` with holder mode `serve` (serve took the
    lock after the router looked), the router looks again and forwards.
  - *Fallback* (§2): a forward whose TCP connection was never established (`NotConnectedError`, e.g.
    `ECONNREFUSED`) is retried ONCE locally through the write slot; if that local attempt is itself the second try (busy →
    forward → no connection), the busy error is the answer. A failure after connecting is an `internal` error naming
    serve's pid (no answer in time: `timeout`) — never a local re-run (the call may have run in serve).
- **`src/mcp/agent-client.ts`** — the only `src/mcp` module with a network import: `node:http` to `127.0.0.1:<port>`
  (an agent of its own, `agent: false`), headers exactly `Host`, `Authorization: Bearer`, `X-Customer-Finder-Agent: 1`,
  `Content-Type: application/json`, `Content-Length`; the answer is capped at 16 MiB and validated against the wire
  schema; a non-200 answer → `CallRefusedError` (a `ServiceError` of the body's kind — nothing ran *[review S5,
  D073: only a signed 4xx is a refusal now; a 5xx is `internal` and keeps an egress plan spent; D071 adds the hello
  before and the signature check after every call]*); the MCP call's
  abort signal destroys the request (→ `cancelled`), which serve sees as its request's abort.
- **Egress split** (A06 §5, `src/agent/egress-tools.ts` since MS22b): the router runs `prepareEgress` here, always —
  the plan-token check (`not_found` / wrong tool), the local drift check, the consent gate (`ask` → the MRTR round of
  A05 unchanged; a client that cannot ask → `NO_ELICITATION_MESSAGE`; `allow` skips) — then, when routed, takes the
  token (single use) and forwards `consent {request, plan, planFingerprint, followUp?}` with `args: {}` and the call's
  `waitMs`. Plan tokens and the human's answer never leave this process. The token is put back
  (`PlanTokenStore.restore`, new) when serve did not use it: no connection (and then the one local retry), a call-level
  refusal (`CallRefusedError`, e.g. a version skew), or `planSpent: false` (serve refused before starting anything —
  e.g. the prospect is gone there); an expired entry stays gone. *[Review S5, D073: no longer on any call-level
  refusal — only without a connection / after a failed hello, or on a signed `planSpent: false`.]*
- **§7.3 follow-up over the route.** When serve answers `followUp {tool, request, planFingerprint, message}`, the router
  mints this process's own follow-up plan token from the plan record it forwarded (kept on the remote handle;
  `{...record, followUp: {message}}`, minted once per handle) and then does what A05 §7.3 says: `ask` + a client that
  can ask → `egressConsentRequest` (the second consent round in the same call, A05's text); otherwise
  `followUpPlanToken` in the result (also on a later `operation_get` of that handle — the same token). The confirmed
  re-run is forwarded with `consent.followUp: true`; serve's drift check and the follow-up skip of the size guard are
  the core's.
- **Remote operation handles** (`src/mcp/operations.ts`): the MCP `OperationTable` extends the agent one with
  `recordRemote` / `remote` (`{operationId, kind, target, record?, followUpToken?}`, ≤ `MAX_REMOTE` 200, oldest
  dropped). A routed call that started an operation (`operation.started`) records it. `operation_get` /
  `operation_cancel` of a remote id are forwarded to the serve that ran it (serve long-polls ≤ `waitMs`; the progress
  events serve saw are relayed through the call's `progress` sink → `notifications/progress` when the request has a
  `progressToken`); if that serve is gone (no target, another pid, or another agent token = a restart) or the
  connection fails → `not_found` "Unknown operation handle: the server that ran this operation has stopped".
  `operation_cancel` of an unknown id is routed like a write (serve's table is shared by its MCP clients);
  `operation_get` of an unknown id stays local (`not_found`). Cancelling the MCP call that started a routed operation
  aborts the HTTP request; serve's request signal cancels the operation (the core's cancel-on-abort).
- **Limits** (D067): this process's call-rate cap counts every call at entry (as in A05); a forwarded destructive call
  first reserves its items in this process's cap (`destructiveItems`, new export of agent/write-tools: what the tool's
  batch would reserve) — a refusal sends nothing — and keeps only the items that succeeded; serve then applies its
  per-token caps (MS22b).

**Tests** (`test/mcp/route.test.ts`: an in-process MCP shell over the SDK's in-memory pair and a real serve
in-process on the same data dir, `test/testkit/serve.ts`; `test/mcp/route-contract.test.ts`: built dist children)

- **T-RTE-01** — the 19-tool write sequence (`everyWriteCall`) with serve running: every call ok, serve's `agent.call`
  log is exactly that sequence (= the 19 write tools), `router.forwarded` the same, the MCP write slot opened 0 times,
  the lock stays serve's; `GET /api/v1/prospects/:id` (serve's web API) shows the agent's prospect, contact and draft
  as `createdVia: "agent"` and the appended note; the CSV import is serve's operation and a remote handle here; the
  export file landed in the data dir. All 13 read tools (incl. `plan` and an unknown `operation_get`): zero route
  requests, slot 0 opens, `app_status` reports the lock held by `serve`. All 5 egress tools in `allow` mode: each
  operation exists in serve's OperationManager, is a remote handle here and not a local one; one Nominatim dispatch.
- **T-RTE-02** — no serve: the write slot opens per call, nothing forwarded; a stale `server.json` (dead pid, closed
  port, no lock) changes nothing; a live `serve` holder whose `server.json` names another pid or has no agent block →
  the A05 `operation_busy` (`details {pid, mode: "serve"}`), nothing forwarded.
- **T-RTE-05** — `ask`: one elicitation, asked while the Nominatim spy had 0 requests, then exactly one `/search` in
  serve; the token is spent (`not_found` on reuse); slot 0 opens. Declined → `cancelled` "Declined — nothing was
  sent", nothing forwarded, nothing dispatched. Drift: `allow` + serve's endpoint changed after the plan → `conflict`
  "The plan changed — plan again … Nothing was sent." from serve (`agent.call ok:false kind:conflict`), zero
  dispatches, token spent; `ask` + serve's `network.contact` changed while the human was asked → `conflict` naming
  `network.contact`, zero dispatches. `planSpent: false` (prospect purged in serve after `contacts_find` was planned)
  → `not_found`, no operation in serve, the token still valid here. `waitMs: 0` → a running handle (remote);
  `operation_get` (forwarded, `waitMs` 20 s) → `succeeded` with attribution, the `done` progress event relayed to
  `onprogress`. `operation_cancel` forwarded → `cancelled` in serve; aborting the MCP call that started a geocode →
  the call rejects and serve's host shows both operations `cancelled`. §7.3 (a HEAD of 2 000 000 bytes over a
  1 000 000 limit, MockFileHost on the spy): `ask` → two elicitations (the second with A05's size text), HEAD ×2,
  GET ×1, `succeeded`, two `osm_import` calls in serve; `allow` → `needs_confirmation` with a `followUpPlanToken`
  minted here (the same on a forwarded `operation_get`), refused by another tool, accepted once by `osm_import` →
  `succeeded`, GET ×1, then spent.
- **T-RTE-06** — serve stopped between calls (`server.json` removed) → the next write runs locally (slot 1 open), the
  routed remote handle → `not_found` with the "has stopped" message (get and cancel), both notes present; a serve
  holder alive at decision time but gone when the slot opens (connection refused) → one local retry succeeds; a holder
  that stays alive with a dead port → the busy error after the one retry, and for egress the plan token is put back
  (`peek` still works) with zero dispatches; the lock free when the router looked, then serve took it (slot busy) →
  looks again and forwards (serve wrote the note).
- **T-RTE-07** (MCP half) — an agent block with `rpc: 2` / version 2.0.0 → `config_error` exit 3 with both versions
  and protocols, nothing forwarded, slot 0, nothing written; a serve answering for app version `9.9.9-skew` → its
  `config_error` is the tool error for a write and for `geocode` (the plan token stays valid), nothing ran in serve,
  zero dispatches.
- **T-RTE-08** — two MCP processes (two shells, one data dir) routing to one serve: 3 × 50 `notes_replace` items from
  the first and 50 from the second fill serve's per-token 200; the second's next 50 → `validation` with
  `DESTRUCTIVE_MESSAGE` and `details.limit` 200 from serve, although that process has used only 50 of its own cap
  (its refused reservation was given back: 50, the first's 150, serve's host 200); a third process whose own cap is
  nearly spent is refused locally, nothing forwarded.
- **T-RTE-10** (`route-contract.test.ts`) — the built `serve --no-open` child and the built stdio MCP child (SDK
  client pinned to 2026-07-28, form elicitation) on one temp data dir with the file secret backend and a 127.0.0.1
  Nominatim stub: `prospects_list` local; `contacts_add`, `outreach_save` in serve; `plan` (local) shows the stub's
  host; `geocode` → the consent asked with 0 stub requests, then exactly one stub request with the configured contact
  in its User-Agent, `succeeded`; serve's log is exactly `contacts_add, outreach_save, geocode`; a declined second
  geocode sends and forwards nothing; serve's `GET /api/v1/prospects/:id` shows the contact and draft
  `createdVia: "agent"`; SIGTERM serve (exit 0) → the next `notes_append` runs locally and `prospects_get` reads it;
  the MCP child's stderr is its one start line and holds no token.

**Changed existing test (an intended A06 change).** T-MCP-02 (`test/mcp/egress.test.ts`, "src/mcp imports no network
module") now allows exactly one exception — `node:http` in `src/mcp/agent-client.ts` — and asserts that file dials
only `127.0.0.1` (two `host:` occurrences: `"127.0.0.1"` and `` `127.0.0.1:${target.port}` ``; no `https`, no
`fetch`). Every other assertion of the test is unchanged; no other existing test changed.

**Interpretations**

1. *undici vs. node:http.* The MCP ring may not import undici (the adapter's dependency); `node:http` keeps the
   change to one file and one T-MCP-02 exception, no ring rule change.
2. *Which reads route.* Only `operation_get` of a handle this process recorded as remote; the plain read path never
   reads `server.json`. `operation_cancel` is a write tool (A05) and so is routed for unknown handles too — a cancel
   of another MCP client's routed operation works while serve runs.
3. *Fallback scope.* "Retry once locally" applies only when the connection was never established; any failure after
   that (serve crashed mid-call, malformed answer) is an `internal` error, because the call may have run in serve.
4. *Consent fields and plan-token custody* — as in MS22b interpretations 1, 2, 7: the forwarded `consent` carries the
   plan the human saw; the token is taken before the forward and restored when serve provably did not use it.
   *[Corrected by D073 (review S5): a 5xx answer was restored too.]*
5. *Follow-up token minting.* The follow-up token is minted from the plan record this process forwarded (not from
   serve's `request`), bound to the same tool, once per handle; serve's re-run recomputes the plan and drift-checks it
   as for any routed egress call.
6. *Busy→forward and limits.* After a local busy → forward, the forward is the call's single retry (no second local
   attempt). The MCP-side destructive reservation is settled with the forwarded batch's `succeeded`.
7. *Version skew* is reported, never worked around: a block with another `rpc` is refused before any request; a same-
   `rpc` serve of another app version refuses at its handshake and that `config_error` is returned unchanged.

**Files.** New: `src/mcp/{router,agent-client}.ts`, `test/mcp/{route,route-contract}.test.ts`. Changed:
`src/mcp/{server,shell,operations,tokens,envelope}.ts`, `src/agent/write-tools.ts` (`destructiveItems`),
`test/mcp/egress.test.ts` (T-MCP-02, above), this log.

**Mutation check** (25 mutants over MS22b + MS22c, each file restored and its SHA-256 verified, all killed — the
MS22c ones): reads forwarded, no MCP-side destructive reservation, no restore on `planSpent: false` / on a refused
call, no pid match with `server.json`, no local retry, no look-again after busy, no second consent round, remote
operations not forwarded, the client sending an `Origin` header, the plan token not taken before forwarding — each
failed a named T-RTE test in `test/mcp/route.test.ts`.

**Verification** (this tree): `pnpm check` — `biome check .` clean (282 files), both `tsc --noEmit` clean,
`vitest run` **762 passed + 4 skipped** (68 files; MS22b: 742 + 4; MS22a: 731 + 4). `pnpm build` ok (`dist/agent/
{rpc,rpc-host}.js`, `dist/mcp/{router,agent-client}.js`, `dist/server/routes/agent.js`). `node scripts/install-check.mjs`
PASS (packed tarball, no lifecycle scripts, `--version`, MCP over both eras with 37 tools, serve launch + session).

**Left for MS22d / residual risks**

- MS22d (A06 §9 table: README lock section, privacy, architecture, CHANGELOG, independent review, OS matrix,
  smoke with Claude Code) is not part of this work.
- The route trusts any local process that can read `server.json` (0600 in the 0700 data dir) — by design (D065).
- A forward that fails after connecting returns `internal` without retrying; the call may or may not have run in
  serve (the user sees serve's pid in the message).
- Progress from serve is relayed in one batch with the answer (no streaming), so long waits see their progress at the
  end of each `waitMs` window.
- Remote handles are capped at 200 per MCP process; an evicted handle answers `not_found` like an unknown one.

## MS22d — (A06) docs

Spec: A06 §1, §9 (MS22d row), §11 (new). Branch `feat/mcp-route-serve`. Docs only: no file under `src/` or `test/`
changed, and `docs/decisions/DECISIONS.md` is unchanged (D064–D070 stand as approved).

**What changed**

- `README.md`, "Use it from an AI agent (MCP)": the "One writer at a time" paragraph is replaced by "Next to the web
  app": without `serve` the lock is taken per write call; with `serve` running, write and egress tools run in `serve`
  over its `127.0.0.1` listener while reads stay local and consent stays in the client; CLI writes still fail busy
  while `serve` runs (and an agent write fails busy during a CLI write); `serve` waits ≤ 10 s at start for an MCP / CLI
  write in flight; MCP and `serve` must be the same version (an error naming both). "Read and local-write tools never
  touch the network" became "never send anything off your machine" (they now reach `serve` on loopback).
- `docs/privacy.md`, MCP section: the "No network listener" bullet names the one connection of the MCP server's own
  (a running `serve` on `127.0.0.1`); new subsection "The local agent route (while `serve` runs)" — local only and no
  new egress (an egress request leaves from `serve` instead, to the planned hosts only); the per-launch 256-bit token
  in `server.json` (`0600`, in the `0700` directory, removed on exit, a crash leftover ignored *[wrong as built — review S1: a leftover whose pid was
  reused was trusted; fixed by D071, and privacy.md now describes the handshake]*), never logged or
  returned; why browsers cannot use the route; same-user trust equal to the CLI; consent still in the MCP client and
  `serve` re-checks the plan; the version refusal; what `serve` logs. "Turning things off" notes that the route
  exists only while `serve` runs. It is a `###` subsection, so T-REL-03's MCP-section slice still includes it.
- `docs/architecture.md`: a note under the overview diagram; the rings (`src/app/server-info.ts`; the agent ring's
  two hosts and its new files `limits.ts`, `operation-table.ts`, `rpc.ts`, `rpc-host.ts`; mcp's `router.ts` and
  `agent-client.ts`, its one `node:http` import; a new **server** bullet for the `src/server/routes/agent.ts`
  exception); the lock section (the `serve` start-up wait, no MCP lock while `serve` runs, a row for routed tools —
  `export` and the dry runs included — and CLI writes not routed); a new section "The agent route (A06)" with the
  router flow diagram, gate, token, handshake, consent custody, operations, limits and failures; the agent-egress
  flow; a security-boundaries bullet for the route; `server.json`'s agent block in the data directory list.
- `CHANGELOG.md` `[Unreleased]` (heading now names both branches): Added (agent writes while the web app runs),
  Changed (no busy for MCP writes while `serve` runs, the start-up wait, the version rule, the `server.json` agent
  block, the `src/agent` move), Security (the route's token and gate, serve's re-validation, re-plan, per-token caps
  and redaction).
- A06 spec: Status → IMPLEMENTED (MS22a–c), independent review pending; new §11 "Implementation notes" with the ten
  build readings (the consent carries the plan; egress `args: {}`; `planSpent`; the follow-up without summary text;
  the extra `Sec-Fetch-*` / method hardening; the `node:http` client; the local fallback only before the connection;
  `operation_cancel` routing; serve executes in `allow` mode; the start-up wait covers `mcp` / `cli` only), three
  further decisions (refusal vs. tool error, per token = per launch, shutdown) and the residual risks.

**T-REL-03.** Its existing assertions (the egress classes and hosts; A05 ext.: the MCP section and the README's
agent setup, including `customer-finder serve`, every tool name and the privacy anchor) pass unchanged. A06 §8 also
lists a **T-REL-03 ext.** (privacy.md documents the agent route: local only, token in `server.json`, same-user
trust). No such assertion exists in `test/release.test.ts` yet, and this docs-only milestone does not add one.
*[Added with the review fixes (S9): T-REL-03 (A06 ext.).]* The
new subsection contains the phrases such a check would look for (`127.0.0.1`, `server.json`, `0600`, "Same-user
trust", "no new egress").

**Verification** (this tree): `pnpm check` — `biome check .` clean (282 files; Biome does not check `docs/`), both
`tsc --noEmit` clean, `vitest run` **762 passed + 4 skipped** (68 files; unchanged from MS22c).

**Left for A06**

- The independent code review (running in parallel with this milestone), the full OS matrix (CI), and the client
  smoke test: Claude Code with `serve` running (a write visible in the web app, a consented egress call, `serve`
  stopped mid-session → local writes).
- The T-REL-03 ext. assertion (above), if the review wants it as a test.

## A06 review fixes (S1–S9)

Review: `~/.hermes/cache/scratch/a06-review.md` (code at 4b91427, docs at 580a5af; verdict FIX-SOON), probes in
`~/.hermes/cache/scratch/a06-review/`. Rulings: D071–D075 (`docs/decisions/DECISIONS.md`). Branch
`feat/mcp-route-serve`, base 580a5af. No new dependency; rings unchanged (the agent ring already allowed
`node:crypto`; `src/mcp/agent-client.ts` keeps its single `node:http` import and exactly two `host:` entries, so
T-MCP-02 is unchanged).

**RED evidence method.** Every new or changed test file was copied into a scratch worktree of 580a5af
(`<scratch>/cf-a06-red-wt`, `node_modules` linked; removed afterwards) and run there: 25 of the 64 tests in
the eight touched test files fail on 580a5af, each on an assertion (quoted below); the tests that only pin behaviour the review found
correct pass on both trees and are proven by mutation instead (marked *characterization*). The tests make their own
nonces and recompute both D071 HMACs from the spec text with `node:crypto`, so none of them depends on a symbol that
580a5af lacks.

**S1 (major) — the MCP process authenticates `serve` before anything leaves it (D071).**
- *Fix.* `serve`: `POST /api/v1/agent/hello` (`src/server/routes/agent.ts`; the security middleware runs the agent
  gate on both exact paths, `AgentGate.paths`) — no bearer check, every other gate check, a malformed body counts as a
  failed attempt; answer `{rpc, pid, port, version, proof}` (`agent/rpc` `helloProof`). The call path now also
  requires `X-Customer-Finder-Nonce`; `AgentEndpoint.seal` signs every answer of a call that passed the bearer check
  (200, 4xx refusal, 5xx from `onError`) with `X-Customer-Finder-Signature` (`responseSignature`).
  MCP (`src/mcp/agent-client.ts`, rewritten as `HttpAgentClient`): per call one `http.Agent({keepAlive, maxSockets:
  1})`; the hello (`{rpc, nonce}`, no Authorization) must return a proof that verifies (`macMatches`, constant time)
  for `server.json`'s pid and port; the call is written only when its request holds the verified socket (otherwise it
  is destroyed unsent → `UnverifiedServeError`); the answer's signature is checked before parsing (failure →
  `internal` naming the port, no fallback). Router: `UnverifiedServeError` = nothing sent → `server.json` treated as
  stale (local write slot → the honest busy error; egress: token restored, local attempt) plus one stderr line per
  listener (`customer-finder mcp: not routing to 127.0.0.1:<port> (server.json names serve pid N): <reason> — treating
  server.json as stale`, never the token); `operation_get` / `operation_cancel` of a remote handle → `not_found`
  "has stopped". `withOwnUntrusted`: the forwarded `untrusted` = serve's ∪ the tool's own. No verification cache
  (D071). Process start time in the lock: not done (the handshake is the control).
- *Tests.* `test/mcp/route-review.test.ts`: "an impostor on a stale server.json's port gets only the hello …" (four
  impostors: a plain HTTP server, garbage, a forged hello, a proof under another token; plus an egress call: the
  impostor's received bytes contain one `POST /api/v1/agent/hello` with `{rpc, nonce}` only — no `authorization`, no
  token, no note text, no `/api/v1/agent/call`, no consent; the tool error is `operation_busy {pid: 4242, mode:
  serve}`; the plan token stays valid; 5 stderr lines, none with the token, none repeated); "a valid proof for another
  pid or port … is refused"; "the call goes out only on the connection the hello verified" (a listener that sends
  `Connection: close` after a valid hello gets no call); "a peer that passes the hello but answers unsigned or wrongly
  signed → internal naming the port, no local fallback; a forged planSpent:false does not restore the plan"; "the
  forwarded untrusted pointers are the union …". `test/server/agent-route-review.test.ts`: "the hello: no token;
  proof = HMAC(…) …; a malformed hello is a failed attempt" (Origin, Cookie, each Sec-Fetch-*, no custom header,
  text/plain, GET, foreign Host → refused; 5 malformed → 429; a valid hello still answers); "every answer of an
  authenticated call is signed over its nonce and body — 200 and refusals; no nonce → 400; unauthenticated refusals
  are unsigned". `test/server/agent-process.test.ts` T-RTE-04: the built `serve` child answers the hello for its own
  pid and port, and `httpAgentClient` completes a call against it.
- *RED on 580a5af.* impostor: `a plain HTTP server: expected { kind: 'internal', … } to match object { kind:
  'operation_busy' }` (the old client posted the call — bearer token and note — to the impostor); other pid: `{"pid":
  9999}: expected { kind: 'internal' … } to match … 'operation_busy'`; verified connection: same; unsigned: `none:
  expected {} to match object { kind: 'internal', exitCode: 1 }` (the forged 200 was accepted); union: `expected []
  to deeply equal ArrayContaining{…}`; hello route: `expected 401 to be 200`; signatures: `expected false to be true`;
  child process: `expected 401 to be 200`.

**S2 — `planSpent` on serve's call-rate refusal (D073).**
- *Fix.* `AgentRpcHost.call` sets `planSpent = plans?.spent ?? false` on every answer (the cap runs before the
  consent is seeded); the route's pre-execution refusals (body cap, JSON, handshake, schema, `host.admit` routing
  rules, 415) answer `{error, planSpent: false}` (`AgentEndpoint.refusal`).
- *Tests.* route-review "S2 serve's per-token call-rate cap refuses a routed egress call before anything ran → the
  plan token stays valid (allow and ask)"; agent-route-review "serve's per-token call-rate cap refusing an egress call
  → planSpent false on the wire"; T-RTE-07 (changed) expects `planSpent: false` on the version refusal.
- *RED.* MCP: `ServiceError: Unknown, used or expired plan token — plan again` at the `peek`; route: `expected
  undefined to be false`; T-RTE-07: `expected { error: { … } } to deeply equal { error: …, planSpent: false }`.

**S3 — body cap parity (D072).** Derived cap **24 MiB = 25 165 824 bytes**: the largest legal call is
`outreach_save` with 18 318 563 bytes of arguments (50 × subject 1 000 + body 50 000 + notes 10 000 + promptVersion 40
characters, each a 6-byte escape; ids 24 bytes), < 1 KiB of wire fields, +30 %, next MiB.
- *Fix.* `AGENT_BODY_LIMIT` (`agent/rpc`), `readJson(c, schema, limit)`; the MCP client refuses a larger body before
  sending (`validation`, `tooLargeMessage`), maps a signed 413 to `validation` (exit 2, "split it into smaller
  batches"); its answer cap is 32 MiB (`MAX_RESPONSE_BYTES`; the largest answers echo 50 drafts).
- *Tests.* `test/server/agent-body-cap.test.ts` (walks the JSON Schema of every routable tool's input: no unbounded
  field, largest = `["outreach_save", 18318563]`, cap ≥ 1.3× and ≤ 2× it; the largest call built for real with
  `\u0001` passes the tool and call schemas and fits); route-review "outreach_save 25 × 50 000-character bodies
  (escapes, multibyte) succeeds locally and routed, with the same stored text" (quotes, backslashes, newline, tab,
  U+0001, é, 中, 😀), "a signed 413 … is a validation error (exit 2)", "a call body over the cap is refused by the
  client before anything is sent" (0 connections); agent-route-review "a body above the browser routes' 1 MiB passes
  the agent route …; above AGENT_BODY_LIMIT → 413, signed, planSpent false" (and a browser route still 413s at 1.1 MB).
- *RED.* parity: routed `internal … refused the agent call (HTTP 413 payload_too_large: Body larger than 1048576
  bytes)`; 413: `expected { kind: 'internal' … } to match object { kind: 'validation', exitCode: 2 }`; pre-check:
  `expected ServiceError … to match object { kind: 'validation' }` (the old client sent the 25 MiB); cap: `expected
  undefined to be 25165824`; route: `expected 413 to be 200`.

**S4 — refusal log bound (D074).**
- *Fix.* `RefusalLog`: one `agent.refused {reason, status}` per refusal class (the reason; `rate_limited` for 429s)
  per minute; `agent.refused.suppressed {class, count}` at the next refusal after the window or on `serve` stop
  (`startServer().close()` flushes).
- *Tests.* agent-route-review "300 refused requests → one agent.refused line per refusal class, then one summary line
  each; a valid call still works and is logged" (403 ×5 / 429 ×295 → 2 lines; after the window `[origin, 4]`,
  `[rate_limited, 294]`; the stop flush). T-RTE-03 limit test (changed, below).
- *RED.* `expected [ [ 'origin', 403 ], …(299) ] to deeply equal [ Array(2) ]`; T-RTE-03: `expected [ [ 'token',
  401 ], …(7) ] to deeply equal [ [ 'token', 401 ], …(2) ]`.

**S5 — no restore after a 5xx (D073).**
- *Fix.* client: only a signed 4xx is `CallRefusedError` (carrying `planSpent`); a 5xx (or other non-200) is
  `internal` "… it may have run". Router: restore only on `unsent(e)` or `CallRefusedError && planSpent === false`,
  or a 200 with `planSpent: false`.
- *Test.* route-review "S5 a signed 5xx keeps the plan token spent; a signed 4xx restores it only with
  planSpent:false" (500, 500 claiming `planSpent: false`, 422 with / without it).
- *RED.* `500 internal: expected [Function] to throw an error` (the token was valid again).

**S6 — the MCP process redacts the agent token.** *Fix:* `Router.target()` registers `server.json`'s token with
`shell.redactor`. *Test:* route-review "an error that echoes the token reaches the agent redacted" (`bad call for
***`). *RED:* `expected 'customer-finder notes_append: error —…' not to contain 'RRRR…sEcReT…'`.

**S7 — no spurious busy while `serve` starts (D075).** *Fix:* `Router.#targetAfterBusy`: after a busy by `serve`,
while `server.json` is missing or names another pid, look every 100 ms for up to 2 s (`RouterOptions` `sleep`,
`serveWaitMs`, `serveWaitStepMs`, `log`), then route; a `server.json` naming the holder without an agent block is
final. *Test:* route-review "the router looks every 100 ms for up to 2 s and then routes; without server.json: the
busy error after 20 looks; an older serve's server.json: busy at once" (lock under pid 4242, never this process —
review S9.9). *RED:* `{"ok":false,"error":{"kind":"operation_busy",…}}: expected true to be false`.

**S8 — docs.** D071–D075 appended (D066 untouched; its `node:crypto` clarification is in D071 and A06 §4). A06:
status, §3 (body cap, failures logging, new 3a hello), §4, §7 A3 row, §8 rows, §11.3 / §11.7, "Review fixes" and
residual risks. `docs/privacy.md`: the crash-leftover sentence replaced by the handshake bullet, the failure-log and
size notes. README: one handshake sentence. `docs/architecture.md`: flow diagram, gate (cap, nonce), authenticity,
custody, failures, ring note. This log: superseding notes on MS22b interpretation 7, MS22c (client bullet, egress
split, interpretation 4), MS22d (privacy summary, T-REL-03). `src/mcp/agent-client.ts` header rewritten. CHANGELOG
`[Unreleased]`: Security (route bullet, review fixes) and Fixed (S3, S7).

**S9 / T-REL-03 ext.**
- path variants (agent-route-review, from P1): 18 rows over both agent paths, agent vs browser credentials — the 6
  variants that normalise to `/api/v1/agent/call` run only through the agent gate (browser credentials 403), the 8
  others fall to the browser rules (agent credentials 401, browser 404); likewise for the hello. *RED* only for the
  hello rows (`agent /api/v1/agent/hello?x=1: expected 401 to be 200`); the call rows are *characterization*.
- Sec-Fetch-Mode / Sec-Fetch-Dest rows in the T-RTE-03 matrix: *characterization*.
- nothing forwarded before the consent accept (route-review "ask: nothing is forwarded …"): *characterization*
  (pins `router.forwarded`, `agentCalls()` and the Nominatim spy at elicitation time).
- the declined §7.3 second round (route-review): `cancelled` "Declined — the download was not started", HEAD 1, GET
  0, one `osm_import` in serve, `planTokens.size` 0 — *characterization*.
- T-REL-03 (A06 ext.) in `test/release.test.ts`: the privacy subsection names `127.0.0.1`, the route, "no new
  egress", `server.json`, `0600`, `0700`, same-user trust, the handshake (`POST /api/v1/agent/hello`, "signed",
  "neither the token nor"), no "a file left behind by a crash is ignored"; README's agent section says "handshake".
  *RED:* `handshake: expected '…' to contain 'handshake'`.

**Changed existing tests (intended).** `test/server/agent-route.test.ts`: the header helper sends a nonce (D071);
T-RTE-03 matrix +2 rows; T-RTE-03 limit test asserts the D074 lines and summaries instead of one line per failure;
T-RTE-07 expects `planSpent: false`; the body test's 1.1 MB call now reaches the tool (`items.0.name` validation)
instead of a 413. `test/server/agent-process.test.ts`: nonce in `agentCall`; T-RTE-04 adds the hello and client
checks. `test/mcp/route.test.ts` ("busy → look again → forward"): the in-process serve answers as pid 4242 (new
`pid` option of `test/testkit/serve.ts`), the pid its `server.json` names. `test/mcp/lock.test.ts` T-MCP-06: the
router gets an instant `sleep` (its foreign `serve` holder never writes `server.json`, so D075 would wait 2 s per
blocked call). No assertion was removed.

**Mutation check** (`~/.hermes/cache/scratch/a06-fix/mutate.py`, anchors asserted, every file restored by content and
its SHA-256 verified): 23 mutants, 23 killed — hello proof unchecked; hello pid/port unchecked (killed by the stderr
reason: the proof alone would also refuse, being bound to `server.json`'s pid and port); signature unchecked; call
not bound to the verified socket; token sent on the hello; 5xx as a refusal; 413 not `validation`; no size
pre-check; restore on any refusal; no union; no redactor registration; no `server.json` wait; waiting on an older
serve's file; unverified listener not stale; `planSpent` only with consent; 1 MiB cap on the route; refusals without
`planSpent`; refusal log unthrottled; answers unsealed; agent paths by prefix; egress forwarded before consent; a
declined round keeps its token; a malformed hello not counted.

**Verification** (this tree): `pnpm check` — `biome check .` clean (285 files), both `tsc --noEmit` clean,
`vitest run` **785 passed + 4 skipped** (71 files; 580a5af: 762 + 4). `pnpm build` ok. `node scripts/install-check.mjs`
PASS (packed tarball, no lifecycle scripts, `--version`, MCP over both eras with 37 tools, serve launch + session).

**Left open / residual.** A same-user process that reads `server.json` can still answer the hello (same-user trust,
D065). One hello per routed call (an extra loopback round trip; not measured). The full OS matrix (CI) and the
Claude Code smoke with `serve` running are still open from MS22d.

## MS22 — A06 client smoke with `serve` running, and CI matrix

Temp `CUSTOMER_FINDER_HOME` (`~/.hermes/cache/scratch/cf-smoke/home`, file secret backend, Nominatim endpoint = a
loopback stub on 127.0.0.1:47811 that logs every request). Built `dist` @46c9c26. `customer-finder serve --no-open`
running: `server.json` and `instance.lock` both mode 600, `server.json` carries the `agent` block (`rpc: 1`,
`version: 1.0.0-rc.1`). `~/.local/share/customer-finder` untouched (DB mtime 2026-10-30).

| Client | Result |
|---|---|
| Claude Code 2.1.316, `claude -p --mcp-config … --strict-mcp-config` | `prospects_list` (local read) ok; `contacts_add`, `outreach_save` (a draft the model wrote), `notes_append` ok **while serve held the lock** — serve's log has `agent.call` lines for exactly these three tools; the web API (`GET /api/v1/prospects/3` with a browser session) shows the contact, the draft and the note, `createdVia: agent`. `plan(geocode)` ok; `geocode` → `cancelled` "Declined — nothing was sent" (non-interactive), no `agent.call geocode`, stub log empty |
| Claude Code 2.1.316, interactive (PTY) | the consent dialog ("customer-finder wants to run geocode. Accept to allow it to send: the location text "Emporia, KS" and a User-Agent with your network.contact → 127.0.0.1:47811 … Decline: nothing is sent.") shown by the MCP process; stub empty before Accept; after Accept serve logged `agent.call geocode ok 22 ms` and the stub saw exactly one request `/search?q=Emporia%2C+KS&format=jsonv2&addressdetails=1&limit=5`; candidates returned with the ODbL attribution |

The agent token occurs 0 times in serve's log. On stop, serve removed `server.json` and `instance.lock`.

**CI.** Run 41568475387 (workflow_dispatch @46c9c26): all 9 jobs green — `check` on ubuntu / macos / windows × Node
22.19.0 and 24.21.0, `install-check` on ubuntu / macos / windows.

**Not exercised:** Hermes against a running serve (the routing is client-independent; Hermes was smoke-tested against
the A05 local path); the cost of the per-call hello round trip was not measured; a serve crash mid-call (covered by
tests only: no local retry after a connection, `internal` naming serve's pid).

## PR #3 review fixes (P3-1–P3-10)

Review of PR #3 at 8cfb75b (owner: "merge if good"). The report file named in the brief
(`~/.hermes/cache/scratch/review-pr3.md`) and its probes directory were not on disk when the fixes started, and the PR
has no review comments; the fixes follow the finding list P3-1–P3-10 as handed over. Ruling: **D080**
(`docs/decisions/DECISIONS.md`; D077–D079 are reserved for `feat/mcp-server`). Branch `feat/mcp-route-serve`, base
8cfb75b. No new dependency; rings unchanged (`src/mcp/agent-client.ts` keeps its single `node:http` import). Wire:
`rpc` stays 1; the signed text gains the status and the hello answer loses pid / port / version — both sides ship in
this PR and the version check refuses a mixed pair. Environment note: the main checkout's `node_modules` had lost
`@modelcontextprotocol/*` (installed from another branch's lockfile); `pnpm install --frozen-lockfile --offline`
restored them from the store, with no manifest or lockfile byte changed.

**RED evidence method.** Every new and changed test file was copied into a scratch worktree of 8cfb75b
(`<scratch>/cf-red-pr3`, `node_modules` linked, removed afterwards) and run there: **29 of 41** tests in the
five files fail on 8cfb75b, every one on an `AssertionError` (no import or type error: the tests make their own nonces,
recompute both HMACs — with P3-5's status — from the spec text with `node:crypto`, and use only src symbols that
existed at 8cfb75b). 18 of the 19 new tests fail there; the 11 failing changed tests fail on the wire change (old hello
shape / signature text). One new test is a *characterization* (green on both trees), proven by mutation.

| Finding | Fix | Tests (new: `test/mcp/route-p3.test.ts`, `test/server/agent-route-p3.test.ts`) | RED on 8cfb75b |
|---|---|---|---|
| **P3-1** routed operations outlive the MCP process | `McpShell.close()` starts `Router.cancelRemote()` (in parallel with the local cancel / App close, awaited last): one `operation_cancel` per remote handle last seen `running` (`RemoteOperation.status`, updated from every answer; `OperationTable.liveRemote()`), through `HttpAgentClient` (hello + signed answer), all aborted after `SHUTDOWN_CANCEL_MS` = 1 s; a serve that is gone or restarted is skipped (`#servesStill`) | "a routed operation still running ends cancelled in serve after the MCP shell closes" (close < 1.5 s; serve's report `cancelled`; `agentCalls` = geocode, operation_cancel); "a remote operation already seen finished is not cancelled again; a serve that never answers does not hold the shutdown past ~1 s" (+ a serve stopped first: nothing forwarded) | `expected undefined to be 'cancelled'`; the second test: *characterization* |
| **P3-2** abort during the hello spent the plan token | `exchange` tracks `written`; an abort before the request got its payload, or any abort of the hello, is `CancelledUnsentError` (a `cancelled` ServiceError); the router restores the token and answers `cancelled` "Cancelled before the operation started — nothing was sent"; writes refund | "cancelled during the hello → the token stays valid, only the hello was sent; cancelled after the call was written → spent"; "(client) aborted after the hello verified but before the call request was written → CancelledUnsentError" (a signal whose second look is aborted) | `expected [Function] to not throw … 'Unknown, used or expired plan token'`; client: `expected UnverifiedServeError … to match { kind: 'cancelled' }` (the old client stops at the new hello shape) |
| **P3-3** no in-flight memory bound on the agent route | `AgentBudget` (`routes/agent.ts`): admitted on the call path before the body is read, released when the answer is built — ≤ `AGENT_INFLIGHT_BYTES` 64 MiB declared in flight (chunked = `AGENT_BODY_LIMIT`), ≤ `AGENT_MAX_LARGE_CALLS` 4 calls over `AGENT_LARGE_CALL_BYTES` 1 MiB; past it `AgentEndpoint.busy`: body read and dropped (`discardBody`, ≤ the cap), signed 429 `{error: {kind: operation_busy, details: {limitBytes, maxLargeCalls}}, planSpent: false}`, logged through the D074 refusal log (class `busy`). Client: a signed 429 → `CallRefusedError("operation_busy", …, {details: {pid, mode: "serve"}})` (exit 4 — the A05 busy shape, so agents retry later) | serve: "at most 4 calls above 1 MiB in flight …", "a call refused by the budget has its body consumed: the 429 arrives and the connection ends cleanly (no reset)", "at most 64 MiB declared in flight (a chunked body counts as the 24 MiB cap) …"; MCP: "budget exhausted → operation_busy (exit 4 …); the plan token stays valid and the destructive reservation is given back" | `expected 200 to be 429` (×3: the old route took every call); MCP: `expected {} to match object { kind: 'operation_busy' }` |
| **P3-4** oversized bodies read (and drained) before refusal | gate (`AgentEndpoint.check`): a declared `Content-Length` over `HELLO_BODY_LIMIT` (hello; a counted failure, 413) or over `AGENT_BODY_LIMIT` (call, after the bearer check: signed 413, `planSpent: false`) is refused before the body is touched; `readJson(…, {drain: false})` cuts a chunked body off at the cap (no `discardRest`); security.ts sets `Connection: close` on every non-200 agent answer | "a declared Content-Length over the cap … → 413 before any body byte; the answer closes the connection"; "the bytes serve accepts stay bounded" (a raw socket pumps up to 160 MiB: accepted ≈ 2.5 MiB for a 1 GiB declared hello or call and a chunked hello, ≈ 26 MiB for a chunked call — the 24 MiB cap plus the socket buffers; bounds 16 MiB / 40 MiB) | `expected 422 to be 413` (the old hello drained, then called it malformed); `hello, 1 GiB declared: 69468160 bytes accepted: expected … to be less than 16777216` |
| **P3-5** the status was outside the signature | `responseSignature(token, nonce, status, body)` = HMAC over `"cf-agent-resp\n" + nonce + "\n" + status + "\n" + sha256hex(body)`; serve's `seal` and the client's check both pass the HTTP status | serve: "serve signs nonce + status + body: every status verifies only with its own status (200, 413, 415, 422)"; MCP: "serve's 500 turned into a 422 in transit (body and signature untouched) is refused as unsigned …" (a TCP proxy rewrites the status line in front of the real serve) | serve: `expected '4Lcc…' to be 'XZEe…'`; MCP: `expected 'boom in serve' to contain 'not signed by customer-finder serve'` (the old client took the swapped 500 as a refusal) |
| **P3-6** the hello exposed pid / port / version and ignored `rpc` | hello answer `{rpc, proof}` (`AgentHelloResponseSchema`); the client recomputes the proof for `server.json`'s pid and port; a hello of another `rpc` → 422 `config_error` `{details: {rpc: 1}}` naming only protocol numbers, signed over the hello's nonce (`helloOfAnotherRpc`), not a counted failure; the client turns a *signed* one into `CallRefusedError("config_error", versionMismatchMessage(…), {planSpent: false})`; unsigned → unverified as before | serve: "the answer is {rpc, proof}; a hello of another rpc → 422 config_error signed over its nonce, no pid or version, not a failed attempt" (6 in a row, no 429); MCP: "a signed 422 config_error to the hello → config_error naming both versions; nothing but the hello sent …; unsigned → stale as before" | `expected { rpc: 1, pid: …, …(3) } to deeply equal { rpc: 1, …(1) }`; MCP: `expected { kind: 'operation_busy' } to match { kind: 'config_error', exitCode: 3 }` |
| **P3-7** a transient hello failure read as "server stopped" | `#forwardOperation`: while the handle's serve is the live lock holder with the same token (`#servesStill`, looked at before every attempt), a forward that sent nothing but the hello is retried — `OPERATION_ATTEMPTS` 3, `OPERATION_RETRY_MS` 200 — then `operation_busy` (exit 4) `serverUnreachableMessage(pid)` "… it may still be running — retry in a moment", `details {pid, mode: "serve", operationId}`; `not_found` only when that serve is gone. `#reportUnverified`: one line per listener per `REPORT_WINDOW_MS` 60 s (`RouterOptions.now`), stale keys pruned | "operation_get of a remote handle retries (3 × 200 ms); persistent failure with serve alive → retryable operation_busy …; serve gone → not_found" (a client double failing the first N forwards); "the unverified-listener stderr line is rate-limited per listener and minute" | `{"kind":"not_found",…}: expected true to be false`; `expected [ Array(1) ] to have a length of 2 but got 1` |
| **P3-8** ambiguous failures refunded the destructive budget | `#forwardWrite`: a failure after the connection that is not serve's signed refusal (`CallRefusedError`) keeps the whole reservation (`kept = n`); `CancelledUnsentError` / unsent → refund | "a signed 5xx, a cancel after the call was written and a cut-off answer keep the items reserved; serve's signed refusal gives them back (real serve)" (5 → 5 after the refusal → 12 → 25) | `expected +0 to be 5` |
| **P3-9** docs drift | A06: status line; §2 diagram (the router looks before the write slot; the hello; the fallback); §3.2 (gate caps, budget); §3.3 (which refusals count — the hello's 415 does, the call's does not); §3.3a (status in the MAC, the hello's shape and `rpc`, what local processes can still learn); §5 (MCP shutdown cancel; unreachable ≠ stopped); §7 A3 + new A7–A9; §8 row; §11.3 / §11.5 (corrected) / §11.7; "PR #3 review fixes". privacy.md (signature, what other local programs see, size and busy, shutdown), README (busy, shutdown cancel), architecture.md (gate, budget, authenticity, custody, operations, limits), CHANGELOG `[Unreleased]` (Security, Fixed) | — | — |
| **P3-10** missing tests | the tests above, plus "an unexpected exception in the call path → 500, signed over nonce + 500 + body, no stack in the body" (serve) and "serve's 500 is signed and reaches the agent as internal 'it may have run'; the plan token stays spent, the reservation kept" (MCP) | serve: `expected 'gels…' to be 'ZFes…'` (old text); MCP: `expected +0 to be 4` |

**Budget numbers and memory (P3-3).** 64 MiB in flight holds two calls at the 24 MiB cap (the largest legal call is
18.3 MB) or three 20 MiB calls; four calls over 1 MiB at most. Rough measurement (`measure.mjs` in
`~/.hermes/cache/scratch/p3-mutation/`): a built `serve` child on a temp home (file secret backend), N concurrent
`notes_append` calls of 20 MiB each (fully received and JSON-parsed, then refused by the tool's 5 000-character
limit), peak RSS (`VmHWM` of the server process) above its idle peak (~105 MiB). One run each, Linux x64, Node 22:

| N × 20 MiB | 8cfb75b: answers, peak Δ | this tree: answers, peak Δ |
|---|---|---|
| 4 | 4 × 200, +210 MiB | 3 × 200 + 1 × 429, +183 MiB |
| 8 | 8 × 200, +311 MiB | 3 × 200 + 5 × 429, +169 MiB |
| 16 | 16 × 200, +493 MiB | 3 × 200 + 13 × 429, +237 MiB |
| 32 | 32 × 200, +737 MiB | 3 × 200 + 29 × 429, +198 MiB |

A received-and-parsed call costs about 4.5× its body at its peak (bytes, the decoded string, the parsed object); the
budget caps that at roughly 3 × 64 MiB plus the transient buffers of the drained refusals, independent of N.

**Changed existing tests (intended, the wire change).** `test/mcp/route-review.test.ts`: `signatureOf` takes the
status; the token peers and impostors answer the hello `{rpc, proof}`; "a valid proof for another pid or port" now
expects the reason "no valid proof of the agent token" for both (the answer carries no pid / port to name).
`test/server/agent-route-review.test.ts`: `signatureOf` / `signedBy` take the status; the hello answer is
`{rpc, proof}`; the 24 MiB + 1 body is now declared and not sent (`declaredOnly`) — the gate answers before reading,
and a client still writing when the refusal closes the connection may see a reset on macOS / Windows.
`test/server/agent-process.test.ts` T-RTE-04: the child's hello answer is `{rpc, proof}`. No assertion was removed.

**Mutation check** (`~/.hermes/cache/scratch/p3-mutation/mutate.py`, the skill's harness with labels; anchors
asserted, every file restored by content and `src/` diffed against a post-fix backup afterwards): **35 mutants, 35
killed** — 33 in the first run; the two survivors (the client's abort-before-write branch between the hello and the
call; the busy refusal's body drain) were states no test built, so the two tests "(client) aborted after the hello
verified but before the call request was written" and "a call refused by the budget has its body consumed" were added
(the drain one with a 20 MiB refused body: with 2 MiB, Node's own request dump happened to win the race against the
close), and both mutants were then killed. Mutants: no shutdown cancel; no 1 s bound; finished handles cancelled;
status not tracked; a gone serve not skipped; hello abort not unsent; no restore in the router; exchange abort mapping;
no byte budget; no large-call cap; chunked counted 0; large count / bytes never released; no client 429 mapping;
busy body not drained; hello / call gate size checks; call / hello drain; no `Connection: close`; `readCapped`
ignoring `drain: false`; serve signing a fixed status; the status out of the MAC on both sides; hello `rpc`
unchecked; the rpc refusal unsigned; the client ignoring a signed refusal / trusting an unsigned one; the hello
leaking the version; no retry; `not_found` on persistent failure; no re-check between attempts; the stderr line once
forever / unthrottled; refund on an ambiguous failure; keep on a signed refusal.

**Verification** (this tree): `pnpm check` — `biome check .` clean (287 files), both `tsc --noEmit` clean, `vitest
run` **804 passed + 4 skipped** (73 files; 8cfb75b: 785 + 4 in 71). `pnpm build` ok. `node scripts/install-check.mjs`
PASS (packed tarball, no lifecycle scripts, `--version`, MCP over both eras with 37 tools, serve launch + session).

**Left open / residual.** A client that keeps writing a body after the gate refused it may see a TCP reset instead of
the 413 / 401 on macOS / Windows (the MCP client never sends a body over the cap; the budget's 429 drains the body,
so it arrives cleanly). A routed operation whose `serve` does not answer the shutdown cancel within 1 s keeps
running there. The memory figures are single rough runs on one machine. The full OS matrix (CI) has not run on this
tree.

## PR #2 review fixes (P2-1–P2-9)

The fixes for the second independent review of PR #2 (`b89dc6e`; report `review-pr2.md`). The owner ruled on P2-1
(D077); the orchestrator approved the rest. Rule text: A05 §17 "PR #2 review fixes"; new decisions D078 and D079.

New tests, ids continuing the tables:
- `test/mcp/review-pr2.test.ts`: T-MCP-41–49;
- `test/integration/review-pr2.test.ts`: T-PIPE-12, T-DB-10, T-EXP-09, T-MRG-08, T-SET-14, T-CLI-10;
- `test/web/review-pr2.test.tsx`: T-WEB-20, T-WEB-21.

The tests use literals, not the fix's new exports, so on `b89dc6e` they fail on the behaviour. The one exception is
the `isWithin` unit test, which needs a helper that the fix exports. **RED:** the three new files were copied into a
scratch worktree at `b89dc6e` (`~/cf-red-pr2`, `node_modules` linked, removed afterwards) and run there. Result:
**23 of 24 failed on an assertion.** The one that passed is the intended control (T-MCP-47 drift: "a drifted plan
still spends its token", unchanged behaviour). T-WEB-21 passed vacuously at first, because `undefined` is "not
null". It was tightened to `toBeInstanceOf(HTMLElement)` and then failed too. The existing tests changed for P2-3
and P2-5 also failed there on their assertions: T-MCP-04 annotations, T-MCP-19 deltas, and the T-MCP-09 property test
(once the whitelist entry is gone). On the fixed tree all of them pass.

| Finding | Fix | Tests | RED on `b89dc6e` |
|---|---|---|---|
| P2-1 (D077) | `mcp.importDirs` (config schema: absolute, `path.resolve`d, de-duplicated, ≤ 20, default `[]`). Set it with `config set` (CLI) or Settings → "AI agents (MCP)" (web, one folder per line). `csvImportFile(path, dataDir, importDirs)` first checks that the real path lies inside the real path of a listed folder, by whole segments (`isWithin`, case-folded on win32/darwin). The refusal is the same for missing files, and names the setting and `customer-finder config set mcp.importDirs`. D063 follows. `.txt` dropped. The check runs on the read App for a dry run, and again on the write slot's App for an import. `app_status.csvImportDirs` = the count | T-MCP-41 (×3), T-SET-14, T-CLI-10, T-WEB-21; T-MCP-29 / T-MCP-34 / the testkit list the harness base | `Chrome Passwords.csv` in `Downloads` previewed (`expected false to be true`, the preview carried `bank.example`); `Unrecognized key: "mcp"`; `expected undefined to deeply equal { importDirs: [] }`; no settings section |
| P2-2 | Migration `0004_updated_via.sql`. `updatedVia` on the rows, set by `editor` on every edit path (pipeline patch / appendNote, contacts update / setPrimary, outreach update / mark, merge, MCP import fill). `ContactsService.update` clears `verified` when the email or phone changes (normalised; reformatting only keeps it). Exports `updated_via` (CSV last column, JSON). "Edited by an agent" badge | T-MCP-42, T-PIPE-12 (×3), T-DB-10, T-EXP-09, T-WEB-20 | `verified: true` after the agent changed the email; `expected undefined to be null` (no column); `0004_updated_via.sql` missing; CSV columns end at `created_via`; no badge |
| P2-3 | `W_DI` on `prospects_update` / `contacts_update` / `outreach_update`, and `D` on `export`. `batch(…, {overwrites})` reserves the items that would clear or overwrite a stored non-empty value, on the write slot's App before any write, then settles to the items that really did. An export that replaces a non-empty file counts 1. Pure additions and same-value saves count 0 | T-MCP-43 (×2), T-MCP-04 (annotations), T-MCP-19 (deltas) | `destructiveHint` false; `expected +0 to be 1` for an overwrite; `{ notes_replace: 50 }` without `contacts_update: 1` |
| P2-4 | `MergeService`: a field filled from a `created_via = agent` loser gets `field_sources = "agent"`, also over `csv_import`. OSM entries keep their source | T-MCP-44, T-MRG-08 | `expected { notes: 'agent' } to match { website: 'agent' }` (the warning disappeared); `csv_import` copied |
| P2-5 | `records_search.untrusted` += `/items/*/statement`; the T-MCP-09 whitelist entry removed | T-MCP-45, T-MCP-09 (property) | `untrusted` lacked it; the property walk found the gap once the whitelist entry was gone |
| P2-6 | `DISGUISING = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu` | T-MCP-46 (table, property 500 runs, consent over the wire) | `U+00ad: expected 'a\u00adb'` (raw); tag characters reached the consent text |
| P2-7 | `PlanTokenStore.restore(entry)`: when `def.start` throws, the token goes back (until its own expiry; trimmed by seq). Drift still spends the token | T-MCP-47 (×2, one a control) | second call `not_found "Unknown, used or expired plan token"` |
| P2-8 | `SourcesService.promote(id, {createdVia})`; MCP passes `agent`. The testkit seeds a promotable record; the MS21c write sequence (T-MCP-02 / 13 egress spies) now requires `failed === 0` for every write tool | T-MCP-48, T-PIPE-12, MS21c | `createdVia: "app"` after an MCP promote |
| P2-9 | README: write calls hold the lock per call, and egress tools / `csv_import` imports hold it until the operation ends. §11 T10: "≤ 50 running plus ≤ 50 finished" (`MAX_RUNNING_OPERATIONS`, `MAX_FINISHED` are two constants, so the spec was fixed, not the code) | T-MCP-49 | README still said "only for the length of each write call" |

**Existing tests changed on purpose:**
- T-MCP-04: four annotation rows (P2-3).
- T-MCP-19 per-call caps: records the per-tool deltas; the `contacts_update` item that overwrote "Owner" now counts (P2-3).
- T-MCP-09 property: the `statement` whitelist entry is removed, and `updatedVia` is an app-owned key (P2-5 / P2-2).
- T-MCP-29: the base is listed; `.txt` moves to the refused extensions; `/` is listed for the `/proc` case (P2-1).
- T-MCP-34: the base is listed (P2-1).
- The `app_status` snapshot: `schemaVersion` 4 and `csvImportDirs: 1`.
- Schema-version assertions use `loadMigrations().length`, and the migration-name check is at index 2 (P2-2).
- T-EXP contacts CSV: `updated_via` is the last column (P2-2).
- MS21c egress: every write must succeed (P2-8).
- Web fixtures: `updatedVia: null`, `mcp`.

## Integrate PR #2 review fixes into A06

`feat/mcp-server` @56d442a (the PR #2 review fixes P2-1–P2-9, `6f4eac0` / `9669e7f`, D077–D079, migration 0004, and
the merge of origin/main PR #4) merged into `feat/mcp-route-serve` @91ad9fe: merge commit `ad59504`, then one
follow-up commit "PR #3: route parity for PR #2 review fixes" (this section). Not pushed.

**Conflicts and how they were resolved** (git detected the MS22a renames for write-tools / egress-tools / files, not
for schemas / tools / tokens, whose old names still exist in `src/mcp` as protocol files):

| File | Resolution |
|---|---|
| `src/agent/write-tools.ts` (7 hunks) | both: header docs combined; imports (`exportReplaces`, A06's operations / read-tools imports; `DestructiveReservation` from `./context.js`); `contacts_set_primary` on `ctx.access` with `{ editor }`; csv_import `fileOf` on `ctx.host.dataDir` + `app.settings.current().mcp.importDirs`, read then write access. The auto-merged P2 hunks were rewritten from `ctx.shell.*` / `"agent"` to `ctx.limits` / `ctx.editor` (batch `overwrites`, the export reservation, contacts / outreach update, outreach_mark, records_promote `createdVia`) |
| `src/agent/egress-tools.ts` | both: A06's `operations` / `plans` + P2-7's try/catch around `def.start` with `plans.restore(entry)` |
| `src/mcp/schemas.ts`, `src/mcp/tools.ts` | A06's protocol-only files kept; the P2 hunks ported: `updatedVia` on the three row schemas / projections → `src/agent/schemas.ts`; `statement` in `RECORD_TEXT` and `app_status.csvImportDirs` (+ description) → `src/agent/read-tools.ts` |
| `src/mcp/tokens.ts` | header combined; the auto-merge had left TWO `restore()` methods (A06's router restore and P2-7's) — unified into one with P2-7's body (prune, no-op when live, 64-cap trim by `seq`) and both rationales |
| `README.md` | A06's "Next to the web app" with P2-9's lock wording ("for each write call … egress tools and `csv_import` (when it imports) hold the lock until the operation ends"); #2's "While serve … holds the lock, write tools are refused as busy … Stop the web app when you want the agent to write" dropped (untrue with routing); the serve-start bullet says an agent operation running longer than 10 s makes `serve` fail busy |
| `docs/decisions/DECISIONS.md` | D064–D076, D077–D079, D080 in numeric order |
| `docs/BUILD-LOG.md` | both: "PR #2 review fixes (P2-1–P2-9)" after "PR #3 review fixes (P3-1–P3-10)"; this section at the end |

Auto-merged cleanly and checked: CHANGELOG (one heading per type: Added, Changed, Fixed, Security), privacy.md,
A05 (§17, §11 T10), `src/agent/files.ts` (identical to 56d442a's `src/mcp/files.ts` but for the header), the services,
migrations (`0001`–`0004`, `0004_updated_via.sql` once; schema 4 = `loadMigrations().length`), web, testkit. Ported in
the merge commit because the core needs it to compile: `AgentPlans.restore(entry)` (agent/plan), serve's
`RoutedPlans.restore` (puts the taken seed back and clears `spent`; a discarded seed is not restored) and
`NO_PLANS.restore` (no-op). `test/mcp/review-pr2.test.ts` imports `consentLine` / `isWithin` from `src/agent`. Doc
statements the merge made untrue, fixed: A06 §6 and `src/server/startup.ts` ("the MCP process holds the lock only for
a call"), `src/agent/limits.ts` (the destructive tool list), architecture.md (`files.ts`: "the CLI's rules"), README
(`config set` is a write and fails busy while serve runs; serve's per-token cap).

**Where each P2 fix lives after the merge**

| Fix | Local (core) | Over the route |
|---|---|---|
| P2-1 (D077) | `agent/files.ts` `csvImportFile(path, dataDir, importDirs)`, `isWithin`, `.csv`/`.tsv` only, `IMPORT_DIRS_*`; `agent/write-tools.ts` csv_import `fileOf` (read App, then write App); `services/settings/config.ts` `mcp.importDirs`; `agent/read-tools.ts` `app_status.csvImportDirs`; web settings | the same core in serve, on serve's App settings (one stored config per data dir) |
| P2-2 | migration 0004, repos / ports / domain, services (`updatedVia`, contacts unverify), export column; `agent/schemas.ts` `updatedVia`; `agent/write-tools.ts` `{ editor: ctx.editor }` on contacts update / set-primary, outreach update / mark | serve's core: `ctx.editor = "agent"` (rpc-host; the route accepts only `editor: "agent"`) |
| P2-3 | `agent/write-tools.ts`: `W_DI` on the three update tools, `W_D` on export; `batch(…, {overwrites})` reserving on `ctx.limits`; the export reservation (`exportReplaces`) | serve's core reserves in its per-token limits; **follow-up:** the MCP side reserves `overwriteItems(app, tool, args)` on its read-only App and settles to serve's signed `destructive` |
| P2-4 | `services/merge` | service-level, so the same in serve |
| P2-5 | `agent/read-tools.ts` `RECORD_TEXT` `statement` | records_search is a read: local |
| P2-6 | `agent/egress-tools.ts` `DISGUISING` | consent runs in the MCP process (PREPARE) |
| P2-7 | `agent/egress-tools.ts` `execute` → `plans.restore(entry)`; `agent/plan.ts` `AgentPlans.restore`; `mcp/tokens.ts` `PlanTokenStore.restore` | `agent/rpc-host.ts` `RoutedPlans.restore` → the answer's `planSpent: false` → the router's existing `plans.restore(entry)` (D073) |
| P2-8 | `agent/write-tools.ts` records_promote `createdVia: ctx.editor`; `services/sources` | serve's core |
| P2-9 | README, A05 §11 T10 | A06 §6, `server/startup.ts` |

**Route parity (the follow-up commit).**
- **P2-3 on the MCP side.** The edit tools' destructive count depends on the stored rows, so `destructiveItems`
  (arguments only) could not see it: a routed overwrite counted only in serve. Now `#forwardWrite` adds
  `overwriteItems` for `OVERWRITE_TOOLS` (the three update tools + export) — the core's own rule (`EDITS`, the same
  `Overwrites` objects the batch uses; `mayOverwrite`; `exportReplaces` for export) — judged on the MCP process's
  read-only App, reserved before anything is sent (a full window refuses, nothing forwarded). The settle needs what
  serve kept, so serve's answer gained **`destructive`** (`CallLimits` in rpc-host wraps the per-token limits per call
  and counts the settled items; every answer, 0 when none). The MCP side settles to it (never above its
  reservation); a peer without the field settles to `succeeded` as before. A06 §11.11 documents it. It is an
  additive, optional field inside `rpc: 1`; both ends must run the same app version anyway (§3.4).
- **P2-7** needed no router change: the router already restores on a signed `planSpent: false`.
- **P2-1 / P2-2 / P2-8** needed none: the core runs in serve with serve's App and `ctx.editor`.
- Docs: A06 §5 (four rows), §8 (T-RTE-11–15), §11.3, §11.11; privacy.md ("The same rules in `serve`");
  architecture.md (consent, limits); CHANGELOG (Fixed); `agent/rpc.ts` header.

**Tests** — `test/mcp/route-p2.test.ts`, 12 tests, an in-process MCP shell against a real in-process serve:
- T-RTE-11 (P2-1): no folder listed in serve → passwords export, missing file, dry run and import all refused in
  serve (6 `agent.call` lines, `validation`), nothing read or imported; a listed folder admits its file (the import
  is serve's operation, rows `created_via agent`); a prefix-named sibling and `.txt` are refused.
- T-RTE-12 (P2-2 / P2-4 / P2-8): every routed edit leaves `updated_via agent` on serve's rows; the changed email
  unverifies; records_promote is agent-created with OSM sources kept; a merge marks the website from the agent loser.
- T-RTE-13 (P2-3): per call, the MCP window and serve's window move by the same amount (0 for additions, same value
  and an email that only differs in case — the MCP upper bound says 1, serve keeps 0 and its count settles it;
  1 per overwrite / clear / export overwrite; 8 and 8 in total); the signed `destructive` on the wire (an addition
  0, overwrite + addition 1, a trash with one unknown id 1); a full MCP window → refused before forwarding, nothing
  written, additions still forwarded; a full serve window → refused in serve, the export file unchanged, the MCP
  reservation given back.
- T-RTE-14 (P2-7): contacts_find with no AI provider in serve → `config_error` twice (not `not_found`), both in
  serve, nothing sent, the token live; the signed answer says `planSpent: false`, a forged fingerprint `true`; a
  plan that drifted in serve stays spent.
- T-RTE-15: tools/list byte-equal with and without serve (destructiveHint on the four tools); the routed geocode's
  consent shows tag characters and the soft hyphen escaped; records_search lists `/items/*/statement`.

**RED.** At the merge commit `ad59504` (the core ports done, the MCP-side parity not yet) 3 of the 12 fail, all
T-RTE-13 (`expected [ +0, 1 ] to deeply equal [ 1, 1 ]`, no `destructive` on the wire, an overwrite admitted past a
full MCP window). **Mutation check** (each change undone in turn, the file restored and its SHA-256 verified): all 8
killed — `RoutedPlans.restore` a no-op (T-RTE-14), the router's `overwriteItems` term (T-RTE-13 ×2), the settle to
`res.destructive` (T-RTE-13), serve's `CallLimits` count (T-RTE-13 ×2), the core's edit reservation (T-RTE-13 ×3),
the core's export reservation (T-RTE-13 ×2), the core's P2-7 restore (T-RTE-14), csv_import ignoring
`mcp.importDirs` (T-RTE-11 ×2).

**tools/list evidence (scratch script, not committed).** Built `dist/mcp/main.js` over real stdio (2025-11-25
`initialize` + `tools/list`) on a temp home with the file secret backend: without serve and with a built `serve
--no-open` child on the same home, and the built 56d442a (a temporary worktree, removed): **byte-identical**, 150 927
bytes, 37 tools, SHA-256 `eb413d7353c15a17…`; destructiveHint true on prospects_update, contacts_update,
outreach_update, export.

**Counts.** Merge commit: `pnpm check` **829 passed + 4 skipped** (76 files; 91ad9fe 804 + 4, PR #2 +25). After the
follow-up: **841 passed + 4 skipped** (77 files; +12). `pnpm build` ok. `node scripts/install-check.mjs` **PASS**
(run with `npm_config_offline=true`, from the npm cache).

**Open / uncertain.** (1) `destructive` is a new optional answer field without an `rpc` bump (same-version peers
only); an orchestrator may want a decision entry — none was added (D077–D080 were kept as they are). (2) A row
changed between the MCP process's read and serve's write can make serve keep more than the MCP side reserved; the
MCP side then under-counts by that difference (serve's own cap stays exact). (3) The OS matrix (CI) has not run on
this tree.

## PR #2 second-review follow-ups (Q2-1–Q2-3) and D081

The second independent review of PR #2's fixes (`feat/mcp-server` @56d442a, verdict **MERGE**, report
`cf-reviews/review2-pr2.md`) found three low / nit items, fixed here on `feat/mcp-route-serve`, where the code now lives
in `src/agent`, `src/services/contacts` and `src/adapters/tabular`. First `feat/mcp-server` @5c9175b (one test-only
commit: T-MCP-41's Linux case-sensitivity assertion only on POSIX hosts, because a Windows host's `path` is
`path.win32`) was merged in (`test/mcp/review-pr2.test.ts`, no conflict). D081 also records the PR #3 `destructive`
answer field that the previous section left open ("an orchestrator may want a decision entry"). Commits: the merge
`b5b25c5`, code + tests `feb500d`, then these docs. Not pushed.

**Q2-1 — a vanity number's letters (low).** `ContactsService.update` compared the phone by `phoneDigits`, so
`1-800-FLOWERS` → `1-800-ATTACKR` (digits `1800` both) kept `verified`. Now `phoneAlphanumerics` (domain/text: letters
and digits, `\p{L}\p{N}`, upper-cased) decides; spacing, punctuation and letter case still keep `verified`. Every shell
(the service is shared; in `serve` too). A05 §17 (P2-2) wording updated.

**Q2-2 — csv_import checked the path, then re-opened it by name (low, hardening; D081).**
- `agent/files.ts`: `csvImportFile` (the D077 / D063 rule, `realpath` + `lstat` only — the pre-check that lets a refused
  import take no lock) now `lstat`s the real path with `bigint` stats and refuses a link there ("changed while
  opening") and **`nlink > 1`**. New `readCsvImportFile` runs the rule, then opens the file **once**: `O_RDONLY |
  O_NOFOLLOW` where `constants.O_NOFOLLOW` exists (Linux, macOS; `ELOOP` / `EMLINK` → "The file changed while
  csv_import was opening it …"); `fstat` must give a regular file with the checked `dev` / `ino`, one link, 1 B…50 MiB;
  `stillAt`: on Linux `readlink(/proc/self/fd/N)` must be the real path, and everywhere `realpath(real) === real` and
  `lstat(real)` must give the descriptor's `dev` / `ino`; then the content is read from the descriptor (positional, at
  most 50 MiB — a file that grew past it is refused) and the descriptor closed. Every refusal is `validation` on
  `path`; `EACCES` / `EPERM` at the open are now a `validation` "permission denied" (were an internal error).
- **Port change** (`ports/sources.ts`): `TabularSource = string | Uint8Array`; `TabularReader.rows` / `inspect` take a
  source. `adapters/tabular` streams bytes in 64 KiB slices (`Readable.from`, not object mode), ZIPs through
  `yauzl.fromBufferPromise`, and `inspect` takes the size from the bytes. `src/agent` imports no adapter (rings
  unchanged, T-ARCH-01 green). `services/csv-import`: `CsvFile.content?: Uint8Array`; `#inspect` / `#rows` read
  `content ?? path`, so the preview, the dedupe review, `commit`'s header read and the operation's parse all use the
  checked bytes (and the SHA-256 is of exactly what is imported).
- `agent/write-tools.ts` csv_import: `fileOf` = `readCsvImportFile` (bytes to the service); the commit's read-App
  pre-check calls only `csvImportFile` (nothing opened before the write slot). Routed, all of it runs in `serve`'s
  core (A06 §11.12); the file never crosses the route.
- **Windows:** no `O_NOFOLLOW`, so Node's open follows a final link; the `lstat` before and the `fstat` after are
  compared (`bigint`: volume serial + 64-bit file index), which refuses a link swapped in (it resolves to another
  file); `nlink` is NTFS's link count; there is no `/proc`, so `stillAt` is the portable `realpath` + `lstat` pair.
  **Residual (macOS, Windows):** a directory on the path toggled between a link and the real directory in step with the
  checks (a link at the `lstat` and the open, the real folder at the post-open `realpath`, a link again at the
  post-open `lstat`) is not detected; on Linux the descriptor's own path refuses it. It needs write access to the
  listed folder's tree, which can place files there anyway. Not run on macOS / Windows here (CI matrix).
- **nlink rule:** a file with more than one hard link is refused for MCP imports even when every name lies inside a
  listed folder — `realpath` cannot see where the other names are; copying the list is the remedy (the message says
  so). The CLI and web uploads are unchanged.

**Q2-3 — an existence oracle through a link inside a listed folder (nit).** When `realpath` fails, the decision used the
lexical path, so `lists/dirlink/missing.csv` (dirlink → `~/Downloads`) answered "No such file" while an existing file
there got the outside refusal. Now `wouldBeReal` locates where the path would lie: the real path of its deepest
existing ancestor joined with the missing rest, following links on the way — a dangling link's target too (≤ 40 hops;
a loop or unreadable link → outside). "No such file" only when that lies inside a listed real folder.

**D081** (DECISIONS): the `destructive` field without an `rpc` bump (same-version peers only, §3.4), the open-once
descriptor rule, the nlink rule, the missing-path rule, the vanity-number rule, and the residual. Docs: A05 §17 (P2-2
wording + a "second-review follow-ups" subsection), A06 §11.11 (the no-bump rationale), §11.12 (new), §8 (T-RTE-16,
T-RTE-17) and a closing subsection, privacy.md ("symbolic link", hard links, "anyone who can write in a listed folder
can put files there"), architecture.md (`files.ts`), CHANGELOG (Security).

**Tests** (17 new; all use literals, not the new exports):
- `test/mcp/review2-pr2.test.ts` (11): T-MCP-50 (Q2-1); T-MCP-51 (Q2-2) — the final component swapped for a link right
  before the open (dry run and import), swapped right after the folder check (before the file's `lstat`; the refusal
  names the change), a directory on the path swapped for a link before the open (dry run and import), swapped at the
  `lstat` and back right after the open, (Linux) toggled in step with all checks, swapped only for the open and the
  second `lstat`, a stream open of the path after the read (never happens: `fired === false`, and the checked rows are
  previewed and imported), a hard link (dry run and import), a final link that leads out + a normal file previewed and
  imported; T-MCP-52 (Q2-3) — missing vs existing behind a directory link, dangling vs live file link, a nested missing
  directory, and positive controls (missing inside, an inner dangling link, through a symlinked listed folder). The
  swaps are real renames run from a hook on the `node:fs` call before the read (patched on the module object +
  `syncBuiltinESMExports`; `realpathSync.native` patched in place); each asserts the hook fired.
- `test/mcp/route-q2.test.ts` (3): T-RTE-16 — routed swap (dry run and import), hard link, normal preview + import, all
  in `serve` (`agent.call` lines); missing vs existing behind a directory link in `serve`; T-RTE-17 — routed vanity edit.
- `test/integration/review2-pr2.test.ts` (2): T-PIPE-12 (Q2-1, both editors), T-CSV-13 (`content` parsed for preview,
  matches and commit while `path` holds other bytes).
- `test/contract/tabular-reader.ts` (+1, T-KIT-05): bytes give the same rows and inspection as the path (CSV, TSV,
  header, headerless, ZIP; an offset view; > 64 KiB with a multi-byte character across slices; the cap).

**RED** at 54af5c7 (detached worktree `<scratch>/cf-red-q2`, `node_modules` linked, the four test files copied;
removed afterwards): **16 of 17 fail**, 15 on their behaviour assertion — the dry runs show
`headers ["name","url","username","password",…]` / `Tr0ub4dor&3xyz` (swaps, hard link), `{… verified: true}` for
`1-800-ATTACKR`, `"No such file: …/lists/dirlink/missing.csv"` ≠ the outside refusal, T-CSV-13 previews the file at
`path`. The contract case fails with `Unreadable file: ENOENT` (the old reader opens the bytes as a path name: the new
port surface). Green on both: the final-link + normal-import test (a characterization / positive control).

**Mutation check** (scratch harness, each mutant restored by content and verified by MD5; 4 test files): **killed** —
phone by digits only (3 tests), lexical missing-path decision (2), nlink rule off at both sites (2), `stillAt` off (2),
the `/proc` path check off (1), identity + `/proc` off — a host without `/proc` (2), identity + `stillAt` off (3),
`O_NOFOLLOW` + identity + `stillAt` off (5), the check-time link test off (1), the service ignoring `content` (2), the
tool not handing bytes over (1), the adapter opening bytes as a path (5). **Survivors, by construction:** the `fstat`
nlink re-check alone (the identity check makes it the same inode the pre-check counted; a link added afterwards links
the checked file itself), the identity check alone on Linux (the `/proc` path refuses the same states; on hosts without
`/proc` it is load-bearing — killed with `/proc` off), `O_NOFOLLOW` alone (a final link resolves to another inode, which
the identity check refuses — the Windows path; a link to the checked inode reads the checked file).

**Counts.** `pnpm check` **858 passed + 4 skipped** (80 files; 54af5c7 841 + 4, +17). `pnpm build` ok.
`node scripts/install-check.mjs` **PASS** (`npm_config_offline=true`, npm cache).

## PR #3 final-review fixes (R3-1–R3-4)

The final independent review of PR #3 (`feat/mcp-route-serve` @4c9edde, verdict **MERGE-AFTER-FIXES**, report
`cf-reviews/review2-pr3.md`) found R3-1 (medium-low), R3-2 (medium), R3-3 (low) and R3-4 (low / informational).
Orchestrator rulings: fix R3-1–R3-3, accept R3-4 as designed with one sentence in A06 §11; D082 records the decisions.
Commits: code + tests `d2197d3`, then these docs. Not pushed.

**R3-1 — the merge fold compared a phone by its digits.** `MergeService`'s `foldContact` used its own `digitsOf`, so
a verified `1-800-FLOWERS` folded into `1-800-ATTACKR` (both `1800`) carried `verified` — in every shell, a routed
`prospects_merge` included. Now `phoneAlphanumerics` (domain/text), exactly as `ContactsService.update` since Q2-1.
The same mechanism decided `verified` in one more place, the decoder's verbatim check (`isVerified`, spec-R075): the
digits `1620555` of `1-620-555-GROW` matched a page that shows `1-620-555-FLOW`. A phone that carries letters is now
verified only when, besides the digit rule (unchanged), its letters and digits occur in the content in order,
separated by formatting only (no letter or digit between), not inside a longer word or number, and a leading `1` may
be absent there (`phoneLettersOccur`; at most 40 letters and digits are looked up). The rule only removes verified
marks the letters contradict; it never adds one the digit rule refused.

Every phone comparison in `src/` (grep of `phoneDigits`, `\D`, `phone ===` / `!==`, `normalisePhone`), and the
decision for each:

| Site | What it decides | Decision |
|---|---|---|
| `services/contacts` `ContactsService.update` (`phoneChanged`) | clears `verified` when the phone changes | already `phoneAlphanumerics` (Q2-1); kept |
| `services/merge` `foldContact` (`samePhone`, was `digitsOf`) | carries `verified` onto the kept contact (A05 R5) | **fixed**: `phoneAlphanumerics` |
| `domain/decode` `isVerified` / `phoneTokens` | `verified` of a decoded contact (spec-R075) | **fixed**: digit rule + `phoneLettersOccur` |
| `domain/dedupe` `recordMergeKeys` `tel:<digits>` (≥ 10 digits) | record grouping, CSV-import duplicate matches (`#matchIndex`) | kept digits-only: documented key (D045, spec-R204); it proposes a match and never decides `verified`; a vanity number has < 10 digits, so it gets no `tel:` key |
| `domain/text` `normalisePhone` (`domain/osm`, `domain/records`) | storage form of an OSM / dataset phone | kept: a normaliser, not a comparison (spec §Record normalisation) |
| `domain/heuristics/html` `cleanTel` | whether a `tel:` link holds a phone (≥ 3 digits) | kept: a validity check |
| `services/merge` field conflicts (`kept !== dropped`, `mainPhone`) | the merge report's conflicts | kept: exact comparison (stricter; reporting only) |
| `agent/write-tools` `mayOverwrite` (`after[k] !== before[k]`) | destructive count of an edit | kept: exact comparison (conservative: a reformatting counts) |
| `contactDedupeKey`, `upsertContacts` | contact dedupe | no phone involved (email, else name + title) |

**R3-2 — concurrent csv_import calls each held their whole file (regression from Q2-2).** Since D081 `readAll` reads
the file (≤ 50 MiB + 1) into memory, and the dry run keeps it through preview and matches, the import through its
operation; the in-flight budget counts only request bodies (~200 bytes here). The ruling took the reviewer's option
(b): a process-wide counting limit in the agent core — `ContentSlots` / `csvImportContents` in `agent/files.ts`, at
most **2** contents at once (≤ 100 MiB), module state, so an MCP process's local calls share one count and every
routed call in `serve` shares `serve`'s. `csv_import` takes a slot right before `readCsvImportFile`; past the limit it
is refused before reading with `ServiceError("operation_busy", "another file import is being read; retry shortly",
{details: {maxFiles: 2, maxBytes}})` — exit 4, a tool error (routed: inside the 200 answer; no plan token, csv_import
is not egress). The slot is given back in `finally` after a dry run's answer (success, error, cancel), on any throw
or a `needs_confirmation` before an import starts, and on the import operation's `done` (succeeded, failed, cancelled,
past its deadline; `done` never rejects).

Memory, re-measured with the reviewer's c-mem probe shape (scratch `r3-mem-probe.mjs`, not committed): the built
`dist/` of each tree (4c9edde built in the RED worktree; the fixed tree), `serve` in-process through `startServer` on a
temp data directory (temp `CUSTOMER_FINDER_HOME`, in-memory keyring hook), a 45.0 MiB CSV in a listed folder, and
`srv.agent.host.call` (`AgentRpcHost.call`) once, then 12 times concurrently, under `node --expose-gc` (gc before
each baseline). The peak is sampled at the entry and exit of every preview / matches pass (no timer fires while the
bytes are parsed, see open item 1):

| Tree | 1 dry run | 12 concurrent dry runs |
|---|---|---|
| 4c9edde | +46.6 MiB ArrayBuffers, +133.1 MiB RSS, 1.4 s, 1 ok | **+545.4 MiB ArrayBuffers, +672.3 MiB RSS**, 15.5 s, 12 ok |
| fixed | +46.6 MiB ArrayBuffers, +128.5 MiB RSS, 1.4 s, 1 ok | **+91.6 MiB ArrayBuffers, +92.8 MiB RSS**, 2.7 s, 2 ok + 10 `operation_busy` |

(The review measured +45 / +544 MiB ArrayBuffers.)

**R3-3 — agent-route body reads had no time bound.** `server/body.ts`: `ReadOptions` gains `idleMs` / `totalMs`;
`boundedReader` races each `reader.read()` against the idle timer and the time left to the overall deadline; on a
timeout it releases the reader (the pending read is rejected, nothing more is read) and throws `HttpError(408,
"request_timeout", …)`; past the deadline nothing more is read even when bytes are waiting. `discardBody` takes the same
options and stops there. An expired timer resolves only from a `setImmediate` — after one more I/O poll — so bytes
that arrived while the event loop was blocked past the timeout are read first. `server/routes/agent.ts`:
`AGENT_BODY_IDLE_MS = 10_000`, `AGENT_BODY_TOTAL_MS = 60_000`, `AgentEndpoint.bodyTimeouts` (options `bodyIdleMs` /
`bodyTotalMs`; `startServer` `agentBodyIdleMs` / `agentBodyTotalMs`, tests only) applied to the hello read, the call
read and the busy discard. A stalled call → `refusal` → signed 408 with `planSpent: false` (not a failed attempt);
the `finally` releases the in-flight lease; security.ts's `Connection: close` (every non-200) closes the connection.
A stalled hello → `stalledHello` → a 408 counted as a failed attempt (class `hello-timeout`), like the hello's other
body refusals. A busy call with a stalled body gets its 429 when the discard stops. The MCP client, which always
sends a complete body, maps a 408 to `internal` with `planSpent: false` (the plan token is given back).

**R3-4** — accepted as designed: one sentence in A06 §11.11 (the MCP side's count may under-count `serve`'s, also
with no reservation when its read found nothing to overwrite; `serve`'s per-token cap is authoritative).

**Docs.** D082 (DECISIONS); A05 §17 (R5 clause: the phone compared by letters and digits; a "PR #3 final-review
fixes" subsection for R3-1's decoder rule and R3-2); A06 §3.2 (body timeouts), §3.3 (the hello's 408 counts), §7 (A7
extended, A10 new), §8 (T-RTE-18, T-RTE-19), §11.11 (R3-4), §11.13 (new) and a closing subsection; architecture.md
(`files.ts`); CHANGELOG [Unreleased] (Fixed, Security).

**Tests** (14 new; all use literals and symbols that exist on 4c9edde):
- `test/integration/review3-pr3.test.ts` (2): T-MRG-09 — `MergeService` dry run and merge, both editors (`1-800-FLOWERS`
  into `1-800-ATTACKR` dropped; `1 800 flowers` and a filled phone carried; other digits dropped); T-DEC-10 —
  `isVerified` (other letters, a longer word, formatting and case, digits-only phones unchanged, the email rule).
- `test/mcp/review3-pr3.test.ts` (5): T-MCP-53 — `prospects_merge` dry run and merge; T-MCP-54 ×4 — three concurrent
  dry runs of a 16 MiB file (2 read, 1 `operation_busy` with exit 4 and the message, ArrayBuffers grow < 2.5 × the
  file while two wait), two calls that fail after reading and one cancelled at the gate (its server-side signal
  aborted it) give their slots back, an import's slot comes back on success, `needs_confirmation` and a failed read,
  and an import holds its slot until its operation's `done` settles (one of two dry runs busy meanwhile, both read
  after).
- `test/mcp/route-r3.test.ts` (2): T-RTE-18 — the same in `serve` (three routed dry runs: 2 read, 1 busy; failures
  release; every call an `agent.call` line in `serve`), and a routed `prospects_merge` of the vanity pair.
- `test/server/agent-route-r3.test.ts` (5): T-RTE-19 over raw sockets, idle 300 ms / overall 1.5 s — a stalled call
  (2 MiB declared with 1 KiB sent, 100 B declared with none, chunked) gets a signed 408 between the idle timeout and the
  deadline, `Connection: close`, the socket closed, the lease back to 0, nothing ran, and a complete call works after;
  a trickling body gets the 408 at the deadline; with four large calls trickling in flight, a fifth with a stalled body
  gets its signed 429 within the idle timeout; a stalled hello gets a 408 and an `agent.refused` `hello-timeout` line;
  bytes written right before the process blocks for twice the idle timeout (in a check-phase callback, so the next
  iteration runs the expired timer before it polls the socket) are read — a 200, not a 408.
- `test/testkit/csv-gate.ts` (new): the gate after the read (`CsvImportService.prototype.preview`, every App in the
  process), the held operation end (`commit`'s `done`), the large CSV and the concurrent-call helper;
  `test/testkit/serve.ts`: `bodyIdleMs` / `bodyTotalMs`.

**RED** at 4c9edde (detached worktree `<scratch>/cf-red-r3`, `node_modules` linked, the four test files and
the two testkit files copied; removed afterwards; log `cf-reviews/fix-r3-red-4c9edde.log`): **13 of 14 fail, every one
on an `AssertionError`** — `'Contact #2 is the same person as #1 …' to match /verified flag dropped/` (service,
MCP, routed), `expected true to be false` (`1-620-555-GROW` verified), `calls that read the file: expected 3
to be 2` (local ×3, routed), `… while the import holds its bytes: expected 2 to be 1`, and `{"status":0, …,
"closedMs":null}: expected +0 to be 408` / `429` (no answer within 4 s: stalled call, trickle, busy, hello). Green on
both: the blocked-loop test (no timer on 4c9edde to misfire) — a control, proven by mutation below.

**Mutation check** (`mutation_check.py`, each mutant restored by content and the bytes verified; the six source files'
SHA-256 checked afterwards; log `cf-reviews/fix-r3-mutation.log`): **18 / 18 killed** — merge by digits only (T-MRG-09,
T-MCP-53, routed merge); the decoder ignoring letters (T-DEC-10); the trailing word boundary off (T-DEC-10); the slot
check off, and the limit 3 (T-MCP-54 ×2, T-RTE-18); no release after a dry run (T-MCP-54 ×2, T-RTE-18); no release on
a failure before the import starts, and on `needs_confirmation` (T-MCP-54 ×2 each); no release at the operation end,
and a release at the start instead (the held-operation test); the idle timeout ignored (stall ×3 tests); the
deadline ignored (trickle); the busy discard without timeouts (busy); the call read without timeouts (stall,
trickle); the hello read without timeouts, and its 408 turned back into the 422 (hello); the lease not released
(stall, trickle); the expired timer resolving before the I/O poll (blocked-loop). The first run had that last mutant
**surviving**: the test blocked the loop inside a timers-phase callback, where Node's timer pass had already fixed its
`now`, so the expired idle timer only ran after the poll — the state the guard covers was not constructed. Moving the
block (and the write before it) into a `setImmediate` callback builds it; the mutant is killed on every run (4 of 4)
and the real code passes (5 of 5 runs of the file).

**Counts.** 4c9edde: `pnpm check` 858 passed + 4 skipped (80 files). Now: **872 passed + 4 skipped** (84 files; +14).
`pnpm build` ok. `node scripts/install-check.mjs` **PASS** (`npm_config_offline=true`, npm cache, temp
`CUSTOMER_FINDER_HOME`; file secret backend through the installed container's in-memory keyring).

**Open / uncertain.**
1. **New finding, not fixed (needs a ruling): an in-memory parse starves the event loop.** Since D081 the tabular
   adapter parses bytes through `Readable.from` slices, which runs entirely on microtasks: the probe's 5 ms interval
   timer did not fire once during a 45 MiB dry run (1.4 s), during 12 concurrent dry runs on 4c9edde (15.5 s) or 2 on
   the fixed tree (2.7 s), and fired once during a routed import of the 45 MiB file (8.1 s, longest gap 8.0 s). For
   that long `serve` answers no HTTP request (web UI, agent route). Before D081 the parse streamed from the file and
   yielded on every read. R3-2 bounds the dry-run case to two parses at once; the new body timers are robust to it
   (the `setImmediate` guard); a fix would yield (`setImmediate`) every few slices in `adapters/tabular` when the
   source is bytes.
2. On a cancel or a deadline the operation's `done` settles at once, and the slot is given back then; the operation's
   own run can hold the bytes a little longer, until it sees the abort at its next row.
3. The content slots are module state: an in-process `serve` and an MCP shell in one process (the tests) share them;
   in production each process has its own, as the ruling asks.
4. A csv_import refused busy in `serve` is a tool error inside a 200 answer, not the route's 429, so it carries no
   `details.mode` and the router does not retry it; the message asks the agent to retry.
5. Local Linux only; the OS matrix (CI) has not run on this tree. The blocked-loop test depends on libuv's phase order
   (timers → poll → check), which is the same on every platform.

### Open item 1 resolved — byte-source parsing yields to the event loop

Since D081 the tabular adapter streamed in-memory bytes through `Readable.from(<sync generator>)`, which hands every
64 KiB slice over in microtasks, so a whole parse ran without one turn of the event loop and `serve` (web app and agent
route) answered nothing meanwhile. The slice source is now an async generator that awaits `setImmediate` every 4 slices
(256 KiB), the cadence a file stream gives by itself. Built adapter, 44.2 MiB CSV, 380 001 rows, a 10 ms interval timer
alongside (`~/cf-reviews/loop-probe.mjs`): before — 0 timer ticks, longest stall **1038 ms**, total 1038 ms; after —
89 ticks, longest stall **33 ms**, total 1029 ms (no throughput loss). Test: T-KIT-05 contract case "parsing a file's
bytes gives the event loop turns while it runs" (≈ 4.9 MiB): RED on the previous adapter (`expected 0 to be greater
than 10`), GREEN now.
