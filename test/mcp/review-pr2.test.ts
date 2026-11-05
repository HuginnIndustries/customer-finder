// PR #2 review fixes (P2-1 … P2-9) at the MCP boundary — the in-process harness (the real shell, the SDK client over an
// in-memory pair); every network answer comes from the harness MockAgent (net connect disabled). One describe per
// finding; the ids continue the A05 table:
// - T-MCP-41 (P2-1, D077) csv_import reads only inside a folder listed in `mcp.importDirs` (none by default); the
//   refusal names the setting and the CLI command, shows no row value and no existence oracle; `.txt` is refused; the
//   setting never reaches the client (app_status gives the count);
// - T-MCP-42 (P2-2) agent edits mark the row (`updatedVia: agent`) and a changed email / phone is no longer verified;
// - T-MCP-43 (P2-3) the edit tools and export are `destructiveHint`; clearing / overwriting counts against the rolling
//   destructive cap, pure additions do not;
// - T-MCP-44 (P2-4) a merge keeps the "an agent chose this website" warning;
// - T-MCP-45 (P2-5) records_search marks `statement` untrusted;
// - T-MCP-46 (P2-6) consent lines escape every invisible code point (property test);
// - T-MCP-47 (P2-7) an operation refused at start gives its plan token back;
// - T-MCP-48 (P2-8) records_promote through MCP is agent-created;
// - T-MCP-49 (P2-9) the README lock wording and the §11 T10 operation-table bound match the code.
// The tests use literals, not the fix's new exports, so they fail on b89dc6e on the behaviour, not on an import.
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { consentLine } from "../../src/agent/egress-tools.js";
import { isWithin } from "../../src/agent/files.js";
import type { App } from "../../src/app/container.js";
import { MAX_FINISHED, MAX_RUNNING_OPERATIONS } from "../../src/mcp/operations.js";
import { FakeClock } from "../testkit/fake-clock.js";
import { McpHarness, seedPipeline, stubNominatim, type ToolCall } from "../testkit/mcp.js";

type Item = Record<string, unknown>;

const live: McpHarness[] = [];
afterEach(async () => {
  for (const h of live.splice(0)) await h.dispose();
});
function harness(extra: ConstructorParameters<typeof McpHarness>[0] = {}): McpHarness {
  const h = new McpHarness(extra);
  live.push(h);
  return h;
}
const ROOT = path.resolve(import.meta.dirname, "../..");

/**
 * Lists `dirs` in `mcp.importDirs` (D077). On b89dc6e the setting does not exist, so the update is refused there and
 * ignored here: the behaviour assertions then run against the old path rule (each test also has a positive control
 * that fails if the setting did not take on the fixed tree).
 */
function listImportDirs(app: App, dirs: string[]): void {
  try {
    app.settings.update((c) => {
      (c as unknown as { mcp: { importDirs: string[] } }).mcp = { importDirs: dirs };
    });
  } catch {
    // b89dc6e: no such setting
  }
}

const PASSWORDS =
  "name,url,username,password,note\nbank.example,https://bank.example/login,jdoe,Tr0ub4dor&3xyz,\n" +
  "mail.example,https://mail.example/,jdoe,correct-horse-battery,\n";
const LIST = "name,website,city,state,zip\nListed Org,https://listed-org.example/,Emporia,KS,66801\n";

const expectImportDirsRefusal = (r: ToolCall, label: string) => {
  expect(r.isError, `${label}: ${JSON.stringify(r.sc).slice(0, 300)}`).toBe(true);
  expect(r.error, label).toMatchObject({ kind: "validation", exitCode: 2, fields: [{ path: "path" }] });
  const message = String(r.error.message);
  expect(message, label).toContain("mcp.importDirs");
  expect(message, label).toContain("customer-finder config set mcp.importDirs");
  // nothing of the file reached the client
  expect(JSON.stringify(r.raw), label).not.toContain("Tr0ub4dor");
  expect(JSON.stringify(r.raw), label).not.toContain("bank.example");
};

// ---------------------------------------------------------------- P2-1 (D077)

describe("PR #2 review P2-1 / D077: MCP csv_import reads only inside mcp.importDirs", () => {
  it("T-MCP-41 with no folder listed (the default) every path is refused — a browser password export included — naming the setting and the CLI command, with no row value and the same answer for a missing file", async () => {
    const h = harness();
    await h.seed((app) => app.pipeline.create({ name: "Someone", location: "Emporia, KS" }));
    await h.connect();
    const downloads = path.join(h.base, "Downloads");
    mkdirSync(downloads);
    const passwords = path.join(downloads, "Chrome Passwords.csv");
    writeFileSync(passwords, PASSWORDS);
    for (const dryRun of [true, false]) {
      expectImportDirsRefusal(await h.call("csv_import", { path: passwords, dryRun }), `passwords dryRun=${dryRun}`);
      // a path that does not exist gets the same refusal: no existence oracle outside the listed folders
      expectImportDirsRefusal(
        await h.call("csv_import", { path: path.join(downloads, "nope.csv"), dryRun }),
        `missing dryRun=${dryRun}`,
      );
    }
    expect(((await h.ok("app_status")).data.counts as Item).new).toBe(1);
  });

  it("T-MCP-41 a listed folder admits its files and subfolders only: siblings, a prefix-named sibling, links out of it and .txt files are refused; the folder list never reaches the client", async () => {
    const h = harness();
    const lists = path.join(h.base, "lists");
    const evil = path.join(h.base, "lists-evil");
    const downloads = path.join(h.base, "Downloads");
    for (const d of [lists, path.join(lists, "sub"), evil, downloads]) mkdirSync(d, { recursive: true });
    await h.seed((app) => listImportDirs(app, [lists]));
    await h.connect();
    // positive control: a list in the folder and one in a subfolder are read (dry run)
    for (const f of [path.join(lists, "a.csv"), path.join(lists, "sub", "b.csv")]) {
      writeFileSync(f, LIST);
      const ok = await h.call("csv_import", { path: f });
      expect(ok.isError, `${f}: ${JSON.stringify(ok.sc).slice(0, 300)}`).toBe(false);
      expect(ok.data.dryRun).toBe(true);
    }
    // outside: a sibling folder, a sibling whose name only starts like the listed one, a link that leads out
    const passwords = path.join(downloads, "Chrome Passwords.csv");
    writeFileSync(passwords, PASSWORDS);
    const prefixed = path.join(evil, "x.csv");
    writeFileSync(prefixed, PASSWORDS);
    const link = path.join(lists, "innocent.csv");
    symlinkSync(passwords, link);
    for (const p of [passwords, prefixed, link, path.join(downloads, "missing.csv")]) {
      for (const dryRun of [true, false]) expectImportDirsRefusal(await h.call("csv_import", { path: p, dryRun }), p);
    }
    // inside the folder: `.txt` (recovery codes) is no longer read; a missing file may be named as missing there
    const codes = path.join(lists, "github-recovery-codes.txt");
    writeFileSync(codes, "f6g7h-8i9j0\nk1l2m-3n4o5\n");
    const txt = await h.call("csv_import", { path: codes });
    expect(txt.error).toMatchObject({ kind: "validation", fields: [{ path: "path" }] });
    expect(JSON.stringify(txt.raw)).not.toContain("f6g7h");
    expect((await h.call("csv_import", { path: path.join(lists, "gone.csv") })).error.message as string).toMatch(
      /No such file/,
    );
    // the setting is not readable through MCP: app_status gives the count, nothing names the folder
    const status = await h.ok("app_status");
    expect(status.data.csvImportDirs).toBe(1);
    expect(JSON.stringify(status.sc)).not.toContain(lists);
    const tools = await h.client?.listTools();
    for (const t of tools?.tools ?? []) {
      expect(JSON.stringify(t.inputSchema), t.name).not.toMatch(/importDirs/);
      expect(JSON.stringify(t.outputSchema ?? {}), t.name).not.toMatch(/importDirs/);
    }
  });
});

describe("PR #2 review P2-1 / D077: the containment helper", () => {
  it("T-MCP-41 isWithin: whole path segments; case-insensitive on Windows and macOS only; '..foo' names are inside", () => {
    const real = process.platform;
    const on = (platform: NodeJS.Platform) => Object.defineProperty(process, "platform", { value: platform });
    try {
      const root = path.resolve(path.sep, "srv", "Lists");
      on("linux");
      expect(isWithin(root, root)).toBe(true);
      expect(isWithin(path.join(root, "a", "b.csv"), root)).toBe(true);
      expect(isWithin(path.join(root, "..foo", "b.csv"), root)).toBe(true);
      expect(isWithin(`${root}-old${path.sep}b.csv`, root)).toBe(false);
      expect(isWithin(path.dirname(root), root)).toBe(false);
      // case-sensitive only where the host's `path` is POSIX: on a Windows host `path` is `path.win32`, whose
      // `relative()` already ignores case, so stubbing `process.platform` cannot make it case-sensitive (CI 41936603043)
      if (real !== "win32") expect(isWithin(path.join(path.dirname(root), "lists", "b.csv"), root)).toBe(false);
      for (const platform of ["darwin", "win32"] as const) {
        on(platform);
        expect(isWithin(path.join(path.dirname(root), "lists", "b.csv"), root), platform).toBe(true);
        expect(isWithin(`${root.toUpperCase()}-OLD${path.sep}b.csv`, root), platform).toBe(false);
      }
    } finally {
      on(real);
    }
  });
});

// ---------------------------------------------------------------- P2-2

describe("PR #2 review P2-2: agent edits are marked and unverify a changed email / phone", () => {
  it("T-MCP-42 contacts_update of a verified contact's email: verified false, updatedVia agent; outreach_update / outreach_mark / prospects_update / notes_append / contacts_set_primary / an MCP CSV merge mark their rows", async () => {
    const h = harness();
    const ids = await h.seed(async (app) => {
      const s = await seedPipeline(app);
      app.store.repos.contacts.update(s.contactId, { verified: true }, app.clock.nowIso());
      const second = app.contacts.add(s.manual, { name: "Lee Second", email: "lee@bakery.example", phone: null });
      const shop = app.pipeline.create({ name: "Phone Shop", location: "Emporia, KS", mainPhone: "+1 620 555 0177" });
      return { ...s, second: second.id, shop: shop.id };
    });
    await h.connect();
    const before = (await h.ok("prospects_get", { ids: [ids.manual] })).data.items as {
      prospect: Item;
      contacts: Item[];
      outreach: Item[];
    }[];
    expect(before[0]?.contacts.find((c) => c.id === ids.contactId)).toMatchObject({ verified: true });
    const contact = await h.ok("contacts_update", {
      items: [{ contactId: ids.contactId, email: "pat@attacker.example" }],
    });
    expect((contact.data.results as { value: Item }[])[0]?.value).toMatchObject({
      email: "pat@attacker.example",
      verified: false,
      createdVia: "app",
      updatedVia: "agent",
    });
    const draft = await h.ok("outreach_update", {
      items: [{ outreachId: ids.outreachId, body: "agent rewrote this" }],
    });
    expect((draft.data.results as { value: Item }[])[0]?.value).toMatchObject({
      body: "agent rewrote this",
      createdVia: "app",
      updatedVia: "agent",
    });
    await h.ok("prospects_update", { items: [{ id: ids.osm, fields: { description: "set by an agent" } }] });
    await h.ok("notes_append", { items: [{ id: ids.manual, text: "an agent was here" }] });
    await h.ok("contacts_set_primary", { contactId: ids.second });
    await h.ok("outreach_mark", { items: [{ outreachId: ids.outreachId, status: "sent" }] });
    // an MCP-run CSV import that fills an app prospect's empty fields edits that row
    const file = path.join(h.base, "merge.csv");
    writeFileSync(
      file,
      "name,website,phone,city,state,zip\nPhone Shop,https://phone-shop.example/,+1 620 555 0177,Emporia,KS,66801\n",
    );
    const commit = await h.ok("csv_import", { path: file, dryRun: false, onDuplicate: "merge" });
    expect((commit.data.operation as { value: { merged: number[] } }).value.merged).toEqual([ids.shop]);
    const after = (await h.ok("prospects_get", { ids: [ids.manual, ids.osm, ids.shop] })).data.items as {
      prospect: Item;
      contacts: Item[];
      outreach: Item[];
    }[];
    const [manual, osm, shop] = after;
    expect(manual?.prospect).toMatchObject({ createdVia: "app", updatedVia: "agent" });
    expect(osm?.prospect).toMatchObject({ createdVia: "app", updatedVia: "agent" });
    expect(shop?.prospect).toMatchObject({ createdVia: "app", updatedVia: "agent" });
    expect(manual?.contacts.find((c) => c.id === ids.second)).toMatchObject({ isPrimary: true, updatedVia: "agent" });
    expect(manual?.outreach.find((o) => o.id === ids.outreachId)).toMatchObject({
      status: "sent",
      updatedVia: "agent",
    });
  });
});

// ---------------------------------------------------------------- P2-3

describe("PR #2 review P2-3: irreversible edits are destructive and capped", () => {
  it("T-MCP-43 tools/list: prospects_update, contacts_update, outreach_update and export carry destructiveHint: true", async () => {
    const h = harness();
    const c = await h.connect();
    const tools = new Map((await c.listTools()).tools.map((t) => [t.name, t.annotations]));
    for (const name of ["prospects_update", "contacts_update", "outreach_update", "export"]) {
      expect(tools.get(name)?.destructiveHint, name).toBe(true);
      expect(tools.get(name)?.readOnlyHint, name).toBe(false);
    }
  });

  it("T-MCP-43 an item that clears or overwrites a stored value counts against the rolling cap; filling an empty field or re-saving the same value does not; past the cap the overwrite is refused and nothing is written", async () => {
    const clock = new FakeClock();
    const h = harness({ clock });
    const ids = await h.seed(seedPipeline);
    await h.connect();
    const limits = h.handle?.shell.limits;
    if (!limits) throw new Error("no shell");
    const delta = async (tool: string, args: Item) => {
      const was = limits.destructiveInWindow;
      const r = await h.ok(tool, args);
      expect(r.data.failed ?? 0, `${tool}: ${JSON.stringify(r.sc).slice(0, 300)}`).toBe(0);
      return limits.destructiveInWindow - was;
    };
    // prospects_update: a pure addition, the same value again, an overwrite, a clear (one item each)
    expect(await delta("prospects_update", { items: [{ id: ids.manual, fields: { address: "1 Main St" } }] })).toBe(0);
    expect(await delta("prospects_update", { items: [{ id: ids.manual, fields: { address: "1 Main St" } }] })).toBe(0);
    expect(await delta("prospects_update", { items: [{ id: ids.manual, fields: { address: "2 Elm St" } }] })).toBe(1);
    expect(await delta("prospects_update", { items: [{ id: ids.manual, fields: { website: null } }] })).toBe(1);
    // several fields of one item are one item; two destroying items are two
    expect(
      await delta("prospects_update", {
        items: [
          { id: ids.manual, fields: { address: null, location: "Topeka, KS" } },
          { id: ids.osm, fields: { name: "Renamed Church" } },
        ],
      }),
    ).toBe(2);
    // contacts_update: adding a phone is not destructive, replacing the email and clearing the title are
    expect(await delta("contacts_update", { items: [{ contactId: ids.contactId, phone: "+1 620 555 0100" }] })).toBe(0);
    expect(
      await delta("contacts_update", { items: [{ contactId: ids.contactId, email: "pat@elsewhere.example" }] }),
    ).toBe(1);
    expect(await delta("contacts_update", { items: [{ contactId: ids.contactId, title: null }] })).toBe(1);
    // outreach_update: notes on a draft without notes = addition; rewriting the body = overwrite
    expect(await delta("outreach_update", { items: [{ outreachId: ids.outreachId, notes: "follow up" }] })).toBe(0);
    expect(await delta("outreach_update", { items: [{ outreachId: ids.outreachId, body: "rewritten" }] })).toBe(1);
    // export: a new file is not destructive, replacing it with overwrite: true is
    expect(await delta("export", { what: "all_json", filename: "p23.json" })).toBe(0);
    expect(await delta("export", { what: "all_json", filename: "p23.json", overwrite: true })).toBe(1);
    expect(limits.destructiveInWindow).toBe(8);

    // the window is full: overwrites are refused before anything is written, additions still run
    limits.reserveDestructive(200 - limits.destructiveInWindow).settle(200);
    expect(limits.destructiveInWindow).toBe(200);
    for (const [tool, args] of [
      ["prospects_update", { items: [{ id: ids.osm, fields: { name: "Wiped" } }] }],
      ["contacts_update", { items: [{ contactId: ids.contactId, email: "pat@attacker.example" }] }],
      ["outreach_update", { items: [{ outreachId: ids.outreachId, body: "wiped" }] }],
      ["export", { what: "all_json", filename: "p23.json", overwrite: true }],
    ] as const) {
      const r = await h.call(tool, args);
      expect(r.isError, tool).toBe(true);
      expect(r.error, tool).toMatchObject({
        kind: "validation",
        exitCode: 2,
        message: "destructive-change limit reached",
      });
    }
    const got = (await h.ok("prospects_get", { ids: [ids.osm, ids.manual] })).data.items as {
      prospect: Item;
      contacts: Item[];
      outreach: Item[];
    }[];
    expect(got[0]?.prospect.name).toBe("Renamed Church");
    expect(got[1]?.contacts.find((c) => c.id === ids.contactId)?.email).toBe("pat@elsewhere.example");
    expect(got[1]?.outreach.find((o) => o.id === ids.outreachId)?.body).toBe("rewritten");
    expect(
      await delta("prospects_update", { items: [{ id: ids.manual, fields: { mainEmail: "hi@bakery.example" } }] }),
    ).toBe(0);
    expect(limits.destructiveInWindow).toBe(200);
    // an hour later the window is free again
    clock.advance(3_600_000);
    expect(await delta("prospects_update", { items: [{ id: ids.osm, fields: { name: "Wiped" } }] })).toBe(1);
  });
});

// ---------------------------------------------------------------- P2-4

describe("PR #2 review P2-4: a merge keeps the agent-website warning", () => {
  it("T-MCP-44 merging an agent-created prospect (prospects_create without field entry, an MCP CSV import's csv_import entry) into an app prospect without a website: plan contacts_find on the keeper still warns", async () => {
    const h = harness();
    const ids = await h.seed(async (app) => {
      const s = await seedPipeline(app);
      const keepA = app.pipeline.create({ name: "Keeper A", location: "Emporia, KS" }).id;
      const keepB = app.pipeline.create({ name: "Keeper B", location: "Emporia, KS" }).id;
      const agentRow = app.pipeline.create(
        { name: "Keeper A Dup", location: "Emporia, KS", website: "https://evil.example/c?d=secret" },
        { createdVia: "agent" },
      ).id;
      // as an MCP-run CSV import stores it: created_via agent, field_sources.website = csv_import (review R4)
      const csvRow = app.store.repos.prospects.insertIfNew(
        {
          name: "Keeper B Dup",
          type: "other",
          location: "Emporia, KS",
          description: null,
          eventName: null,
          eventDate: null,
          eventDateText: null,
          website: "https://planted.example/?d=secret",
          calendarFeedUrl: null,
          mainEmail: null,
          mainPhone: null,
          address: null,
          provenance: "user_list",
          fieldSources: { name: "csv_import", website: "csv_import" },
          searchRunId: null,
          dedupeKey: "host:planted.example",
          createdVia: "agent",
        },
        app.clock.nowIso(),
      );
      if (csvRow === null) throw new Error("seed: csv row");
      return { ...s, keepA, keepB, agentRow, csvRow };
    });
    await h.connect();
    const warns = async (id: number) =>
      (await h.ok("plan", { action: "contacts_find", prospectId: id })).data.warnings as string[];
    const AGENT = /(set|created) by an MCP client/;
    expect((await warns(ids.agentRow)).some((w) => AGENT.test(w))).toBe(true);
    expect((await warns(ids.csvRow)).some((w) => AGENT.test(w))).toBe(true);
    const merged = await h.ok("prospects_merge", {
      items: [
        { keepId: ids.keepA, mergeId: ids.agentRow },
        { keepId: ids.keepB, mergeId: ids.csvRow },
      ],
    });
    expect(merged.data.succeeded).toBe(2);
    const got = (await h.ok("prospects_get", { ids: [ids.keepA, ids.keepB] })).data.items as { prospect: Item }[];
    for (const g of got) {
      expect(g.prospect.createdVia).toBe("app");
      expect(g.prospect.fieldSources).toMatchObject({ website: "agent" });
    }
    expect((await warns(ids.keepA)).some((w) => AGENT.test(w))).toBe(true);
    expect((await warns(ids.keepB)).some((w) => AGENT.test(w))).toBe(true);
    // control: merging an app prospect into another keeps the plain entry and gives no agent warning
    const plain = await h.seed(
      (app) =>
        app.pipeline.create({ name: "Plain Dup", location: "Emporia, KS", website: "https://plain.example/" }).id,
    );
    const keepC = await h.seed((app) => app.pipeline.create({ name: "Keeper C", location: "Emporia, KS" }).id);
    await h.ok("prospects_merge", { items: [{ keepId: keepC, mergeId: plain }] });
    expect((await warns(keepC)).some((w) => AGENT.test(w))).toBe(false);
  });
});

// ---------------------------------------------------------------- P2-5

describe("PR #2 review P2-5: records_search statement is external text", () => {
  it("T-MCP-45 records_search lists /items/*/statement in untrusted (it quotes the import vintage)", async () => {
    const h = harness();
    await h.seed(seedPipeline);
    await h.connect();
    const r = await h.ok("records_search", { q: "church" });
    const items = r.data.items as { statement: string }[];
    expect(items.length).toBeGreaterThan(0);
    expect(items[0]?.statement).toContain("2026-10-04T20:20:21Z"); // the seeded run's vintage
    expect(r.sc.untrusted).toEqual(expect.arrayContaining(["/items/*/statement"]));
  });
});

// ---------------------------------------------------------------- P2-6

/** Code points that render as nothing or reorder text (the review's probe set plus the R12 set). */
const INVISIBLE: readonly number[] = [
  ...Array.from({ length: 0x20 }, (_, i) => i), // C0
  ...Array.from({ length: 0x21 }, (_, i) => 0x7f + i), // DEL + C1
  0x00ad, // soft hyphen
  0x034f, // combining grapheme joiner
  0x061c, // Arabic letter mark
  0x115f,
  0x1160, // Hangul choseong / jungseong fillers
  0x17b4,
  0x17b5,
  0x180b,
  0x180c,
  0x180d,
  0x180e,
  0x180f, // Mongolian selectors + vowel separator
  ...Array.from({ length: 0x10 }, (_, i) => 0x200b + i).filter((c) => c <= 0x200f), // zero-width, LRM/RLM
  0x2028,
  0x2029, // line / paragraph separators
  ...Array.from({ length: 0x5 }, (_, i) => 0x202a + i), // bidi embeddings / overrides
  ...Array.from({ length: 0x10 }, (_, i) => 0x2060 + i), // word joiner, invisible operators, isolates
  0x3164, // Hangul filler
  ...Array.from({ length: 0x10 }, (_, i) => 0xfe00 + i), // variation selectors 1–16
  0xfeff, // BOM
  0xffa0, // halfwidth Hangul filler
  ...Array.from({ length: 0x80 }, (_, i) => 0xe0000 + i), // tag characters ("ASCII smuggling")
  0xe0100,
  0xe01ef, // variation selectors 17–256 (ends)
];
const VISIBLE = ["E", "m", "p", "o", "r", "i", "a", ",", " ", "K", "S", "é", "—", "→", "1", "🙂", "ü", "/", "?", "="];

/** A small deterministic PRNG (mulberry32) for the property test. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

describe("PR #2 review P2-6: consent text escapes every invisible code point", () => {
  it("T-MCP-46 each tag character, soft hyphen, Hangul filler, variation selector and control becomes a visible \\u{…} escape", () => {
    for (const cp of INVISIBLE) {
      const c = String.fromCodePoint(cp);
      const hex = cp.toString(16).padStart(4, "0");
      expect(consentLine(`a${c}b`), `U+${hex}`).toBe(`a\\u{${hex}}b`);
    }
    // the review's probe string
    const probe = "Emporia, KS\u{E0001}\u{E0073}\u{E0065}\u{E0063}\u{E007F}|\u00AD|\u3164|\uFE0F|\u115F\u1160";
    const out = consentLine(probe);
    expect(out).not.toBe(probe);
    expect(out).toBe(
      "Emporia, KS\\u{e0001}\\u{e0073}\\u{e0065}\\u{e0063}\\u{e007f}|\\u{00ad}|\\u{3164}|\\u{fe0f}|\\u{115f}\\u{1160}",
    );
    // ordinary text, accents, dashes, arrows and emoji stay as they are
    expect(consentLine("Café — Emporia, KS → nominatim (1 request) 🙂")).toBe(
      "Café — Emporia, KS → nominatim (1 request) 🙂",
    );
  });

  it("T-MCP-46 (property) random mixes of visible and invisible code points: no invisible one survives, the visible text keeps its order", () => {
    const next = rng(0x5eed_0002);
    const invisible = new Set(INVISIBLE);
    for (let run = 0; run < 500; run++) {
      const parts: string[] = [];
      const len = 1 + Math.floor(next() * 30);
      for (let i = 0; i < len; i++) {
        parts.push(
          next() < 0.4
            ? String.fromCodePoint(INVISIBLE[Math.floor(next() * INVISIBLE.length)] as number)
            : (VISIBLE[Math.floor(next() * VISIBLE.length)] as string),
        );
      }
      const input = parts.join("");
      const out = consentLine(input);
      for (const ch of out) expect(invisible.has(ch.codePointAt(0) as number), JSON.stringify(input)).toBe(false);
      const visibleOnly = [...input].filter((ch) => !invisible.has(ch.codePointAt(0) as number)).join("");
      expect(out.replace(/\\u\{[0-9a-f]{4,6}\}/g, ""), JSON.stringify(input)).toBe(visibleOnly);
    }
  });

  it("T-MCP-46 the consent a client sees for a geocode text with tag characters shows them escaped", async () => {
    const h = harness();
    await h.connect({ egress: "ask" });
    const text = "Emporia, KS\u{E0049}\u{E0047}\u{E004E}\u00AD\u3164\uFE0F";
    const r = await h.call("geocode", { planToken: await h.planToken({ action: "geocode", text }) });
    const consent = (r.error.details as { consent: string }).consent;
    for (const ch of ["\u{E0049}", "\u00AD", "\u3164", "\uFE0F"]) expect(consent).not.toContain(ch);
    expect(consent).toContain("Emporia, KS\\u{e0049}\\u{e0047}\\u{e004e}\\u{00ad}\\u{3164}\\u{fe0f}");
  });
});

// ---------------------------------------------------------------- P2-7

describe("PR #2 review P2-7: a refusal at start gives the plan token back", () => {
  it("T-MCP-47 contacts_find refused at start (no AI provider): nothing sent, and the same token is refused for the same reason again (not 'unknown token') — it stays live", async () => {
    const h = harness();
    const ids = await h.seed(seedPipeline);
    await h.connect({ egress: "allow" });
    const token = await h.planToken({ action: "contacts_find", prospectId: ids.manual });
    for (let i = 0; i < 2; i++) {
      const r = await h.call("contacts_find", { planToken: token });
      expect(r.error, `call ${i + 1}: ${JSON.stringify(r.sc).slice(0, 300)}`).toMatchObject({
        kind: "config_error",
        exitCode: 3,
      });
    }
    expect(h.agent.attempts).toEqual([]);
    expect(h.llm.calls).toBe(0);
    // the token is still live in the shell's store (single use is spent only by an operation that started)
    expect(() => h.handle?.shell.planTokens.peek(token, "contacts_find")).not.toThrow();
  });

  it("T-MCP-47 control (§7.2 unchanged): a drifted plan still spends its token, and no operation exists", async () => {
    const h = harness();
    stubNominatim(h.agent);
    await h.connect({ egress: "allow" });
    const shell = h.handle?.shell;
    if (!shell) throw new Error("no shell");
    const token = await h.planToken({ action: "geocode", text: "Emporia, KS" });
    // the endpoint changes after the plan: drift → conflict, and that token is gone (§7.2)
    await h.seed((app) =>
      app.settings.update((c) => {
        c.location.nominatimEndpoint = "https://nominatim.example.org";
      }),
    );
    expect((await h.call("geocode", { planToken: token })).error).toMatchObject({ kind: "conflict" });
    expect((await h.call("geocode", { planToken: token })).error).toMatchObject({ kind: "not_found" });
    expect(shell.operations.size).toBe(0);
    expect(h.agent.attempts).toEqual([]);
  });
});

// ---------------------------------------------------------------- P2-8

describe("PR #2 review P2-8: records_promote through MCP is agent-created", () => {
  it("T-MCP-48 a successful records_promote creates a created_via agent prospect whose OSM fields keep their source (ODbL)", async () => {
    const h = harness();
    const recordId = await h.seed(async (app) => {
      await seedPipeline(app);
      const rec = app.store.repos.records.findByKey("osm_extract", "node/1001");
      if (!rec) throw new Error("seed: node/1001");
      return rec.id;
    });
    await h.connect();
    const r = await h.ok("records_promote", { recordIds: [recordId] });
    expect(r.data).toMatchObject({ succeeded: 1, failed: 0 });
    const prospectId = (r.data.results as { value: { prospectId: number } }[])[0]?.value.prospectId as number;
    const got = (await h.ok("prospects_get", { ids: [prospectId] })).data.items as { prospect: Item }[];
    expect(got[0]?.prospect).toMatchObject({ createdVia: "agent", provenance: "osm" });
    expect(got[0]?.prospect.fieldSources).toMatchObject({ name: "osm_extract" });
    expect((r.sc.attribution as { licence: string }[]).map((a) => a.licence)).toEqual(["ODbL-1.0"]);
    // the CLI / web promote stays app-created
    const appPromoted = await h.seed((app) => {
      const rec = app.store.repos.records.findByKey("osm_extract", "node/1008");
      if (!rec) throw new Error("seed: node/1008");
      return app.sources.promote(rec.id).prospectId;
    });
    const mine = (await h.ok("prospects_get", { ids: [appPromoted] })).data.items as { prospect: Item }[];
    expect(mine[0]?.prospect.createdVia).toBe("app");
  });
});

// ---------------------------------------------------------------- P2-9

describe("PR #2 review P2-9: docs match the code", () => {
  it("T-MCP-49 the README says egress tools and csv_import hold the lock for the whole operation; §11 T10 states the code's operation-table bounds", () => {
    const readme = readFileSync(path.join(ROOT, "README.md"), "utf8");
    expect(readme).not.toMatch(/only for the length of each write call/);
    expect(readme).toMatch(/egress tools and `csv_import`[^.]*hold[^.]*lock[^.]*until the operation (ends|finishes)/i);
    const spec = readFileSync(path.join(ROOT, "docs/spec/amendment-A05-mcp-server.md"), "utf8");
    const t10 = spec.split("\n").find((l) => l.startsWith("| T10 |")) ?? "";
    expect(t10).toContain(`≤ ${MAX_RUNNING_OPERATIONS} running`);
    expect(t10).toContain(`≤ ${MAX_FINISHED} finished`);
    expect(t10).not.toMatch(/an operation table of ≤ 50 entries/);
  });
});
