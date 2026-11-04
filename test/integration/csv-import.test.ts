// MS18 (A01): CSV import of user lists (spec-M49 over the real TabularReader) — T-CSV-01, T-CSV-03…T-CSV-09.
import { mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { FILE_TOO_LARGE_MESSAGE, MAP_NAME_MESSAGE } from "../../src/domain/csv-import/index.js";
import { isServiceError, type ServiceError } from "../../src/domain/model/index.js";
import type { CommitRequest, CommitStart, CsvImportValue } from "../../src/services/csv-import/index.js";
import type { OperationResult } from "../../src/services/operations/index.js";
import { SOURCES_DIR } from "../helpers/zip.js";
import { serveDatasets } from "../testkit/dataset-fixtures.js";
import { createTestServices, type TestServices } from "../testkit/services.js";

const live: TestServices[] = [];
afterEach(() => {
  for (const t of live.splice(0)) t.dispose();
});
async function setup(): Promise<TestServices> {
  const t = await createTestServices();
  live.push(t);
  return t;
}

const fx = (name: string) => ({ path: path.join(SOURCES_DIR, "csv", name), fileName: name });
const UTF8 = fx("user-list-utf8-bom.csv");
const tmpDirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(path.join(tmpdir(), "cf-csv-"));
  tmpDirs.push(d);
  return d;
};
afterAll(() => {
  // best effort: a failed removal (e.g. a handle left open by an already failing test on Windows) must not hide that
  // test's own error or skip the remaining dirs
  for (const d of tmpDirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (e) {
      console.warn(`could not remove temp dir ${d}: ${(e as Error).message}`);
    }
  }
});

function tempCsv(name: string, text: string) {
  const p = path.join(tmp(), name);
  writeFileSync(p, text);
  return { path: p, fileName: name };
}

async function errOf(p: Promise<unknown>): Promise<ServiceError> {
  try {
    await p;
  } catch (e) {
    if (isServiceError(e)) return e;
    throw e;
  }
  throw new Error("expected a ServiceError");
}

async function commit(t: TestServices, req: Partial<CommitRequest> & { path: string; fileName: string }) {
  const mapping = req.mapping ?? (await t.csvImport.preview(req)).mapping;
  const s: CommitStart = await t.csvImport.commit({ ...req, mapping });
  if (s.kind !== "started") throw new Error(`not started: ${s.message}`);
  const r: OperationResult<CsvImportValue> = await s.done;
  expect(r.report.status, JSON.stringify(r.report)).toBe("succeeded");
  return r.value as CsvImportValue;
}

describe("MS18 CSV import", () => {
  it("T-CSV-01 parse: comma / UTF-8 / BOM stripped; `;` / windows-1252; TAB; a 60 MiB file refused", async () => {
    const t = await setup();
    const a = await t.csvImport.preview(UTF8);
    expect([a.encoding, a.delimiter, a.headers[0], a.rows.length]).toEqual(["utf-8", ",", "Organization", 5]);
    expect(a.rows[1]?.[0]).toBe("Café Olé");
    const b = await t.csvImport.preview(fx("user-list-cp1252.csv"));
    expect([b.encoding, b.delimiter, b.rows[0]?.[0]]).toEqual(["windows-1252", ";", "Café Olé"]);
    const c = await t.csvImport.preview(fx("user-list.tsv"));
    expect([c.delimiter, c.headers]).toEqual(["\t", ["name", "url", "zip"]]);
    const big = tempCsv("big.csv", "name\n");
    truncateSync(big.path, 60 * 1024 * 1024);
    const e = await errOf(t.csvImport.preview(big));
    expect([e.httpStatus, e.message]).toEqual([422, FILE_TOO_LARGE_MESSAGE]);
  });

  it("T-CSV-03 saved mapping auto-applied to the same headers in another order (fingerprint)", async () => {
    const t = await setup();
    const p1 = await t.csvImport.preview(UTF8);
    expect(p1.savedMapping).toBeNull();
    const custom = { name: "Organization", website: "Web", zip: "Postal", notes: "Contact" };
    await t.csvImport.saveMapping("CRM export", p1.headers, custom);
    const lines = readFileSync(UTF8.path, "utf8")
      .replace(/^\uFEFF/, "")
      .split("\r\n");
    const order = [7, 6, 5, 4, 3, 2, 1, 0];
    const reordered = lines
      .filter((l) => l !== "")
      .slice(0, 3)
      .map((l) => {
        const cells = l.split(",");
        return order.map((i) => cells[i] ?? "").join(",");
      })
      .join("\r\n");
    const p2 = await t.csvImport.preview(tempCsv("second.csv", reordered.replace("ORGANIZATION", "organization")));
    expect(p2.headers[0]).toBe("Notes");
    expect(p2.fingerprint).toBe(p1.fingerprint);
    expect(p2.savedMapping?.name).toBe("CRM export");
    expect(p2.mapping).toEqual(custom);
  });

  it("T-CSV-04 dedupe: within-file duplicate collapsed; DB match by website host offered; skip skips; merge fills nulls", async () => {
    const t = await setup();
    serveDatasets(t.c.downloader);
    expect((await t.datasets.importDataset("nces_ccd", { states: ["KS"] }).done).report.status).toBe("succeeded");
    const ccd = t.store.repos.records.findByKey("nces_ccd", "200519000001");
    const pid = t.pipeline.create({ name: "Emporia High School", type: "school", website: "https://ehs.example/" }).id;
    t.store.repos.prospects.linkRecords(pid, [{ recordId: ccd?.id ?? -1, role: "primary" }], t.c.clock.nowIso());
    const { mapping } = await t.csvImport.preview(UTF8);
    expect(await t.csvImport.matches({ ...UTF8, mapping })).toEqual([
      { row: 1, name: "Emporia High School", prospectId: pid, by: "website" },
    ]);
    const skipped = await commit(t, { ...UTF8, mapping, onDuplicate: "skip" });
    expect(skipped).toMatchObject({ skipped: 1, duplicatesInFile: 1, rejected: 1, records: 2, merged: [] });
    expect(skipped.created.length).toBe(2);
    expect(t.store.repos.prospects.get(pid)?.mainPhone).toBeNull();
    t.csvImport.undo(skipped.runId, { removeProspects: true });

    const merged = await commit(t, { ...UTF8, mapping, onDuplicate: "merge" });
    expect(merged.merged).toEqual([pid]);
    const p = t.store.repos.prospects.get(pid);
    expect(p).toMatchObject({
      name: "Emporia High School",
      website: "https://ehs.example/",
      mainPhone: "+16203412365",
      location: "Emporia, KS",
      provenance: "manual",
    });
    expect(p?.fieldSources).toMatchObject({ main_phone: "csv_import", location: "csv_import" });
    expect(t.store.repos.prospects.recordsOf(pid).map((l) => [l.sourceId, l.role])).toEqual([
      ["nces_ccd", "primary"],
      ["csv_import", "merged"],
    ]);
    // the list's contact column → a dataset contact on the merged prospect
    expect(t.store.repos.contacts.listFor(pid).map((c) => [c.name, c.provenance])).toEqual([["Pat Coach", "dataset"]]);
    // keep separate: a second prospect keyed by name + location
    t.csvImport.undo(merged.runId, { removeProspects: true });
    const kept = await commit(t, { ...UTF8, mapping, decisions: { 1: "keep" }, confirmReimport: true });
    expect(kept.kept).toBe(1);
    expect(kept.created.length).toBe(3);
  });

  it("T-CSV-05 provenance and undo: keys csv:<run>:row:<n>; undo removes records + untouched prospects, keeps the edited one", async () => {
    const t = await setup();
    const v = await commit(t, UTF8);
    const run = t.store.repos.importRuns.get(v.runId);
    expect(run).toMatchObject({ kind: "csv", sourceId: "csv_import", status: "succeeded", fileName: UTF8.fileName });
    expect(run?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(run?.mapping).toMatchObject({ name: "Organization", website: "Web" });
    const recs = t.store.repos.records.query({ sourceIds: ["csv_import"] });
    expect(recs.map((r) => r.sourceKey)).toEqual([1, 2, 3].map((n) => `csv:${v.runId}:row:${n}`));
    expect(v.created.length).toBe(3);
    for (const id of v.created) expect(t.store.repos.prospects.get(id)?.provenance).toBe("user_list");
    const edited = v.created[1] as number;
    t.pipeline.patch(edited, { notes: "Called — interested" });
    const u = t.csvImport.undo(v.runId, { removeProspects: true });
    expect(u.removedProspects.sort()).toEqual([v.created[0], v.created[2]].sort());
    expect(u.keptProspects).toEqual([{ id: edited, name: "Café Olé", reason: "has notes" }]);
    expect(t.store.repos.records.query({ sourceIds: ["csv_import"], includeStale: true })).toEqual([]);
    expect(t.store.repos.importRuns.get(v.runId)).toBeNull();
    expect(t.store.repos.prospects.get(edited)?.name).toBe("Café Olé");
  });

  it("T-CSV-06 untrusted cells: formula name stored as text; javascript: website dropped; export prefixes '", async () => {
    const t = await setup();
    const v = await commit(t, UTF8);
    const formula = '=HYPERLINK("https://evil.example","click")';
    const r = t.store.repos.records.findByKey("csv_import", `csv:${v.runId}:row:3`);
    expect([r?.name, r?.website]).toEqual([formula, undefined]);
    const p = v.created.map((id) => t.store.repos.prospects.get(id)).find((x) => x?.name === formula);
    expect(p?.website).toBeNull();
    const csv = t.exporter.prospectsCsv();
    expect(csv).toContain(`"'=HYPERLINK(""https://evil.example"",""click"")"`);
    expect(csv).not.toMatch(/(^|,)"?=HYPERLINK/m);
  });

  it("T-CSV-07 missing names: the nameless row rejected and counted; a mapping without name → 422", async () => {
    const t = await setup();
    const v = await commit(t, UTF8);
    expect(v.rejected).toBe(1);
    expect(t.store.repos.importRuns.get(v.runId)?.rowsRejected).toBe(1);
    expect(t.store.repos.records.query({ q: "noname" })).toEqual([]);
    const e = await errOf(t.csvImport.commit({ ...UTF8, mapping: { website: "Web" }, confirmReimport: true }));
    expect([e.httpStatus, e.message]).toEqual([422, MAP_NAME_MESSAGE]);
  });

  it("T-CSV-08 type column: School / Gym → school / fitness, unmapped → other; via = 'import'", async () => {
    const t = await setup();
    const f = tempCsv(
      "typed.csv",
      "Name,Category,Zip\r\nLincoln School,School,66801\r\nIron Gym,Gym,66801\r\nMystery Org,Unknown,66801\r\n",
    );
    const v = await commit(t, {
      ...f,
      mapping: { name: "Name", type: "Category", zip: "Zip" },
      typeValues: { Gym: "fitness" },
    });
    const types = v.created.map((id) => t.store.repos.prospects.get(id)).map((p) => [p?.name, p?.type]);
    expect(types).toEqual([
      ["Lincoln School", "school"],
      ["Iron Gym", "fitness"],
      ["Mystery Org", "other"],
    ]);
    for (const r of t.store.repos.records.query({ sourceIds: ["csv_import"] })) {
      expect(t.store.repos.records.typesOf(r.id).map((x) => x.via)).toEqual(["import"]);
    }
  });

  it("T-CSV-09 two lists, one undo: keys per run coexist; undo B leaves A intact; re-import of A needs confirmation", async () => {
    const t = await setup();
    const addId = (text: string, sep: string) =>
      text
        .replace(/^\uFEFF/, "")
        .split("\r\n")
        .filter((l) => l !== "")
        .map((l, i) => `${i === 0 ? "ID" : String(i)}${sep}${l}`)
        .join("\r\n");
    const fa = tempCsv("a.csv", addId(readFileSync(UTF8.path, "utf8"), ","));
    const fb = tempCsv("b.tsv", addId(readFileSync(fx("user-list.tsv").path, "utf8"), "\t"));
    const pa = await t.csvImport.preview(fa);
    expect(pa.mapping.external_id).toBe("ID");
    const A = await commit(t, fa);
    const B = await commit(t, fb);
    const keys = () => t.store.repos.records.query({ sourceIds: ["csv_import"] }).map((r) => r.sourceKey);
    expect(keys()).toEqual([
      `csv:${A.runId}:row:1`,
      `csv:${A.runId}:row:2`,
      `csv:${A.runId}:row:3`,
      `csv:${B.runId}:row:1`,
    ]);
    expect(t.store.repos.records.findByKey("csv_import", `csv:${B.runId}:row:1`)?.codes.external_id).toBe("1");
    const linksA = A.created.map((id) => t.store.repos.prospects.recordsOf(id));
    const u = t.csvImport.undo(B.runId, { removeProspects: true });
    expect(u.removedProspects).toEqual(B.created);
    expect(keys()).toEqual([1, 2, 3].map((n) => `csv:${A.runId}:row:${n}`));
    expect(A.created.map((id) => t.store.repos.prospects.recordsOf(id))).toEqual(linksA);
    const again = await t.csvImport.commit({ ...fa, mapping: pa.mapping });
    expect(again.kind).toBe("needs_confirmation");
    if (again.kind === "needs_confirmation") {
      expect(again.message).toMatch(new RegExp(`^This file was imported on \\d{4}-\\d{2}-\\d{2} \\(run ${A.runId}\\)`));
      expect(again.previousRunId).toBe(A.runId);
    }
  });
});
