// A05 spec-M51 mcp/tokens — plan tokens (§7.2, D052; spec-R268): `plan` mints an opaque token that binds the planned
// request server-side, so an egress tool's only inputs are the token and `waitMs` and its arguments cannot drift:
// - **format** `pln_` + 22 base64url characters (128 random bits from the CSPRNG);
// - **lifetime** 10 minutes on the shell clock (FakeClock in tests), at most 64 live tokens — expired ones are evicted
//   first, then the oldest; the store dies with the process;
// - **single use**: `take()` removes the token when execution starts (after consent — an InputRequired round only
//   `peek()`s it, so asking the human does not consume it); an operation refused at start before anything was sent
//   gives it back (`restore()`, PR #2 review P2-7);
// - **tool binding**: a token minted for `geocode` is unknown to `discover` (§6: `not_found`, "plan again");
// - **drift check** (`planDrift`): at execution the plan is recomputed; a new host, a larger request cap, something new
//   a host would receive (review R1: e.g. a same-host website URL swap), a larger estimate or a changed fingerprint
//   (opt-ins, endpoints, `network.contact`, `fetch.maxRedirects`, the contacts_find subject — review R17) refuses the
//   run with `conflict` "the plan changed — plan again" before anything is sent.
import { randomBytes } from "node:crypto";
import { ServiceError } from "../domain/model/index.js";
import type { Plan, PlanInput, PlannedRequest } from "./plan.js";

export const PLAN_TOKEN_TTL_MS = 600_000;
export const MAX_PLAN_TOKENS = 64;
export const PLAN_TOKEN_PATTERN = /^pln_[A-Za-z0-9_-]{22}$/;
export const UNKNOWN_PLAN_TOKEN_MESSAGE = "Unknown, used or expired plan token — plan again";
export const PLAN_CHANGED_MESSAGE = "The plan changed — plan again";

export type PlanAction = Plan["action"];

/** What a token binds (§7.2): the planned request, the plan the agent saw and the config fingerprint behind it. */
export interface PlanRecord {
  action: PlanAction;
  /** The `plan` arguments (normalised): recomputed at execution for the drift check. */
  input: PlanInput;
  /** The request the egress tool runs. */
  request: PlannedRequest;
  /** The plan as `plan` returned it (without the token). */
  plan: Plan;
  /** The opt-ins and endpoints in force at plan time (`planFingerprint`). */
  fingerprint: string;
  /**
   * §7.3 second consent round: a follow-up token for the confirmed re-run of a dataset / OSM import whose download is
   * above `datasets.maxDownloadBytes`. Its consent message is `followUp.message`; the run passes `confirm: true`.
   */
  followUp?: { message: string };
}

export interface PlanTokenEntry extends PlanRecord {
  token: string;
  /** Shell-clock ms. */
  expiresAt: number;
  /** Mint order (eviction of the oldest). */
  seq: number;
}

/** A fresh token: `pln_` + 22 base64url characters = 128 random bits. */
export function mintPlanToken(): string {
  return `pln_${randomBytes(16).toString("base64url")}`;
}

export class PlanTokenStore {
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
   * PR #2 review P2-7 (the R6 / R10 rule): puts a taken entry back when its operation was refused at start (no AI
   * provider, a busy per-kind lock, …) before anything was sent — the token stays valid until its own expiry. Nothing
   * happens when the entry expired meanwhile or the token is live again.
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

/**
 * §7.2 drift check: why the recomputed plan `now` is not covered by the consented plan `was` (null = covered). A new
 * host, a larger (or no longer bounded) request cap on a host, a larger estimate field or a changed opt-in / endpoint
 * fingerprint is drift; fewer or smaller destinations are not.
 */
export function planDrift(
  was: { plan: Plan; fingerprint: string },
  now: { plan: Plan; fingerprint: string },
): string | null {
  const before = new Map(was.plan.destinations.map((d) => [d.host, d] as const));
  for (const d of now.plan.destinations) {
    const old = before.get(d.host);
    if (!old) return `a new destination: ${d.host}`;
    const cap = old.maxRequests;
    if (cap !== null && (d.maxRequests === null || d.maxRequests > cap)) return `more requests to ${d.host}`;
    // review R1: what a host receives is part of the consent (a same-host URL swap is drift)
    const sent = new Set(old.sends ?? []);
    const added = (d.sends ?? []).find((x) => !sent.has(x));
    if (added !== undefined) return `${d.host} would receive something else: ${added}`;
  }
  for (const [k, v] of Object.entries(now.plan.estimate) as [keyof Plan["estimate"], number][]) {
    if (v > was.plan.estimate[k]) return `the estimate grew (${k})`;
  }
  if (was.fingerprint !== now.fingerprint) return fingerprintDrift(was.fingerprint, now.fingerprint);
  return null;
}

/** Fingerprint sections (`planFingerprint`) and what their change means to the human who consented. */
const SECTION_DRIFT: Readonly<Record<string, string>> = {
  contact: "network.contact changed (it is sent in the User-Agent)",
  redirects: "fetch.maxRedirects changed",
};
const SUBJECT_DRIFT: Readonly<Record<string, string>> = {
  website: "the prospect's website changed",
  name: "the prospect's name changed (it is sent)",
  location: "the prospect's location changed (it is sent)",
  agent: "where the prospect's website came from changed",
  profile: "the business profile changed (it is sent to the AI provider)",
};
const ENDPOINT_DRIFT = "a source opt-in or a configured endpoint changed";

function parseObject(s: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(s);
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Names the first fingerprint section that differs (review R17); an unreadable fingerprint is an endpoint change. */
function fingerprintDrift(was: string, now: string): string {
  const a = parseObject(was);
  const b = parseObject(now);
  if (!a || !b) return ENDPOINT_DRIFT;
  const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (same(a[k], b[k])) continue;
    if (k === "subject") {
      const sa = (a[k] ?? {}) as Record<string, unknown>;
      const sb = (b[k] ?? {}) as Record<string, unknown>;
      for (const f of new Set([...Object.keys(sa), ...Object.keys(sb)])) {
        if (!same(sa[f], sb[f])) return SUBJECT_DRIFT[f] ?? "what the run sends changed";
      }
      return "what the run sends changed";
    }
    return SECTION_DRIFT[k] ?? ENDPOINT_DRIFT;
  }
  return ENDPOINT_DRIFT;
}
