// spec-M34 server/session — per-launch secrets (spec-R152): a 256-bit launch token per process, compared in constant
// time; a successful launch creates a session (random 256-bit id, HttpOnly SameSite=Strict cookie) with its own CSRF
// token (spec-R153); more than 5 failed launch attempts within a minute → 429. Everything is in memory: a restart
// invalidates every token and session (T-SRV-08).
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE = "cf_session";
export const LAUNCH_FAILURES_PER_MINUTE = 5;

const token = () => randomBytes(32).toString("base64url");
const digest = (s: string) => createHash("sha256").update(s, "utf8").digest();

export interface Session {
  id: string;
  csrfToken: string;
  createdAt: number;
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
   * last minute — while limited even the right token is refused).
   */
  launch(presented: string | undefined): { kind: "ok"; session: Session } | { kind: "rejected" } | { kind: "limited" } {
    const now = this.#now();
    while (this.#failures.length > 0 && now - (this.#failures[0] as number) > 60_000) this.#failures.shift();
    if (this.#failures.length >= LAUNCH_FAILURES_PER_MINUTE) return { kind: "limited" };
    if (presented === undefined || !this.#matches(presented)) {
      this.#failures.push(now);
      return { kind: "rejected" };
    }
    const session: Session = { id: token(), csrfToken: token(), createdAt: now };
    this.#sessions.set(session.id, session);
    return { kind: "ok", session };
  }

  get(id: string | undefined): Session | null {
    if (!id) return null;
    for (const s of this.#sessions.values()) {
      if (timingSafeEqual(digest(s.id), digest(id))) return s;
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
