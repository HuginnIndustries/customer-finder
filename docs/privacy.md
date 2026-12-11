# Privacy: what leaves your machine, and when

customer-finder is local-first. Your prospects, contacts, drafts, notes, imported lists, downloaded datasets, logs
and backups stay in your data directory (`$CUSTOMER_FINDER_HOME`, or the platform default). API keys stay in your OS
keychain, or in a `0600` file if you chose that explicitly. Keys are never written to the database, logs, exports,
backups or the browser.

**Nothing is sent at startup.** The app has no telemetry, no analytics, no crash reporting, no update check and no
fonts or CDNs in the web UI (spec-R198; the T-ARCH-06 test spies on every socket, DNS lookup and `fetch` while the app
and server start). The local web server listens on `127.0.0.1` only. Every request below happens only after you
start an action that needs it: an import, an update, a discovery run, contact finding, a draft, a connection test,
or a press of **Resolve location**. Every request is also recorded in your local usage log (`usage`, Settings →
Usage).

## Identification

Requests to OpenStreetMap services (Nominatim, Overpass, the extract server), to the public-data hosts and to the NPI
Registry carry this User-Agent:

`customer-finder/<version> (+<network.contact>)`

If you set `network.contact` (Settings → Location, or `config set network.contact`), that text (usually an e-mail
address) is sent with **every one of those requests**. If you leave it empty, the User-Agent ends in
`(+local install)`. OSM's usage policies ask for a contact, which is why the setting exists.

Requests to prospect websites send `customer-finder/<version> (+local install)` and never include `network.contact`.
No cookies are stored or sent anywhere.

## Egress classes (spec-R120)

1. **Untrusted fetch: prospect websites.** These are the homepages and same-site contact pages of organisations
   you discover or open. Fetching happens during a discovery run (website enrichment, within
   `budgets.enrichmentLookups`) and when you press **Find contacts**. The request is a plain `GET` of the page with
   no credentials and no cookies. Every fetch goes through the fetch gate: public IP addresses only (resolved and
   pinned per request), ports 80/443, at most 5 redirects with every hop checked again, `https` → `http` refused, a 2 MB
   cap, and 5 s connect / 10 s total timeouts. The site sees your IP address and the User-Agent above.
2. **Configured endpoints: you choose the host.**
   - **Your AI provider** (the LLM base URL; for `openai_compatible` it can be a loopback or LAN server). See below.
   - **Nominatim** (`location.nominatimEndpoint`, default `nominatim.openstreetmap.org`). A request is made only
     when you press **Resolve location** or pass `--resolve`. It sends the location text you typed, at most one
     request per second.
   - **OpenStreetMap extract server** (`osm.extract.baseUrl`, default `download.geofabrik.de`). A request is made
     only when you import or update a region (`osm import KS`, Sources & data). It sends the extract file name
     for that state, e.g. `north-america/us/kansas-latest.osm.pbf`. Size and freshness checks use `HEAD`, and an
     interrupted download resumes with `Range`.
   - **Overpass** (off by default). It is used only after you opt in and acknowledge the usage policy (public
     `overpass-api.de` or your own endpoint), and only during a discovery run that needs it. It sends one query
     per run: the search area (an OSM relation id or a bounding box) and the OSM tag list of the organisation types
     you chose. Before the query, a `GET /api/status` preflight checks the rate limit. Daily request and byte caps
     apply.
3. **Fixed provider hosts: the app knows the host.**
   - **Web search, only if you configure a key.** The hosts are `google.serper.dev` (Serper), `serpapi.com`
     (SerpAPI) and `www.googleapis.com` (Google Custom Search). Requests are made during a web-mode discovery run,
     during website enrichment of a sources-mode run (only when a key is configured) and on **Test search**. They
     send the search query, which is built from your organisation-type templates and the location text, plus your
     key: in the `X-API-KEY` header for Serper and in the `x-goog-api-key` header for Google. SerpAPI requires the
     key as the `api_key` query parameter. Logs always redact keys.
   - **Public datasets.** These hosts are contacted only when you import or update a dataset for a state:
     - `nces.ed.gov`: NCES CCD public schools and districts, the EDGE geocode files, PSS private schools and IPEDS
       colleges. Requests send the published file names. For CCD, a file-listing lookup sends the school-year id.
     - `www.irs.gov`: the IRS EO Business Master File for the state, `eo_<state>.csv`.
     - `apps.irs.gov`: the IRS Form 990-N (e-Postcard) bulk file. This is a national file, filtered locally to your
       state.
     - `carto.nationalmap.gov`: USGS National Map Structures (fire, police, town halls, hospitals, post offices),
       queried through the ArcGIS REST API with your state code and paging offsets.
   - **CMS NPI Registry** (`npiregistry.cms.hhs.gov`, off by default). It is used only after you opt in, and only
     during a discovery run that includes a type mapped to an NPI taxonomy (healthcare, dental, …). It sends the city, the state and the NPI taxonomy
     description (e.g. `Dentist`), with `enumeration_type=NPI-2` (organisations only) and paging (at most 6 pages of
     200, one second apart; the registry limits queries per hour and directs bulk use to its monthly file). Records
     of individual practitioners are never requested or stored.

None of these hosts receives your prospects, contacts, notes or drafts.

## Your AI provider

You choose the provider and model. The request goes from the app (Node), never from the browser, to that provider's
API host only:

| Provider | Host |
|---|---|
| `anthropic` | `api.anthropic.com` |
| `openai` | `api.openai.com` |
| `openrouter` | `openrouter.ai` |
| `groq` | `api.groq.com` |
| `xai` | `api.x.ai` |
| `mistral` | `api.mistral.ai` |
| `deepseek` | `api.deepseek.com` |
| `openai_compatible` | the base URL you configure (e.g. Ollama or LM Studio on `127.0.0.1` / your LAN) |

`google` (Gemini) is not offered in this build. Its client library cannot use the app's redirect-safe connection.
Gemini models are available through OpenRouter.

What is sent, and when:

- **Test AI connection:** a fixed one-line test prompt.
- **Discovery, web mode:** your business profile (what you sell, to whom, your example offerings), the location
  text, the chosen organisation types, and the numbered search results (titles, snippets, URLs).
- **Discovery, AI-knowledge mode** (explicit opt-in per run): your business profile, the location text and the
  organisation types.
- **Find contacts:** the organisation's name and the text of its own web pages that the app fetched (capped), so the
  model can pick out names, titles, e-mails and phone numbers.
- **Draft outreach:** your business profile and sender details, plus the prospect's name, type, location and the
  chosen contact.
- **Suggest types:** your business profile and the list of existing organisation types.

Every request carries your API key in the provider's auth header (no key for a keyless local server; a placeholder
`local-no-key` is sent instead). Redirects are refused, so the key is never forwarded to another host. The provider
SDKs also add `User-Agent: pi (<os> <release>; <arch>)` and `x-stainless-*` headers that describe the OS, CPU
architecture, Node.js version and SDK version. Anthropic requests can name fallback Anthropic models for the
provider's own server-side fallback. Ambient credentials (environment variables such as `ANTHROPIC_API_KEY`, cloud
credential files) are never read. Only the key you saved in the app is used.

The provider's own terms govern what it does with prompts. Use a local `openai_compatible` server if nothing should
leave your network.

## MCP clients (AI agents)

`customer-finder mcp` lets an AI agent (Claude Code, Hermes or another MCP client) use the app. It changes nothing
about where the app itself sends data, but it adds one new recipient you should know about: the agent's model.

- **No network listener.** The agent's client starts the server and talks to it over stdio (the server's stdin and
  stdout) only. The server opens no port, accepts no connection, and sends nothing at startup; it does not even open
  the database until the first tool call. Its only connection of its own is to a running `serve` on the same machine,
  over `127.0.0.1` ([below](#the-local-agent-route-while-serve-runs)).
- **No new egress class or host.** Read and local-write tools never send anything off your machine. Only five egress
  tools do: `geocode`, `discover` (sources mode), `contacts_find`, `datasets_import` and `osm_import`. They run the
  same operations as the CLI and the web UI, to the hosts listed above, and only after the agent has called `plan`. A
  plan lists every host, what that host receives and the request cap; its token is single-use, expires after 10
  minutes, and the plan is recomputed before anything is sent (a changed plan is refused). Every egress call also
  needs consent, as set by `--egress`.
- **What a contact search fetches.** The plan and the consent prompt show the exact website address stored for the
  prospect: scheme, host, path and query. They also show the rule for the same-site pages fetched after it (up to
  `budgets.contactPages`, default 6), the two exact search queries, and that redirects (up to `fetch.maxRedirects` per
  page, each re-checked) may lead to other public hosts. You get a warning when the address has a query string, and when an agent chose it (set by an MCP
  client, or brought in by a CSV import the agent ran). Check that address before you accept. Discovery fetches only
  the homepages of prospects that run found, with plain GET requests that carry nothing of yours.
- **Files an agent can read.** `csv_import` via MCP reads files only from the folders you list in the
  `mcp.importDirs` setting, and from the folders inside them. No folder is listed by default, so an agent can read no
  file until you add one. You can add one with `customer-finder config set mcp.importDirs '["/home/you/lists"]'` or
  in the web app under Settings → AI agents (MCP). An agent can neither read nor change this list; `app_status` tells
  it only how many folders are listed. The check uses the file's real path, so a symbolic link that leads out of a
  listed folder is refused. A file with more than one hard link is refused too: a hard link is a second name for the
  same file, so one placed in a listed folder could make a file from elsewhere look as if it were inside. The tool
  opens the file once and reads what it checked, so a file swapped for a link while it is being opened is refused,
  never read. Anyone (or any program) that can write in a listed folder can still put files there, so list only
  folders that you alone write to. Inside a listed folder, the tool reads only `.csv` or `.tsv` files of at most
  50 MiB. It still
  refuses files inside a hidden (dot) directory such as `~/.ssh`, under `/proc`, `/sys` or `/dev`, and inside the
  app's data directory. **What the agent imports, including the dry-run preview of the first rows, goes to its model
  provider.** So don't list a folder that holds password-manager or browser exports, recovery codes or other
  secrets, such as `Downloads`. Prospects and contacts an agent creates are marked as created by the agent. Rows it
  changes are marked as edited by the agent. A contact whose email or phone it changes is no longer marked verified.
- **`--egress` (you set it in the client's configuration).** `ask` (the default): each egress call with a destination
  asks you through your client's consent prompt (an MCP form elicitation showing the plan); declining sends nothing,
  and a client that cannot ask is refused. `allow`: you consent in advance to every egress call the agent plans; the
  plan token is then the only check the app makes, and your client's own tool approval is the human gate. `off`: the
  egress tools are not offered at all.
- **Everything a tool returns goes to the agent's model provider.** The client passes tool results to the model the
  agent runs on, so prospect names, websites, contact names, e-mail addresses and phone numbers, notes, outreach
  drafts and your business profile go to that **model provider** (for example Anthropic for Claude Code, or whichever
  provider you configured in Hermes). That provider's terms apply, not this app's AI-provider settings. Run the agent
  on a local model if this data must not leave your machine.
- **Secrets never cross MCP.** No tool reads, sets or lists API keys; `app_status` says only whether a key is set.
  Every result and error passes through the same redaction as the logs. Keys, settings, the business profile, source
  opt-ins and other trust settings cannot be changed through MCP.
- **Logs.** The server writes to the usual redacted log in your data directory. Its stderr, which clients such as
  Hermes copy into their own log files, gets one start line (version, data directory, egress mode) and, for a fatal
  error, one fixed line naming only the error's class. Neither carries personal data unless you turn on `privacy.verboseLog`, which adds personal data to the log
  file in your data directory only.

### The local agent route (while `serve` runs)

While `customer-finder serve` runs for the same data directory, the MCP server does not run write and egress tools
itself. It sends each such call to `serve`, which runs it on its own data connection, so the web app and the agent can
write at the same time. Read tools keep running in the MCP server.

- **Local only, no new egress.** The MCP server connects only to `serve`'s existing listener on `127.0.0.1`
  (`POST /api/v1/agent/call`); `serve` opens no extra port. The tool call and its result stay on your machine. An
  egress tool still contacts only the hosts its plan listed, with the same User-Agent and caps; the request now
  leaves from the `serve` process instead of the MCP process.
- **A per-launch token that only you can read.** Each `serve` start mints a random 256-bit agent token, separate from
  the browser launch link, and writes it into `server.json` in your data directory (mode `0600`, inside the `0700`
  directory). The file is removed when `serve` exits, and the next start mints a new token. The token is never
  logged, never shown in the web UI and never returned by a route, and `serve` and the MCP server redact it like a
  key.
- **`serve` proves itself before anything is sent.** Before each call, the MCP server runs a handshake
  (`POST /api/v1/agent/hello`, carrying only a random challenge): `serve` must answer with a keyed hash of the
  challenge, its pid and its port that only the holder of the token can compute. Every answer to a call is signed
  the same way (its HTTP status included, so a changed status does not pass), and the MCP server checks the signature
  before it reads the answer. So if `serve` crashed and left `server.json` behind, and another program now uses that
  port, that program receives neither the token nor your data: the MCP server treats the file as stale, runs the
  call itself (which reports the lock as busy while it still looks held) and prints a line about it on its stderr
  (at most one a minute per listener).
- **What other local programs can see.** The handshake needs no token, and any program on your machine (any user)
  can send one: it learns that a customer-finder `serve` listens on that port and the version number of the agent
  protocol, nothing else — not the pid, the app version or the token, and no data.
- **Browsers cannot use it.** The route accepts only requests with that token as a bearer token, a custom header
  and a JSON body, and with no `Origin`, `Cookie` or `Sec-Fetch-*` header. A web page always sends `Origin` on a
  POST, and `serve` refuses CORS preflights. The browser session does not work on this route, and the agent token
  works on no other route. Failed attempts are rate-limited (more than 5 a minute get 429) and logged without the
  token, at most one line per kind of failure a minute plus a count of the rest.
- **Same-user trust, equal to the CLI.** Any program running as your OS user can read `server.json`, so it can do
  through the route what it could already do by running `customer-finder` itself. The route grants nothing more:
  it runs only the agent's write and egress tools (and looks up the operations they started), with the same caps,
  and exposes no secrets, settings or opt-ins.
- **Consent is still given in your MCP client.** Plan tokens and your answer (`--egress ask`) never leave the MCP
  server. It forwards an egress call only after you accept, or with a valid plan token under `--egress allow`.
  `serve` then re-checks the plan: it recomputes it on its own settings and, if anything differs from the plan you
  accepted, refuses the call and sends nothing.
- **Same version only.** `serve` refuses calls from an MCP server of another version, with an error naming both;
  nothing runs.
- **The same rules in `serve`.** A routed `csv_import` reads only from the folders listed in `mcp.importDirs`, checked
  by `serve` on its settings (the same setting: both use your data directory; while `serve` runs, change it in the
  web app). Rows the agent creates or changes through `serve` are marked as the agent's, a contact whose email or
  phone it changes is no longer verified, and its destructive changes (including clearing or replacing a value and
  overwriting an export) count against both the MCP server's cap and `serve`'s.
- **Logs.** `serve` logs one line per routed call in your data directory (the tool, its outcome and duration),
  never the arguments or the token. Results are redacted by `serve` and again by the MCP server.
- **Size.** A routed call may be as large as the largest call the tools accept (the route's limit is 24 MiB, derived
  from the tools' own limits); the browser routes keep their 1 MiB limit. A request that declares more is refused
  before `serve` reads its body, and `serve` takes at most 64 MiB of agent calls at once (at most four of them over
  1 MiB); a call beyond that is refused as busy and nothing runs.
- **Stopping the MCP server** cancels the operations it started in `serve`, as it cancels its own; the web app shows
  them as cancelled.

## Responsible use

- Prospect websites are fetched only when you start a discovery run or contact finding: the homepage plus at most
  `budgets.contactPages` same-site pages (default 6), up to `budgets.concurrency` (default 3) at a time. The app does
  **not** read or honour `robots.txt`; respect each site's terms and opt-outs yourself.
- Outreach is yours to send. Follow the rules on unsolicited messages where your recipients are (CAN-SPAM in the
  US; GDPR / PECR and similar in the EU and UK): identify yourself and honour opt-outs.
- Keep the licence terms of the data you use: ODbL attribution (and share-alike for a published database) for
  OpenStreetMap values, and each publisher's terms for the U.S. federal datasets (CMS publishes NPPES records as
  FOIA-disclosable data without reuse terms). See the
  README's *Responsible use* section.

## What is never sent

- The SQLite database, backups, exports and logs never leave your machine. Exports are files you choose to share.
  CSV exports that contain OpenStreetMap values come with an ODbL notice and an attribution file.
- No data goes to the authors of customer-finder or to any party not listed above.
- No e-mail is sent. Outreach ends at copy, `mailto:` or "mark sent".

## Turning things off

- Overpass: `sources overpass off`. NPI: `sources npi off`. Both are off by default.
- Web search: set `search.provider` to `none` and clear the key (`secret clear search:<provider>`).
- AI provider: clear `llm.provider`. Imports, the key-free sources discovery, records search and exports keep working.
- `network.contact`: set it to an empty string.
- MCP: remove the server from your agent's configuration, or start it with `--egress off` (no egress tools).
- The local agent route exists only while `serve` runs. Stop `serve` and agent writes run in the MCP server again.
