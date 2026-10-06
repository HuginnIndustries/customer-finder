// FakeGeocoder (spec-M36): text → candidates (default: the Emporia Nominatim fixture), no network.
import { readFileSync } from "node:fs";
import path from "node:path";
import type { GeoCandidate, GeocodeOutcome, Geocoder } from "../../src/ports/geocoder.js";

export const OSM_ATTRIBUTION = "© OpenStreetMap contributors";

/** Parses the raw Nominatim jsonv2 fixture into port candidates (boundingbox strings → numbers). */
export function nominatimFixture(): GeoCandidate[] {
  const raw = JSON.parse(
    readFileSync(path.resolve(import.meta.dirname, "../fixtures/sources/nominatim/emporia-ks.json"), "utf8"),
  ) as Array<Record<string, unknown>>;
  return raw.map((c) => {
    const bb = (c.boundingbox as string[] | undefined)?.map(Number) as [number, number, number, number] | undefined;
    const cand: GeoCandidate = {
      osm_type: String(c.osm_type),
      osm_id: Number(c.osm_id),
      display_name: String(c.display_name),
      lat: Number(c.lat),
      lon: Number(c.lon),
      address: (c.address ?? {}) as GeoCandidate["address"],
    };
    if (bb) cand.boundingbox = bb;
    return cand;
  });
}

export class FakeGeocoder implements Geocoder {
  readonly requests: string[] = [];
  readonly #map = new Map<string, GeocodeOutcome>();
  constructor(map: Record<string, GeocodeOutcome> = {}) {
    for (const [k, v] of Object.entries(map)) this.#map.set(k.trim().toLowerCase(), v);
  }
  async search(text: string, signal: AbortSignal): Promise<GeocodeOutcome> {
    this.requests.push(text);
    if (signal.aborted) return { kind: "cancelled" };
    return this.#map.get(text.trim().toLowerCase()) ?? { kind: "ok", candidates: [], attribution: OSM_ATTRIBUTION };
  }
}
