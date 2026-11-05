# Amendment A06 — Route MCP writes through a running `serve`

**Status: IMPLEMENTED (MS22a–c); independent review done (FIX-SOON), its findings S1–S9 fixed (D071–D075); the
PR #3 review's findings P3-1–P3-10 fixed (D080).**
Approved by the owner on 2026-11-01, with the §10 recommendations (D070). Implementation: MS22a–c; docs: MS22d;
review fixes: §11 "Review fixes" and "PR #3 review fixes". Implementation notes: §11.
Builds on A05 (PR #2). Decisions: **D064–D069**, review rulings **D071–D075**, **D080**. New rules continue at
**spec-R283**. Milestone **MS22**.

## 0. Why

A05 §4 holds the instance lock per write call. While the web app (`serve`) is running, it holds the lock for its whole
lifetime, so every MCP write, local or egress, fails with `operation_busy`. Reads keep working. You asked for agent writes
to go through the running server instead, so the web app and an agent can both write at once.

## 1. What changes for the user

- **No change when `serve` is not running.** The MCP process takes the lock per call (A05 §4).
- **When `serve` is running**, every MCP **write or egress** call runs **inside the `serve` process**, on its App.
  - The web app sees the change on its next refresh.
  - **Read tools stay local.** They open the database read-only with no lock, as today.
- **Consent is unchanged.** The plan, the plan token and the human's Accept still happen in the MCP process, the one
  talking to the human's client. Only the confirmed execution is forwarded.
- **CLI writes while `serve` runs** still fail busy. Routing the CLI is out of scope (Q2).

## 2. Mechanism (D064)

**Chosen: a dedicated, token-authenticated agent RPC route on the existing `serve` listener, executing the same tool
core as the MCP shell.**

| Option | Verdict |
|---|---|
| Map MCP tools onto the browser API (`/api/v1/...`, launch token → cookie + CSRF) | Rejected. About 15 tools have no route (batches, `created_via`/editor `agent`, evidence URLs, export to `exports/`, path-based CSV import). We would duplicate every tool's semantics in a second API and copy browser-specific checks into a non-browser client. |
| A separate IPC listener (unix socket / Windows named pipe) | Rejected for v1. It means a second listener and Windows named-pipe code, for little security gain over the route below (same user, same host). |
| **`POST /api/v1/agent/call` on the 127.0.0.1 listener with its own per-launch bearer token** | **Chosen.** One listener, one port. The tool semantics are shared code, not re-implemented. |

**The flow:**

```
agent ──MCP──► customer-finder mcp ─┬─ read tool → local read-only App (unchanged; operation_get of a remote handle
                                    │              is forwarded to the serve that runs it)
                                    └─ write / egress tool (egress: plan token + consent checked here first):
                                         lock held by a live serve AND server.json names its pid with an agent block?
                                         ├─ no  → local write slot (A05, unchanged)
                                         │        └─ busy by serve (it took the lock meanwhile) → look again (≤ 2 s for
                                         │           its server.json, D075) and forward
                                         └─ yes → POST /api/v1/agent/hello {rpc, nonce}  (no token; proof checked, D071)
                                                  POST /api/v1/agent/call (same connection; signed answer checked)
                                                  └─ serve runs the tool core on its App
                                                  never connected / hello failed → one local retry through the slot
```

- **The routing decision is made per call**, before the write slot is touched: it routes when the lock holder is a
  live process in mode `serve` **and** `server.json` names that pid with an `agent` block (§3).
- **If `serve` stops between the decision and the call** (connection refused): one local retry through the write slot,
  then the normal busy or other error.

## 3. Authentication of the agent route (D065)

1. **A new token.** At launch, `serve` mints a second 256-bit random **agent token**, separate from the browser
   launch token. It writes it into `server.json` (already `0600`, removed on exit, spec-R158) as
   `"agent": {"token": "<base64url>", "rpc": 1, "version": "<appVersion>"}`. Only the same OS user can read it.
2. **The request must be non-browser.** `POST /api/v1/agent/call` accepts a request only when all of these hold:
   - `Authorization: Bearer <agent token>`, compared in constant time
   - `X-Customer-Finder-Agent: 1`
   - **no `Origin` header**
   - **no `Cookie` header**
   - `Content-Type: application/json`

   Every other spec-R151…R156 check still applies: the Host allowlist, no CORS (`OPTIONS` → 403), a body cap — the
   route's own, derived from the tools' argument caps (24 MiB, D072; the browser routes keep 1 MiB; the hello 1 KiB).
   - **Oversized bodies are never read** (D080, P3-4): a declared `Content-Length` over the cap is refused at the
     gate (413) before a byte of the body is read; a chunked body is cut off where it crosses the cap; every answer
     but a 200 carries `Connection: close`, so nothing further is read. A client still writing when the refusal
     closes the connection may see a reset instead of the 413; the MCP client never sends a body over the cap.
   - **In-flight budget** (D080, P3-3): the calls in flight (from the gate until the answer is built) may declare at
     most **64 MiB** of body in total — a chunked body counts as the 24 MiB cap — and at most **4** of them may be
     larger than 1 MiB. A call past either bound has its body read and dropped (≤ the cap) and gets a signed `429`
     `operation_busy` with `planSpent: false`; nothing runs. The MCP client returns it as `operation_busy` (exit 4,
     `details {pid, mode: "serve"}`, the same shape as a held lock: retry later).
   - **Body timeouts** (D082, PR #3 final review R3-3): every body read of the route — the hello, a call, and a busy
     call's discard — stops after **10 s** without a byte or **60 s** after it began. A stalled hello or call gets a
     `408` `request_timeout` with the standard error body (a call's signed, with `planSpent: false`), a busy call its
     `429`; the answer closes the connection, and the call's in-flight lease is released with it. A timer that
     expired while the event loop was blocked decides only after one more I/O poll, so bytes that arrived meanwhile
     are read first. (Before, a stalled body held its lease until Node's 300 s request timeout.)
   - A browser page cannot meet these. A cross-origin `fetch` with an `Authorization` header needs a CORS preflight,
     which `serve` refuses. Same-origin pages are our own UI, which never sends the header. And a browser always sends
     `Origin` on a POST.
   - The session cookie and CSRF token are **not** accepted on this route. The browser token is **not** accepted on
     any other route.
3. **Failed attempts** are rate-limited like the launch token (spec-R152, more than 5 per minute → 429). A failed
   attempt is every refusal before the bearer check — on the hello also its 415, its 413, a malformed body (422) and
   a stalled body (408, D082); refusals after the bearer check (the missing nonce's 400, the call's 415, 413 and 408,
   the version check, the in-flight budget's 429) and a hello of another `rpc` do not count. Failures are logged without the presented
   token, at most one line per refusal class and minute plus a suppressed-count summary (D074; the launch limiter
   does not log failures at all).
3a. **`serve` proves itself first** (D071, review S1). Before every call the MCP process sends
   `POST /api/v1/agent/hello` `{rpc, nonce}` without a token; `serve` answers `{rpc, proof}` with
   `proof = HMAC-SHA256(agentToken, "cf-agent-hello\n" + nonce + "\n" + pid + "\n" + port)` over its own pid and
   port, which the MCP process recomputes from its own copy of the token and `server.json`'s pid and port before it
   sends the call on the same connection. Every answer of a call is signed over the call's nonce, the HTTP status and
   the body's SHA-256 — `HMAC-SHA256(agentToken, "cf-agent-resp\n" + nonce + "\n" + status + "\n" +
   sha256hex(body))` in `X-Customer-Finder-Signature` (D080, P3-5: a status swapped in transit does not verify) —
   and checked before parsing. A listener that cannot prove the token gets neither the token nor the arguments.
   - **The hello's `rpc` is checked** (D080, P3-6): a hello of another protocol gets a `422` `config_error` signed
     over the hello's nonce (as above, status 422), naming only the protocol numbers; the MCP process reports it as
     `config_error` naming both versions and sends nothing else. An unsigned refusal is an unverified listener.
   - **What any local process can still learn** (the hello needs no token, and the listener is reachable by every
     local user): that a customer-finder `serve` listens on the port (the answer's shape, the agent route's error
     bodies) and its agent protocol number. The hello answer no longer carries the pid, the port or the app version
     (P3-6), and a proof for a nonce of the caller's choosing is useless without the token: the call's answers are
     signed over the MCP process's own fresh nonce with a different prefix.
4. **Version check.** The body carries `{rpc: 1, version}`. If `rpc` differs, or the app version differs, the call is
   refused with `config_error`: "customer-finder serve (pid N) runs version X, this MCP server runs Y — restart one of
   them". There is no silent cross-version execution.
5. **Equal trust.** The token holder is the same OS user, who could already run the CLI. The route grants nothing the
   CLI does not.

## 4. Shared tool core — a new ring `agent` (D066)

Today each tool's logic lives in `src/mcp/*`, mixed with SDK code (six files import `@modelcontextprotocol/*`). The
code moves without behaviour changes:

- **`src/agent/` (new ring `agent`)** holds the SDK-free tool core for all 37 tools: argument and data schemas (zod),
  the `untrusted` pointers, attribution, caps, the batch runner, plan computation, export and CSV path rules, and
  `run(access, args, ctx)`.
  - It may import `app/`, `services/`, `domain/`, `ports/` types and `zod`, plus `node:fs` / `node:path` for the two
    file tools and `node:crypto` (the plan fingerprint and the D071 hello proof / answer signature; clarified in
    D071, as `AGENT_BUILTINS` in test/arch/rings.ts always allowed).
  - It must not import adapters, the SDK, `cli/`, `server/`, `mcp/` or `web/`.
  - `access` is an interface (`read(fn)`, `write(fn)`, `hold()`), so the core does not know which process it runs in.
- **`src/mcp/` (protocol shell)** keeps:
  - SDK registration and the envelope's text block
  - MRTR / elicitation consent, plan tokens, the `requestState` codec
  - the rolling limits, the operation-handle table
  - **the router (§2)**
- **`src/server/routes/agent.ts`** executes `{tool, args, …}` against `serve`'s App through the same core. It is the
  only server file that imports `agent/`.
- **Ring rules (T-ARCH-01 extended):**
  - `mcp → agent` and `server/routes/agent.ts → agent` are allowed.
  - `agent → mcp|server|cli` are forbidden.
  - `cli ↛ agent`.
  - The shells still never import each other.

## 5. What is forwarded, and the guarantees kept (D067)

**Body:** `{rpc, version, tool, args, editor: "agent", consent?: {planFingerprint, request, followUp?}, waitMs?}`.
`args` is already validated and cap-checked by the MCP side. `serve` validates again with the same schemas, and never
trusts the caller's checks.

| Guarantee (A05) | Where it holds when routed |
|---|---|
| Plan token single use, tool binding, expiry | MCP process (unchanged). `serve` never sees plan tokens |
| Human consent (`ask` mode) | MCP process. The forward happens only after `accept` |
| **Plan drift check** | **Recomputed in `serve`** on its own config: it recomputes the plan for `consent.request` and compares fingerprints. A mismatch is `conflict` "the plan changed — plan again", and nothing is sent |
| Rolling destructive cap, call-rate cap | MCP process (per agent). `serve` adds its own per-token cap with the same limits, so a second MCP client cannot double the budget. The edit tools and an export overwrite (A05 §17, PR #2 review P2-3, D078) count on both: the MCP process reserves its upper bound from the current rows on its read-only App, `serve`'s core reserves and settles on its App, and its signed answer's `destructive` count settles the MCP reservation (§11.11) |
| Redaction | Both sides. `serve` redacts with its redactor before replying; the MCP envelope redacts again |
| `created_via` / `updated_via` / editor `agent` | Set by the core from `editor` (`updated_via` on every row an edit changes, records_promote agent-created, a changed email / phone unverified — PR #2 review P2-2 / P2-8, D078). `serve` accepts only `"agent"` on this route |
| Shared Nominatim/NPI pacing (review R2) | The routed calls use `serve`'s single App, so its adapters pace them. Local calls use the MCP process's shared state. Both run only when they hold or route through the lock, so they cannot run at the same time |
| Export / CSV path rules (D059/D063/D077) | Enforced by the core, so the same in both processes. Paths are resolved by `serve`, which runs as the same user on the same host. The D077 `mcp.importDirs` check of `csv_import` runs in `serve`'s core on `serve`'s settings — the same stored config, since both processes use one data directory (while `serve` runs, the user changes it in the web app; the CLI's `config set` is a write and fails busy) |
| Plan token given back when the start is refused (A05 §17, PR #2 review P2-7) | `serve`'s core gives its one-call plan back when the operation is refused at start (nothing sent), so its signed answer says `planSpent: false` and the MCP process restores its token (§11.3) |

**Operations.**
- A routed egress or `csv_import` operation runs in `serve`'s OperationManager, so the web app shows its progress too.
- The MCP handle table records `{operationId → remote}`. `operation_get` and `operation_cancel` forward to the agent
  route (`{tool: "operation_get"|"operation_cancel"}`).
- `waitMs` and progress work as in A05:
  - `serve` long-polls up to `waitMs`.
  - Progress events are relayed from the response's `progress` list; there is no SSE on this route.
- If `serve` exits while an operation runs, its shutdown cancels the operation (spec-R159). The next `operation_get`
  answers `not_found` with "the server that ran this operation has stopped".
- **If the MCP process exits while a routed operation runs** (D080, P3-1), its shutdown cancels it in `serve`, as it
  cancels its local ones (A05 §3): one `operation_cancel` per remote handle last seen running, in parallel, through
  the signed path (hello + signed answer), **at most 1 s in total** (inside A05's 3 s fatal-close bound). A `serve`
  that is gone or restarted is skipped (its own shutdown cancelled them); one that does not answer in time is left
  as it is.
- **A transient failure is not a stopped server** (D080, P3-7). When the `serve` a handle belongs to is still the
  live lock holder (same pid, same token) but the forward sent nothing but (at most) the hello, the MCP process tries
  again — 3 attempts, 200 ms apart, looking at the lock and `server.json` again before each — and then answers a
  retryable `operation_busy` (exit 4, `details {pid, mode: "serve", operationId}`) "cannot reach the customer-finder
  serve (pid N) that runs this operation; it may still be running". Only a `serve` that is verifiably gone (lock
  released, pid dead, or a new token) is `not_found`.

## 6. `serve` start-up while an MCP write is in flight (D068)

The MCP process holds the lock for a call — an egress operation or a `csv_import` import until the operation ends
(A05 §4, corrected by PR #2 review P2-9). Today, `serve` starting at that moment fails with `operation_busy`. A06
makes `serve` wait up to **10 s** for a lock held in mode `mcp` or `cli`, printing "waiting for … (pid N) to finish"
and retrying every 250 ms. Then it starts, or fails as today. A `serve` holder is never waited for.

## 7. Threat model additions

| # | Threat | Mitigation | Test |
|---|---|---|---|
| A1 | A web page drives the agent route (CSRF or DNS rebinding) | Host allowlist; no CORS; route needs bearer + custom header + **no Origin** + no Cookie; token not in any browser-reachable response | T-RTE-03 |
| A2 | Another local user reads the token | `server.json` is `0600` inside the `0700` data dir; the token rotates per launch | T-RTE-04 |
| A3 | A stale `server.json` or a pid-reused process (another program now on the old port) | The D071 hello: the listener must prove the agent token for `server.json`'s pid and port before anything else is sent (no token, no arguments otherwise); every answer is signed (status included, P3-5) and checked; failure → `server.json` treated as stale (local write slot: busy while the lock is held), a stderr line (at most one per listener and minute, P3-7); connection failure → local retry. The live-pid check and the version check alone did not cover pid reuse (review S1) | T-RTE-06, review S1 tests (`test/mcp/route-review.test.ts`) |
| A4 | Egress without consent through the route | The route does not check consent itself (same trust as the CLI, §3.5). The MCP side forwards an egress call only after its consent gate, and `serve` still runs the drift check. Consent is still enforced end to end for the agent | T-RTE-05 |
| A5 | Version skew between the MCP install and `serve` | The `rpc` + `version` check refuses | T-RTE-07 |
| A6 | The token leaks into logs | Neither side logs the token or the headers; redactor registration for the token | T-RTE-04 |
| A7 | A local process (any user) exhausts serve's memory or bandwidth with large or many bodies | The hello's 1 KiB and the call's 24 MiB caps are enforced on the declared length at the gate, before the body is read; chunked bodies are cut off at the cap; a refused body is never drained (`Connection: close`). Authenticated calls share an in-flight budget (64 MiB declared, ≤ 4 calls over 1 MiB): past it a signed 429 `operation_busy`, nothing runs (D080, P3-3 / P3-4). A body that stalls (10 s without a byte) or trickles (60 s overall) is cut off with a 408 and its lease released (D082, R3-3) | P3-3 / P3-4 tests (`test/server/agent-route-p3.test.ts`), T-RTE-19 |
| A8 | A peer on the path rewrites the HTTP status of a signed answer (a 5xx turned into a 4xx refusal that would return the plan token or the destructive budget) | The signature covers the status (D080, P3-5); a mismatch is `internal` "not signed", no restore | P3-5 tests |
| A9 | A routed operation keeps running after the agent's MCP process exited | The MCP shutdown cancels every remote handle last seen running (≤ 1 s, signed path; D080, P3-1) | P3-1 tests (`test/mcp/route-p3.test.ts`) |
| A10 | Small agent calls make serve hold large files: each `csv_import` holds its whole file (≤ 50 MiB, D081) while it runs, outside the request-body budget | At most 2 file contents in memory at once per process (≤ 100 MiB), shared by every routed call; past it `operation_busy` before the file is read (D082, R3-2) | T-RTE-18 |

## 8. Tests (offline: a real `serve` over 127.0.0.1 in-process or as a built child, as in test/server)

| ID | What |
|---|---|
| T-RTE-01 | `serve` running: every write tool and every egress tool runs in `serve` (rows visible through `serve`'s App / web API); reads stay local (no route request) |
| T-RTE-02 | `serve` not running: no route request, local write slot (A05 behaviour unchanged) |
| T-RTE-03 | Route auth: no token / wrong token / `Origin` present / `Cookie` present / missing custom header / browser session cookie / launch token → 401/403. Rate limit → 429. `OPTIONS` → 403 |
| T-RTE-04 | `server.json` has the agent block, mode `0600`; the token is not in logs, `/api/v1/session` or any other response; the token rotates on restart |
| T-RTE-05 | Egress via route: stub sees nothing before consent `accept`; the drift check runs in `serve` (change config after the plan → `conflict`, nothing sent); operation handles proxied (`waitMs` timeout → handle → `operation_get` → final); `operation_cancel` forwarded |
| T-RTE-06 | `serve` stops between calls → the next write falls back to local; stale `server.json` (dead pid) → local |
| T-RTE-07 | Version / `rpc` mismatch → `config_error` naming both versions; nothing executed |
| T-RTE-08 | Rolling caps: two MCP processes routing to one `serve` share `serve`'s per-token cap |
| T-RTE-09 | `serve` start waits for an `mcp` holder (≤ 10 s) and starts; a `serve` holder is not waited for |
| T-RTE-10 | Contract over stdio: built `dist` MCP + built `serve` child; the T-MCP-23 flow passes with `serve` running, and the rows appear in `GET /api/v1/prospects/:id` |
| T-ARCH-01 ext. | `agent` ring rules + planted violations; only `server/routes/agent.ts` imports `agent/` |
| T-REL-03 ext. | privacy.md documents the agent route (local only, token in `server.json` `0600`, same-user trust, the D071 handshake) — `test/release.test.ts` (added with the review fixes) |
| Review S1–S9 | `test/mcp/route-review.test.ts`, `test/server/agent-route-review.test.ts`, `test/server/agent-body-cap.test.ts` (impostor, signatures, planSpent, body-cap parity, refusal-log bound, redaction, start-up poll, path variants, consent ordering, declined second round) |
| PR #3 review P3-1–P3-10 | `test/mcp/route-p3.test.ts`, `test/server/agent-route-p3.test.ts` (shutdown cancel, abort during the hello, in-flight budget, oversized bodies and bytes read, status in the signature, the hello's shape and `rpc`, remote-handle retries, the stderr rate limit, reservations on ambiguous failures, a real 5xx signed) |
| T-RTE-11 | PR #2 review P2-1 (D077) routed: `csv_import` (dry run and import) is checked in `serve` against `serve`'s `mcp.importDirs` — none listed → refused, nothing read; a listed folder admits its files; a sibling and `.txt` refused |
| T-RTE-12 | P2-2 / P2-4 / P2-8 routed: `updated_via = agent` on every edited row in `serve`, a changed email unverifies, `records_promote` agent-created, a merge marks a field from an agent-created loser |
| T-RTE-13 | P2-3 routed: edit-tool and export overwrites count on the MCP cap and `serve`'s per-token cap; additions count on neither; `serve`'s signed `destructive` settles the MCP side; a full window on either side refuses, nothing written |
| T-RTE-14 | P2-7 routed: an operation `serve` refuses at start sends nothing, answers a signed `planSpent: false`, and the MCP token stays valid; a drifted plan stays spent |
| T-RTE-15 | P2-3 / P2-5 / P2-6 with `serve` running: the same `tools/list` (destructive annotations), escaped consent text, `statement` untrusted (`test/mcp/route-p2.test.ts`) |
| T-RTE-16 | PR #2 second review Q2-2 / Q2-3 (D081) routed: a file swapped for a link after the check is refused in `serve` or reads the checked file, never the target (dry run and import); a hard-linked file is refused; a normal file previews and imports; a missing and an existing file behind a directory link that leads out get the same refusal (`test/mcp/route-q2.test.ts`) |
| T-RTE-17 | Q2-1 routed: a `contacts_update` that changes only a vanity number's letters unverifies in `serve`; spacing and case do not |
| T-RTE-18 | PR #3 final review R3-2 / R3-1 (D082) routed: of three concurrent `csv_import` dry runs of a large file two read it in `serve` and one is `operation_busy` before reading; calls that failed after reading give their slots back; a `prospects_merge` of a verified `1-800-FLOWERS` into `1-800-ATTACKR` does not carry `verified` in `serve` (`test/mcp/route-r3.test.ts`) |
| T-RTE-19 | R3-3 (D082), raw sockets: a stalled call (mid-body, no byte, chunked) gets a signed 408 within the idle timeout, the connection closes and its lease is released; a trickling body gets the 408 at the overall deadline; a busy call with a stalled body gets its 429 within the idle timeout; a stalled hello gets a 408 and counts; bytes that arrived during a blocked event loop are read, not timed out (`test/server/agent-route-r3.test.ts`) |

All of A05's T-MCP tests must stay green unchanged after the move to `src/agent` (MS22a is behaviour-preserving).

## 9. Milestones

| MS | Content | Gate |
|---|---|---|
| **MS22a** | Move the tool core to `src/agent` (ring + tests). No behaviour change | the full suite unchanged (729 + 4), T-ARCH-01 ext. |
| **MS22b** | `serve`: agent token, `server.json` block, `/api/v1/agent/call`, auth, version check, per-token caps, operation forwarding endpoint; `serve` start-up wait | T-RTE-03, -04, -07, -08, -09 |
| **MS22c** | MCP router: holder detection, forward, fallback, operation-handle proxying, consent and drift in the forwarded egress | T-RTE-01, -02, -05, -06, -10 |
| **MS22d** | Docs (README lock section, privacy, architecture, CHANGELOG), BUILD-LOG, independent review, full OS matrix, smoke (Claude Code with `serve` running) | — |

## 10. Owner rulings (2026-11-01, D070)

1. A route on the existing listener, not a separate socket.
2. CLI writes are not routed.
3. Reads stay on the local read-only App.
4. A06 goes on the stacked branch `feat/mcp-route-serve` with its own PR on top of PR #2.

5. (D076, owner delegated to the orchestrator) No flag on `serve` for the agent route (same-user trust stays);
   progress for routed operations stays batched per `waitMs` window in v1; CLI writes stay unrouted.

## 11. Implementation notes (MS22a–c)

The build follows §2–§8. Where the text left room, these readings were taken; the detail, the wire format and the tests
are in `docs/BUILD-LOG.md` (MS22b and MS22c, "Interpretations").

1. **The consent carries the plan.** §5 lists `consent {planFingerprint, request, followUp?}`. The drift check
   compares the recomputed plan's destinations, request caps, what each host receives and the estimate with the plan
   the human accepted, and the fingerprint alone does not cover those. So the consent also carries `plan` (the plan
   the human saw, with `planToken` / `expiresAt` null). `request` is the `plan` tool's argument object, which serve
   recomputes on its own config; serve never runs a request the MCP side computed. `followUp` is the boolean `true`.
2. **Egress `args` are `{}`.** An egress tool's own arguments are `{planToken, waitMs}`, and plan tokens never leave
   the MCP process. A routed egress call therefore carries `args: {}` and a top-level `waitMs` (§5). Tools whose own
   schema has `waitMs` (`csv_import`, `operation_get`) keep it in `args`, and a top-level one is refused there.
3. **`planSpent`.** serve's answer says whether it used the forwarded consent (an operation started, or the drift
   check discarded it). The MCP process takes the plan token before forwarding (single use) and puts it back only
   when (D073, review S2 / S5) nothing was sent — no connection, the D071 hello failed, or (D080, P3-2) the MCP call
   was cancelled before the call request was written (during the hello) — or when serve's
   signature-verified answer says `planSpent: false`. Every serve refusal before execution says so explicitly (the
   per-token call-rate cap included, and the HTTP refusals such as the version check); a 5xx, an unsigned or an
   ambiguous answer keeps the token spent. These are A05's "the token stays valid" cases. (The first build restored
   on any non-200 answer and dropped `planSpent` on the call-rate refusal; the review found both.) PR #2 review P2-7
   (A05 §17) adds one: an operation refused at start (no AI provider, a busy per-kind lock in `serve`) sent nothing,
   so `serve`'s core gives its one-call plan back (`AgentPlans.restore`) and the answer says `planSpent: false`; a
   drifted plan stays spent (`planSpent: true`).
4. **The §7.3 follow-up is sent without summary text.** serve answers a follow-up as `{tool, request,
   planFingerprint, message}`. The MCP process builds A05's consent text itself (`consentMessage`) from the plan it
   forwarded and serve's size `message`, and mints its own follow-up plan token from that plan, once per handle. The
   confirmed re-run is forwarded with `followUp: true`, and serve drift-checks it like any routed egress call.
5. **Gate hardening beyond §3.2.** `Sec-Fetch-Site` / `-Mode` / `-Dest` are refused like `Origin` (only browsers send
   them), and any method but `POST` is refused at the gate. Every refusal before the bearer check counts toward the
   5-a-minute limit (the 403s, the 401, and on the hello its 415, 413 and malformed body); the refusals after it
   (the call's 415 and 413, the nonce's 400) do not (§3.3; corrected by D080 — this note used to say no 415 counts).
   The right credentials always pass, so a local page that burns the budget cannot lock the agent out.
6. **The MCP side's client is `node:http`.** The mcp ring may not import undici (the fetch gate's dependency).
   `node:http` keeps the change to one file, `src/mcp/agent-client.ts`, which dials only `127.0.0.1`; T-MCP-02's
   static check has exactly that one exception, and no ring rule changed.
7. **The local fallback applies only before the connection.** §2's "one local retry" applies only when the TCP
   connection was never established (serve gone, `ECONNREFUSED`) — or, since D071, when the hello failed (only the
   hello was sent). A failure after connecting is an `internal` error
   naming serve's pid, never a local re-run, because the call may have run in serve. After a local busy (serve took
   the lock after the router looked) the router looks again and forwards; that forward is the call's single retry.
   The destructive reservation follows the same line (D080, P3-8): nothing sent or serve's signed refusal → given
   back; a failure after the connection (a 5xx, an unsigned, cut-off or timed-out answer, a cancel after the call was
   written) → kept in full, since the items may have been destroyed in serve.
8. **`operation_cancel` is routed like a write.** It is a write tool (A05), so with serve running it is forwarded
   for unknown handles too: serve's operation table is shared by all its MCP clients. `operation_get` of an unknown
   id stays local (`not_found`); only a handle this process recorded as remote (at most 200) is forwarded.
9. **serve executes in `allow` mode.** The forwarded consent is the confirmation, and serve can never ask. The mode
   only shapes plan warnings (not compared by the drift check) and the §7.3 second-round branch, which in serve
   becomes the follow-up descriptor.
10. **The start-up wait covers `mcp` and `cli` only.** A `serve` holder, a lock of unknown mode (e.g. an older
    build's unreadable file) and any other error are not waited for. The wait prints one stderr line and, after 10 s,
    the last busy error is the answer (exit 4, as before).
11. **The answer reports the destructive items `serve` kept** (with PR #2's review fixes, A05 §17). For the edit tools
    (`prospects_update`, `contacts_update`, `outreach_update`) and an `export` with `overwrite: true` the destructive
    count depends on the stored rows (P2-3, D078), so the MCP process cannot know it from the arguments. It reserves
    an upper bound in its own cap — the items whose given value differs from a stored non-empty value, judged on its
    read-only App with the core's own rule (`overwriteItems`; an export replacing a non-empty file is 1) — before it
    forwards. `serve`'s core reserves and settles in its per-token cap as locally, and the answer carries
    `destructive`: the items the call kept there (every answer; 0 when none; trash / merge / `contacts_remove` /
    `notes_replace` items that succeeded count too). The MCP process settles its reservation to that number, never
    above what it reserved; a peer without the field settles to the items that succeeded. A row changed between the
    MCP process's read and `serve`'s write can make `serve` keep more than the MCP side reserved; the MCP side then
    under-counts that difference (`serve`'s own cap is exact). This is accepted as designed (PR #3 final review R3-4,
    D082): the MCP side's count may under-count `serve`'s — it takes no reservation at all when its read found nothing
    to overwrite — and `serve`'s per-token cap is the authoritative bound. `destructive` is optional and was added without an
    `rpc` bump (D081): both ends of the route always run the same app version — the version check (§3.4) refuses any
    other pair before a tool runs — so a peer that lacks the field is never a supported pairing, and the fallback
    (settle to the items that succeeded) only keeps the MCP side's cap conservative.
12. **A routed `csv_import` is opened and read once, in `serve`** (PR #2 second review Q2-2, D081). The core's
    `readCsvImportFile` runs in `serve`'s process: the D077 / D063 rule on `serve`'s settings, then one open without
    following a final symbolic link, the descriptor's identity, single hard link and size checked, and the bytes read
    from it; `serve`'s CsvImportService parses those bytes (the `TabularReader` port takes a path or bytes). Nothing
    of the file crosses the route; the MCP process sends only the path. A hard-linked file is refused in `serve` as
    locally; Q2-3's missing-path rule (the deepest existing ancestor's real path) is the core's, so it holds in
    `serve` too.
13. **`serve` holds at most two `csv_import` files at once** (PR #3 final review R3-2, D082). Since §11.12 a call
    holds its whole file in memory (≤ 50 MiB) while it runs — the request body is ~200 bytes, so the in-flight budget
    (§3.2) never sees it. The core counts the contents held per process (`csvImportContents`, at most 2, ≤ 100 MiB):
    every routed call in `serve` shares one count (the MCP process's local calls share their own). A call past it is
    refused before its file is read with the retryable `operation_busy` "another file import is being read; retry
    shortly" — a tool error inside a 200 answer, no plan token involved. The slot is given back after a dry run's
    answer, on any failure or cancel before an import starts, and when the import's operation ends. Measured with
    the reviewer's probe (a built `serve`, a 45 MiB file, 12 concurrent dry runs): +545 MiB ArrayBuffers before,
    +92 MiB after (BUILD-LOG "PR #3 final-review fixes").

Also decided in the build:

- **Refusals and tool errors.** Anything that refuses the call itself (gate, body cap, handshake, schema, routing
  rules) is an HTTP error with the standard error body (plus `planSpent: false` once authenticated, D073), and
  nothing ran. Everything a tool decides is a `200` with
  the A05 envelope, which the MCP process returns unchanged (redacted again). The version refusal is `422`
  `config_error`; the MCP side refuses an `agent` block of another `rpc` before sending anything.
- **Per token = per launch.** serve mints one agent token per launch, so its one `RollingLimits` is the per-token
  cap of §5.
- **Shutdown** keeps spec-R159's order; routed operations are serve's operations, so its `cancelAll` cancels them.
  The MCP process's shutdown cancels the routed operations it started, too (§5, D080).

### Review fixes (S1–S9, D071–D075)

The independent review (`~/.hermes/cache/scratch/a06-review.md`, verdict FIX-SOON) found one major and four minor
gaps; all are fixed, each with a regression test that fails on the reviewed tree (BUILD-LOG "A06 review fixes"):

1. **S1 — authenticity of `serve`** (D071): the hello + signed answers of §3.3a; the forwarded `untrusted` pointers
   are the union with the tool's own, so a peer can only add to them. No verification is cached.
2. **S2 / S5 — plan-token custody** (D073): §11.3 above.
3. **S3 — body cap** (D072): the route's own 24 MiB cap, derived from the argument caps (the largest legal call is
   18 318 563 bytes of `outreach_save` arguments with worst-case escaping); the MCP client refuses a larger body
   before sending (`validation`), a 413 is `validation` too; the client's answer cap is 32 MiB.
4. **S4 — refusal log** (D074): §3.3.
5. **S6** — the MCP process registers the agent token with its redactor. **S7** — after a busy by `serve` without
   a written `server.json`, the router looks every 100 ms for up to 2 s (D075).
6. **S8 / S9** — documentation corrected (this file, privacy.md, README, architecture.md, BUILD-LOG); the missing
   negative tests and the T-REL-03 extension added.

Residual risks (accepted, by design or for v1):

- The route trusts any local process that can read `server.json` (`0600` in the `0700` data directory), as D065
  intends. Such a process could also answer the hello (it knows the token); that is the same-user trust of §3.5.
  Any local process can send a hello and learn that a `serve` listens on the port and its agent protocol number
  (§3.3a); nothing more.
- One hello per routed call (one extra loopback request); deliberately not cached (D071).
- A forward that fails after connecting may or may not have run in serve; the error names serve's pid.
- Progress from serve arrives in one batch with each answer (no streaming), at the end of each `waitMs` window.
- An MCP process keeps at most 200 remote handles; an evicted one answers `not_found` like an unknown one.

### PR #3 review fixes (P3-1–P3-10, D080)

The PR #3 review (owner: "merge if good") found ten gaps; all are fixed on `feat/mcp-route-serve`, each with a
regression test that fails on the reviewed tree 8cfb75b (BUILD-LOG "PR #3 review fixes (P3-1–P3-10)"):

1. **P3-1** — the MCP shutdown cancels its routed operations in `serve` (§5; ≤ 1 s, parallel, signed path).
2. **P3-2** — an abort before the call request is written (during the hello) keeps the plan token valid (§11.3).
3. **P3-3** — the in-flight budget: 64 MiB declared, ≤ 4 calls over 1 MiB; past it a signed 429 → `operation_busy`
   (§3.2).
4. **P3-4** — oversized bodies are refused on the declared length at the gate, chunked ones cut off at the cap, and
   a refused body is never drained (§3.2).
5. **P3-5** — the answer's signature covers the HTTP status (§3.3a; the one wire change, both sides in this PR).
6. **P3-6** — the hello answers `{rpc, proof}` only and refuses another `rpc` with a signed `config_error`
   (§3.3a, with what stays visible to local processes).
7. **P3-7** — a remote handle whose live `serve` cannot be reached is retried and then a retryable `operation_busy`,
   not `not_found`; the unverified-listener stderr line is rate-limited (one per listener and minute) instead of
   once per process (§5, §7 A3).
8. **P3-8** — an ambiguous failure after the connection keeps the MCP side's destructive reservation (§11.7).
9. **P3-9** — this file: §2's diagram (the router looks before the write slot; the hello), §3.3 / §11.5 (which
   refusals count as failed attempts), §3.3a, §5 and §7 (A7–A9).
10. **P3-10** — the missing tests, among them a real `serve` 5xx being signed.

### PR #2 second-review follow-ups (Q2-1–Q2-3, D081)

The second review of PR #2's fixes (verdict MERGE, three low / nit items) is fixed in this branch, where the code
lives in `src/agent`, `src/services/contacts` and `src/adapters/tabular` (A05 §17 states the rules; BUILD-LOG "PR #2
second-review follow-ups (Q2-1–Q2-3) and D081" has the tests and RED evidence):

1. **Q2-1** — a phone edit is compared by letters and digits (case-folded) in every shell, `serve` included (T-RTE-17).
2. **Q2-2** — MCP `csv_import` opens its file once, checks the descriptor and parses the bytes read from it; a file
   with more than one hard link is refused (§11.12, T-RTE-16).
3. **Q2-3** — a missing path is judged by where it would lie on real paths (T-RTE-16).
4. **D081** also records that the `destructive` answer field (§11.11) needed no `rpc` bump.

### PR #3 final-review fixes (R3-1–R3-4, D082)

The final review of PR #3 (`cf-reviews/review2-pr3.md`, verdict MERGE-AFTER-FIXES) found two medium-low / medium items
and two low ones; BUILD-LOG "PR #3 final-review fixes (R3-1–R3-4)" has the tests, the RED evidence and the mutation
results:

1. **R3-1** — a merge folds a verified contact's flag only onto the same phone by letters and digits (A05 R5, the
   Q2-1 rule), in every shell and in `serve` (T-RTE-18); the decoder's verbatim check counts a phone's letters too.
2. **R3-2** — at most two `csv_import` file contents in memory per process (§11.13, A10, T-RTE-18).
3. **R3-3** — agent-route body reads time out: 10 s idle, 60 s overall (§3.2, A7, T-RTE-19).
4. **R3-4** — the MCP side's destructive count may under-count `serve`'s; accepted, `serve`'s cap is authoritative
   (§11.11).
