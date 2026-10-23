// spec-M34 server/session — per-launch secrets (spec-R152): a 256-bit launch token per process, compared in constant
// time; a successful launch creates a session (random 256-bit id, HttpOnly SameSite=Strict cookie) with its own CSRF
// token (spec-R153); more than 5 failed launch attempts within a minute → 429 for wrong tokens only — the right token
// is always accepted, so a third-party page cannot lock the user out (A04 F6). Sessions expire after 12 h idle or
// 7 days in total and at most 32 are kept (least recently used evicted first; A04 F13). Everything is in memory: a
// restart invalidates every token and session (T-SRV-08).
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE = "cf_session";
export const LAUNCH_FAILURES_PER_MINUTE = 5;
export const SESSION_IDLE_MS = 12 * 3_600_000;
export const SESSION_MAX_AGE_MS = 7 * 24 * 3_600_000;
export const MAX_SESSIONS = 32;

const token = () => randomBytes(32).toString("base64url");
const digest = (s: string) => createHash("sha256").update(s, "utf8").digest();

export interface Session {
  id: string;
  csrfToken: string;
  createdAt: number;
  lastSeenAt: number;
}

export class SessionStore {
  readonly launchToken = token();
  readonly #sessions = new Map<string, Session>();
  readonly #failures: number[] = [];
  readonly #now: () => number;

  constructor(opts: { now?: () => number } = {}) {
    this.#now = opts.now ?? Date.now;
  }

  /** Constant-time comparison of a presented launch token (both sides hashed to equal length first). */
  #matches(presented: string): boolean {
    return timingSafeEqual(digest(presented), digest(this.launchToken));
  }

  /**
   * `GET /launch?token=…`: `ok` with a new session, `rejected` (403) or `limited` (429, more than five failures in the
   * last minute). Only failures count and only wrong tokens are refused while limited: the right token always works
   * (A04 F6 — any web page can send failing attempts to the loopback port).
   */
  launch(presented: string | undefined): { kind: "ok"; session: Session } | { kind: "rejected" } | { kind: "limited" } {
    const now = this.#now();
    while (this.#failures.length > 0 && now - (this.#failures[0] as number) > 60_000) this.#failures.shift();
    if (presented === undefined || !this.#matches(presented)) {
      if (this.#failures.length >= LAUNCH_FAILURES_PER_MINUTE) return { kind: "limited" };
      this.#failures.push(now);
      return { kind: "rejected" };
    }
    this.#expire(now);
    while (this.#sessions.size >= MAX_SESSIONS) {
      // least recently used first
      let lru: Session | null = null;
      for (const s of this.#sessions.values()) if (lru === null || s.lastSeenAt < lru.lastSeenAt) lru = s;
      this.#sessions.delete((lru as Session).id);
    }
    const session: Session = { id: token(), csrfToken: token(), createdAt: now, lastSeenAt: now };
    this.#sessions.set(session.id, session);
    return { kind: "ok", session };
  }

  #expire(now: number): void {
    for (const [id, s] of this.#sessions) {
      if (now - s.lastSeenAt > SESSION_IDLE_MS || now - s.createdAt > SESSION_MAX_AGE_MS) this.#sessions.delete(id);
    }
  }

  get size(): number {
    return this.#sessions.size;
  }

  /** The live session for a cookie value (constant-time compare); an expired one is removed and not returned. */
  get(id: string | undefined): Session | null {
    if (!id) return null;
    const now = this.#now();
    this.#expire(now);
    for (const s of this.#sessions.values()) {
      if (timingSafeEqual(digest(s.id), digest(id))) {
        s.lastSeenAt = now;
        return s;
      }
    }
    return null;
  }

  csrfMatches(session: Session, presented: string | undefined): boolean {
    return presented !== undefined && timingSafeEqual(digest(presented), digest(session.csrfToken));
  }
}

/** `name=value` pairs of a Cookie header. */
export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i <= 0) continue;
    out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}
