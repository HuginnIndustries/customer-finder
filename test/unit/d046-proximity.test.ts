// D046 (orchestrator ruling after the live smoke): proximity merge key — two records are the same organisation when
// their normalised names match under the D045 rule (equal or token-prefix) AND both have coordinates within 250 m.
// A name mismatch never merges, whatever the distance.
import { describe, expect, it } from "vitest";
import type { NormalisedRecord } from "../../src/domain/model/index.js";
import {
  distanceM,
  groupByMergeKeys,
  PROXIMITY_MERGE_M,
  proximityMatch,
  proximityPairs,
} from "../../src/domain/records/index.js";

/** Metres → degrees of latitude (north offset). */
const north = (m: number) => m / 111_194.93;

const STATION1 = { lat: 38.40404518747091, lon: -96.17796127977739 }; // live USGS layer 16 (Emporia)

const rec = (
  sourceId: NormalisedRecord["sourceId"],
  sourceKey: string,
  name: string,
  at: { lat: number; lon: number } | null,
  extra: Partial<NormalisedRecord> = {},
) => ({
  record: {
    sourceId,
    sourceKey,
    name,
    ...(at ? { lat: at.lat, lon: at.lon } : {}),
    ...extra,
  } as unknown as NormalisedRecord,
});
const names = (xs: ReturnType<typeof rec>[]) => groupByMergeKeys(xs).map((g) => g.map((x) => x.record.sourceKey));

describe("D046 proximity merge key", () => {
  it("D046 fire station from USGS (with address) and OSM (no address) 80 m apart merge into one group", () => {
    const usgs = rec("usgs_structures", "16:9295", "Emporia Fire Department Station 1", STATION1, {
      street: "120 East 5th Avenue",
      city: "Emporia",
      state: "KS",
      postcode: "66801",
    });
    const osm = rec("osm_extract", "node/77", "Emporia Fire Department Station 1", {
      lat: STATION1.lat + north(80),
      lon: STATION1.lon,
    });
    expect(distanceM(usgs.record as never, osm.record as never)).toBeGreaterThan(75);
    expect(names([usgs, osm])).toEqual([["16:9295", "node/77"]]);
    // the D045 name rule: a token prefix also matches
    const short = rec("osm_extract", "node/78", "Emporia Fire Department", { lat: STATION1.lat, lon: STATION1.lon });
    expect(proximityMatch(usgs.record, short.record)).toBe(true);
  });

  it("D046 the same name 300 m apart stays separate; 250 m is the inclusive limit", () => {
    const a = rec("usgs_structures", "a", "Emporia Fire Department Station 1", STATION1);
    const far = rec("osm_extract", "node/1", "Emporia Fire Department Station 1", {
      lat: STATION1.lat + north(300),
      lon: STATION1.lon,
    });
    expect(names([a, far])).toEqual([["a"], ["node/1"]]);
    const edge = { lat: STATION1.lat + north(PROXIMITY_MERGE_M - 0.5), lon: STATION1.lon };
    expect(proximityMatch(a.record, { name: a.record.name, ...edge })).toBe(true);
    const over = { lat: STATION1.lat + north(PROXIMITY_MERGE_M + 0.5), lon: STATION1.lon };
    expect(proximityMatch(a.record, { name: a.record.name, ...over })).toBe(false);
    // east-west distance is measured too (not latitude only)
    const east = { lat: STATION1.lat, lon: STATION1.lon + 0.004 }; // ≈ 349 m at 38.4° N
    expect(proximityMatch(a.record, { name: a.record.name, ...east })).toBe(false);
  });

  it("D046 different names 10 m apart stay separate (a name mismatch never merges)", () => {
    const fire = rec("usgs_structures", "fire", "Emporia Fire Department Station 1", STATION1);
    const police = rec("osm_extract", "node/2", "Emporia Police Department", {
      lat: STATION1.lat + north(10),
      lon: STATION1.lon,
    });
    const station2 = rec("osm_extract", "node/3", "Emporia Fire Department Station 2", {
      lat: STATION1.lat + north(10),
      lon: STATION1.lon,
    });
    expect(names([fire, police, station2])).toEqual([["fire"], ["node/2"], ["node/3"]]);
  });

  it("D046 records without coordinates never match by proximity; pairs are found across a large bucket", () => {
    const a = rec("usgs_structures", "a", "Grace Church", STATION1);
    const b = rec("irs_bmf", "b", "Grace Church", null);
    expect(names([a, b])).toEqual([["a"], ["b"]]);
    // 400 same-first-token records spread 1 km apart plus one duplicate 20 m from #200: exactly one pair
    const many = Array.from({ length: 400 }, (_, i) => ({
      name: `Grace Church ${i}`,
      lat: STATION1.lat + north(1000 * i),
      lon: STATION1.lon,
    }));
    many.push({ name: "Grace Church 200", lat: STATION1.lat + north(200_020), lon: STATION1.lon });
    expect(proximityPairs(many)).toEqual([[200, 400]]);
  });

  describe("D047 F4 complete linkage: grouping is never transitive across a name mismatch", () => {
    const at = (m: number) => ({ lat: STATION1.lat + north(m), lon: STATION1.lon });

    it("D047 A='Emporia Fire', B='… Station 1', C='… Station 2' (B≠C) do not end in one group, in any input order", () => {
      const a = rec("usgs_structures", "A", "Emporia Fire", at(0));
      const b = rec("osm_extract", "B", "Emporia Fire Station 1", at(40));
      const c = rec("osm_extract", "C", "Emporia Fire Station 2", at(-40));
      expect(proximityMatch(a.record, b.record) && proximityMatch(a.record, c.record)).toBe(true);
      expect(proximityMatch(b.record, c.record)).toBe(false);
      const orders = [
        [a, b, c],
        [a, c, b],
        [b, a, c],
        [b, c, a],
        [c, a, b],
        [c, b, a],
      ];
      for (const xs of orders) {
        const gs = names(xs);
        expect(gs.some((g) => g.includes("B") && g.includes("C"))).toBe(false);
        expect(gs.flat().sort()).toEqual(["A", "B", "C"]);
        // A still merges with one of them (the earliest compatible group)
        expect(gs.some((g) => g.length === 2 && g.includes("A"))).toBe(true);
      }
      expect(names([a, b, c])).toEqual([["A", "B"], ["C"]]);
    });

    it("D047 the review's repro: 'Emporia' between Fire and Police (67 m apart) does not bridge them", () => {
      const fire = rec("osm_extract", "a", "Emporia Fire Department", { lat: 38.4039, lon: -96.1817 });
      const police = rec("osm_extract", "b", "Emporia Police Department", { lat: 38.4045, lon: -96.1817 });
      const city = rec("osm_extract", "c", "Emporia", { lat: 38.4042, lon: -96.1817 });
      const gs = names([fire, police, city]);
      expect(gs.some((g) => g.includes("a") && g.includes("b"))).toBe(false);
      expect(gs).toEqual([["a", "c"], ["b"]]);
    });

    it("D047 a shared website host cannot bridge mismatched names either (D045 key, same linkage)", () => {
      const site = { website: "https://emporiaks.example/" };
      const city = rec("osm_extract", "city", "Emporia", null, site);
      const fire = rec("osm_extract", "fire", "Emporia Fire Department", null, site);
      const police = rec("osm_extract", "police", "Emporia Police Department", null, site);
      expect(names([city, fire, police])).toEqual([["city", "fire"], ["police"]]);
      // proximity + website together: still no bridge
      const f2 = rec("osm_extract", "f2", "Emporia Fire Department", at(0), site);
      const p2 = rec("osm_extract", "p2", "Emporia Police Department", at(30), site);
      const c2 = rec("osm_extract", "c2", "Emporia", at(15), site);
      expect(names([f2, p2, c2])).toEqual([["f2", "c2"], ["p2"]]);
    });

    it("D047 compatible chains still merge fully (equal / prefix names all pairwise compatible)", () => {
      const a = rec("usgs_structures", "a", "Emporia Fire Department Station 1", at(0));
      const b = rec("osm_extract", "b", "Emporia Fire Department", at(100));
      const c = rec("osm_extract", "c", "Emporia Fire Department Station 1", at(200));
      expect(names([a, b, c])).toEqual([["a", "b", "c"]]);
    });

    it("D047 a name-gated join must be compatible with tel-joined members too", () => {
      const high = rec("nces_ccd", "high", "Emporia High", null, { phone: "620-341-2365" });
      const booster = rec("irs_bmf", "booster", "EHS Booster Club", at(0), { phone: "(620) 341-2365" });
      const ehs = rec("osm_extract", "ehs", "EHS Booster Club", at(20));
      // tel: joins high + booster unconditionally (spec-R204); ehs matches booster by name and distance but not
      // 'Emporia High' — complete linkage keeps it out
      expect(names([high, booster, ehs])).toEqual([["high", "booster"], ["ehs"]]);
    });
  });
});
