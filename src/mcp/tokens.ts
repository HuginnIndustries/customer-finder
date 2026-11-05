// A05 spec-M51 mcp/tokens — plan tokens (§7.2, D052; spec-R268): `plan` mints an opaque token that binds the planned
// request server-side, so an egress tool's only inputs are the token and `waitMs` and its arguments cannot drift:
// - **format** `pln_` + 22 base64url characters (128 random bits from the CSPRNG);
// - **lifetime** 10 minutes on the shell clock (FakeClock in tests), at most 64 live tokens — expired ones are evicted
//   first, then the oldest; the store dies with the process;
// - **single use**: `take()` removes the token when execution starts (after consent — an InputRequired round only
//   `peek()`s it, so asking the human does not consume it); an operation refused at start before anything was sent
//   gives it back (`restore()`, PR #2 review P2-7), and so does the router when `serve` did not use a forwarded plan
//   (A06 §2 / §5, D073);
// - **tool binding**: a token minted for `geocode` is unknown to `discover` (§6: `not_found`, "plan again").
// The store is the MCP process's `AgentPlans` (A06 D066); what a token binds (`PlanRecord`) and the drift check
// (`planDrift`) are the tool core's (agent/plan). Plan tokens never leave this process (A06 §5): a routed egress call
// forwards the approved plan, not its token.
import { randomBytes } from "node:crypto";
import {
  type AgentPlans,
  PLAN_TOKEN_TTL_MS,
  type PlanAction,
  type PlanRecord,
  type PlanTokenEntry,
} from "../agent/plan.js";
import { ServiceError } from "../domain/model/index.js";

export const MAX_PLAN_TOKENS = 64;
export const PLAN_TOKEN_PATTERN = /^pln_[A-Za-z0-9_-]{22}$/;
export const UNKNOWN_PLAN_TOKEN_MESSAGE = "Unknown, used or expired plan token — plan again";

/** A fresh token: `pln_` + 22 base64url characters = 128 random bits. */
export function mintPlanToken(): string {
  return `pln_${randomBytes(16).toString("base64url")}`;
}

export class PlanTokenStore implements AgentPlans {
  readonly #entries = new Map<string, PlanTokenEntry>();
  readonly #now: () => number;
  #seq = 0;

  constructor(now: () => number) {
    this.#now = now;
  }

  /** Live tokens (tests: the 64 cap). */
  get size(): number {
    this.#prune();
    return this.#entries.size;
  }

  /** Mints a token for `rec` (10 min, single use, bound to `rec.action`). */
  issue(rec: PlanRecord): { planToken: string; expiresAt: string } {
    this.#prune();
    while (this.#entries.size >= MAX_PLAN_TOKENS) {
      // the cap: expired tokens went in #prune; then the oldest goes
      const oldest = [...this.#entries.values()].sort((a, b) => a.seq - b.seq)[0];
      if (!oldest) break;
      this.#entries.delete(oldest.token);
    }
    let token = mintPlanToken();
    while (this.#entries.has(token)) token = mintPlanToken();
    const expiresAt = this.#now() + PLAN_TOKEN_TTL_MS;
    this.#entries.set(token, { ...rec, token, expiresAt, seq: ++this.#seq });
    return { planToken: token, expiresAt: new Date(expiresAt).toISOString() };
  }

  /**
   * The live entry of `token` for `tool`, without consuming it (a consent round). Unknown, used, expired or minted for
   * another tool → `not_found` "plan again" (§6); a token presented to the wrong tool stays valid for its own tool.
   */
  peek(token: string, tool: PlanAction): PlanTokenEntry {
    this.#prune();
    const e = this.#entries.get(token);
    if (!e) throw new ServiceError("not_found", UNKNOWN_PLAN_TOKEN_MESSAGE, { details: { tool } });
    if (e.action !== tool) {
      throw new ServiceError(
        "not_found",
        `This plan token was issued for ${e.action}, not ${tool} — plan again with action ${tool}`,
        { details: { tool, issuedFor: e.action } },
      );
    }
    return e;
  }

  /** Single use (§7.2): removes and returns the entry when execution starts; same refusals as `peek`. */
  take(token: string, tool: PlanAction): PlanTokenEntry {
    const e = this.peek(token, tool);
    this.#entries.delete(token);
    return e;
  }

  /**
   * Puts a taken entry back under its own token, valid until its own expiry: PR #2 review P2-7 (the R6 / R10 rule) —
   * its operation was refused at start (no AI provider, a busy per-kind lock, …) before anything was sent; A06 §2 /
   * §5 — the router took it before forwarding the execution to `serve`, and `serve` did not use it (not reachable,
   * or its signed answer says `planSpent: false`), so the token stays valid exactly as for a local call. Nothing
   * happens when the entry expired meanwhile or the token is live again; the 64-token cap trims by `seq`.
   */
  restore(entry: PlanTokenEntry): void {
    this.#prune();
    if (entry.expiresAt <= this.#now() || this.#entries.has(entry.token)) return;
    this.#entries.set(entry.token, entry);
    while (this.#entries.size > MAX_PLAN_TOKENS) {
      const oldest = [...this.#entries.values()].sort((a, b) => a.seq - b.seq)[0];
      if (!oldest) break;
      this.#entries.delete(oldest.token);
    }
  }

  /** Drops a token (declined consent, a drifted plan). Idempotent. */
  discard(token: string): void {
    this.#entries.delete(token);
  }

  #prune(): void {
    const now = this.#now();
    for (const e of [...this.#entries.values()]) if (e.expiresAt <= now) this.#entries.delete(e.token);
  }
}
