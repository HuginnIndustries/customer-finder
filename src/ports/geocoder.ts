// spec-M12 ports/geocoder — LOC:1 explicit resolve (spec §Nominatim protocol, spec-R041…R046).

export interface GeoCandidate {
  osm_type: "node" | "way" | "relation" | string;
  osm_id: number;
  display_name: string;
  lat: number;
  lon: number;
  /** `[south, north, west, east]` (numbers). */
  boundingbox?: [number, number, number, number];
  address: Partial<
    Record<
      | "city"
      | "town"
      | "village"
      | "hamlet"
      | "municipality"
      | "suburb"
      | "county"
      | "state"
      | "country_code"
      | "ISO3166-2-lvl4",
      string
    >
  >;
}

export type GeocodeOutcome =
  | {
      kind: "ok";
      candidates: GeoCandidate[];
      attribution: string;
      /** Served from the adapter's process-lifetime cache: no request was made (no usage row, spec-R129). */
      cached?: boolean;
    }
  | { kind: "error"; message: string; retryable: boolean }
  | { kind: "cancelled" };

export interface Geocoder {
  /** Never rejects. Rate limit (≤ 1/s), cache and UA are the implementation's job. */
  search(text: string, signal: AbortSignal): Promise<GeocodeOutcome>;
}
