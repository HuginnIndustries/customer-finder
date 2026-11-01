// A05 spec-M51 mcp/slot — the write slot of the MCP process (§4, D051): the instance lock is held per write call,
// never for the server's lifetime. The first writer opens `createApp({access: "write", lockMode: "mcp"})`; parallel
// calls in this process share that App (clients issue tool calls in parallel, and the process must not get `busy`
// from its own lock); a running operation pins the slot (`lease.hold()`); the App closes — releasing the lock — when
// the last lease and the last hold end. Another process holding the lock → the opener's `operation_busy` (exit 4,
// `details.pid` + `details.mode`) reaches every waiting caller (T-MCP-06, T-MCP-07).
import type { App } from "../app/container.js";
import { ServiceError } from "../domain/model/index.js";

export const SHUTTING_DOWN_MESSAGE = "The customer-finder MCP server is shutting down";

/** One write call's share of the slot. */
export interface WriteLease {
  readonly app: App;
  /**
   * Pins the slot beyond this lease, e.g. while an operation started by the call runs (A05 §4: "held for the call and
   * for the operation's whole run"). Returns the release; calling it twice is harmless.
   */
  hold(): () => void;
  /** Ends this lease; resolves once the App is closed when it was the last reference. Idempotent. */
  release(): Promise<void>;
}

export class WriteSlot {
  readonly #open: () => Promise<App>;
  #app: Promise<App> | null = null;
  /** The open App once its open resolved (review R16: a read-App dry run asks it about running operations). */
  #live: App | null = null;
  #refs = 0;
  #closing: Promise<void> = Promise.resolve();
  #shutdown = false;
  #opens = 0;

  constructor(open: () => Promise<App>) {
    this.#open = open;
  }

  /** Leases plus holds currently counted. */
  get refs(): number {
    return this.#refs;
  }

  /** Whether a write App is open (or opening) — i.e. whether this process holds the instance lock. */
  get isOpen(): boolean {
    return this.#app !== null;
  }

  /** The write App while it is open (resolved), else null — never opens one. */
  get live(): App | null {
    return this.#live;
  }

  /** How many times a write App was opened (tests: sharing means one open for parallel calls). */
  get opens(): number {
    return this.#opens;
  }

  /** Takes a share of the slot, opening the write App (and the lock) when no call holds it yet. */
  async acquire(): Promise<WriteLease> {
    if (this.#shutdown) throw new ServiceError("cancelled", SHUTTING_DOWN_MESSAGE);
    this.#refs++;
    try {
      if (this.#app === null) {
        // a previous App finishes closing (and releases the lock) before the next one opens
        await this.#closing;
        if (this.#shutdown) throw new ServiceError("cancelled", SHUTTING_DOWN_MESSAGE);
        if (this.#app === null) {
          this.#opens++;
          const opening = this.#open();
          this.#app = opening;
          opening.then(
            (app) => {
              if (this.#app === opening) this.#live = app;
            },
            () => {
              if (this.#app === opening) this.#app = null;
            },
          );
        }
      }
      const app = await (this.#app as Promise<App>);
      return this.#lease(app);
    } catch (e) {
      this.#refs--;
      throw e;
    }
  }

  /** Runs `fn` with a lease and releases it afterwards (the common write-call shape). */
  async with<T>(fn: (lease: WriteLease) => Promise<T> | T): Promise<T> {
    const lease = await this.acquire();
    try {
      return await fn(lease);
    } finally {
      await lease.release();
    }
  }

  #lease(app: App): WriteLease {
    let released = false;
    return {
      app,
      hold: () => {
        this.#refs++;
        let done = false;
        return () => {
          if (done) return;
          done = true;
          void this.#unref();
        };
      },
      release: async () => {
        if (released) return this.#closing;
        released = true;
        return this.#unref();
      },
    };
  }

  #unref(): Promise<void> {
    this.#refs = Math.max(0, this.#refs - 1);
    if (this.#refs > 0 || this.#app === null) return this.#closing;
    const app = this.#app;
    this.#app = null;
    this.#live = null;
    this.#closing = this.#closing.then(async () => {
      try {
        await (await app).close();
      } catch {
        // the open failed: nothing to close
      }
    });
    return this.#closing;
  }

  /** Shutdown (§3): refuses new leases, cancels operations and closes the App (lock released) whatever is counted. */
  async close(): Promise<void> {
    this.#shutdown = true;
    if (this.#app !== null) {
      const app = this.#app;
      this.#app = null;
      this.#live = null;
      this.#refs = 0;
      this.#closing = this.#closing.then(async () => {
        try {
          await (await app).close();
        } catch {
          // the open failed: nothing to close
        }
      });
    }
    await this.#closing;
  }
}
