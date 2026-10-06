# Amendment A03 — proximity merge key (ruling D046)

Small amendment to `reimplementation-spec.md` (A01 + review fixes) and amendment A02. The big spec file is **not**
regenerated; this note is authoritative where it differs. Source: the live smoke of 2026-10-06 (`docs/BUILD-LOG.md`
§Live smoke, observation 1) and orchestrator decision **D046** (`docs/decisions/DECISIONS.md`).

## 1. Rule changed

### §Record normalisation (spec-M38, spec-R204) and §Dedupe keys (spec-M06) — D046

D045 is extended, not loosened: in addition to the merge keys `host:` / `page:` (name-gated), `tel:` and `nz:`, two
records are the **same organisation** when

- their normalised names match under the D045 name rule (equal, or the tokens of one are a leading run of the tokens
  of the other), **and**
- both have coordinates and lie within **250 m** of each other (great-circle distance, `PROXIMITY_MERGE_M`).

A name mismatch never merges, whatever the distance; a record without coordinates never matches by proximity. The
rule joins the transitive grouping like any other key (`groupByMergeKeys`; field precedence of spec-R204 unchanged —
e.g. the USGS fire station keeps its address, the OSM copy contributes only what the USGS row lacks).

**Where it applies.** Sources-mode record grouping (`src/domain/records` → `SourcesService`). Web-mode prospect
dedupe applies it "when coordinates exist": web-search candidates, AI-knowledge rows, CSV rows and prospects carry no
coordinates in the v1 data model, so there it is a no-op today (a future geocoded candidate would be compared with
`proximityMatch` from `src/domain/records`). Cross-run duplicates in sources mode are already caught through the
record links (`linkedProspects`): a later run that sees the same records groups them and finds the existing prospect.

**Implementation note.** Candidates are bucketed by their first normalised name token (names that match share it) and
swept in latitude order with a 250 m window, so the pass is near-linear for realistic areas.

## 2. Tests

`test/unit/d046-proximity.test.ts` — USGS + OSM fire station 80 m apart merge (token-prefix name also matches); the
same name 300 m apart stays separate (250 m inclusive limit, east-west distance measured); different names 10 m apart
stay separate; no coordinates → no proximity match; one pair found in a 400-record bucket. Regression
`LIVE-D046-01` (`test/integration/live-shapes.test.ts`): the live USGS layer-16 Emporia fire stations plus seeded
address-less OSM copies (≈ 90 m / 140 m away) and an OSM police station 10 m away → three prospects, the two stations
each linked to two records with the USGS address; the police station stays separate. Mutation check: removing the
proximity pass from `groupByMergeKeys` fails both the unit merge case and LIVE-D046-01.

## 3. Mapping observations left for the owner (D046)

USGS post offices and OSM community centres classed as `government`; OSM `amenity=college` on single buildings;
990-N websites pointing at a parent organisation; district-shared school hosts — unchanged (BUILD-LOG §Live smoke).
