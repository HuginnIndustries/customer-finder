// FakePageFetcher (spec-M36): a PageFetcher over a URL → page map. It applies the URL-level rules of the gate
// (scheme, userinfo, ports, refused host names, IP literals via the domain ip-policy) so contract tests have the same
// shape of outcomes as the real FetchGate (MS11); DNS and sockets are out of scope for the fake.
import { classifyIp } from "../../src/domain/ip-policy/index.js";
import { parseHttpUrl, refusedHostName } from "../../src/domain/url/index.js";
import type { FetchBudgets, FetchContext, FetchOutcome, PageFetcher } from "../../src/ports/fetch.js";
import type { Resolver } from "../../src/ports/resolver.js";

export interface FakePage {
  status?: number;
  contentType?: string;
  body?: string;
  redirect?: string;
  /** Body sent without Content-Length (streamed and cut at the cap) instead of refused up front. */
  chunked?: boolean;
}

export class FakePageFetcher implements PageFetcher {
  readonly requests: string[] = [];
  /** The usage context of every call (the real gate writes one `api_usage` row per call from it). */
  readonly contexts: (FetchContext | undefined)[] = [];
  readonly #pages = new Map<string, FakePage>();
  constructor(
    pages: Record<string, FakePage | string> = {},
    /** When given, domain hosts are resolved and every address must be public (gate step 3). */
    private readonly resolver?: Resolver,
  ) {
    for (const [u, p] of Object.entries(pages)) this.set(u, p);
  }
  set(url: string, page: FakePage | string): this {
    this.#pages.set(new URL(url).href, typeof page === "string" ? { body: page } : page);
    return this;
  }
  async fetch(url: string, budgets: FetchBudgets, signal: AbortSignal, ctx?: FetchContext): Promise<FetchOutcome> {
    this.contexts.push(ctx);
    const hops: string[] = [];
    let current = url;
    for (let hop = 0; ; hop++) {
      if (signal.aborted) return { kind: "error", error: "cancelled", message: "Cancelled" };
      const p = parseHttpUrl(current);
      if (!p.ok) return { kind: "blocked", reason: p.error };
      const u = new URL(p.url.href);
      if (u.port !== "" && u.port !== "80" && u.port !== "443") return { kind: "blocked", reason: "port" };
      if (p.url.host.kind === "domain") {
        const refused = refusedHostName(p.url.host.value);
        if (refused) return { kind: "blocked", reason: `host ${refused}` };
        if (this.resolver) {
          let addrs: { address: string }[];
          try {
            addrs = await this.resolver.lookup(p.url.host.value, signal);
          } catch (e) {
            return { kind: "error", error: "network", message: e instanceof Error ? e.message : String(e) };
          }
          const bad = addrs.map((a) => classifyIp(a.address)).find((c) => !c.public);
          if (bad) return { kind: "blocked", reason: bad.reason };
        }
      } else {
        const c = classifyIp(p.url.host.value);
        if (!c.public) return { kind: "blocked", reason: c.reason };
      }
      if (hops.length > 0 && hops[hops.length - 1]?.startsWith("https:") && p.url.scheme === "http") {
        return { kind: "blocked", reason: "https → http downgrade" };
      }
      this.requests.push(p.url.href);
      hops.push(p.url.href);
      const page = this.#pages.get(p.url.href);
      if (!page) return { kind: "error", error: "network", message: `no route to ${p.url.href}` };
      if (page.redirect) {
        if (hop >= budgets.maxRedirects)
          return { kind: "blocked", reason: `too many redirects (more than ${budgets.maxRedirects})` };
        current = new URL(page.redirect, p.url.href).href;
        continue;
      }
      const status = page.status ?? 200;
      const contentType = page.contentType ?? "text/html; charset=utf-8";
      if (!/^(text\/html|application\/xhtml\+xml|text\/plain)\b/i.test(contentType)) {
        return { kind: "error", error: "content_type", message: contentType };
      }
      const full = new TextEncoder().encode(page.body ?? "");
      if (!page.chunked && full.length > budgets.maxBytes) {
        return {
          kind: "error",
          error: "too_large",
          message: `Content-Length ${full.length} above ${budgets.maxBytes}`,
        };
      }
      const truncated = full.length > budgets.maxBytes;
      const body = new TextDecoder().decode(truncated ? full.slice(0, budgets.maxBytes) : full);
      return {
        kind: "ok",
        finalUrl: p.url.href,
        status,
        hops,
        bytes: Math.min(full.length, budgets.maxBytes),
        truncated,
        contentType,
        body,
      };
    }
  }
}
