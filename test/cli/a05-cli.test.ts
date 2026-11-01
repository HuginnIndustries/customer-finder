// MS21a exit gate (A05 §10, CLI): T-CLI-09 (`edit`, `note --append`, `outreach add`, `merge` with confirmation,
// `--dry-run` and `--json`), T-OUT-10 (CLI half: `outreach add` saves origin manual, created_via app) and the plan's
// destinations in `plan` (T-DISC-24, CLI form). In-process against the real container in a temp data directory.
import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/app/container.js";
import type { ContactRow, OutreachRow, ProspectRow } from "../../src/ports/store.js";
import type { MergeReport } from "../../src/services/merge/index.js";
import { CliHarness } from "../testkit/cli.js";

const live: CliHarness[] = [];
afterEach(async () => {
  for (const h of live.splice(0)) await h.dispose();
});
function harness(): CliHarness {
  const h = new CliHarness();
  live.push(h);
  return h;
}

/** Seeds through the real container (there is no CLI `add`): returns the new ids. */
async function seed(h: CliHarness, fn: (app: Awaited<ReturnType<typeof createApp>>) => number[]): Promise<number[]> {
  const app = await createApp({ dataDir: h.dir, access: "write", test: h.hooks });
  try {
    return fn(app);
  } finally {
    await app.close();
  }
}
async function row(
  h: CliHarness,
  id: number,
): Promise<{ prospect: ProspectRow; contacts: ContactRow[]; outreach: OutreachRow[] }> {
  return (await h.ok(["show", String(id), "--json"])).json();
}

describe("A05 §10 CLI additions (MS21a)", () => {
  it("T-CLI-09 edit: email / phone / address / website with field_sources manual; no flag → 2; invalid → 2; unknown → 1", async () => {
    const h = harness();
    const [id] = await seed(h, (app) => [
      app.pipeline.create({ name: "Springfield High", location: "Springfield, IL" }).id,
    ]);
    const r = await h.ok([
      "edit",
      String(id),
      "--email",
      " Office@Springfield.EXAMPLE ",
      "--phone",
      "217 555 0100",
      "--address",
      "1 Main St",
      "--website",
      "springfield.example",
      "--json",
    ]);
    const p = r.json<ProspectRow>();
    expect([p.mainEmail, p.mainPhone, p.address, p.website]).toEqual([
      "office@springfield.example",
      "217 555 0100",
      "1 Main St",
      "https://springfield.example/",
    ]);
    expect(p.fieldSources).toEqual({
      main_email: "manual",
      main_phone: "manual",
      address: "manual",
      website: "manual",
    });
    // human output names the changed prospect; an empty value clears the field and its entry
    const cleared = await h.ok(["edit", String(id), "--address", "", "--name", "Springfield High School"]);
    expect(cleared.out).toContain(`Updated ${id}`);
    expect((await row(h, id as number)).prospect).toMatchObject({ address: null, name: "Springfield High School" });
    const noFlag = await h.run(["edit", String(id)]);
    expect([noFlag.code, noFlag.err]).toEqual([2, expect.stringContaining("at least one field")]);
    const bad = await h.run(["edit", String(id), "--email", "not-an-email"]);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain("mainEmail");
    expect((await h.run(["edit", "999", "--name", "X"])).code).toBe(1);
    expect((await h.run(["edit", String(id), "--type", "no_such_type"])).code).toBe(2);
  });

  it("T-CLI-09 note: --append appends with a blank line, the two-argument form still replaces", async () => {
    const h = harness();
    const [id] = await seed(h, (app) => [app.pipeline.create({ name: "A", location: "Topeka, KS" }).id]);
    await h.ok(["note", String(id), "--append", "Called the office."]);
    const p = (await h.ok(["note", String(id), "--append", "Board meets Tuesdays.", "--json"])).json<ProspectRow>();
    expect(p.notes).toBe("Called the office.\n\nBoard meets Tuesdays.");
    expect((await h.ok(["note", String(id), "Replaced."])).out).toContain(`Saved note for ${id}`);
    expect((await row(h, id as number)).prospect.notes).toBe("Replaced.");
    // exactly one form: `note <id> "<text>"` or `note <id> --append "<text>"`
    expect((await h.run(["note", String(id)])).code).toBe(2);
    expect((await h.run(["note", String(id), "x", "--append", "y"])).code).toBe(2);
    expect((await h.run(["note", String(id), "--append", "y".repeat(5_001)])).code).toBe(2);
  });

  it("T-CLI-09 / T-OUT-10 outreach add: origin manual, created_via app, contact snapshot; --body-file; usage errors", async () => {
    const h = harness();
    const [id, cid] = await seed(h, (app) => {
      const p = app.pipeline.create({ name: "A", location: "Topeka, KS" });
      const c = app.contacts.add(p.id, { name: "Pat Lee", email: "pat@a.example" });
      return [p.id, c.id];
    });
    const o = (
      await h.ok([
        "outreach",
        "add",
        String(id),
        "--subject",
        "Hello",
        "--body",
        "Hi Pat",
        "--contact",
        String(cid),
        "--json",
      ])
    ).json<OutreachRow>();
    expect(o).toMatchObject({
      prospectId: id,
      origin: "manual",
      createdVia: "app",
      status: "drafted",
      subject: "Hello",
      body: "Hi Pat",
      contactId: cid,
      recipientName: "Pat Lee",
      recipientEmail: "pat@a.example",
      promptVersion: null,
    });
    const file = path.join(h.dir, "body.txt");
    writeFileSync(file, "\uFEFFLine one\nLine two\n");
    const fromFile = await h.ok(["outreach", "add", String(id), "--body-file", file]);
    expect(fromFile.out).toMatch(/^Saved draft \d+ for prospect \d+/);
    const drafts = (await row(h, id as number)).outreach;
    expect(drafts.find((d) => d.body?.startsWith("Line one"))?.body).toBe("Line one\nLine two\n");
    expect((await h.run(["outreach", "add", String(id), "--body", "x", "--body-file", file])).code).toBe(2);
    expect((await h.run(["outreach", "add", String(id), "--subject", "only"])).code).toBe(2);
    expect((await h.run(["outreach", "add", String(id), "--body-file", path.join(h.dir, "missing.txt")])).code).toBe(2);
    expect((await h.run(["outreach", "add", "999", "--body", "x"])).code).toBe(1);
  });

  it("T-CLI-09 merge: confirmation (spec-R189), --dry-run writes nothing, --json prints the report", async () => {
    const h = harness();
    const [k, m] = await seed(h, (app) => {
      const a = app.pipeline.create({ name: "Keeper", location: "Topeka, KS", notes: "k" });
      const b = app.pipeline.create({ name: "Loser", location: "Topeka, KS", address: "1 Main St" });
      app.contacts.add(b.id, { name: "Pat", email: "pat@b.example" });
      return [a.id, b.id];
    });
    const args = ["merge", String(k), String(m)];
    // non-TTY without --yes → refused, nothing written; TTY "no" → not confirmed
    const refused = await h.run(args);
    expect([refused.code, refused.err]).toEqual([2, expect.stringContaining("use --yes to confirm")]);
    expect(refused.err).toContain(`#${m} (Loser)`);
    expect((await h.run(args, { tty: true, answer: false })).code).toBe(2);
    expect((await row(h, m as number)).prospect.deletedAt).toBeNull();
    // --dry-run: the report, no confirmation, nothing written
    const dry = (await h.ok([...args, "--dry-run", "--json"])).json<MergeReport>();
    expect(dry).toMatchObject({ keepId: k, mergeId: m, dryRun: true, filledFields: ["address"] });
    expect(dry.moved.contacts).toBe(1);
    expect((await row(h, m as number)).prospect.deletedAt).toBeNull();
    const human = await h.ok([...args, "--dry-run"]);
    expect(human.out).toContain("Dry run");
    expect(human.out).toContain("contacts 1");
    // confirmed
    const done = (await h.ok([...args, "--yes", "--json"])).json<MergeReport>();
    expect({ ...done, dryRun: true }).toEqual(dry);
    const keeper = await row(h, k as number);
    expect(keeper.prospect).toMatchObject({ address: "1 Main St", notes: `k\n\nMerged from #${m} (Loser)` });
    expect(keeper.contacts.map((c) => c.name)).toEqual(["Pat"]);
    expect((await row(h, m as number)).prospect.deletedAt).not.toBeNull();
    // a second merge of the trashed loser → 409 → exit 1; the same id twice → 2
    expect((await h.run([...args, "--yes"])).code).toBe(1);
    expect((await h.run(["merge", String(k), String(k), "--yes"])).code).toBe(2);
  });

  it("T-DISC-24 (CLI) plan prints the destinations", async () => {
    const h = harness();
    await h.ok(["config", "set", "llm.provider", '"anthropic"']);
    await h.ok(["config", "set", "llm.model", '"claude-test"']);
    const human = await h.ok(["plan", "--location", "Springfield, IL", "--mode", "ai-knowledge"]);
    expect(human.out).toContain("destinations:");
    expect(human.out).toMatch(/api\.anthropic\.com \(class 2\), ≤ 1 request/);
    const json = (await h.ok(["plan", "--location", "Springfield, IL", "--mode", "ai-knowledge", "--json"])).json<{
      destinations: { host: string }[];
    }>();
    expect(json.destinations.map((d) => d.host)).toEqual(["api.anthropic.com"]);
  });
});
