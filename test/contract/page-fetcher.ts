// T-KIT-02 shared contract suite: PageFetcher. Run for FakePageFetcher (MS5) and FetchGate against the stub web
// server (MS11). `setup` serves the given pages and returns the fetcher plus the base URL of the served site.
import { describe, expect, it } from "vitest";
import type { FetchBudgets, FetchContext, PageFetcher } from "../../src/ports/fetch.js";

export interface PageSite {
  fetcher: PageFetcher;
  /** Base URL of the served site (public in positive-path tests). */
  base: string;
}
/** Paths the setup must serve: /page (html), /redirect → /page, /big (300 000 bytes html, no Content-Length),
 * /huge (300 000 bytes with Content-Length), /pdf (application/pdf). */
export type PageSiteSetup = () => PageSite | Promise<PageSite>;

export const CONTRACT_BUDGETS: FetchBudgets = {
  maxBytes: 262_144,
  maxRedirects: 3,
  connectTimeoutMs: 5000,
  totalTimeoutMs: 15000,
};

export const CONTRACT_CTX: FetchContext = { operationId: "op-contract", operationKind: "find_contacts" };

export function pageFetcherContract(name: string, setup: PageSiteSetup): void {
  const sig = () => new AbortController().signal;
  describe(`T-KIT-02 PageFetcher contract: ${name}`, () => {
    it("ok page with final URL, hops and byte count", async () => {
      const { fetcher, base } = await setup();
      const out = await fetcher.fetch(`${base}/page`, CONTRACT_BUDGETS, sig(), CONTRACT_CTX);
      expect(out.kind).toBe("ok");
      if (out.kind !== "ok") return;
      expect(out.finalUrl).toBe(`${base}/page`);
      expect(out.hops).toEqual([`${base}/page`]);
      expect(out.body).toContain("<html");
      expect(out.bytes).toBe(new TextEncoder().encode(out.body).length);
      expect(out.truncated).toBe(false);
    });
    it("redirects are followed and recorded", async () => {
      const { fetcher, base } = await setup();
      const out = await fetcher.fetch(`${base}/redirect`, CONTRACT_BUDGETS, sig(), CONTRACT_CTX);
      expect(out.kind === "ok" && [out.finalUrl, out.hops]).toEqual([
        `${base}/page`,
        [`${base}/redirect`, `${base}/page`],
      ]);
    });
    it("non-public, credentialed, odd-port and non-http targets are blocked", async () => {
      const { fetcher } = await setup();
      for (const u of [
        "http://127.0.0.1/",
        "http://169.254.169.254/latest/meta-data",
        "http://[::1]/",
        "http://localhost/",
        "http://printer.local/",
        "https://user:pw@example.com/",
        "https://example.com:8443/",
        "file:///etc/passwd",
      ]) {
        const out = await fetcher.fetch(u, CONTRACT_BUDGETS, sig(), CONTRACT_CTX);
        expect(out.kind, u).toBe("blocked");
      }
    });
    it("byte cap: no Content-Length → truncated at the cap; announced above the cap → too_large", async () => {
      const { fetcher, base } = await setup();
      const big = await fetcher.fetch(`${base}/big`, CONTRACT_BUDGETS, sig(), CONTRACT_CTX);
      expect(big.kind === "ok" && [big.truncated, big.bytes <= CONTRACT_BUDGETS.maxBytes]).toEqual([true, true]);
      const huge = await fetcher.fetch(`${base}/huge`, CONTRACT_BUDGETS, sig(), CONTRACT_CTX);
      expect(huge.kind === "error" && huge.error).toBe("too_large");
    });
    it("content type outside html / xhtml / text → content_type error", async () => {
      const { fetcher, base } = await setup();
      const out = await fetcher.fetch(`${base}/pdf`, CONTRACT_BUDGETS, sig(), CONTRACT_CTX);
      expect(out.kind === "error" && out.error).toBe("content_type");
    });
    it("aborted → cancelled, never rejects", async () => {
      const { fetcher, base } = await setup();
      const ac = new AbortController();
      ac.abort();
      await expect(fetcher.fetch(`${base}/page`, CONTRACT_BUDGETS, ac.signal, CONTRACT_CTX)).resolves.toMatchObject({
        kind: "error",
        error: "cancelled",
      });
    });
  });
}
