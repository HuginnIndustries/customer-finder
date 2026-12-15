# customer-finder

AI-assisted, local-first prospecting for small businesses. Describe what you sell and where, and
customer-finder finds likely buyers **without any paid API key**: it searches an OpenStreetMap extract and public
datasets (US schools, colleges, nonprofits and churches, fire/police/town halls, healthcare organisations) that it
downloads into a local SQLite file, plus any lists you import. It then finds decision-maker contacts on the
organisations' own websites and uses **your own** AI provider to draft outreach emails. A paid web-search key is
optional. Everything is stored on your machine.

> **Status: v1 release candidate** (version `1.0.0-rc.1`, distributed from this repository only: there is no npm
> package and none is planned, and `private: true` in `package.json` makes `npm publish` fail).
> Every spec milestone is done (MS0–MS20 and review amendments A02–A04; see [`docs/BUILD-LOG.md`](docs/BUILD-LOG.md)).
> That covers the key-free sources, contacts, outreach drafts, the CLI, the hardened local web UI and your own AI
> provider through `@earendil-works/pi-ai` 1.0.4 (MS1 gate passed). Before a release, two manual checks remain:
> the Texas extract benchmark (T-OSM-09) and a fresh-VM install without a compiler (T-REL-02 on a clean machine).
> The build follows [`docs/spec/reimplementation-spec.md`](docs/spec/reimplementation-spec.md).

## Install (one line, from the repository)

You need Node.js ≥ 22.19 (corepack ships with Node) and git:

```bash
git clone https://github.com/HuginnIndustries/customer-finder.git && cd customer-finder && corepack pnpm@12.9.1 install --frozen-lockfile && corepack pnpm@12.9.1 build && npm install -g .
```

The command installs the exact locked dependency tree with no install scripts and no compiler, builds `dist/`, and
links the `customer-finder` command to the clone, so keep the folder. If `npm install -g` needs root on your
system, run `npm install -g --prefix ~/.local .` instead and make sure `~/.local/bin` is on your `PATH`.
`npm uninstall -g customer-finder` removes the command. To update, run `git pull` and repeat the install and build
steps.

**Distribution.** Releases are git tags in this repository (`v1.0.0-rc.1` is the current one); there is no npm
package, no GitHub Release and no other channel. Installing from a clone is not a workaround: the one-line install
links the command to the clone's locked dependency tree, so updates arrive with `git pull`. See decision D085.

## Quick start

```bash
customer-finder --help
customer-finder serve                       # web UI on 127.0.0.1: prints a one-time launch link and opens it
```

In the browser, configure **Settings → Business profile** (what you sell), and optionally **AI provider** and **Web
search**. Then use **Sources & data** to import a state's datasets or OpenStreetMap extract, and **Discover**.
The same flow on the command line:

```bash
customer-finder config set network.contact '"you@example.com"'  # sent in the User-Agent to OSM / dataset hosts / NPI
customer-finder profile set --kind "a sign and banner shop" --offering "custom signs and banners"
customer-finder datasets import nces_ccd --state KS --yes      # US public schools for Kansas (nces.ed.gov)
customer-finder osm import KS --yes                            # the Geofabrik Kansas extract (≈ 116 MB), searched offline
customer-finder discover --location "Emporia, KS" --resolve --type school --type church --yes
customer-finder list
# AI features (contacts, drafts, type suggestions, web / AI-knowledge discovery) — your own provider and key:
customer-finder config set llm.provider '"anthropic"'          # or openai, openrouter, groq, xai, mistral, deepseek, openai_compatible
customer-finder config set llm.model '"claude-sonnet-4-5"'     # a model id from pi-ai 1.0.4's catalogue (any id for openai_compatible)
customer-finder secret set llm:anthropic                       # reads the key from stdin (never from argv)
customer-finder test llm
customer-finder contacts find <id>
customer-finder draft <id> --save
customer-finder export prospects --csv prospects.csv
customer-finder backup
```

A local model works too: set `llm.provider` to `"openai_compatible"` and `llm.baseUrl` to
`"http://127.0.0.1:11434/v1"` (Ollama). No key is needed. The other datasets work like CCD, and every one needs
`--state`:

- `nces_pss`: private schools.
- `ipeds_hd`: colleges.
- `irs_bmf`: nonprofits, plus Form 990-N websites (≈ 96 MB).
- `usgs_structures`: fire, police, town halls, hospitals, post offices.

Two online sources are optional, opt-in and for small areas only: `sources overpass public --acknowledge-policy`
and `sources npi on --acknowledge`. If your system has no OS keychain, `secret backend file --yes` stores keys in
a plaintext `0600` file.

**Web UI.** `customer-finder serve` starts the local server on `127.0.0.1` (random port), prints a one-time launch
link and opens it in your browser. `--no-open` only prints the link, and `customer-finder open` prints the link of a
running server again. The UI has these views:

- **Prospects**: pipeline list and detail, with contacts, outreach drafts (copy / email / mark sent), notes, field
  edits and "Merge into…" with a preview.
- **Discover**: the plan, the call estimate and where each request goes first, then live progress.
- **Records**.
- **Sources & data**: dataset and OpenStreetMap imports, the Overpass / NPI opt-ins, the CSV import wizard,
  coverage and attribution.
- **Types**: templates, source mappings and AI suggestions.
- **Trash**.
- **Settings**: AI provider, search, business profile, location, privacy, secret storage, export / backup, usage
  and provider health.

The UI loads nothing from other sites (no fonts, CDNs or analytics) and runs under a strict
Content-Security-Policy.

`--json` gives machine output on every command. Exit codes: 0 ok, 1 failed, 2 usage, 3 configuration, 4 busy, 130
cancelled.

**What leaves your machine, and when:** [`docs/privacy.md`](docs/privacy.md). **How it is built:**
[`docs/architecture.md`](docs/architecture.md). **Reporting a vulnerability:** [`SECURITY.md`](SECURITY.md).
**Changes:** [`CHANGELOG.md`](CHANGELOG.md).

### From a clone without installing

```bash
corepack pnpm@12.9.1 install --frozen-lockfile && corepack pnpm@12.9.1 build
node dist/cli/main.js --help           # same commands as `customer-finder …`
corepack pnpm@12.9.1 check             # lint + typecheck + the offline test suite (no test touches the internet)
```

## Use it from an AI agent (MCP)

`customer-finder mcp` runs the app as an [MCP](https://modelcontextprotocol.io) server, so an agent such as Claude
Code or Hermes can work your pipeline directly. The agent does the reasoning: which organisations fit, who to
contact, what to write. The app keeps the data and its rules: budgets, consent for network requests, licence
attribution and redaction. The server talks to the agent over stdio only (no network listener). It serves 2026-07-28
clients and 2025-era (`initialize`) clients. Every result comes back marked as untrusted data. In the web UI, rows
the agent creates show "Added by an agent", and rows it changed last show "Edited by an agent". When an agent changes
a contact's email or phone, the contact is no longer marked verified.

**Network requests need a plan and your consent.** Read and local-write tools never send anything off your machine.
Five egress tools (`geocode`, `discover`, `contacts_find`, `datasets_import`, `osm_import`) run only with a token from
the `plan` tool. A plan lists every host, what that host receives and the request cap, and its token is single-use and
lasts 10 minutes. The `--egress` option decides who approves each egress call:

| `--egress` | Egress calls |
|---|---|
| `ask` (default) | Your client asks you first (an MCP form elicitation showing the plan). Decline and nothing is sent. A client that cannot ask gets a refusal with the plan |
| `allow` | You consent in advance when you configure the server: a valid plan token is enough, and your client's own tool approval is the only prompt |
| `off` | The egress tools are not offered; `plan` still works |

**Next to the web app.** When the web app is not running, the MCP server takes the data-directory lock for each write
call and releases it when the call ends. The egress tools and `csv_import` (when it imports) hold the lock
until the operation ends, which can be after their call returned `running`: a long OpenStreetMap import blocks CLI
writes, and a `serve` started meanwhile, for its whole run. While `customer-finder serve` runs, the agent's write and
egress tools run inside the web app's process instead, over its local `127.0.0.1` listener, so you and the agent can
both write and the web app shows the agent's changes on its next refresh. Read tools always run locally, and consent
still happens in your client (details: [`docs/privacy.md`](docs/privacy.md#the-local-agent-route-while-serve-runs)).
Before each routed call, a handshake checks that the listener really is `serve` (it must prove it holds the token from
`server.json`), so a file left behind by a crashed `serve` never sends your data to another program.

- CLI write commands still fail as busy (exit code 4, naming the holder) while `serve` runs, and an agent write fails
  as busy while a CLI write is running.
- If you start `serve` while an agent or CLI write is in flight, it waits up to 10 s for that write to finish. An
  agent operation that runs longer (an import, a discovery run, a contact search) makes it fail as busy: start it
  again when the operation has ended, or cancel the operation first (`operation_cancel`).
- The MCP server and `serve` must be the same version. Otherwise write tools fail with an error naming both versions:
  restart one of them.
- While `serve` is busy with other large agent calls (more than 64 MiB of call data, or more than four calls over
  1 MiB, at once), a routed call fails as busy (exit code 4) and nothing runs: retry it.
- When the MCP server stops, it cancels the operations it started in `serve` (imports, discovery, contact searches),
  as it cancels its own.

**CSV imports read only folders you list.** `csv_import` reads a `.csv` or `.tsv` file only from a folder you listed
in the `mcp.importDirs` setting, or from a folder inside it. No folder is listed by default, so the tool reads nothing
until you add one:

```bash
customer-finder config set mcp.importDirs '["/home/you/prospect-lists"]'
```

You can also set it in the web app under Settings → AI agents (MCP); while `serve` runs, use the web app (the CLI's
`config set` is a write command and fails as busy then). An agent cannot read or change this setting.
Don't list a folder that holds password-manager or browser exports, such as `Downloads`: whatever the agent imports
also goes to its model provider. The CLI's `import csv` is unchanged.

**Destructive changes are capped.** These count as destructive:
- clearing or replacing a stored value (`prospects_update`, `contacts_update`, `outreach_update`);
- overwriting an export (`export` with `overwrite`);
- trashing, merging, removing contacts and replacing notes.

These tools are marked destructive for your client, and one server process accepts at most 200 destructive items per
hour. While `serve` runs, it also accepts at most 200 per hour from all the agents routing to it together. Filling an
empty field does not count.

**Claude Code:**

```bash
claude mcp add customer-finder --env CUSTOMER_FINDER_HOME=/path/to/data -- customer-finder mcp
# or, consenting to planned network requests in advance:
claude mcp add customer-finder --env CUSTOMER_FINDER_HOME=/path/to/data -- customer-finder mcp --egress allow
```

**Hermes** (`~/.hermes/config.yaml`):

```yaml
mcp_servers:
  customer_finder:
    command: customer-finder
    args: [mcp]                     # [mcp, --egress, allow] to consent in advance
    env:
      CUSTOMER_FINDER_HOME: /path/to/data
      # only if app_status reports the keychain as unavailable:
      # DBUS_SESSION_BUS_ADDRESS: unix:path=/run/user/1000/bus
```

Hermes passes only a few environment variables to MCP servers, so set `CUSTOMER_FINDER_HOME` there. Keep Hermes on
its default `protocol: auto`, which starts with `initialize`. On that 2025-era path the consent question reaches
Hermes's approval prompt. Hermes's 2026-07-28 path cannot answer it today, so `ask` calls would fail there.

| Tools | |
|---|---|
| Read (no network) | `app_status` `profile_get` `prospects_list` `prospects_get` `records_search` `types_list` `sources_list` `coverage` `usage_summary` `runs_list` `plan` `outreach_brief` `operation_get` |
| Local write (no network) | `prospects_set_status` `prospects_create` `prospects_update` `notes_append` `notes_replace` `contacts_add` `contacts_update` `contacts_remove` `contacts_set_primary` `outreach_save` `outreach_update` `outreach_mark` `prospects_merge` `prospects_trash` `prospects_restore` `records_promote` `csv_import` `export` `operation_cancel` |
| Egress (plan + consent) | `geocode` `discover` (sources mode) `contacts_find` `datasets_import` `osm_import` |

Agents never see your API keys, cannot change settings, the business profile or source opt-ins, and cannot purge the
trash, restore a backup or undo an import. **Everything a tool returns is sent by your agent to its own model provider:** see
[`docs/privacy.md`](docs/privacy.md#mcp-clients-ai-agents).

## Data sources

customer-finder ships no data. It downloads each source from its publisher when you ask for it, and records the
source and vintage on every record:

| Source | Publisher | Where | Licence / terms |
|---|---|---|---|
| OpenStreetMap extracts (per state) | Geofabrik | <https://download.geofabrik.de/north-america/us.html> | © OpenStreetMap contributors, [ODbL-1.0](https://www.openstreetmap.org/copyright) |
| Nominatim (place lookup) | OpenStreetMap Foundation | <https://nominatim.openstreetmap.org/> | ODbL-1.0; [usage policy](https://operations.osmfoundation.org/policies/nominatim/) |
| Overpass API (opt-in) | Overpass API operators | <https://overpass-api.de/> | ODbL-1.0; fair-use limits |
| Public and private schools, districts (CCD, EDGE, PSS) | NCES | <https://nces.ed.gov/ccd/files.asp>, <https://nces.ed.gov/programs/edge/Geographic/SchoolLocations>, <https://nces.ed.gov/surveys/pss/pssdata.asp> | U.S. federal public data |
| Colleges (IPEDS HD) | NCES | <https://nces.ed.gov/ipeds/datacenter/DataFiles.aspx> | U.S. federal public data |
| Exempt organisations (EO BMF), Form 990-N | IRS | <https://www.irs.gov/charities-non-profits/exempt-organizations-business-master-file-extract-eo-bmf>, <https://www.irs.gov/charities-non-profits/tax-exempt-organization-search-bulk-data-downloads> | U.S. federal public data |
| Structures (fire, police, post offices, …) | USGS The National Map | <https://carto.nationalmap.gov/arcgis/rest/services/structures/MapServer> | U.S. federal public data |
| Healthcare organisations (opt-in) | CMS NPPES NPI Registry | <https://npiregistry.cms.hhs.gov/api-page> | FOIA-disclosable public data ([CMS](https://www.cms.gov/medicare/regulations-guidance/administrative-simplification/data-dissemination)); hourly query limit, bulk use goes through the monthly file |

The exact files and endpoints are pinned in `src/adapters/datasets/index.ts`; [`docs/privacy.md`](docs/privacy.md)
lists every request.

## Responsible use

customer-finder collects publicly available information about organisations so that you can contact them. You are
responsible for how you use it:

- **Websites.** Contact finding fetches an organisation's homepage plus at most `budgets.contactPages` same-site pages
  (default 6, max 10), up to `budgets.concurrency` (default 3) at a time, only when you start it. Requests carry an
  identifying User-Agent (`customer-finder/<version> (+local install)`). The app does **not** read or honour
  `robots.txt`; respect a site's terms and opt-outs yourself, and keep the budgets low.
- **Rate limits.** Nominatim is limited to one request per second and runs only on an explicit button press.
  Overpass and the NPI Registry are off until you opt in and acknowledge their usage policies; Overpass runs a
  rate-limit preflight and has daily caps. The NPI Registry limits queries per hour and asks bulk users to download
  its monthly file instead; the app sends one city and taxonomy at a time, at most 6 pages of 200, one second apart. Set `network.contact` so public OpenStreetMap services can reach you.
- **Consent and outreach.** The app never sends e-mail; outreach stops at copy, `mailto:` or "mark sent". The laws
  on unsolicited messages are yours to follow (for example CAN-SPAM in the US; GDPR / PECR and similar rules for
  people in the EU and UK): identify yourself, honour opt-outs, and don't contact people who asked not to be.
  Contacts named in public datasets (990-N officers, IPEDS chief administrators, NPI authorized officials) are
  stored as unverified.
- **Data licences.** OpenStreetMap data is © OpenStreetMap contributors under ODbL-1.0: keep the attribution that
  exports add (`ATTRIBUTION.txt`), and share-alike applies if you publish a derived database. U.S. federal datasets
  (NCES, IPEDS, IRS, USGS, CMS NPPES) are public data. CMS publishes NPPES records as FOIA-disclosable data with no
  reuse terms, but they describe real practices and their officials: the outreach rules above apply in full. Each
  record shows its source and vintage.

Details of every request the app makes: [`docs/privacy.md`](docs/privacy.md).

## Origin

A standalone port of the "Customer Finder" feature from Aimbroidery
(`TheAmericanMaker/Aimbroidery` @ `afa2416`). The feature was mapped with a CodeCartographer
`full-with-deep-audit` run (7/7 phases), then amended (A01: key-free data sources and an expandable type
catalogue). The analysis workspace (findings, probes, evidence) is kept outside this repository; the research notes
the spec cites are in [`docs/research/`](docs/research/).

No Aimbroidery code is copied. The four v1 prompt texts appear only as test fixtures
(`test/fixtures/prompts/v1/`, extracted byte-for-byte by the analysis probe) that prove the new template engine
reproduces them; they never ship (D025).

## Decided shape (see `docs/decisions/DECISIONS.md`, D024–D029, D038–D048)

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
| AI | Bring your own provider via `@earendil-works/pi-ai@1.0.4` (exact pin) behind an internal `LlmClient`: Anthropic, OpenAI, OpenRouter, Groq, xAI, Mistral, DeepSeek or any OpenAI-compatible endpoint (local models included); Gemini via OpenRouter |
| Repository | `HuginnIndustries/customer-finder` |

## Repository contents

| Path | What |
|---|---|
| `src/`, `web/` | The application (domain, ports, adapters, services, app container, CLI, server) and the browser UI |
| `test/` | The offline acceptance suite (Vitest): unit, contract, integration, CLI, server, web, e2e, release |
| `docs/privacy.md`, `docs/architecture.md`, `SECURITY.md`, `CHANGELOG.md` | User and maintainer docs |
| `docs/BUILD-LOG.md`, `docs/spikes/` | Milestone-by-milestone build record and spike reports (spec-SP1: the pi-ai gate) |
| `scripts/install-check.mjs` | T-REL-02: pack, clean `npm` install, `--version`, `mcp` over stdio (both protocol eras), `serve` + session (needs the registry) |
| `docs/spec/reimplementation-spec.md` | Opinionated build spec (amendment A01 applied): 50 modules, 201 rules, 21 milestones, 339 named acceptance tests, roadmap; A01 independent-review fixes applied |
| `docs/spec/delta-A01-data-sources-and-catalogue.md` | Amendment A01: what changed and why (key-free sources, type catalogue), old → new id mapping, decisions; §13 maps each review finding (F01–F29) to its fix |
| `docs/research/` | The A01 research notes cited by the spec as `[osm §n]` and `[datasets §n]` |
| `docs/spec/reverse-engineering-bundle.md` | Porting bundle: behaviour, protocols, 63-defect disposition table |
| `docs/decisions/DECISIONS.md` | Decision log including the product rulings |
| `src/adapters/sqlite/migrations/0001_init.sql` | Final schema incl. source registry, type → source mappings, import runs, source records with FTS5 + R*Tree; verified by a 132-case probe (`test/fixtures/probes/probe.py`, runs in place against this file) |
| `test/fixtures/prompts/` | v1 oracle texts (`v1/`), v1 prompt templates, shipped templates (incl. `suggest_types@1`), golden renders and v1→v2 diffs |
| `test/fixtures/probes/spec-toolchain/` | pnpm 12.9.1 install probe behind the build-script policy (`allowBuilds`) of the spec |
| `test/fixtures/sources/` | Synthetic offline fixtures for the source adapters (tiny `.osm.pbf`, Overpass/Nominatim responses, NCES/IPEDS/IRS/USGS/NPI samples, user CSV lists) with `MANIFEST.json`; parsed by the pinned parsers in `test/fixtures/probes/spec-sources/`. `shapes/` reproduces the layouts measured against the live sources, with invented values (`shapes/README.md`) |
| `scripts/live-capture/` | Opt-in check of the parsers against your own local download of the real datasets (git-ignored output; never committed) |

## How It Was Built

customer-finder was designed, specified, and reviewed by James Sesler, who also owns its testing and releases.
AI coding agents wrote much of the implementation, working from the written build spec
[`docs/spec/reimplementation-spec.md`](docs/spec/reimplementation-spec.md) and its amendments in
[`docs/spec/`](docs/spec/). Each milestone, with its deviations and how they were resolved, is recorded in
[`docs/BUILD-LOG.md`](docs/BUILD-LOG.md), and cross-cutting rulings in
[`docs/decisions/DECISIONS.md`](docs/decisions/DECISIONS.md). Independent reviews of the spec and of the code were
applied as written fixes: F01–F29 in the spec, and amendments
[A02](docs/spec/amendment-A02-review-fixes.md) and [A04](docs/spec/amendment-A04-review-fixes.md). CI
([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs Biome lint, typecheck and the Vitest suite on Linux,
macOS and Windows, plus a packaged install check; changes reach `main` only through pull requests, and the Linux and
Windows checks must pass before merge.

## License

Apache-2.0.
