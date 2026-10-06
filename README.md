# customer-finder

AI-assisted, local-first prospecting for small businesses. Describe what you sell and where, and
customer-finder finds likely buyers **without any paid API key**: it searches an OpenStreetMap extract and public
datasets (US schools, colleges, nonprofits and churches, fire/police/town halls, healthcare organisations) that it
downloads into a local SQLite file, plus any lists you import. It then finds decision-maker contacts on the
organisations' own websites and uses **your own** AI provider to draft outreach emails. A paid web-search key is
optional. Everything is stored on your machine.

> **Status: under construction** on branch `build/v0`: milestones MS0, MS2, MS17, MS3, MS4, MS5, MS6, MS7, MS8, MS9, MS10, MS18, MS11, MS12, MS19, MS20 complete (MS8's T-LLM-10/11 pending MS1; MS18 landed as MS18a–c: offline dataset parsing, CSV import, catalogue mappings, sources-mode discovery, licensing/attribution, type suggestions — on fakes; MS11: the SSRF-safe fetch gate and the worker-thread HTML extractor; MS12: the real search, Nominatim, secret-store and logging adapters — wired into the app with the CLI at MS13; MS19: the real Downloader for public datasets — resume, caps, up-to-date checks, CCD file listing; MS20: the OSM extract importer in a worker thread, and the opt-in Overpass and NPI Registry online sources — adapters tested against stub servers, wired into the app with the CLI at MS13), plus amendment A02 (review fixes F1–F12: shared-host-safe dedupe keys, run finalisation after commit, redaction, atomic restore) (see
> [`docs/BUILD-LOG.md`](docs/BUILD-LOG.md)). The build follows the milestone order in
> [`docs/spec/reimplementation-spec.md`](docs/spec/reimplementation-spec.md); MS1 (LLM-library gate) is deferred until
> its pinned dependency clears pnpm's release-age window.

## Origin

A standalone port of the "Customer Finder" feature from Aimbroidery
(`TheAmericanMaker/Aimbroidery` @ `afa2416`). The feature was mapped with a CodeCartographer
`full-with-deep-audit` run (7/7 phases), then amended (A01: key-free data sources and an expandable type
catalogue). The analysis workspace, with all findings, probes, research notes and evidence, lives at
`<analysis workspace>/.codecarto/`.

No Aimbroidery code is copied. The four v1 prompt texts appear only as test fixtures
(`test/fixtures/prompts/v1/`, extracted byte-for-byte by the analysis probe) that prove the new template engine
reproduces them; they never ship (D025).

## Decided shape (see `docs/decisions/DECISIONS.md`, D024–D029, D038–D040)

| | |
|---|---|
| Form | Local web app: TypeScript on Node ≥ 22.19, server on `127.0.0.1` only, browser UI; CLI first as the test shell |
| Audience | Any small business (prompts driven by your business profile; no built-in vertical preset) |
| Location | Free text, plus an explicit "Resolve location" button using OpenStreetMap Nominatim (no type-ahead) |
| Discovery (default, key-free) | OpenStreetMap regional extract (Geofabrik, downloaded once, searched offline); public datasets imported per state into SQLite + FTS5: NCES public/private schools and districts (with EDGE geocodes), IPEDS colleges, IRS exempt organisations + Form 990-N, USGS fire/police/town-hall/hospital structures; CSV import of your own lists. Opt-in only: Overpass (small areas, rate-limited, your chosen endpoint) and the CMS NPI Registry |
| Organisation types | 33 built-in, editable types (schools to salons, trades, HOAs, civic clubs …); each type maps to web-search templates, OSM tags and dataset codes, so one type drives every source; "Suggest types from my business profile" (AI) with your approval |
| Contacts | The organisation's own website, crawled through an SSRF-safe fetch gate; named officials from datasets as unverified contacts |
| Paid search | Optional, bring your own key (Serper, SerpAPI or Google Custom Search): fills missing websites and powers a separate web mode; AI-knowledge mode is the clearly labelled last resort |
| Licensing | "© OpenStreetMap contributors" (ODbL) credit and export notices; dataset publisher and vintage shown per record |
| Scope v1 | Sources → prospects → contacts → outreach drafts (copy / `mailto:` / mark sent), pipeline, trash, CSV/JSON export. No email sending, no chat assistant, single user. Roadmap: state business registries, self-hosted SearXNG, more datasets |
| AI | Bring your own provider via `@earendil-works/pi-ai@1.0.4` (exact pin) behind an internal `LlmClient` |
| Repository | `HuginnIndustries/customer-finder` (private) |

## Repository contents today

| Path | What |
|---|---|
| `docs/spec/reimplementation-spec.md` | Opinionated build spec (amendment A01 applied): 50 modules, 201 rules, 21 milestones, 339 named acceptance tests, roadmap; A01 independent-review fixes applied |
| `docs/spec/delta-A01-data-sources-and-catalogue.md` | Amendment A01: what changed and why (key-free sources, type catalogue), old → new id mapping, decisions; §13 maps each review finding (F01–F29) to its fix |
| `docs/research/` | The A01 research notes cited by the spec as `[osm §n]` and `[datasets §n]` |
| `docs/spec/reverse-engineering-bundle.md` | Porting bundle: behaviour, protocols, 63-defect disposition table |
| `docs/decisions/DECISIONS.md` | Decision log including the product rulings |
| `src/adapters/sqlite/migrations/0001_init.sql` | Final schema incl. source registry, type → source mappings, import runs, source records with FTS5 + R*Tree; verified by a 132-case probe (`test/fixtures/probes/probe.py`, runs in place against this file) |
| `test/fixtures/prompts/` | v1 oracle texts (`v1/`), v1 prompt templates, shipped templates (incl. `suggest_types@1`), golden renders and v1→v2 diffs |
| `test/fixtures/probes/spec-toolchain/` | pnpm 12.9.1 install probe behind the build-script policy (`allowBuilds`) of the spec |
| `test/fixtures/sources/` | Synthetic offline fixtures for the source adapters (tiny `.osm.pbf`, Overpass/Nominatim responses, NCES/IPEDS/IRS/USGS/NPI samples, user CSV lists) with `MANIFEST.json`; parsed by the pinned parsers in `test/fixtures/probes/spec-sources/` |

## License

Apache-2.0.
