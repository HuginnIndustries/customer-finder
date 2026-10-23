// T-KIT-01 shared contract suite: SearchProvider. Run for FakeSearch (MS5) and each real adapter under MockAgent
// (MS12). The factory returns a provider primed for the named scenario.
import { describe, expect, it } from "vitest";
import type { SearchProvider, SearchRequest } from "../../src/ports/search.js";

export type SearchScenario = "ok" | "empty" | "provider_error" | "shape_drift";

export function searchProviderContract(name: string, make: (s: SearchScenario) => SearchProvider): void {
  const req = (over: Partial<SearchRequest> = {}): SearchRequest => ({
    query: "schools in Springfield, IL",
    num: 10,
    maxResults: 10,
    idStart: 1,
    signal: new AbortController().signal,
    ...over,
  });

  describe(`T-KIT-01 SearchProvider contract: ${name}`, () => {
    it("ok: results carry R<n> ids from idStart, the query, http(s) or null URLs, ≤ maxResults", async () => {
      const out = await make("ok").search(req({ idStart: 5, maxResults: 3 }));
      expect(out.kind).toBe("ok");
      if (out.kind !== "ok") return;
      expect(out.results.length).toBeGreaterThan(0);
      expect(out.results.length).toBeLessThanOrEqual(3);
      out.results.forEach((r, i) => {
        expect(r.id).toBe(`R${5 + i}`);
        expect(r.query).toBe("schools in Springfield, IL");
        expect(r.url === null || /^https?:\/\//.test(r.url)).toBe(true);
        expect(r.retrievedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
      });
    });
    it("empty is its own outcome", async () => {
      expect(await make("empty").search(req())).toEqual({ kind: "empty" });
    });
    it("a provider error is never an empty result (C02)", async () => {
      const out = await make("provider_error").search(req());
      expect(out.kind).toBe("provider_error");
    });
    it("shape drift is reported, not swallowed", async () => {
      const out = await make("shape_drift").search(req());
      expect(out.kind).toBe("shape_drift");
    });
    it("an aborted signal yields cancelled and never rejects", async () => {
      const ac = new AbortController();
      ac.abort();
      await expect(make("ok").search(req({ signal: ac.signal }))).resolves.toEqual({ kind: "cancelled" });
    });
  });
}
