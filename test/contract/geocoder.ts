// T-KIT-03 shared contract suite (part 2): Geocoder. Run for FakeGeocoder (MS5) and the Nominatim adapter under
// MockAgent (MS12). `make` returns a geocoder that knows "Emporia, KS" (the fixture candidates) and nothing else.
import { describe, expect, it } from "vitest";
import type { Geocoder } from "../../src/ports/geocoder.js";

export function geocoderContract(name: string, make: () => Geocoder | Promise<Geocoder>): void {
  describe(`T-KIT-03 Geocoder contract: ${name}`, () => {
    it("candidates with numbers, attribution, Emporia relation first", async () => {
      const g = await make();
      const out = await g.search("Emporia, KS", new AbortController().signal);
      expect(out.kind).toBe("ok");
      if (out.kind !== "ok") return;
      expect(out.attribution).toContain("OpenStreetMap");
      const c = out.candidates[0];
      expect(c).toBeDefined();
      expect([c?.osm_type, c?.osm_id]).toEqual(["relation", 129669]);
      expect(typeof c?.lat).toBe("number");
      expect(c?.boundingbox?.every((x) => typeof x === "number")).toBe(true);
    });
    it("unknown place → ok with zero candidates (not an error)", async () => {
      const out = await (await make()).search("Nowhere-ville, ZZ", new AbortController().signal);
      expect(out).toMatchObject({ kind: "ok", candidates: [] });
    });
    it("aborted → cancelled", async () => {
      const ac = new AbortController();
      ac.abort();
      expect(await (await make()).search("Emporia, KS", ac.signal)).toEqual({ kind: "cancelled" });
    });
  });
}
