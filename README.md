# customer-finder

AI-assisted, local-first prospecting for small businesses. Describe what you sell and where, and
customer-finder finds likely buyers **without any paid API key**: it searches an OpenStreetMap extract and public
datasets (US schools, colleges, nonprofits and churches, fire/police/town halls, healthcare organisations) that it
downloads into a local SQLite file, plus any lists you import. It then finds decision-maker contacts on the
organisations' own websites and uses **your own** AI provider to draft outreach emails. A paid web-search key is
optional. Everything is stored on your machine.

> **Status: under construction** on branch `build/v0`: **v0 (CLI) and the browser UI are usable** — milestones MS0,
> MS2–MS15 and MS17–MS20 are complete (see [`docs/BUILD-LOG.md`](docs/BUILD-LOG.md)): the domain kernel, SQLite
> store, key-free sources (OpenStreetMap extract, NCES/IPEDS/IRS/USGS datasets, opt-in Overpass and NPI, CSV lists),
> the SSRF-safe fetch gate, search and Nominatim adapters, OS-keychain secrets, the `customer-finder` CLI over the
> real app container (MS13), the hardened local server with its JSON API (MS14) and the web UI on top of it (MS15:
> Preact + Vite, served from `dist/web`). **AI features are not available yet:** the LLM library milestone (MS1)
> waits for its pinned dependency to clear pnpm's release-age window; until then every AI call (contact extraction,
> drafts, type suggestions, web and AI-knowledge discovery) fails visibly with "AI provider support is not installed
> in this build yet". Next: MS1 (AI provider), MS16 (release). The build follows
> [`docs/spec/reimplementation-spec.md`](docs/spec/reimplementation-spec.md).

## Try it (pre-release)

From a clone of the repository (Node ≥ 22.19, pnpm via corepack):

```bash
corepack pnpm@12.9.1 install --frozen-lockfile
corepack pnpm@12.9.1 build
export CUSTOMER_FINDER_HOME="$HOME/customer-finder-data"   # optional; default: the platform data directory
node dist/cli/main.js --help
node dist/cli/main.js secret backend file --yes              # only if your system has no OS keychain (plaintext 0600 file)
node dist/cli/main.js config set network.contact '"you@example.com"'   # sent in the User-Agent to OSM / Overpass / NPI
node dist/cli/main.js datasets import nces_ccd --state KS --yes   # US public schools for Kansas (downloads from nces.ed.gov)
# the other datasets work the same way; every one needs --state (national files are filtered to it):
#   nces_pss (private schools), ipeds_hd (colleges), irs_bmf (nonprofits + Form 990-N websites, ≈ 96 MB),
#   usgs_structures (fire / police / town halls / hospitals / post offices, ArcGIS pages)
node dist/cli/main.js osm import KS --yes                    # the Geofabrik Kansas extract (≈ 116 MB), searched offline
node dist/cli/main.js locate "Emporia, KS"                   # explicit OpenStreetMap Nominatim lookup
node dist/cli/main.js discover --location "Emporia, KS" --resolve --type school --type church --yes
node dist/cli/main.js list
node dist/cli/main.js sources overpass public --acknowledge-policy   # optional online sources (small areas only) …
node dist/cli/main.js sources npi on --acknowledge                  # … switch off with `overpass off` / `npi off`
node dist/cli/main.js records search --q valley
node dist/cli/main.js export prospects --csv prospects.csv
node dist/cli/main.js backup
node dist/cli/main.js serve                                  # web UI: local server on 127.0.0.1, opens the launch link
node dist/cli/main.js open --no-open                         # prints the launch link of the running server
```

**Web UI.** `node dist/cli/main.js serve` starts the local server on `127.0.0.1` (random port), prints a one-time
launch link and opens it in your browser (`--no-open`: print only; `customer-finder open` prints the link of a running
server again). The link sets a session cookie for that server start; the UI then offers Prospects (pipeline list and
detail: contacts, outreach drafts with copy / email / mark sent, notes), Discover (plan and call estimate first, live
progress), Records, Sources & data (dataset and OpenStreetMap imports, Overpass / NPI opt-ins, CSV import wizard,
coverage, attribution), Types (templates, source mappings, AI suggestions), Trash and Settings (AI provider, search,
business profile, location, privacy, secret storage, export / backup, usage, provider health). The UI loads nothing
from other sites (no fonts, CDNs or analytics) and runs under a strict Content-Security-Policy.

`--json` gives machine output on every command; exit codes: 0 ok, 1 failed, 2 usage, 3 configuration, 4 busy, 130
cancelled. Contact finding, drafts and type suggestions need an AI provider and arrive with MS1.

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
