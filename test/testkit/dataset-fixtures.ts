// Dataset fixtures on the FakeDownloader (spec-M36, A01): serves the committed test/fixtures/sources/ files under the
// pinned artefact URLs of the dataset adapters (spec §Dataset adapters). Files that the real hosts ship as ZIPs but
// that exist only as CSV / TXT fixtures are packed on the fly (stored entries, test/helpers/zip.ts).
import {
  bmfUrl,
  CCD_BASE,
  CCD_PINNED,
  EDGE_BASE,
  EDGE_PINNED,
  EPOSTCARD_URL,
  IPEDS_URL,
  PSS_URL,
  USGS_LAYERS_V1,
  usgsQueryUrl,
} from "../../src/adapters/datasets/index.js";
import { fixtureBytes, zipStored } from "../helpers/zip.js";
import type { FakeFile } from "./fake-downloader.js";

export const CCD_SCHOOL_URL = CCD_BASE + CCD_PINNED.school;
export const CCD_LEA_URL = CCD_BASE + CCD_PINNED.lea;
export const EDGE_SCHOOL_URL = EDGE_BASE + EDGE_PINNED.school;
export const EDGE_LEA_URL = EDGE_BASE + EDGE_PINNED.lea;
export const BMF_KS_URL = bmfUrl("KS");

const latin1 = (rel: string) => Buffer.from(fixtureBytes(rel)).toString("latin1");

/** The CCD school CSV fixture with some rows / columns removed (re-import and drift scenarios), zipped. */
export function ccdSchoolZip(opts: { dropKeys?: string[]; dropColumn?: string } = {}): Uint8Array {
  if (!opts.dropKeys && !opts.dropColumn) return fixtureBytes("datasets/nces_ccd/ccd_sch_029_2526_w_0a_sample.zip");
  const lines = latin1("datasets/nces_ccd/ccd_sch_029_2526_w_0a_sample.csv").split("\r\n");
  const header = (lines[0] ?? "").split(",");
  const drop = opts.dropColumn ? header.indexOf(opts.dropColumn) : -1;
  const kept = lines.filter((l, i) => i === 0 || !(opts.dropKeys ?? []).some((k) => l.includes(`,${k},`)));
  const csv = kept
    .map((l) =>
      drop < 0
        ? l
        : l
            .split(",")
            .filter((_, i) => i !== drop)
            .join(","),
    )
    .join("\r\n");
  return zipStored({ "ccd_sch_029_2526_w_0a_sample.csv": Buffer.from(csv, "latin1") });
}

export interface DatasetServeOptions {
  ccdSchool?: Uint8Array;
  edgeDrift?: boolean;
  bmf?: Partial<FakeFile>;
}

/** Serves every v1 dataset artefact for KS. */
/** Anything that serves `FakeFile`s by URL: the `FakeDownloader` or the MockAgent-backed `MockFileHost` (MS19). */
export interface FileServer {
  serve(url: string, f: FakeFile): unknown;
}

export function serveDatasets<T extends FileServer>(d: T, o: DatasetServeOptions = {}): T {
  d.serve(CCD_SCHOOL_URL, { bytes: o.ccdSchool ?? ccdSchoolZip(), etag: '"ccd-sch-1"' });
  d.serve(CCD_LEA_URL, {
    bytes: zipStored({
      "ccd_lea_029_2526_w_0a_sample.csv": fixtureBytes("datasets/nces_ccd/ccd_lea_029_2526_w_0a_sample.csv"),
    }),
  });
  d.serve(EDGE_SCHOOL_URL, {
    bytes: zipStored({
      "EDGE_GEOCODE_PUBLICSCH_2425.TXT": fixtureBytes(
        o.edgeDrift
          ? "datasets/nces_ccd/EDGE_GEOCODE_PUBLICSCH_drift.TXT"
          : "datasets/nces_ccd/EDGE_GEOCODE_PUBLICSCH_sample.TXT",
      ),
    }),
  });
  // LEA geocode layout is unmeasured (A01-OQ1): served empty here
  d.serve(EDGE_LEA_URL, { bytes: zipStored({ "EDGE_GEOCODE_PUBLICLEA_2425.TXT": "" }) });
  d.serve(PSS_URL, {
    bytes: zipStored({ "pss2324_pu_sample.csv": fixtureBytes("datasets/nces_pss/pss2324_pu_sample.csv") }),
  });
  d.serve(IPEDS_URL, {
    bytes: zipStored({ "hd2025_sample.csv": fixtureBytes("datasets/ipeds_hd/hd2025_sample.csv") }),
  });
  // the measured www.irs.gov shape: Last-Modified only, Range ignored (review F07)
  d.serve(BMF_KS_URL, {
    fixture: "datasets/irs_bmf/eo_ks_sample.csv",
    lastModified: "Mon, 14 Sep 2026 10:00:00 GMT",
    acceptRanges: false,
    ...o.bmf,
  });
  d.serve(EPOSTCARD_URL, {
    bytes: zipStored({
      "data-download-epostcard.txt": fixtureBytes("datasets/irs_990n/data-download-epostcard_sample.txt"),
    }),
  });
  for (const layer of USGS_LAYERS_V1) {
    d.serve(
      usgsQueryUrl(layer, "KS", 0),
      layer === 16
        ? { fixture: "datasets/usgs_structures/layer16_ks_page0.json" }
        : { bytes: new TextEncoder().encode('{"features":[]}') },
    );
  }
  return d;
}
