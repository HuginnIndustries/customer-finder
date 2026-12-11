// The synthetic Emporia OSM data (spec §Acceptance harness): the elements of `emporia-synthetic.osm.pbf`, copied from
// test/fixtures/probes/spec-sources/build_fixtures.py, and the normalised records the extract importer must produce
// from it (the T-OSM-02 list) — what `seedRecords()` writes for service tests before MS20.
import type { NormalisedRecord } from "../../src/domain/model/index.js";
import { bboxCentre, isImportablePoi, type OsmTags, osmElementToRecord } from "../../src/domain/osm/index.js";

export const EMPORIA_NODES: readonly (readonly [number, number, number, OsmTags])[] = [
  [
    1001,
    38.4300135,
    -96.20833,
    { amenity: "school", name: "Lyndon Valley School", "gnis:feature_id": "477498", ele: "347" },
  ],
  [
    1002,
    38.405,
    -96.18,
    {
      amenity: "place_of_worship",
      religion: "christian",
      name: "Example Community Church",
      website: "https://firstchurch.example/",
      phone: "+1-620-555-0101",
      "addr:city": "Emporia",
    },
  ],
  [
    1003,
    38.401,
    -96.19,
    { amenity: "fast_food", name: "Burger Chain 123", brand: "Burger Chain", "brand:wikidata": "Q000001" },
  ],
  [1004, 38.402, -96.191, { amenity: "bench" }],
  [
    1005,
    38.403,
    -96.192,
    {
      shop: "hairdresser",
      name: "Sample Shears Salon",
      "contact:website": "https://sampleshears.example",
      "contact:phone": "+1 620 555 0102",
    },
  ],
  [
    1006,
    38.404,
    -96.193,
    { leisure: "fitness_centre", sport: "yoga", name: "Example Yoga", email: "hello@exampleyoga.example" },
  ],
  [1007, 38.406, -96.194, { "disused:amenity": "school", name: "Old Rinker School" }],
  [
    1008,
    38.407,
    -96.195,
    {
      craft: "plumber",
      name: "Example Plumbing",
      url: "https://exampleplumbing.example",
      "contact:mobile": "+1-620-555-0103",
    },
  ],
  [1009, 38.4218, -96.2238, { amenity: "school", name: "Emporia High School", website: "https://ehs.example/" }],
  [1010, 38.42, -96.225, {}],
  [1011, 38.4237, -96.225, {}],
  [1012, 38.4237, -96.2226, {}],
  [1013, 38.42, -96.2226, {}],
  [1014, 38.35, -96.2, { place: "farm", name: "Example Farm" }],
  [1015, 38.4040054, -96.181623, { place: "town", name: "Emporia" }],
  [1016, 38.39, -96.17, { man_made: "works", name: "Example Mill" }],
  [1017, 38.395, -96.175, { man_made: "tower", name: "Water Tower" }],
];

export const EMPORIA_WAYS: readonly (readonly [number, readonly number[], OsmTags])[] = [
  [
    2001,
    [1010, 1011, 1012, 1013, 1010],
    {
      amenity: "school",
      name: "Emporia High School",
      "addr:housenumber": "3302",
      "addr:street": "West 18th Avenue",
      "addr:city": "Emporia",
      "addr:postcode": "66801",
      "addr:state": "KS",
      operator: "Emporia Public Schools",
      "operator:type": "public",
      website: "https://ehs.example/",
    },
  ],
  [2002, [1010, 1011, 1012], { leisure: "park", name: "Peter Pan Park" }],
  [2003, [1011, 1012, 1013], { building: "yes", name: "Some Building" }],
];

/** Two-pass semantics of spec-R221 on the in-memory elements (relations skipped). */
export function emporiaOsmRecords(sourceId: "osm_extract" | "osm_overpass" = "osm_extract"): NormalisedRecord[] {
  const coords = new Map(EMPORIA_NODES.map(([id, lat, lon]) => [id, { lat, lon }]));
  const out: NormalisedRecord[] = [];
  for (const [id, lat, lon, tags] of EMPORIA_NODES) {
    if (isImportablePoi(tags)) out.push(osmElementToRecord(sourceId, "node", id, tags, { lat, lon }));
  }
  for (const [id, refs, tags] of EMPORIA_WAYS) {
    if (!isImportablePoi(tags)) continue;
    const pts = refs.map((r) => coords.get(r)).filter((p): p is { lat: number; lon: number } => p !== undefined);
    const centre = bboxCentre(pts);
    out.push(osmElementToRecord(sourceId, "way", id, tags, centre ?? undefined));
  }
  return out;
}
