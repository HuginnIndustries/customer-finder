// spec-M45 adapters/datasets (A01) — the v1 `DatasetAdapter`s of spec §Dataset adapters: `nces_ccd` (school + LEA
// directories, EDGE geocode joins), `nces_pss`, `ipeds_hd`, `irs_bmf` (per state, Form 990-N join),
// `usgs_structures` (ArcGIS REST pages). Downloads go through the injected `Downloader` port, parsing through the
// injected `TabularReader` port (adapters never import adapters). `normalise` is pure (spec §Record normalisation).
// MS19: the CCD file-listing lookup of spec-R235 (newest school-year id, pinned names as the fallback with a
// warning; T-DS-02); every request carries the operation's `DownloadContext` (api_usage rows).
import { readFile } from "node:fs/promises";
import type { NormalisedRecord, SourceId } from "../../domain/model/index.js";
import { ccdStatus, finaliseRecord, ipedsStatus, normaliseRecordWebsite } from "../../domain/records/index.js";
import type {
  Artifact,
  DatasetAdapter,
  DownloadContext,
  Downloader,
  RecordPatch,
  TabularFailure,
  TabularReader,
} from "../../ports/sources.js";

type Row = Record<string, string> | string[];

export const NCES_HOST = "nces.ed.gov";
export const IRS_HOSTS = ["www.irs.gov", "apps.irs.gov"] as const;
export const USGS_HOST = "carto.nationalmap.gov";
/** Class-3 fixed hosts of spec §Downloader (the NPI host belongs to the online registry adapter, MS20). */
export const DATASET_HOSTS = [NCES_HOST, ...IRS_HOSTS, USGS_HOST, "npiregistry.cms.hhs.gov"] as const;

export interface DatasetAdapterDeps {
  reader: TabularReader;
  downloader: Downloader;
  /** MS19: the Downloader of one source (its allow-list and cache dir); default `downloader`. */
  downloaderFor?: (sourceId: SourceId, hosts: readonly string[]) => Downloader;
  /** Byte cap for follow-up REST pages (USGS); default 50 MB. */
  maxPageBytes?: () => number;
}

const fail = (f: TabularFailure) => new Error(f.message, { cause: f });
const s = (row: Row, k: string): string => (Array.isArray(row) ? "" : (row[k] ?? "").trim());
const num = (v: string | undefined): number | undefined => {
  if (v === undefined || v.trim() === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};
const opt = <T>(v: T | undefined | ""): T | undefined => (v === "" ? undefined : v);

function record(base: Omit<NormalisedRecord, "verifyFlag" | "chainFlag">): NormalisedRecord | null {
  if (!base.name || base.name.trim() === "" || !base.sourceKey) return null;
  const r: NormalisedRecord = { verifyFlag: false, chainFlag: false, ...base };
  for (const k of Object.keys(r) as (keyof NormalisedRecord)[]) if (r[k] === undefined) delete r[k];
  const lat = r.lat;
  const lon = r.lon;
  if (lat === undefined || lon === undefined || Math.abs(lat) > 90 || Math.abs(lon) > 180 || (lat === 0 && lon === 0)) {
    delete r.lat;
    delete r.lon;
  }
  return finaliseRecord(r);
}

abstract class TabularAdapter implements DatasetAdapter {
  abstract readonly id: SourceId;
  abstract readonly hosts: readonly string[];
  constructor(protected readonly deps: DatasetAdapterDeps) {}
  protected get downloader(): Downloader {
    return this.deps.downloaderFor?.(this.id, this.hosts) ?? this.deps.downloader;
  }
  abstract resolve(
    scope: { states?: string[]; region?: string },
    signal: AbortSignal,
    ctx?: DownloadContext,
  ): Promise<Artifact[]>;
  abstract normalise(row: Row, artifact: Artifact): NormalisedRecord | null;
  /** The column holding the row's raw state / territory code (national files are scoped on it). */
  protected abstract readonly stateColumn: string;
  rowState(row: Row): string {
    return s(row, this.stateColumn).toUpperCase();
  }
  rows(artifact: Artifact, file: string, signal: AbortSignal): AsyncIterable<Row> {
    return this.deps.reader.rows(file, artifact, signal);
  }
}

// ---------------------------------------------------------------- NCES CCD (+ EDGE)

export const CCD_BASE = "https://nces.ed.gov/ccd/Data/zip/";
export const CCD_PINNED = {
  school: "ccd_sch_029_2526_w_0a_050626.zip",
  lea: "ccd_lea_029_2526_w_0a_050626.zip",
  vintage: "2025-26 preliminary",
};
/** CCD file-listing endpoint (schoolYearId 40 = 2025-26, [datasets §1.1]); response shape unverified (spec-SP8). */
export const CCD_PINNED_YEAR_ID = 40;
export const CCD_LISTING_MAX_BYTES = 5_000_000;
export const ccdListingUrl = (schoolYearId: number) =>
  `https://${NCES_HOST}/ccd/datatables/api/File/0/0/${schoolYearId}/0/0/0`;
/** Directory ZIPs only (`…_w_<release>_<date>.zip`): SAS / SPSS / other variants are not CSV directories. */
const CCD_ZIP_RE = /(?:^|\/)(ccd_(sch|lea)_029_(\d{4})_w_([0-9a-z]+)_\d+\.zip)$/i;

/**
 * The newest school + LEA directory ZIPs named anywhere in a listing JSON (strings scanned recursively), as URLs
 * (an absolute https URL on nces.ed.gov when the listing gives one, else under `CCD_BASE`). Null when either is missing.
 */
export function pickCcdFiles(json: unknown): { school: string; lea: string; vintage: string } | null {
  const best: Record<"sch" | "lea", { name: string; year: string; url: string } | undefined> = {
    sch: undefined,
    lea: undefined,
  };
  const visit = (v: unknown, depth: number): void => {
    if (depth > 20) return;
    if (typeof v === "string") {
      const m = CCD_ZIP_RE.exec(v.trim());
      if (!m) return;
      const [, name, kind, year] = m as unknown as [string, string, "sch" | "lea", string];
      let url = CCD_BASE + name;
      try {
        const u = new URL(v.trim());
        if (u.protocol === "https:" && u.hostname === NCES_HOST) url = u.href;
      } catch {
        // a bare file name
      }
      const k = kind.toLowerCase() as "sch" | "lea";
      const cur = best[k];
      if (!cur || year > cur.year || (year === cur.year && name > cur.name)) best[k] = { name, year, url };
      return;
    }
    if (Array.isArray(v)) for (const x of v) visit(x, depth + 1);
    else if (v && typeof v === "object") for (const x of Object.values(v)) visit(x, depth + 1);
  };
  visit(json, 0);
  if (!best.sch || !best.lea) return null;
  const y = best.sch.year;
  const vintage =
    best.sch.name === CCD_PINNED.school ? CCD_PINNED.vintage : `20${y.slice(0, 2)}-${y.slice(2)} (${best.sch.name})`;
  return { school: best.sch.url, lea: best.lea.url, vintage };
}

export const EDGE_BASE = "https://nces.ed.gov/programs/edge/data/";
export const EDGE_PINNED = { school: "EDGE_GEOCODE_PUBLICSCH_2425.zip", lea: "EDGE_GEOCODE_PUBLICLEA_2425.zip" };
/** EDGE public-school geocode file: headerless, pipe, 23 fields (measured); NCESSCH 0, CNTY 9, LAT 12, LON 13. */
export const EDGE_FIELDS = 23;
/**
 * EDGE public-LEA geocode file: headerless, pipe, 34 fields — measured live 2026-10-06 (A01-OQ1 / spec-SP8 closed;
 * the spec had assumed the school layout): LEAID 0, NAME 1, …, CNTY 8, NMCNTY 9, LAT 10, LON 11, then CBSA … and
 * 13 locale-share columns.
 */
export const EDGE_LEA_FIELDS = 34;
const EDGE_LAYOUT = {
  school: { key: 0, cnty: 9, lat: 12, lon: 13 },
  lea: { key: 0, cnty: 8, lat: 10, lon: 11 },
} as const;
const SCH_COLS = [
  "NCESSCH",
  "SCH_NAME",
  "LSTREET1",
  "LCITY",
  "LSTATE",
  "LZIP",
  "PHONE",
  "WEBSITE",
  "SY_STATUS_TEXT",
  "LEVEL",
];
const LEA_COLS = ["LEAID", "LEA_NAME", "LSTREET1", "LCITY", "LSTATE", "LZIP", "PHONE", "WEBSITE", "SY_STATUS_TEXT"];

export class NcesCcdAdapter extends TabularAdapter {
  readonly id = "nces_ccd" as const;
  readonly hosts = [NCES_HOST];
  protected readonly stateColumn = "LSTATE";
  async resolve(_scope: { states?: string[] }, signal: AbortSignal, ctx?: DownloadContext): Promise<Artifact[]> {
    const found = await this.#listing(signal, ctx);
    const vintage = found.vintage;
    const arts: Artifact[] = [
      {
        url: found.school,
        kind: "zip",
        innerPath: /^ccd_sch_029_\d{4}_w_[0-9a-z]+_\w*\.csv$/,
        encoding: "latin1",
        expectedColumns: SCH_COLS,
        vintage,
        role: "records",
      },
      {
        url: found.lea,
        kind: "zip",
        innerPath: /^ccd_lea_029_\d{4}_w_[0-9a-z]+_\w*\.csv$/,
        encoding: "latin1",
        expectedColumns: LEA_COLS,
        vintage,
        role: "records",
      },
      // measured layout: a mismatch fails the run (T-DS-05)
      {
        url: EDGE_BASE + EDGE_PINNED.school,
        kind: "zip",
        innerPath: /^EDGE_GEOCODE_PUBLICSCH_\w*\.TXT$/i,
        delimiter: "|",
        fieldCount: EDGE_FIELDS,
        encoding: "latin1",
        role: "join",
        required: true,
      },
      // layout measured live 2026-10-06 (34 fields); a mismatch fails only this join
      {
        url: EDGE_BASE + EDGE_PINNED.lea,
        kind: "zip",
        innerPath: /^EDGE_GEOCODE_PUBLICLEA_\w*\.TXT$/i,
        delimiter: "|",
        fieldCount: EDGE_LEA_FIELDS,
        encoding: "latin1",
        role: "join",
        required: false,
      },
    ];
    if (found.warning) for (const a of arts) a.warning = found.warning;
    return arts;
  }

  /**
   * The CCD file listing (spec-R235): `…/api/File/0/0/{schoolYearId}/0/0/0` for the year after the pinned one, then
   * the pinned year; the newest school / LEA directory ZIP names found anywhere in the JSON win (its shape is
   * unverified → spec-SP8, so every string value is scanned). Nothing usable → the pinned names with a warning.
   */
  async #listing(
    signal: AbortSignal,
    ctx?: DownloadContext,
  ): Promise<{ school: string; lea: string; vintage: string; warning?: string }> {
    const pinned = {
      school: CCD_BASE + CCD_PINNED.school,
      lea: CCD_BASE + CCD_PINNED.lea,
      vintage: CCD_PINNED.vintage,
    };
    const problems: string[] = [];
    for (const id of [CCD_PINNED_YEAR_ID + 1, CCD_PINNED_YEAR_ID]) {
      if (signal.aborted) throw fail({ kind: "cancelled", message: "Cancelled" });
      let text: string;
      try {
        const opts: Parameters<Downloader["fetchToCache"]>[1] = { maxBytes: CCD_LISTING_MAX_BYTES, signal };
        if (ctx) opts.ctx = ctx;
        const f = await this.downloader.fetchToCache(ccdListingUrl(id), opts);
        text = await readFile(f.path, "utf8");
        await this.downloader.discard?.(f.path);
      } catch (e) {
        const c = (e as Error).cause as { kind?: string; status?: number } | undefined;
        if (c?.kind === "cancelled" || signal.aborted) throw e;
        problems.push(c?.status === 404 ? `year ${id}: not published` : `year ${id}: ${(e as Error).message}`);
        continue;
      }
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        problems.push(`year ${id}: not JSON`);
        continue;
      }
      const picked = pickCcdFiles(json);
      if (picked) return picked;
      problems.push(`year ${id}: no directory files listed`);
    }
    return {
      ...pinned,
      warning: `CCD file listing could not be read (${problems.join("; ")}); using the pinned ${CCD_PINNED.vintage} files`,
    };
  }

  normalise(row: Row, a: Artifact): NormalisedRecord | null {
    const lea = /ccd_lea_/i.test(a.url);
    const level = s(row, "LEVEL");
    const codes: Record<string, string> = lea
      ? { file: "lea", lea_type: s(row, "LEA_TYPE_TEXT") }
      : { file: "school", level, charter: s(row, "CHARTER_TEXT"), gslo: s(row, "GSLO"), gshi: s(row, "GSHI") };
    return record({
      sourceId: "nces_ccd",
      sourceKey: lea ? s(row, "LEAID") : s(row, "NCESSCH"),
      name: lea ? s(row, "LEA_NAME") : s(row, "SCH_NAME"),
      street: opt(s(row, "LSTREET1")),
      city: opt(s(row, "LCITY")),
      state: opt(s(row, "LSTATE")),
      postcode: opt(s(row, "LZIP")),
      phone: opt(s(row, "PHONE")),
      website: opt(s(row, "WEBSITE")),
      status: ccdStatus(s(row, "SY_STATUS_TEXT")),
      codes,
      codesText: lea ? "school district" : `school ${level}`.trim(),
    });
  }
  async *join(file: { artifact: Artifact; path: string }, keys: ReadonlySet<string>, signal: AbortSignal) {
    const at = /PUBLICLEA/i.test(file.artifact.url) ? EDGE_LAYOUT.lea : EDGE_LAYOUT.school;
    for await (const row of this.deps.reader.rows(file.path, file.artifact, signal)) {
      if (!Array.isArray(row)) continue;
      const key = (row[at.key] ?? "").trim();
      if (!keys.has(key)) continue;
      const lat = num(row[at.lat]);
      const lon = num(row[at.lon]);
      if (lat === undefined || lon === undefined || Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
      const patch: RecordPatch = { sourceKey: key, set: { lat, lon } };
      const cnty = (row[at.cnty] ?? "").trim();
      if (patch.set && /^\d{5}$/.test(cnty)) patch.set.countyFips = cnty;
      yield patch;
    }
  }
}

// ---------------------------------------------------------------- NCES PSS

export const PSS_URL = "https://nces.ed.gov/surveys/pss/zip/pss2324_pu_csv.zip";
export class NcesPssAdapter extends TabularAdapter {
  readonly id = "nces_pss" as const;
  readonly hosts = [NCES_HOST];
  protected readonly stateColumn = "PSTABB";
  async resolve(): Promise<Artifact[]> {
    return [
      {
        url: PSS_URL,
        kind: "zip",
        innerPath: /^pss\d{4}_pu\w*\.csv$/i,
        expectedColumns: [
          "PPIN",
          "PINST",
          "PADDRS",
          "PCITY",
          "PSTABB",
          "PZIP",
          "PPHONE",
          "LATITUDE24",
          "LONGITUDE24",
          "LEVEL",
        ],
        vintage: "2023-24",
        role: "records",
      },
    ];
  }
  normalise(row: Row): NormalisedRecord | null {
    const level = s(row, "LEVEL");
    return record({
      sourceId: "nces_pss",
      sourceKey: s(row, "PPIN"),
      name: s(row, "PINST"),
      street: opt(s(row, "PADDRS")),
      city: opt(s(row, "PCITY")),
      state: opt(s(row, "PSTABB")),
      postcode: opt(s(row, "PZIP")),
      phone: opt(s(row, "PPHONE")),
      lat: num(s(row, "LATITUDE24")),
      lon: num(s(row, "LONGITUDE24")),
      status: "unknown",
      codes: { level, relig: s(row, "RELIG") },
      codesText: `private school level ${level}`.trim(),
    });
  }
}

// ---------------------------------------------------------------- IPEDS HD

export const IPEDS_URL = "https://nces.ed.gov/ipeds/complete-data-files/HD2025.zip";
export class IpedsHdAdapter extends TabularAdapter {
  readonly id = "ipeds_hd" as const;
  readonly hosts = [NCES_HOST];
  protected readonly stateColumn = "STABBR";
  async resolve(): Promise<Artifact[]> {
    return [
      {
        url: IPEDS_URL,
        kind: "zip",
        innerPath: /^hd\d{4}\w*\.csv$/i,
        expectedColumns: [
          "UNITID",
          "INSTNM",
          "ADDR",
          "CITY",
          "STABBR",
          "ZIP",
          "GENTELE",
          "WEBADDR",
          "CHFNM",
          "CHFTITLE",
          "SECTOR",
          "CYACTIVE",
          "LATITUDE",
          "LONGITUD",
        ],
        vintage: "HD2025",
        role: "records",
      },
    ];
  }
  /** Rows with `CYACTIVE ≠ 1` are not imported (spec-R243). */
  normalise(row: Row): NormalisedRecord | null {
    if (ipedsStatus(s(row, "CYACTIVE")) !== "open") return null;
    const unitid = s(row, "UNITID");
    // IALIAS lists several aliases separated by `|` (live HD2025: "COM-FSM|COMFSM|COM-FSM National|Sharks")
    const aliases = s(row, "IALIAS")
      .split("|")
      .map((x) => x.trim())
      .filter((x) => x !== "");
    const sector = num(s(row, "SECTOR"));
    const codes: Record<string, string | number> = { unitid };
    if (sector !== undefined) codes.sector = sector;
    return record({
      sourceId: "ipeds_hd",
      sourceKey: unitid,
      name: s(row, "INSTNM"),
      altNames: aliases.length > 0 ? aliases : undefined,
      street: opt(s(row, "ADDR")),
      city: opt(s(row, "CITY")),
      state: opt(s(row, "STABBR")),
      postcode: opt(s(row, "ZIP")),
      phone: opt(s(row, "GENTELE")),
      website: opt(s(row, "WEBADDR")),
      contactName: opt(s(row, "CHFNM")),
      contactTitle: opt(s(row, "CHFTITLE")),
      lat: num(s(row, "LATITUDE")),
      lon: num(s(row, "LONGITUD")),
      status: "open",
      codes,
      codesText: `college sector ${sector ?? ""}`.trim(),
      extra: { publicPage: `https://nces.ed.gov/collegenavigator/?id=${unitid}` },
    });
  }
}

// ---------------------------------------------------------------- IRS EO BMF (+ Form 990-N)

export const EPOSTCARD_URL = "https://apps.irs.gov/pub/epostcard/data-download-epostcard.zip";
/** Form 990-N: pipe, no header, 26 fields; order assumed from the data dictionary (A01-OQ1 → spec-SP8). */
export const EPOSTCARD_FIELDS = 26;
const N990 = { ein: 0, terminated: 4, website: 7, officer: 8 } as const;
export const bmfUrl = (state: string) => `https://www.irs.gov/pub/irs-soi/eo_${state.toLowerCase()}.csv`;

export class IrsBmfAdapter extends TabularAdapter {
  readonly id = "irs_bmf" as const;
  readonly hosts = [...IRS_HOSTS];
  protected readonly stateColumn = "STATE";
  async resolve(scope: { states?: string[] }): Promise<Artifact[]> {
    const states = scope.states ?? [];
    return [
      ...states.map(
        (st): Artifact => ({
          url: bmfUrl(st),
          kind: "csv",
          expectedColumns: [
            "EIN",
            "NAME",
            "STREET",
            "CITY",
            "STATE",
            "ZIP",
            "SUBSECTION",
            "CLASSIFICATION",
            "FOUNDATION",
            "FILING_REQ_CD",
            "NTEE_CD",
          ],
          role: "records",
        }),
      ),
      {
        url: EPOSTCARD_URL,
        kind: "zip",
        innerPath: /\.txt$/i,
        delimiter: "|",
        fieldCount: EPOSTCARD_FIELDS,
        role: "join",
        required: false,
      },
    ];
  }
  normalise(row: Row): NormalisedRecord | null {
    const ntee = s(row, "NTEE_CD").toUpperCase();
    const subsection = s(row, "SUBSECTION");
    return record({
      sourceId: "irs_bmf",
      sourceKey: s(row, "EIN"),
      name: s(row, "NAME"),
      street: opt(s(row, "STREET")),
      city: opt(s(row, "CITY")),
      state: opt(s(row, "STATE")),
      postcode: opt(s(row, "ZIP")),
      status: "unknown",
      codes: {
        ntee,
        subsection,
        classification: s(row, "CLASSIFICATION"),
        foundation: s(row, "FOUNDATION"),
        filing_req: s(row, "FILING_REQ_CD"),
      },
      codesText: ntee ? `NTEE ${ntee}` : `subsection ${subsection}`,
    });
  }
  /** 990-N: rows of EINs in this run whose "Organization has terminated" is `F` → website / email + officer. */
  async *join(file: { artifact: Artifact; path: string }, keys: ReadonlySet<string>, signal: AbortSignal) {
    for await (const row of this.deps.reader.rows(file.path, file.artifact, signal)) {
      if (!Array.isArray(row)) continue;
      const ein = (row[N990.ein] ?? "").trim();
      if (!keys.has(ein) || (row[N990.terminated] ?? "").trim().toUpperCase() !== "F") continue;
      const web = normaliseRecordWebsite(row[N990.website]);
      const officer = (row[N990.officer] ?? "").trim();
      const fill: NonNullable<RecordPatch["fill"]> = {};
      if (web.website) fill.website = web.website;
      if (web.email) fill.email = web.email;
      if (officer) {
        fill.contactName = officer;
        fill.contactTitle = "Principal Officer";
      }
      if (Object.keys(fill).length > 0) yield { sourceKey: ein, fill };
    }
  }
}

// ---------------------------------------------------------------- USGS National Map Structures (REST pages)

export const USGS_LAYERS_V1 = [3, 4, 5, 14, 15, 16, 18] as const;
export const USGS_PAGE = 2000;
export function usgsQueryUrl(layer: number, state: string, offset: number): string {
  const q = new URLSearchParams({
    where: `STATE='${state}'`,
    outFields: "*",
    outSR: "4326",
    f: "json",
    resultRecordCount: String(USGS_PAGE),
    resultOffset: String(offset),
  });
  return `https://${USGS_HOST}/arcgis/rest/services/structures/MapServer/${layer}/query?${q.toString()}`;
}

export class UsgsStructuresAdapter implements DatasetAdapter {
  readonly id = "usgs_structures" as const;
  readonly hosts = [USGS_HOST];
  constructor(private readonly deps: DatasetAdapterDeps) {}
  rowState(row: Row): string {
    return s(row, "STATE").toUpperCase();
  }
  async resolve(scope: { states?: string[] }): Promise<Artifact[]> {
    return (scope.states ?? []).flatMap((st) =>
      USGS_LAYERS_V1.map((layer): Artifact => ({ url: usgsQueryUrl(layer, st, 0), kind: "rest", role: "records" })),
    );
  }
  /**
   * One page at a time (spec-R244): stop when a page has < 2 000 features and no `exceededTransferLimit: true`;
   * follow-up pages are fetched through the Downloader, one request at a time.
   */
  async *rows(artifact: Artifact, file: string, signal: AbortSignal, ctx?: DownloadContext): AsyncGenerator<Row> {
    const downloader = this.deps.downloaderFor?.(this.id, this.hosts) ?? this.deps.downloader;
    const u = new URL(artifact.url);
    const layer = /\/MapServer\/(\d+)\/query$/.exec(u.pathname)?.[1] ?? "";
    const state = /STATE='([A-Z]{2})'/.exec(u.searchParams.get("where") ?? "")?.[1] ?? "";
    let page = file;
    let offset = Number(u.searchParams.get("resultOffset") ?? 0);
    for (;;) {
      if (signal.aborted) throw fail({ kind: "cancelled", message: "Cancelled" });
      let json: { features?: unknown; exceededTransferLimit?: unknown; error?: { message?: string } };
      try {
        json = JSON.parse(await readFile(page, "utf8"));
      } catch {
        throw fail({ kind: "schema_drift", message: "schema_drift: USGS response is not JSON" });
      }
      if (json.error) throw fail({ kind: "unsupported", message: `USGS error: ${json.error.message ?? "unknown"}` });
      if (!Array.isArray(json.features)) throw fail({ kind: "schema_drift", message: "schema_drift: features" });
      for (const f of json.features as {
        attributes?: Record<string, unknown>;
        geometry?: { x?: number; y?: number };
      }[]) {
        // Attribute keys are matched case-insensitively: the live service answers lowercase field names
        // (`name`, `permanent_identifier`, …; the uppercase forms are only the `fieldAliases`), older layers and the
        // documentation use uppercase. `normalise` reads the upper-cased key (live smoke 2026-10-06).
        const out: Record<string, string> = { __layer: layer };
        for (const [k, v] of Object.entries(f.attributes ?? {}))
          out[k.toUpperCase()] = v === null || v === undefined ? "" : String(v);
        if (typeof f.geometry?.x === "number" && typeof f.geometry?.y === "number") {
          out.__x = String(f.geometry.x);
          out.__y = String(f.geometry.y);
        }
        yield out;
      }
      if (page !== file) await downloader.discard?.(page);
      if (json.features.length < USGS_PAGE && json.exceededTransferLimit !== true) return;
      offset += json.features.length;
      const next = await downloader.fetchToCache(usgsQueryUrl(Number(layer), state, offset), {
        maxBytes: this.deps.maxPageBytes?.() ?? 50_000_000,
        signal,
        ...(ctx ? { ctx } : {}),
      });
      page = next.path;
    }
  }
  normalise(row: Row): NormalisedRecord | null {
    const loaded = num(s(row, "LOADDATE"));
    const fcode = num(s(row, "FCODE"));
    const codes: Record<string, string | number> = { layer: Number(s(row, "__layer")), ftype: s(row, "FTYPE") };
    if (fcode !== undefined) codes.fcode = fcode;
    return record({
      sourceId: "usgs_structures",
      sourceKey: s(row, "PERMANENT_IDENTIFIER"),
      name: s(row, "NAME"),
      street: opt(s(row, "ADDRESS")),
      city: opt(s(row, "CITY")),
      state: opt(s(row, "STATE")),
      postcode: opt(s(row, "ZIPCODE")),
      lat: num(s(row, "__y")),
      lon: num(s(row, "__x")),
      status: "unknown",
      codes,
      codesText: `structure layer ${s(row, "__layer")} fcode ${fcode ?? ""}`.trim(),
      extra: loaded !== undefined ? { vintage: new Date(loaded).toISOString().slice(0, 10) } : undefined,
    });
  }
}

/** The v1 dataset adapter registry (spec-R234; T-DS-01). The NPI Registry is an online ProspectSource (MS20). */
export function createDatasetAdapters(deps: DatasetAdapterDeps): Map<SourceId, DatasetAdapter> {
  const list: DatasetAdapter[] = [
    new NcesCcdAdapter(deps),
    new NcesPssAdapter(deps),
    new IpedsHdAdapter(deps),
    new IrsBmfAdapter(deps),
    new UsgsStructuresAdapter(deps),
  ];
  return new Map(list.map((a) => [a.id, a]));
}
