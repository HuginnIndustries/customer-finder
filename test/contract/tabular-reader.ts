// T-KIT-05 shared contract suite (A01, part 2): TabularReader over the fixture set (spec-R237). Run for the real
// reader (MS18). `make` returns the reader; ZIP fixtures that exist only as CSV are packed with test/helpers/zip.ts.
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Artifact, TabularFailure, TabularReader } from "../../src/ports/sources.js";
import { fixtureBytes, SOURCES_DIR, writeTemp, zipStored } from "../helpers/zip.js";

const sig = () => new AbortController().signal;
const fx = (rel: string) => path.join(SOURCES_DIR, rel);

async function all(r: AsyncIterable<Record<string, string> | string[]>) {
  const out: (Record<string, string> | string[])[] = [];
  for await (const x of r) out.push(x);
  return out;
}

export async function tabularFailure(p: Promise<unknown>): Promise<TabularFailure> {
  try {
    await p;
  } catch (e) {
    const cause = (e as Error).cause as TabularFailure | undefined;
    if (cause && typeof cause.kind === "string") return cause;
    throw e;
  }
  throw new Error("expected a rejection");
}

export function tabularReaderContract(name: string, make: () => TabularReader): void {
  describe(`T-KIT-05 TabularReader contract: ${name}`, () => {
    // created when the tests run, not at collection, so a filter that runs none of them leaves nothing behind
    let tmp = "";
    beforeAll(() => {
      tmp = mkdtempSync(path.join(tmpdir(), "cf-tab-"));
    });
    afterAll(() => {
      if (tmp) rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    it("T-DS-12 ZIP entry chosen by regex past a SAS decoy; latin1 decoded (Escuela Peñasco Elementary)", async () => {
      const a: Artifact = {
        url: "https://nces.ed.gov/ccd/Data/zip/ccd_sch_029_2526_w_0a_050626.zip",
        kind: "zip",
        innerPath: /^ccd_sch_029_\d{4}_w_[0-9a-z]+_\w*\.csv$/,
        encoding: "latin1",
        expectedColumns: ["NCESSCH", "SCH_NAME", "WEBSITE"],
      };
      const rows = (await all(
        make().rows(fx("datasets/nces_ccd/ccd_sch_029_2526_w_0a_sample.zip"), a, sig()),
      )) as Record<string, string>[];
      expect(rows.length).toBe(4);
      expect(Object.keys(rows[0] as object).length).toBe(21);
      expect(rows.map((r) => r.SCH_NAME)).toContain("Escuela Peñasco Elementary");
    });

    it("T-DS-12 IPEDS UTF-8 BOM stripped: the first header is exactly UNITID", async () => {
      const rows = (await all(
        make().rows(
          fx("datasets/ipeds_hd/hd2025_sample.csv"),
          { url: "https://nces.ed.gov/x.csv", kind: "csv", expectedColumns: ["UNITID", "INSTNM"] },
          sig(),
        ),
      )) as Record<string, string>[];
      expect(Object.keys(rows[0] as object)[0]).toBe("UNITID");
      expect(rows[0]?.UNITID).toBe("999901");
    });

    it("headerless file: exact field count asserted; 22 fields → schema_drift", async () => {
      const edge: Artifact = { url: "https://nces.ed.gov/e.txt", kind: "txt", delimiter: "|", fieldCount: 23 };
      const rows = await all(make().rows(fx("datasets/nces_ccd/EDGE_GEOCODE_PUBLICSCH_sample.TXT"), edge, sig()));
      expect(rows.map((r) => (r as string[]).length)).toEqual([23, 23, 23]);
      const f = await tabularFailure(
        all(make().rows(fx("datasets/nces_ccd/EDGE_GEOCODE_PUBLICSCH_drift.TXT"), edge, sig())),
      );
      expect(f).toEqual({ kind: "schema_drift", message: "schema_drift: field count 22 != 23" });
    });

    it("headerless file: isolated malformed rows skipped (live 990-N); > 1 in 1 000 (min. 10) → schema_drift", async () => {
      const a: Artifact = { url: "https://apps.irs.gov/p.txt", kind: "txt", delimiter: "|", fieldCount: 3 };
      const good = (i: number) => `${i}|b|c`;
      const sparse = ["1|b|c", "2|b|c|extra", ...Array.from({ length: 50 }, (_, i) => good(i + 3)), "x|y"];
      const rows = await all(make().rows(writeTemp(tmp, "sparse.txt", sparse.join("\r\n")), a, sig()));
      expect(rows.length).toBe(51);
      expect(rows.every((r) => (r as string[]).length === 3)).toBe(true);
      // 10 malformed rows among 60: drift (the 10th trips the rule)
      const dense = [...Array.from({ length: 50 }, (_, i) => good(i)), ...Array.from({ length: 10 }, () => "x|y")];
      const f = await tabularFailure(all(make().rows(writeTemp(tmp, "dense.txt", dense.join("\r\n")), a, sig())));
      expect(f).toEqual({ kind: "schema_drift", message: "schema_drift: field count 2 != 3" });
      // 9 malformed rows are still tolerated (below the minimum)
      const nine = [...Array.from({ length: 50 }, (_, i) => good(i)), ...Array.from({ length: 9 }, () => "x|y")];
      expect((await all(make().rows(writeTemp(tmp, "nine.txt", nine.join("\r\n")), a, sig()))).length).toBe(50);
    });

    it("missing required column → schema_drift naming it", async () => {
      const csv = readFileSync(fx("datasets/nces_ccd/ccd_sch_029_2526_w_0a_sample.csv"), "latin1")
        .split("\r\n")
        .map((l) =>
          l
            .split(",")
            .filter((_, i) => i !== 13)
            .join(","),
        )
        .join("\r\n");
      const p = writeTemp(tmp, "no-website.zip", zipStored({ "ccd_sch_029_2526_w_0a_x.csv": csv }));
      const f = await tabularFailure(
        all(
          make().rows(
            p,
            {
              url: "https://nces.ed.gov/x.zip",
              kind: "zip",
              innerPath: /^ccd_sch_/,
              expectedColumns: ["NCESSCH", "WEBSITE"],
            },
            sig(),
          ),
        ),
      );
      expect(f).toEqual({ kind: "schema_drift", message: "schema_drift: WEBSITE" });
    });

    it("raw mode: windows-1252 + `;` (Café Olé), TAB, and the header row included", async () => {
      const cp = await all(
        make().rows(
          fx("csv/user-list-cp1252.csv"),
          { url: "file:///u.csv", kind: "csv", raw: true, delimiter: ";", encoding: "windows-1252" },
          sig(),
        ),
      );
      expect(cp).toEqual([
        ["Company", "Homepage", "Postcode"],
        ["Café Olé", "cafeole.example", "66801"],
        ["Bäckerei Prairie", "", "66801"],
      ]);
      const tsv = await all(
        make().rows(fx("csv/user-list.tsv"), { url: "file:///u.tsv", kind: "csv", raw: true, delimiter: "\t" }, sig()),
      );
      expect(tsv[1]).toEqual(["Example Yoga", "exampleyoga.example", "66801"]);
    });

    it("T-DS-14 every fixture parses with the pinned libraries: row × field counts of spec-sources-output.txt", async () => {
      const cases: [string, Partial<Artifact>, number, number][] = [
        ["datasets/nces_ccd/ccd_sch_029_2526_w_0a_sample.csv", { encoding: "latin1" }, 4, 21],
        ["datasets/nces_ccd/ccd_lea_029_2526_w_0a_sample.csv", { encoding: "latin1" }, 1, 13],
        ["datasets/nces_ccd/EDGE_GEOCODE_PUBLICSCH_sample.TXT", { delimiter: "|", fieldCount: 23 }, 3, 23],
        ["datasets/nces_ccd/EDGE_GEOCODE_PUBLICSCH_drift.TXT", { delimiter: "|", fieldCount: 22 }, 1, 22],
        ["datasets/nces_pss/pss2324_pu_sample.csv", {}, 2, 19],
        ["datasets/ipeds_hd/hd2025_sample.csv", {}, 2, 22],
        ["datasets/irs_bmf/eo_ks_sample.csv", {}, 6, 28],
        ["datasets/irs_990n/data-download-epostcard_sample.txt", { delimiter: "|", fieldCount: 26 }, 3, 26],
        ["csv/user-list-utf8-bom.csv", {}, 5, 8],
        ["csv/user-list-cp1252.csv", { encoding: "windows-1252", delimiter: ";" }, 2, 3],
        ["csv/user-list.tsv", { delimiter: "\t" }, 1, 3],
      ];
      for (const [rel, opt, nRows, nFields] of cases) {
        const rows = await all(make().rows(fx(rel), { url: "file:///x", kind: "csv", ...opt }, sig()));
        expect(rows.length, rel).toBe(nRows);
        for (const r of rows) expect(Array.isArray(r) ? r.length : Object.keys(r).length, rel).toBe(nFields);
      }
    });

    it("aborted → cancelled", async () => {
      const ac = new AbortController();
      ac.abort();
      const f = await tabularFailure(
        all(make().rows(fx("datasets/irs_bmf/eo_ks_sample.csv"), { url: "file:///x", kind: "csv" }, ac.signal)),
      );
      expect(f.kind).toBe("cancelled");
    });

    it("D081: parsing a file's bytes gives the event loop turns while it runs (serve keeps answering during a large import)", async () => {
      const line = `${"x".repeat(60)},${"y".repeat(60)}\n`;
      const bytes = new TextEncoder().encode(`a,b\n${line.repeat(40_000)}`); // ≈ 4.9 MiB
      const a: Artifact = { url: "file:///big.csv", kind: "csv", raw: true, delimiter: "," };
      let turns = 0;
      let parsing = true;
      const tick = (): void => {
        if (!parsing) return;
        turns++;
        setImmediate(tick);
      };
      setImmediate(tick);
      let rows = 0;
      try {
        for await (const _ of make().rows(bytes, a, sig())) rows++;
      } finally {
        parsing = false;
      }
      expect(rows).toBe(40_001);
      // a synchronous slice source hands every slice over in microtasks: 0 turns for the whole parse
      expect(turns).toBeGreaterThan(10);
    });

    it("D081 (PR #2 second review Q2-2): a file's bytes in place of its path give the same rows and the same inspection (CSV, TSV, headerless, ZIP)", async () => {
      const r = make();
      const cases: [string, Artifact][] = [
        [
          "csv/user-list-cp1252.csv",
          { url: "file:///u.csv", kind: "csv", raw: true, delimiter: ";", encoding: "windows-1252" },
        ],
        ["csv/user-list.tsv", { url: "file:///u.tsv", kind: "csv", raw: true, delimiter: "\t" }],
        ["datasets/ipeds_hd/hd2025_sample.csv", { url: "file:///x.csv", kind: "csv", expectedColumns: ["UNITID"] }],
        [
          "datasets/nces_ccd/EDGE_GEOCODE_PUBLICSCH_sample.TXT",
          { url: "file:///e.txt", kind: "txt", delimiter: "|", fieldCount: 23 },
        ],
        [
          "datasets/nces_ccd/ccd_sch_029_2526_w_0a_sample.zip",
          {
            url: "file:///x.zip",
            kind: "zip",
            innerPath: /^ccd_sch_029_\d{4}_w_[0-9a-z]+_\w*\.csv$/,
            encoding: "latin1",
          },
        ],
      ];
      for (const [rel, a] of cases) {
        const fromPath = await all(r.rows(fx(rel), a, sig()));
        expect(fromPath.length, rel).toBeGreaterThan(0);
        // a view into a larger buffer (offset ≠ 0), as a slice of a read buffer would be
        const raw = fixtureBytes(rel);
        const padded = new Uint8Array(raw.length + 7);
        padded.set(raw, 3);
        expect(await all(r.rows(padded.subarray(3, 3 + raw.length), a, sig())), rel).toEqual(fromPath);
      }
      // more than one 64 KiB slice, with a multi-byte character across a slice boundary
      const big = `name,city\n${Array.from({ length: 4000 }, (_, i) => `Café Ølé ${i},Emporia`).join("\n")}\n`;
      const bigRows = await all(
        r.rows(Buffer.from(big, "utf8"), { url: "file:///b.csv", kind: "csv", raw: true }, sig()),
      );
      expect(bigRows.length).toBe(4001);
      expect(bigRows[3999]).toEqual(["Café Ølé 3998", "Emporia"]);
      const rel = "csv/user-list-utf8-bom.csv";
      const opts = { maxBytes: 1 << 20, headBytes: 16 };
      expect(await r.inspect(fixtureBytes(rel), opts, sig())).toEqual(await r.inspect(fx(rel), opts, sig()));
      expect(await r.inspect(fixtureBytes(rel), { maxBytes: 10, headBytes: 16 }, sig())).toMatchObject({
        tooLarge: true,
        sha256: null,
      });
    });

    it("inspect: size, SHA-256, head and UTF-8 validity; above the cap nothing is read", async () => {
      const r = make();
      const utf = await r.inspect(fx("csv/user-list-utf8-bom.csv"), { maxBytes: 1 << 20, headBytes: 16 }, sig());
      const bytes = fixtureBytes("csv/user-list-utf8-bom.csv");
      expect(utf).toMatchObject({
        bytes: bytes.length,
        tooLarge: false,
        utf8: true,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      });
      expect(utf.head.length).toBe(16);
      const cp = await r.inspect(fx("csv/user-list-cp1252.csv"), { maxBytes: 1 << 20, headBytes: 1 << 16 }, sig());
      expect(cp.utf8).toBe(false);
      const big = await r.inspect(fx("csv/user-list-utf8-bom.csv"), { maxBytes: 10, headBytes: 16 }, sig());
      expect(big).toMatchObject({ tooLarge: true, sha256: null });
    });
  });
}
