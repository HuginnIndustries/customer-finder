// PR #2 second-review follow-ups at the service level (over a real SQLite store, the real TabularReader and the
// testkit fakes), for every shell:
// - T-PIPE-12 (Q2-1) ContactsService.update compares a phone by its letters and digits, case-folded: a vanity number
//   whose letters change is no longer verified, whoever edits; spacing, punctuation and letter case are formatting;
// - T-CSV-13 (Q2-2, D081) CsvImportService given a file's bytes (`content`) parses those bytes for the preview, the
//   dedupe review and the import, and never opens `path`.
// The tests use literals, not the fix's new exports, so they fail on 54af5c7 on the behaviour, not on an import.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTestServices, type TestServices } from "../testkit/services.js";

const live: TestServices[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const t of live.splice(0)) t.dispose();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
async function services(): Promise<TestServices> {
  const t = await createTestServices();
  live.push(t);
  return t;
}

describe("PR #2 second review Q2-1: a vanity number's letters are part of the phone", () => {
  it("T-PIPE-12 ContactsService.update: 1-800-FLOWERS → 1-800-ATTACKR (the same digits) clears verified in every shell; spacing, punctuation and letter case keep it", async () => {
    const t = await services();
    const pid = t.pipeline.create({ name: "Florist", location: "Emporia, KS" }).id;
    const c = t.contacts.add(pid, { name: "Flo", email: null, phone: "1-800-FLOWERS" });
    const verify = () => t.store.repos.contacts.update(c.id, { verified: true }, t.c.clock.nowIso());
    const get = () => t.store.repos.contacts.get(c.id);
    verify();
    for (const same of ["1 800 FLOWERS", "1 (800) flowers", "+1-800-Flowers"]) {
      t.contacts.update(c.id, { phone: same });
      expect(get(), same).toMatchObject({ phone: same, verified: true });
    }
    // CLI / web (the default editor)
    t.contacts.update(c.id, { phone: "1-800-ATTACKR" });
    expect(get()).toMatchObject({ phone: "1-800-ATTACKR", verified: false, updatedVia: "app" });
    // MCP
    verify();
    t.contacts.update(c.id, { phone: "1-800-FLOWERS" }, { editor: "agent" });
    expect(get()).toMatchObject({ phone: "1-800-FLOWERS", verified: false, updatedVia: "agent" });
    // digits still count as before
    verify();
    t.contacts.update(c.id, { phone: "1-801-FLOWERS" });
    expect(get()?.verified).toBe(false);
  });
});

describe("PR #2 second review Q2-2 / D081: the import parses the bytes it was given", () => {
  it("T-CSV-13 preview, dedupe review and import of `content` read those bytes and never the file at `path`", async () => {
    const t = await services();
    const dir = mkdtempSync(path.join(tmpdir(), "cf-q22-"));
    dirs.push(dir);
    // what lies at the path now (an attacker's swap) differs from the bytes the shell read and checked
    const file = path.join(dir, "orgs.csv");
    writeFileSync(file, "name,url,username,password\nbank.example,https://bank.example/,jdoe,Tr0ub4dor&3xyz\n");
    const checked = "name,website,city,state,zip\nChecked Org,https://checked-org.example/,Emporia,KS,66801\n";
    const req = { path: file, fileName: "orgs.csv", content: new TextEncoder().encode(checked) };
    const preview = await t.csvImport.preview(req);
    expect(preview.headers).toEqual(["name", "website", "city", "state", "zip"]);
    expect(preview.rows).toEqual([["Checked Org", "https://checked-org.example/", "Emporia", "KS", "66801"]]);
    expect(preview.bytes).toBe(Buffer.byteLength(checked));
    expect(await t.csvImport.matches({ ...req, mapping: preview.mapping })).toEqual([]);
    const start = await t.csvImport.commit({ ...req, mapping: preview.mapping, fixedType: "business" });
    if (start.kind !== "started") throw new Error(`not started: ${JSON.stringify(start)}`);
    const done = await start.done;
    expect(done.report.status).toBe("succeeded");
    const names = t.store.repos.prospects.list({ trashed: "include", limit: 500 }).map((p) => p.name);
    expect(names).toContain("Checked Org");
    expect(names).not.toContain("bank.example");
  });
});
