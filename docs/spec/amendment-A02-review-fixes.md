# Amendment A02 — review fixes (code review @0a0bdc0, F1–F12; ruling D045)

Small amendment to `reimplementation-spec.md` (A01 + review fixes F01–F29). The big spec file is **not** regenerated;
this note is authoritative where it differs. Source: the independent code review
`.codecarto/scratch/reviews/code-review-0a0bdc0.md` (verdict FIX-SOON) and orchestrator decision **D045**
(`docs/decisions/DECISIONS.md`).

## 1. Rules changed

### §Dedupe keys (spec-M06) and §Record normalisation (spec-M38, spec-R204) — D045

A website host identifies an organisation only when it is not shared.

- **(a) Shared hosts.** A host that is denylisted (`denylist@2`, host or dot-suffix: facebook.com, x.com, yelp.com, …)
  or a multi-tenant platform host (`SHARED_PLATFORM_HOSTS` in `src/domain/dedupe`: sites.google.com, google.com,
  business.site, wixsite.com, wix.com, squarespace.com, weebly.com, wordpress.com, blogspot.com, godaddysites.com,
  linktr.ee, carrd.co, eventbrite.com, meetup.com, github.io, netlify.app, … matched the same way) never gives a bare
  `host:` key. Its website key is `page:<host>/<first non-empty path segment, lower-cased>`; with no path segment
  there is **no website key** (the prospect falls back to `name:`, a record keeps only `tel:` / `nz:`).
- **(b) Name gate.** Ordinary hosts still give `host:<host>`. A website-key collision (`host:` **or** `page:`) counts as
  the same organisation only when the normalised names also match: `normKey` equal, or the tokens of one are a
  leading run of the tokens of the other ("First Baptist" ~ "First Baptist Church"; "Org 1" ≁ "Org 10").
  Otherwise both are kept (district-wide school domains).
- **Prospect key resolution** (`resolveProspectKey`): the website key is used when it is free or held by a prospect
  whose name matches (→ duplicate of that holder); when it is held by a prospect of another name, the new prospect is
  stored and looked up under its `name:<norm(name)>|<norm(location)>` key instead. The `dedupe_key` column stays a
  single unique value; `findByDedupeKey` now returns the holder's name.
- **Within a run** (spec-R062, `firstWinsDuplicates`): the same resolution against the keys taken earlier in the run;
  the first item wins and later duplicates only add their source ids.
- **Sources-mode merge** (`groupByMergeKeys`): `tel:` / `nz:` collisions union as before; a website-key collision
  unions only with an earlier holder of a matching name.
- **CSV DB match** (spec-R249): a website key matches an existing prospect (own fields or linked records) only when
  the names match; phone / name+ZIP matches are unchanged. A `page:` match is reported `by: "website"`.
- Applies to web-mode / AI-knowledge persistence, sources-mode persistence (`insertGroup`), CSV import and manual add
  (`POST /prospects` 409 only for a matching holder).

Conservative choices (not fixed by D045): `page:` collisions are name-gated like `host:` (a `wikipedia.org/wiki` or
`facebook.com/pages` segment is shared by unrelated pages); the shared-host list is matched by dot-suffix, so a
subdomain tenant (`grace.wixsite.com/church`) is a `page:` key and a bare tenant homepage (`x.business.site/`) gives no
website key — the record still merges by phone / name+ZIP.

### SM4 / SM7 run finalisation (spec-R054) — F2

"Finalised exactly once in every outcome" is implemented by one helper (`src/services/operations/run-finaliser.ts`)
for web / AI-knowledge discovery, sources-mode discovery, CSV import and dataset import: the success row is written
inside the persist transaction, but the run counts as finalised **only after the transaction has committed**; a
failing finish statement or COMMIT rolls the row back and the failure path finalises it `failed` (`internal`). The
sources service gained `onCommitted` / `onRolledBack` callbacks for this.

### spec-R117 redaction — F3

`suggest_types` failure messages go through `redactAndTruncate` (500 characters) like every other provider error.
Defence in depth: `OperationManager` redacts `error.message`, every `steps[].message` and every `warnings[]` entry of
every final report (redaction only — no truncation, idempotent).

### spec-R141 — F4

Sources-mode post-commit enrichment (website / `field_sources.website = web_search` / `calendar_feed_url` /
`search_provider`) writes nothing once the signal is aborted; the patches are applied in one transaction fenced by
the signal.

### T-ARCH-01 ring checker — F5

The checker also reads `import(\`…\`)` (template without `${`) and `require("…")` specifiers, flags `createRequire`,
any `require(` and a non-literal `import(` in domain, ports and services, and bans `node:child_process`,
`worker_threads`, `module`, `vm`, `cluster`, `inspector` in services (adapters keep them — the worker host).

### spec-R101 restore — F6

Restore is atomic: the candidate is copied with SQLite's online backup (a `-wal` sidecar of the candidate is read
consistently) to `<db>.restore-tmp`, switched to rollback-journal mode, integrity- and identity-checked, fsync-ed,
then — after the pre-restore backup and removal of the live file's `-wal` / `-shm` / `-journal` — renamed over the
live file (directory fsync best effort). Any failure before the rename leaves the live file untouched and removes the
temp file.

### spec-R076 contacts upsert — F7

Decoded contacts with the same dedupe key in **one** answer are one contact: the first item wins and later ones fill
its null fields (title, email, phone, source URL) before the upsert; counts and `contactIds` count it once.

### spec-R217 type approval — F8

`approve()` saves all approved items in one transaction or none; a failure is the original error kind with
"— nothing was saved" and `details {failedItem: <index>, saved: []}`. Re-classification of the affected sources is
requested once, after the commit (`CatalogueService.addMapping(…, {reclassify: false})`, `atomically()`).

## 2. Tests added / changed

| finding | test |
|---|---|
| F1 | `T-DOM-04 (A02/D045) shared hosts …`, `T-DOM-04 (A02/D045) merge grouping …` (unit); `F1 web mode: two Facebook-page organisations …`, `F1/F11 web mode within one run …`, `F1 sources mode: the review's R4 pair …` (`test/integration/review-fixes-a02.test.ts`); `T-PIPE-07 (A02/D045) …`; T-PIPE-07 / T-DISC-16 now use matching names for their duplicate (their old "Other name" / "Old name" duplicates are separate organisations under D045) |
| F2 | `F2 sources-mode discovery (review R1)`, `F2 CSV import (review R3)`, `F2 dataset import` |
| F3 | `F3 type-suggest provider error (review R5)`, `F3 safety net: OperationManager …` |
| F4 | `F4 sources-mode enrichment (review R2)` |
| F5 | `T-ARCH-01 (A02 F5) loader bypasses are caught …` |
| F6 | `restore is atomic (A02 F6) …` (store suite) |
| F7 | `F7 contacts: one person twice in one answer …` |
| F8 | `F8 type approval is all-or-nothing …` |
| F9 | T-DOM-11 gained URL-encoded secrets outside any credential parameter (path segment, JSON body) |
| F10 | T-OPS-02 awaits the operation's report; `F10 contacts: an LLM answer after the cancel …`; F4 (service-level discovery) |
| F11 | `F1/F11 web mode within one run` (first wins, sources merged — M10), `F11 undo keeps an edited prospect` (M13), `F11 DB match through a prospect's linked record` (M14) |
| F12 | D043–D045 mirrored into `docs/decisions/DECISIONS.md` |

Mutation re-check results are recorded in `docs/BUILD-LOG.md` §A02.
