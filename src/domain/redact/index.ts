// spec-M04 domain/redact — removes known secret values (raw and URL-encoded) and credential query parameters from
// any string or error (R-SEM-02, sem-4.2, spec-R015/R017; T-DOM-11). The registered-secret set lives in memory only.

export const REDACTED = "***";

/** Query/form parameters whose values are credentials, wherever they appear (`?key=…`, `&api_key=…`, `token=…`). */
export const CREDENTIAL_PARAMS = ["api_key", "apikey", "key", "token", "access_token", "auth_token"] as const;
const PARAM_RE = new RegExp(`([?&;\\s"'(,]|^)(${CREDENTIAL_PARAMS.join("|")})=([^&\\s"'#;,)]+)`, "gi");

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Every textual form in which a secret may appear in URLs, bodies and error messages. */
function variants(secret: string): string[] {
  const forms = new Set<string>([secret]);
  forms.add(encodeURIComponent(secret));
  forms.add(encodeURIComponent(secret).replace(/%20/g, "+"));
  forms.add(encodeURI(secret));
  forms.add(JSON.stringify(secret).slice(1, -1));
  return [...forms].filter((f) => f.length > 0).sort((a, b) => b.length - a.length);
}

export class Redactor {
  readonly #secrets = new Set<string>();
  #pattern: RegExp | null = null;

  /** Registers a secret (spec-R017). Empty and whitespace-only values are ignored. */
  register(secret: string | null | undefined): void {
    if (!secret || secret.trim() === "") return;
    if (this.#secrets.has(secret)) return;
    this.#secrets.add(secret);
    this.#pattern = null;
  }

  unregister(secret: string): void {
    if (this.#secrets.delete(secret)) this.#pattern = null;
  }

  get size(): number {
    return this.#secrets.size;
  }

  /**
   * Registers every secret another redactor knows. A long-lived shell (the MCP server, A05 §5) collects the secrets of
   * each App it opens, so a result built before or after an App is open is still redacted (spec-R265).
   */
  registerAll(other: Redactor): void {
    for (const s of other.#secrets) this.register(s);
  }

  #compiled(): RegExp | null {
    if (this.#secrets.size === 0) return null;
    if (!this.#pattern) {
      const all = [...this.#secrets].flatMap(variants);
      const unique = [...new Set(all)].sort((a, b) => b.length - a.length).map(escapeRe);
      this.#pattern = new RegExp(unique.join("|"), "g");
    }
    return this.#pattern;
  }

  /** Redacts registered secrets and credential parameters. Idempotent: `redact(redact(x)) === redact(x)`. */
  redact(text: string): string {
    let out = text;
    const p = this.#compiled();
    if (p) out = out.replace(p, REDACTED);
    out = out.replace(PARAM_RE, (_m, pre: string, name: string, value: string) =>
      value === REDACTED ? `${pre}${name}=${value}` : `${pre}${name}=${REDACTED}`,
    );
    return out;
  }

  /** Redacts anything thrown: Errors (name, message, cause chain), strings and other values. */
  redactError(e: unknown): string {
    return this.redact(describeError(e));
  }

  /** A new Error whose message and stack are redacted (the original is not modified). */
  toRedactedError(e: unknown): Error {
    const err = new Error(this.redactError(e));
    if (e instanceof Error) {
      err.name = e.name;
      err.stack = e.stack ? this.redact(e.stack) : undefined;
    }
    return err;
  }
}

function describeError(e: unknown, depth = 0): string {
  if (e instanceof Error) {
    let s = e.message ? `${e.name}: ${e.message}` : e.name;
    if (e.cause !== undefined && depth < 3) s += ` (cause: ${describeError(e.cause, depth + 1)})`;
    return s;
  }
  if (typeof e === "string") return e;
  try {
    return JSON.stringify(e) ?? String(e);
  } catch {
    return String(e);
  }
}

/** Truncates a provider message after redaction (spec-R117: 500 characters). */
export function redactAndTruncate(r: Redactor, text: string, max = 500): string {
  const red = r.redact(text);
  const cps = Array.from(red);
  return cps.length > max ? `${cps.slice(0, max).join("")}…` : red;
}
