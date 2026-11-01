// A05 spec-M51 mcp/shell — the process-wide state of the MCP server, shared by every McpServer instance the SDK's
// `serveStdio` builds from the factory (one per connection, plus a discarded `server/discover` probe):
// - **Nothing at startup** (§3, T-MCP-25): no data directory, database, keychain or network until the first tool call.
// - **Read access** (§4): each read call opens `createApp({access: "read"})` (no lock; WAL readers work while `serve`
//   or a CLI write holds the data directory) and closes it after the call — config changes are seen on the next call.
// - **The write slot** (§4, D051): see slot.ts; `write(fn)` is a local write call's lease on it (MS21c).
// - **Rolling limits** (§11 T4 / T10, D058): `limits` (limits.ts) on the shell's clock — the test hooks' FakeClock
//   when set, else the system clock.
// - **Operations** (§7.5): `operations` (operations.ts), the table that outlives the write slot's App (MS21c:
//   csv_import; MS21d: the egress tools).
// - **Plan tokens** (§7.2, MS21d): `planTokens` (tokens.ts), 10 min, ≤ 64, single use, bound to their tool.
// - **Consent `requestState`** (§7.3, §11 T7, MS21d): `consent`, an SDK HMAC codec (`createRequestStateCodec`) with a
//   per-process 256-bit random key and a 600 s TTL. It lives here, not in the McpServer: `serveStdio` builds a fresh
//   McpServer per connection, and a consent round must verify on whichever instance serves the retry.
// - **Redaction** (§5, spec-R265): one process redactor collects the secrets of every App this process opens; results
//   and errors are redacted with it, including errors raised before any App is open (argument validation): those
//   carry only the secrets earlier calls registered — none before the first App of the process opened. Such a message
//   can only echo what the client itself sent (zod names an unrecognised key), never a stored value, so a rejected
//   call opens no App (and no secret store) just to redact it.
// - **Shutdown** (§3, spec-R159 parity): running operations cancelled, every App closed, the lock released.
import { randomBytes } from "node:crypto";
import path from "node:path";
import { createRequestStateCodec, type RequestStateCodec } from "@modelcontextprotocol/server";
import { type App, type AppTestHooks, appVersion, createApp } from "../app/container.js";
import { defaultDataDir } from "../app/paths.js";
import { type EgressMode, ServiceError } from "../domain/model/index.js";
import { Redactor } from "../domain/redact/index.js";
import { McpLimits } from "./limits.js";
import { OperationTable } from "./operations.js";
import { SHUTTING_DOWN_MESSAGE, type WriteLease, WriteSlot } from "./slot.js";
import { PlanTokenStore } from "./tokens.js";

/** §7.3 / §11 T7: the TTL of a consent round's `requestState` (seconds). */
export const CONSENT_STATE_TTL_SECONDS = 600;

/**
 * What a consent round's `requestState` binds (§7.3): the tool, the token whose execution the answer authorises and
 * the token the call itself carries (they differ only in the §7.3 second round, where the call's original token has
 * already been used and the answer authorises the internally minted follow-up token).
 */
export interface ConsentState {
  tool: string;
  planToken: string;
  callToken: string;
}

export interface McpShellOptions {
  /** Default: `$CUSTOMER_FINDER_HOME` / the platform data directory (spec §Data directory). */
  dataDir?: string;
  /** `--egress` (A05 §7.3). */
  egress: EgressMode;
  /** Test suites only: the container seams (in-memory keyring, MockAgent dispatcher, resolver spy …). */
  test?: AppTestHooks;
}

export class McpShell {
  readonly options: McpShellOptions;
  readonly version = appVersion();
  /** Every secret any App of this process registered (spec-R265). */
  readonly redactor = new Redactor();
  readonly slot: WriteSlot;
  /** The plan tokens `plan` mints and the egress tools take (A05 §7.2, MS21d). */
  readonly planTokens: PlanTokenStore;
  /** The HMAC codec of consent rounds' `requestState` (§7.3; its `verify` is every McpServer's seam hook). */
  readonly consent: RequestStateCodec<ConsentState>;
  /** The rolling call-rate and destructive-item limits (§11 T4 / T10, D058). */
  readonly limits: McpLimits;
  /** Operations started by tool calls, readable after the write slot closed (§7.5; csv_import + egress tools). */
  readonly operations: OperationTable;
  readonly #reads = new Set<App>();
  #closed = false;
  /** Read-App open durations in ms (the §4 per-call cost, measured by tests and recorded in BUILD-LOG). */
  readonly readOpenMs: number[] = [];

  constructor(options: McpShellOptions) {
    this.options = options;
    this.slot = new WriteSlot(() => this.#open("write"));
    const now = () => this.now();
    this.limits = new McpLimits(now);
    this.operations = new OperationTable(now);
    this.planTokens = new PlanTokenStore(now);
    // a per-process 256-bit key: a consent answer verifies only in the process (and within the 600 s) that asked
    this.consent = createRequestStateCodec<ConsentState>({
      key: randomBytes(32),
      ttlSeconds: CONSENT_STATE_TTL_SECONDS,
    });
  }

  /** The shell's clock in ms (the test hooks' clock when set — FakeClock — else the system clock). */
  now(): number {
    return this.options.test?.clock?.now().getTime() ?? Date.now();
  }

  /** The data directory this server serves (resolved, never opened by reading this). */
  get dataDir(): string {
    return path.resolve(this.options.dataDir ?? defaultDataDir());
  }

  get egress(): EgressMode {
    return this.options.egress;
  }

  get closed(): boolean {
    return this.#closed;
  }

  async #open(access: "read" | "write"): Promise<App> {
    const app = await createApp({
      access,
      lockMode: "mcp",
      dataDir: this.dataDir,
      ...(this.options.test ? { test: this.options.test } : {}),
    });
    this.redactor.registerAll(app.redactor);
    return app;
  }

  /** A read call (A05 §4): a fresh read-only App for `fn`, closed afterwards. */
  async read<T>(fn: (app: App) => Promise<T> | T): Promise<T> {
    if (this.#closed) throw new ServiceError("cancelled", SHUTTING_DOWN_MESSAGE);
    const started = performance.now();
    const app = await this.#open("read");
    this.readOpenMs.push(performance.now() - started);
    if (this.readOpenMs.length > 1000) this.readOpenMs.shift();
    this.#reads.add(app);
    try {
      return await fn(app);
    } finally {
      // secrets an App registers lazily (e.g. the search key on first use) join the process redactor too
      this.redactor.registerAll(app.redactor);
      this.#reads.delete(app);
      await app.close();
    }
  }

  /**
   * A local write call (A05 §4, D051): a lease on the shared write slot for `fn` — the instance lock is held for the
   * call only and shared by parallel calls of this process; another holder → `operation_busy` (exit 4, pid + mode).
   * `fn` may `lease.hold()` the slot beyond the call for an operation it started.
   */
  async write<T>(fn: (app: App, lease: WriteLease) => Promise<T> | T): Promise<T> {
    if (this.#closed) throw new ServiceError("cancelled", SHUTTING_DOWN_MESSAGE);
    return this.slot.with(async (lease) => {
      try {
        return await fn(lease.app, lease);
      } finally {
        this.redactor.registerAll(lease.app.redactor);
      }
    });
  }

  /** Shutdown: cancels operations, closes every open App and releases the lock (§3). Idempotent. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.operations.cancelAll();
    for (const app of [...this.#reads]) {
      this.#reads.delete(app);
      await app.close();
    }
    await this.slot.close();
  }
}
