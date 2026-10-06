// spec-M02 domain/url — website normalisation, typed-host parsing, exact-origin comparison and the host-name rules
// of the fetch gate (spec §FetchGate steps 1–2; M1.14, M1.8, H3, sem-4.4, R-SEM-08).
// Uses the WHATWG URL parser, which is a JS global (not a node:* import), so the ring rule holds.

export type UrlError = "empty" | "unparseable" | "unsupported_scheme" | "userinfo" | "no_host" | "whitespace";

export interface NormalisedUrl {
  /** Serialised URL with lower-cased scheme and host. */
  href: string;
  scheme: "http" | "https";
  /** Host as a typed value: lower-cased, one trailing dot removed, IPv6 without brackets. */
  host: TypedHost;
  port: string;
}

export type TypedHost =
  | { kind: "domain"; value: string }
  | { kind: "ipv4"; value: string }
  | { kind: "ipv6"; value: string };

export type UrlResult = { ok: true; url: NormalisedUrl } | { ok: false; error: UrlError };

const SCHEME_WITH_AUTHORITY = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
/** `scheme:` that is not a `host:port` (javascript:, mailto:, data: …). */
const OTHER_SCHEME = /^([a-zA-Z][a-zA-Z0-9+.-]*):(?!\d+(?:[/?#]|$))/;

const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/** Classifies the hostname of a WHATWG URL into a typed host (never a bracketed string, H3). */
export function typedHost(hostname: string): TypedHost {
  let h = hostname.toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) return { kind: "ipv6", value: h.slice(1, -1) };
  if (h.endsWith(".")) h = h.slice(0, -1);
  if (IPV4_RE.test(h)) return { kind: "ipv4", value: h };
  return { kind: "domain", value: h };
}

/**
 * Parses an http(s) URL (absolute). Rejects other schemes, userinfo and missing hosts. Scheme and host come back
 * lower-cased (WHATWG does that); the host is typed.
 */
export function parseHttpUrl(input: string): UrlResult {
  const s = input.trim();
  if (s === "") return { ok: false, error: "empty" };
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return { ok: false, error: "unparseable" };
  }
  const scheme = u.protocol.slice(0, -1);
  if (scheme !== "http" && scheme !== "https") return { ok: false, error: "unsupported_scheme" };
  if (u.username !== "" || u.password !== "") return { ok: false, error: "userinfo" };
  if (u.hostname === "") return { ok: false, error: "no_host" };
  return { ok: true, url: { href: u.href, scheme, host: typedHost(u.hostname), port: u.port } };
}

/**
 * Website normalisation (M1.14, ctr-A15, spec-R072/R093): trims, adds `https://` when schemeless, accepts only
 * http/https without userinfo, lower-cases scheme and host. `example.com` → `https://example.com/`.
 */
export function normaliseWebsite(input: string): UrlResult {
  const s = input.trim();
  if (s === "") return { ok: false, error: "empty" };
  if (/\s/.test(s)) return { ok: false, error: "whitespace" };
  let candidate = s;
  if (!SCHEME_WITH_AUTHORITY.test(s)) {
    if (OTHER_SCHEME.test(s)) return { ok: false, error: "unsupported_scheme" };
    if (s.startsWith("//")) candidate = `https:${s}`;
    else candidate = `https://${s}`;
  }
  return parseHttpUrl(candidate);
}

/** The host string of a typed host, as it appears in a URL authority (IPv6 bracketed). */
export function hostToString(h: TypedHost): string {
  return h.kind === "ipv6" ? `[${h.value}]` : h.value;
}

function effectivePort(scheme: string, port: string): string {
  if (port !== "") return port;
  return scheme === "https" ? "443" : scheme === "http" ? "80" : "";
}

/**
 * Exact-origin comparison on parsed URLs (R-SEM-08, M1.8, sem-4.4, ctr-A18): same scheme, same typed host, same
 * effective port, and the candidate carries no userinfo. Look-alike hosts (`school.example.attacker.test`) differ.
 */
export function sameOrigin(base: string, candidate: string): boolean {
  let b: URL;
  let c: URL;
  try {
    b = new URL(base);
    c = new URL(candidate, base);
  } catch {
    return false;
  }
  if (c.username !== "" || c.password !== "") return false;
  if (b.protocol !== c.protocol) return false;
  const bh = typedHost(b.hostname);
  const ch = typedHost(c.hostname);
  if (bh.kind !== ch.kind || bh.value !== ch.value) return false;
  return effectivePort(b.protocol.slice(0, -1), b.port) === effectivePort(c.protocol.slice(0, -1), c.port);
}

/** Host-name suffixes refused by the fetch gate (spec §FetchGate step 2). */
export const REFUSED_HOST_SUFFIXES = ["localhost", "local", "internal", "lan", "home.arpa"] as const;

/**
 * Host-name rules of the fetch gate: `localhost`, `*.localhost`, `*.local`, `*.internal`, `*.lan`, `*.home.arpa`
 * are refused (after lower-casing and removing one trailing dot). Returns the matched rule or `null`.
 */
export function refusedHostName(host: string): string | null {
  let h = host.toLowerCase();
  if (h.endsWith(".")) h = h.slice(0, -1);
  if (h === "localhost") return "localhost";
  for (const suffix of REFUSED_HOST_SUFFIXES) {
    if (h === suffix && suffix !== "localhost") return `*.${suffix}`;
    if (h.endsWith(`.${suffix}`)) return `*.${suffix}`;
  }
  return null;
}

/** Host of an http(s) URL string for comparison sets (lower-cased, trailing dot removed), or null. */
export function hostOf(url: string): string | null {
  const r = parseHttpUrl(url);
  return r.ok ? r.url.host.value : null;
}
