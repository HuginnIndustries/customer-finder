# Amendment A04 — review fixes (code review @eef5614, ruling D047)

Small amendment to `reimplementation-spec.md` (A01 + review fixes) and amendments A02 / A03. The big spec file is
**not** regenerated; this note is authoritative where it differs. Source: the code review of `eef5614` (majors F1–F4,
minors F5–F13) and orchestrator decision **D047** (`docs/decisions/DECISIONS.md`). Tests are listed in
`docs/BUILD-LOG.md` §A04.

## 1. Majors

**§Downloader step 3, spec-R235/R236 (F1).** "A validator is stored" now means: when a `GET` starts a fresh `.part`,
the validator of that response (`ETag`, else `Last-Modified`) is written next to it as `<part>.meta`
(`{url, etag?, lastModified?}`, mode 0600). A later run resumes (`Range` + `If-Range: <stored validator>`) only when
the stored validator equals the server's current one (the caller's HEAD validator, `FetchToCacheOptions.validator`);
otherwise — or with no stored validator, a weak ETag, or a different URL — the part and its meta are deleted before the
request and the download restarts from zero. The meta goes with the part (success, cap refusal, unusable 206).

**spec-R021 / R022, keychain namespace (F2).** The keychain service is `customer-finder:<first 16 hex of
sha256(resolved data dir)>` (symlinks resolved; case-folded on Windows); the account is still the slot. Each data
directory therefore sees, moves and deletes only its own keys (T-SEC-05 "service `customer-finder`" reads as this
service). Entries of the pre-A04 shared service `customer-finder` are migrated — copied, verified, then deleted from
the legacy service; slots already present in the new service are left alone — **only** when the data directory is the
platform default (`$CUSTOMER_FINDER_HOME` ignored for this test). Other data directories never read the legacy service.

**spec-R021, keychain availability (F3).** A Linux kernel keyring (keyutils) is not a persistent keychain. The
production backend pins Linux entries to the Secret Service (`@napi-rs/keyring` `linux.store = 'secret-service'`, no
silent fallback); every backend may describe its store (`KeyringBackend.describe() → {store, persistent}`) and a
non-persistent one fails the probe. The probe is set + get + **list** + delete of a throw-away entry. A failed probe is
the visible "keychain unavailable" state with the spec-R021 file-backend opt-in message; nothing is stored, the CLI
never prints `Stored`, and `secret status` reports `unavailable`. If the store fails at start-up anyway, writes are
refused with that error until the backend is changed.

**§Record normalisation spec-R204, D045/D046, A03 (F4).** The name-gated joins — a website key (`host:` / `page:`)
and the D046 proximity key — use **complete linkage**: a record (with its group) joins another group only when every
name of one is compatible with every name of the other under the D045 name rule. A03's "joins the transitive grouping
like any other key" is replaced by this. Records are taken in input order: first their `tel:` / `nz:` joins, then the
name-gated joins, earliest group first. *Interpretation (for orchestrator confirmation):* `tel:` / `nz:` keys are not
name-gated by D045 and keep joining unconditionally (A02 test T-DOM-04: "Emporia High" + "EHS Booster Club" share a
phone and merge); `nz:` implies equal names anyway. A name-gated join must still be compatible with tel-joined members.

## 2. Minors

| Review | Rule |
|---|---|
| F5 | `::/96` (IPv4-compatible, deprecated) is a non-public IPv6 range (spec §FetchGate step 3 list extended). |
| F6 | spec-R152 / T-SRV-03: only failed launch attempts count, and only wrong tokens get 429 while limited; the right token always yields 303. |
| F7 | §Data directory "deleted after commit or 24 h": a running server refuses (404) and deletes uploads older than 24 h and prunes `imports/` hourly, not only at start-up. |
| F8 | spec-R239 removal of an OSM region: records that another imported region's newest succeeded run also contains are kept and re-owned by that run. Requires migration `0002_osm_extract_membership.sql`: `import_run_records` also accepts OSM extract (`download`, `osm_extract`) runs; each region import records its membership, the newest content run of a region keeps it, a region's removal drops its own. Schema version 2. |
| F9 | spec-R128 / T-SRCH-03: Google CSE sends the key in the `x-goog-api-key` header (Google APIs' header form of the API key); the URL carries `cx`, `q`, `num` only. Not live-verified (tests are offline) — confirm at the next live smoke. |
| F10 | spec-R120 class 2 "validated at save": `http://` only for a loopback / LAN host; link-local and cloud-metadata addresses (169.254/16, fe80::/10, 100.100.100.200, fd00:ec2::254) refused whatever the scheme. A config stored before A04 still loads; the rule applies at the next save and `config validate` reports it. |
| F11 | Test gaps closed: chunked > 1 MiB JSON → 413 (T-SRV-07), CSV upload as `application/json` → 415 (T-SRV-14), an NPI-1 row *with* `organization_name` is never stored (T-NPI-03). |
| F12 | Overpass / NPI cache-persist transactions take the operation's abort signal; a cancel at the write commits nothing and the outcome is `Cancelled`. |
| F13 | spec-R152 sessions: expire after 12 h idle or 7 days in total; at most 32 sessions (least recently used evicted). |
