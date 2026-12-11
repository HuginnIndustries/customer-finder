// Optional live-shape check (opt-in, offline): imports a local capture of the real public datasets.
// It runs only when test/fixtures/sources/live-capture/ exists (git-ignored; make it with
// `python3 scripts/live-capture/trim.py <download-dir>`, see scripts/live-capture/README.md); otherwise it is skipped.
// The always-on regression tests for the same shapes are in live-shapes.test.ts (synthetic fixtures).
import { existsSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  bmfUrl,
  CCD_PINNED,
  ccdListingUrl,
  EDGE_BASE,
  EDGE_PINNED,
  EPOSTCARD_URL,
  IPEDS_URL,
  PSS_URL,
} from "../../src/adapters/datasets/index.js";
import { fixtureBytes, zipStored } from "../helpers/zip.js";
import { createTestServices, type TestServices } from "../testkit/services.js";

const L = "live-capture/";
const DIR = path.resolve(import.meta.dirname, "../fixtures/sources", L);
const STATE = "KS"; // scripts/live-capture/trim.py keeps one Kansas city (eo_ks.csv)
const have = (rel: string) => existsSync(path.join(DIR, rel));

const open: TestServices[] = [];
afterEach(() => {
  for (const t of open.splice(0)) t.dispose();
});

async function setup(): Promise<TestServices> {
  const t = await createTestServices();
  open.push(t);
  const d = t.c.downloader;
  const zip = (inner: string, rel: string) => ({ bytes: zipStored({ [inner]: fixtureBytes(`${L}${rel}`) }) });
  if (have("nces_ccd/ccd-listing-40.json")) {
    d.serve(ccdListingUrl(41), { bytes: new TextEncoder().encode('{"selectionGroupModels":[],"lookupLists":{}}') });
    d.serve(ccdListingUrl(40), { fixture: `${L}nces_ccd/ccd-listing-40.json` });
    for (const [f, z] of [
      [CCD_PINNED.school, "ccd_sch_029_2526_w_0a_050626"],
      [CCD_PINNED.lea, "ccd_lea_029_2526_w_0a_050626"],
    ] as const) {
      d.serve(`https://nces.ed.gov/ccd/data/zip/${f}`, zip(`${z}.csv`, `nces_ccd/${z}.csv`));
    }
    d.serve(
      EDGE_BASE + EDGE_PINNED.school,
      zip("EDGE_GEOCODE_PUBLICSCH_2425.TXT", "nces_ccd/EDGE_GEOCODE_PUBLICSCH_2425.TXT"),
    );
    d.serve(
      EDGE_BASE + EDGE_PINNED.lea,
      zip("EDGE_GEOCODE_PUBLICLEA_2425.TXT", "nces_ccd/EDGE_GEOCODE_PUBLICLEA_2425.TXT"),
    );
  }
  if (have("nces_pss/pss2324_pu.csv")) d.serve(PSS_URL, zip("pss2324_pu.csv", "nces_pss/pss2324_pu.csv"));
  if (have("ipeds_hd/hd2025.csv")) d.serve(IPEDS_URL, zip("hd2025.csv", "ipeds_hd/hd2025.csv"));
  if (have("irs_bmf/eo_ks.csv")) {
    d.serve(bmfUrl(STATE), { fixture: `${L}irs_bmf/eo_ks.csv` });
    d.serve(EPOSTCARD_URL, zip("data-download-epostcard.txt", "irs_990n/data-download-epostcard.txt"));
  }
  return t;
}

const CASES = [
  ["nces_ccd", "nces_ccd/ccd-listing-40.json"],
  ["nces_pss", "nces_pss/pss2324_pu.csv"],
  ["ipeds_hd", "ipeds_hd/hd2025.csv"],
  ["irs_bmf", "irs_bmf/eo_ks.csv"],
] as const;

describe.skipIf(!existsSync(DIR))("live capture (opt-in: test/fixtures/sources/live-capture/)", () => {
  for (const [source, marker] of CASES) {
    it.skipIf(!have(marker))(`LIVE-CAPTURE ${source}: imports without warnings; only ${STATE} records`, async () => {
      const t = await setup();
      const r = await t.datasets.importDataset(source, { states: [STATE] }).done;
      expect(r.report.status, JSON.stringify(r.report)).toBe("succeeded");
      expect(r.report.warnings).toEqual([]);
      const recs = t.store.repos.records.query({ sourceIds: [source] });
      expect(recs.length).toBeGreaterThan(0);
      expect(recs.every((x) => x.state === STATE)).toBe(true);
    });
  }
});
