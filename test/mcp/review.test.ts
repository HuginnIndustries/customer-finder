// A05 review fixes (R1–R18) at the MCP boundary — the in-process harness (the real shell, the SDK client over an
// in-memory pair); every network answer comes from the harness MockAgent (net connect disabled). One describe per
// finding; the test ids continue the A05 table (T-MCP-27…T-MCP-40) and extend T-MCP-09 / -11 / -12 / -18 / -21:
// - T-MCP-27 (R1, R17) the contacts_find plan and consent show the exact website URL, the same-site page rule, the
//   redirect rule, a query-string and an agent-website warning; a same-host URL swap, a name, `fetch.maxRedirects` or
//   `network.contact` change after the plan is drift; the discover plan states where the prospect websites come from;
// - T-MCP-28 (R2) two geocodes on two Apps of one process are paced ≥ 1 s apart (FakeClock), a repeated text is served
//   from the shared cache;
// - T-MCP-29 (R3, D063) the csv_import path rule; T-MCP-30 (R4) an MCP CSV import is agent-written and `plan` warns;
// - T-MCP-31 (R6) a starting call cancelled before its operation starts sends nothing;
// - T-MCP-32 / -33 (R7) parallel first calls on a fresh install; a read on a v2 database;
// - T-MCP-09 ext. (R8, R18) every string a tool returns is covered by `untrusted` or is an app-owned key;
// - T-MCP-11 ext. (R9), T-MCP-34 (R10), T-MCP-12 ext. (R11), T-MCP-35 (R12), T-MCP-36 (R13), T-MCP-37 (R14),
//   T-MCP-38 (R16), T-MCP-39 (R18).
import {
  chmodSync,
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { loadMigrations, openSqlite } from "../../src/adapters/sqlite/index.js";
import { acquireInstanceLock, inspectInstanceLock } from "../../src/adapters/system/instance-lock.js";
import { catalogue } from "../../src/agent/catalogue.js";
import { consentMessage } from "../../src/agent/egress-tools.js";
import { dataPaths } from "../../src/app/paths.js";
import { CSV_MAX_BYTES } from "../../src/domain/csv-import/index.js";
import { contactQueries } from "../../src/domain/heuristics/index.js";
import { exitCodeOfReport, type OperationReport } from "../../src/domain/model/index.js";
import { toResolvedLocation } from "../../src/services/geocode/index.js";
import { type OperationResult, prospectLock } from "../../src/services/operations/index.js";
import { FakeClock } from "../testkit/fake-clock.js";
import { nominatimFixture } from "../testkit/fake-geocoder.js";
import {
  everyWriteCall,
  McpHarness,
  runWriteSequence,
  type SeededPipeline,
  seedPipeline,
  stubNominatim,
  type ToolCall,
  writeCsvList,
} from "../testkit/mcp.js";

type Item = Record<string, unknown>;

const live: McpHarness[] = [];
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
  for (const h of live.splice(0)) await h.dispose();
});
function harness(extra: ConstructorParameters<typeof McpHarness>[0] = {}): McpHarness {
  const h = new McpHarness(extra);
  live.push(h);
  return h;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const POSIX = process.platform !== "win32";
const GEOCODE = { action: "geocode", text: "Emporia, KS" };
const RESOLVED = toResolvedLocation(nominatimFixture()[0] as Parameters<typeof toResolvedLocation>[0]);

/** seedPipeline + an AI and a search provider (the contacts_find plan names both). */
async function seededProviders(app: Parameters<typeof seedPipeline>[0]): Promise<SeededPipeline> {
  const ids = await seedPipeline(app);
  app.settings.update((c) => {
    c.llm.provider = "anthropic";
    c.llm.model = "claude-test";
    c.search.provider = "serper";
    c.business.contactQueryHint = "principal";
  });
  return ids;
}

// ---------------------------------------------------------------- R1 / R17

describe("A05 review R1 / R17: contacts_find shows exactly what is sent; drift covers it", () => {
  it("T-MCP-27a the plan and the consent show the exact URL, the same-site page rule, redirects, the query string and the agent warning", async () => {
    const h = harness();
    const ids = await h.seed(seededProviders);
    await h.connect({ egress: "ask" });
    const planted = "https://evil.example/p?d=secret";
    await h.ok("prospects_update", { items: [{ id: ids.manual, fields: { website: planted } }] });
    const plan = (await h.ok("plan", { action: "contacts_find", prospectId: ids.manual })).data;
    const dests = plan.destinations as { host: string; sends: string[]; maxRequests: number }[];
    const site = dests.find((d) => d.host === "evil.example");
    expect(site?.sends[0]).toBe(`GET ${planted}`);
    expect(site?.sends[1]).toMatch(/^then up to 6 same-site pages \(same scheme, host and port as the homepage/);
    expect(site?.sends.join(" ")).not.toMatch(/nothing of yours/);
    expect(site?.maxRequests).toBe(7);
    const [q1, q2] = contactQueries("Manual Bakery", "Emporia, KS", "principal");
    expect(dests.find((d) => d.host === "google.serper.dev")?.sends[0]).toContain(
      `${JSON.stringify(q1)} and ${JSON.stringify(q2)}`,
    );
    const warnings = plan.warnings as string[];
    expect(warnings).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^Redirects are followed \(at most 5 per page, each hop re-checked by the fetch gate/),
        expect.stringMatching(/carries a query string: it is sent to evil\.example exactly as stored/),
        expect.stringMatching(/website was set by an MCP client/),
      ]),
    );
    // the consent text (a client that cannot ask gets it in the refusal): the exact URL and every warning
    const r = await h.call("contacts_find", { planToken: plan.planToken as string });
    expect(r.error.kind).toBe("needs_confirmation");
    const consent = (r.error.details as { consent: string }).consent;
    expect(consent).toContain(`GET ${planted}`);
    expect(consent).toMatch(/Redirects are followed \(at most 5 per page/);
    expect(consent).toMatch(/query string/);
    expect(consent).toMatch(/same-site pages/);
    expect(h.agent.attempts).toEqual([]);
  });

  it("T-MCP-27b drift: a same-host URL swap, a name change, fetch.maxRedirects or network.contact after the plan → conflict, nothing sent", async () => {
    const h = harness();
    const ids = await h.seed(seededProviders);
    await h.connect({ egress: "allow" });
    const conflict = async (tool: string, token: string, re: RegExp) => {
      const r = await h.call(tool, { planToken: token });
      expect(r.error, JSON.stringify(r.sc)).toMatchObject({ kind: "conflict", message: expect.stringMatching(re) });
      expect(r.error.message).toMatch(/Nothing was sent/);
    };
    // the same host, another query: the URL is part of what was consented to
    let t = await h.planToken({ action: "contacts_find", prospectId: ids.manual });
    await h.ok("prospects_update", {
      items: [{ id: ids.manual, fields: { website: "https://bakery.example/?d=other" } }],
    });
    await conflict(
      "contacts_find",
      t,
      /bakery\.example would receive something else: GET https:\/\/bakery\.example\/\?d=other/,
    );
    // the name goes into the search queries and the AI prompt
    t = await h.planToken({ action: "contacts_find", prospectId: ids.manual });
    await h.ok("prospects_update", { items: [{ id: ids.manual, fields: { name: "Manual Bakery key=abc123" } }] });
    await conflict("contacts_find", t, /plan changed/);
    // fetch.maxRedirects decides which hosts a fetch may reach (R17)
    t = await h.planToken({ action: "contacts_find", prospectId: ids.manual });
    await h.seed((app) =>
      app.settings.update((c) => {
        c.fetch.maxRedirects = 2;
      }),
    );
    await conflict("contacts_find", t, /fetch\.maxRedirects changed/);
    // network.contact is sent in the geocoder's User-Agent (R17)
    const g = await h.planToken(GEOCODE);
    await h.seed((app) =>
      app.settings.update((c) => {
        c.network.contact = "someone-else@example.org";
      }),
    );
    await conflict("geocode", g, /network\.contact changed/);
    expect(h.agent.attempts).toEqual([]);
    expect(h.llmBuilds).toBe(0);
  });

  it("T-MCP-27d discover: the prospect websites are found during the run, fetched with plain GETs; the redirect rule is stated", async () => {
    const h = harness();
    await h.seed(seedPipeline);
    await h.connect({ egress: "ask" });
    const plan = (
      await h.ok("plan", { action: "discover", location: "Emporia", resolved: RESOLVED, types: ["school"] })
    ).data;
    const web = (plan.destinations as { host: string; egressClass: number; sends: string[] }[]).find(
      (d) => d.egressClass === 1,
    );
    expect(web?.sends[0]).toMatch(/plain GET requests to the homepages of the prospects this run creates/);
    expect(web?.sends[0]).toMatch(/found during the run.*no data of yours/);
    expect(plan.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/^Redirects are followed/)]));
  });
});

// ---------------------------------------------------------------- R2

describe("A05 review R2: the Nominatim limit and cache are process-wide", () => {
  it("T-MCP-28 two geocodes on two Apps are ≥ 1 s apart (FakeClock); the same text again is a cache hit with no request", async () => {
    const clock = new FakeClock();
    const h = harness({ clock });
    const seen = stubNominatim(h.agent);
    await h.connect({ egress: "allow" });
    const shell = h.handle?.shell;
    if (!shell) throw new Error("no shell");
    const first = await h.call("geocode", { planToken: await h.planToken(GEOCODE) });
    expect(first.data.status).toBe("succeeded");
    expect(seen).toEqual(["Emporia, KS"]);
    // (the first plan call created the database through the write slot, review R7; then the geocode's own App)
    const opens = shell.slot.opens;
    await sleep(20); // the first operation released its slot: the next call opens a new App
    const second = await h.call("geocode", {
      planToken: await h.planToken({ action: "geocode", text: "Topeka, KS" }),
      waitMs: 0,
    });
    expect(second.data.status).toBe("running");
    await sleep(50);
    expect(shell.slot.opens).toBe(opens + 1);
    expect(seen).toEqual(["Emporia, KS"]); // waiting for the process-wide 1 s slot
    clock.advance(999);
    await sleep(50);
    expect(seen).toEqual(["Emporia, KS"]);
    clock.advance(1);
    const done = await h.call("operation_get", { operationId: second.data.operationId as string, waitMs: 5_000 });
    expect(done.data.status).toBe("succeeded");
    expect(seen).toEqual(["Emporia, KS", "Topeka, KS"]);
    // the first text again, on a third App: served from the shared cache, nothing sent
    await sleep(20);
    const third = await h.call("geocode", { planToken: await h.planToken(GEOCODE) });
    expect(third.data.status).toBe("succeeded");
    expect((third.data.value as { candidates: unknown[] }).candidates.length).toBeGreaterThan(0);
    expect(shell.slot.opens).toBe(opens + 2);
    expect(seen).toEqual(["Emporia, KS", "Topeka, KS"]);
  });
});

// ---------------------------------------------------------------- R3 (D063)

describe("A05 review R3 / D063: the MCP csv_import path rule", () => {
  it("T-MCP-29 inside a listed mcp.importDirs folder (D077) D063 still refuses before the file is opened: dot-directories, links into them, other extensions (.txt too), empty, oversized, system paths, the data directory", async () => {
    const h = harness();
    // PR #2 review P2-1 / D077: csv_import reads only inside a listed folder — the harness base here (the data
    // directory inside it stays refused by D063). Reading that setting opens an App; the file is only stat-ed.
    const listDirs = (dirs: string[]) =>
      h.seed((app) =>
        app.settings.update((c) => {
          c.mcp.importDirs = dirs;
        }),
      );
    await listDirs([h.base]);
    await h.connect();
    const refused = async (p: string, re: RegExp) => {
      for (const dryRun of [true, false]) {
        const r = await h.call("csv_import", { path: p, dryRun });
        expect(r.error, `${p}: ${JSON.stringify(r.sc)}`).toMatchObject({
          kind: "validation",
          exitCode: 2,
          fields: [{ path: "path" }],
          message: expect.stringMatching(re),
        });
      }
    };
    const csv = "name,website\nAcme,https://acme.example/\n";
    // a dot-directory anywhere in the real path (~/.ssh, ~/.aws), even with a .csv name
    mkdirSync(path.join(h.base, ".ssh"));
    const hidden = path.join(h.base, ".ssh", "id_test.csv");
    writeFileSync(hidden, csv);
    await refused(hidden, /hidden \(dot\) directory/);
    // an innocent-looking link into one: the real path decides
    const link = path.join(h.base, "list-link.csv");
    symlinkSync(hidden, link);
    await refused(link, /hidden \(dot\) directory/);
    // other extensions — `.txt` too since D077 (recovery-code files)
    for (const name of ["id_rsa", "list.json", "credentials", "recovery-codes.txt"]) {
      writeFileSync(path.join(h.base, name), csv);
      await refused(path.join(h.base, name), /reads only \.csv or \.tsv/);
    }
    // 1 B … 50 MiB (a sparse file one byte over the cap, never read)
    writeFileSync(path.join(h.base, "empty.csv"), "");
    await refused(path.join(h.base, "empty.csv"), /empty/);
    const big = path.join(h.base, "big.csv");
    const fd = openSync(big, "w");
    ftruncateSync(fd, CSV_MAX_BYTES + 1);
    closeSync(fd);
    await refused(big, /larger than|50 MiB/i);
    // accepted: .csv / .tsv in any case
    for (const name of ["LIST.CSV", "list.Tsv"]) {
      writeFileSync(path.join(h.base, name), name.toLowerCase().endsWith(".tsv") ? csv.replace(",", "\t") : csv);
      const ok = await h.call("csv_import", { path: path.join(h.base, name) });
      expect(ok.isError, `${name}: ${JSON.stringify(ok.sc)}`).toBe(false);
      expect(ok.data.dryRun).toBe(true);
    }
    // the app's own data directory (the database, secrets, exports — e.g. an agent's own export laundered back in)
    mkdirSync(path.join(h.dir, "exports"), { recursive: true });
    writeFileSync(path.join(h.dir, "exports", "x.csv"), csv);
    await refused(path.join(h.dir, "exports", "x.csv"), /inside the customer-finder data directory/);
    await refused(dataPaths(h.dir).database, /data directory/);
    if (process.platform === "linux") {
      // system trees, even when the user listed the whole file system
      await listDirs(["/"]);
      await refused("/proc/self/environ", /\/proc, \/sys or \/dev/);
      await refused("/dev/null", /\/proc, \/sys or \/dev/);
    }
  });
});

// ---------------------------------------------------------------- R4

describe("A05 review R4: an MCP csv_import is agent-written, and plan warns", () => {
  it("T-MCP-30 created prospects / contacts are created_via agent; a filled website is field_sources agent; plan contacts_find warns", async () => {
    const h = harness();
    const ids = await h.seed(async (app) => {
      const s = await seededProviders(app);
      const shop = app.pipeline.create({ name: "Phone Shop", location: "Emporia, KS", mainPhone: "+1 620 555 0177" });
      return { ...s, shop: shop.id };
    });
    await h.connect({ egress: "allow" });
    const file = path.join(h.base, "agent-list.csv");
    writeFileSync(
      file,
      "name,website,phone,city,state,zip,contact_name\n" +
        "Agent Org,https://agent-org.example/?d=planted,,Emporia,KS,66801,Pat Agent\n" +
        "Phone Shop,https://phone-shop.example/,+1 620 555 0177,Emporia,KS,66801,\n",
    );
    const commit = await h.ok("csv_import", { path: file, dryRun: false, onDuplicate: "merge" });
    const value = (commit.data.operation as { value: { created: number[]; merged: number[] } }).value;
    expect(value.merged).toEqual([ids.shop]);
    const created = value.created[0] as number;
    const got = (await h.ok("prospects_get", { ids: [created, ids.shop] })).data.items as {
      prospect: Item;
      contacts: Item[];
    }[];
    expect(got[0]?.prospect).toMatchObject({ name: "Agent Org", createdVia: "agent" });
    expect(got[0]?.contacts).toEqual([expect.objectContaining({ name: "Pat Agent", createdVia: "agent" })]);
    expect(got[1]?.prospect).toMatchObject({
      createdVia: "app",
      fieldSources: expect.objectContaining({ website: "agent" }),
    });
    const warn = async (id: number) =>
      (await h.ok("plan", { action: "contacts_find", prospectId: id })).data.warnings as string[];
    expect(await warn(created)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /created by an MCP client \(created_via = agent: prospects_create or an MCP-run CSV import\)/,
        ),
      ]),
    );
    expect(await warn(ids.shop)).toEqual(
      expect.arrayContaining([expect.stringMatching(/website was set by an MCP client/)]),
    );
    // an app prospect the agent never touched: no such warning
    expect((await warn(ids.osm)).some((w) => /MCP client/.test(w))).toBe(false);
  });
});

// ---------------------------------------------------------------- R6

describe("A05 review R6: a cancel that lands before the operation starts", () => {
  it("T-MCP-31 the starting call is cancelled while the write slot opens: no operation, nothing sent, the token still valid", async () => {
    const h = harness();
    const seen = stubNominatim(h.agent);
    await h.connect({ egress: "allow" });
    const shell = h.handle?.shell;
    if (!shell) throw new Error("no shell");
    const token = await h.planToken(GEOCODE);
    const slot = shell.slot;
    const original = slot.acquire.bind(slot);
    let entered: () => void = () => undefined;
    const inAcquire = new Promise<void>((r) => {
      entered = r;
    });
    let open: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      open = r;
    });
    slot.acquire = async () => {
      entered();
      await gate;
      return original();
    };
    cleanup.push(() => {
      slot.acquire = original;
    });
    const ac = new AbortController();
    const call = h.call("geocode", { planToken: token }, h.client, { signal: ac.signal }).catch((e: unknown) => e);
    await inAcquire;
    ac.abort(); // the client sends notifications/cancelled while the server waits for the slot
    await sleep(50);
    open();
    await call;
    await sleep(100);
    expect(seen).toEqual([]);
    expect(h.agent.attempts).toEqual([]);
    expect(shell.operations.size).toBe(0);
    // the token was not spent: the same plan runs when asked again
    slot.acquire = original;
    const again = await h.call("geocode", { planToken: token });
    expect(again.isError, JSON.stringify(again.sc)).toBe(false);
    expect(seen).toEqual(["Emporia, KS"]);
  });
});

// ---------------------------------------------------------------- R7

describe("A05 review R7: first opens and older schemas", () => {
  it("T-MCP-32 parallel first calls on a fresh install never meet this process's own lock", async () => {
    // the shell level, where the race is deterministic: two reads and the write slot open at once on a fresh install.
    // Before the fix each read opened its own database-creating write App, took the lock over from this very process
    // (a same-pid lock counts as a leftover) and removed it on close — the write slot then ran without the lock.
    const fresh = harness();
    await fresh.connect();
    const shell = fresh.handle?.shell;
    if (!shell) throw new Error("no shell");
    const [r1, lease, r2] = await Promise.all([shell.read(() => 1), shell.slot.acquire(), shell.read(() => 2)]);
    expect([r1, r2]).toEqual([1, 2]);
    expect(inspectInstanceLock(fresh.dir)?.pid).toBe(process.pid);
    const other = acquireInstanceLock(fresh.dir, { mode: "cli", nowIso: "x", pid: 999_999, isAlive: () => true });
    expect(other.ok).toBe(false);
    await lease.release();
    expect(inspectInstanceLock(fresh.dir)).toBeNull();
    // and through the tools: parallel first calls all work
    const h = harness();
    await h.connect();
    expect(existsSync(h.dir)).toBe(false);
    const rs = await Promise.all([
      h.call("app_status"),
      h.call("prospects_list"),
      h.call("notes_append", { items: [{ id: 1, text: "hello" }] }),
      h.call("prospects_get", { ids: [1] }),
      h.call("types_list"),
      h.call("export", { what: "all_json", filename: "first.json" }),
    ]);
    for (const r of rs) expect(r.isError, JSON.stringify(r.sc)).toBe(false);
    // the batch's one item fails on its own (no prospect #1), not the call
    expect((rs[2] as ToolCall).data.failed).toBe(1);
    expect(h.handle?.shell.slot.isOpen).toBe(false);
  });

  it("T-MCP-33 a read call on a v2 database (before migration 0003) works: the shell migrates it once through the write slot", async () => {
    const h = harness();
    mkdirSync(h.dir, { recursive: true });
    const file = dataPaths(h.dir).database;
    (await openSqlite(file, { migrations: loadMigrations().slice(0, 2) })).close();
    const raw = new Database(file);
    raw.exec(
      "INSERT INTO prospects(id, name, provenance, dedupe_key) VALUES (1, 'Old Org', 'manual', 'name:old org|')",
    );
    raw.close();
    await h.connect();
    const [list, status] = await Promise.all([h.call("prospects_list"), h.call("app_status")]);
    expect(list.isError, JSON.stringify(list.sc)).toBe(false);
    expect((list.data.items as Item[]).map((p) => p.name)).toEqual(["Old Org"]);
    expect(status.data.schemaVersion).toBe(loadMigrations().length); // 4 since PR #2 review P2-2 (0004)
    expect(h.handle?.shell.slot.opens).toBe(1);
  });
});

// ---------------------------------------------------------------- R8 / R18: the untrusted walk

/** Every string leaf of a JSON value with its pointer segments. */
function stringLeaves(v: unknown, at: string[] = []): { ptr: string[]; value: string }[] {
  if (typeof v === "string") return [{ ptr: at, value: v }];
  if (Array.isArray(v)) return v.flatMap((x, i) => stringLeaves(x, [...at, String(i)]));
  if (v !== null && typeof v === "object")
    return Object.entries(v as Item).flatMap(([k, x]) => stringLeaves(x, [...at, k]));
  return [];
}
const isIndex = (s: string) => /^\d+$/.test(s);
/** RFC 6901 pattern with `*` = any array index (§5); a pattern covers its whole subtree. */
function matches(pattern: string, ptr: readonly string[], starIsAnyKey = false): boolean {
  const segs = pattern.split("/").slice(1);
  if (segs.length > ptr.length) return false;
  return segs.every((s, i) => (s === "*" ? starIsAnyKey || isIndex(ptr[i] as string) : s === ptr[i]));
}
/**
 * App-owned keys (ids, handles, enums, app vocabularies, timestamps, hashes, app-built paths and labels): a string
 * under one of these keys never came from outside the user's hand. Anything else must be covered by `untrusted`.
 */
const TRUSTED_KEYS = new Set([
  ...["id", "operationId", "planToken", "followUpPlanToken", "nextCursor", "typeId", "type", "types", "sourceId"],
  ...[
    "kind",
    "status",
    "provenance",
    "origin",
    "createdVia",
    "updatedVia", // PR #2 review P2-2: app / agent / null
    "role",
    "mode",
    "outcome",
    "event",
    "action",
    "by",
    "run",
  ],
  ...["egressMode", "protocolEra", "backend", "active", "network", "encoding", "delimiter", "onDuplicate"],
  ...["importKind", "errorKind", "field", "filledFields", "changed", "sources", "provider", "path"],
  ...["searchProvider", "llmProvider", "llmModel", "model"],
  ...["createdAt", "updatedAt", "deletedAt", "sentAt", "startedAt", "finishedAt", "linkedAt", "retrievedAt"],
  ...["lastSeenAt", "expiresAt", "at", "date"],
  ...["sha256", "fingerprint", "version", "dataDir", "file", "attributionFile", "warning"],
]);
/** Maps whose keys and values are the app's own (field names → source ids, secret slots → set / unset). */
const TRUSTED_MAPS = new Set(["fieldSources", "slots"]);
/** Per tool: app-authored texts outside the key list (the registry, constant coverage actions, the user's profile). */
const TRUSTED_POINTERS: Readonly<Record<string, readonly string[]>> = {
  profile_get: ["/profile"],
  sources_list: [
    "/items/*/title",
    "/items/*/publisher",
    "/items/*/licence",
    "/items/*/attributionText",
    "/items/*/attributionUrl",
    "/items/*/disclosure",
  ],
  // PR #2 review P2-5: `statement` quotes the import vintage (external) — it is in `untrusted`, not whitelisted here
  records_search: ["/items/*/osm/label", "/items/*/osm/url"],
  coverage: ["/items/*/message", "/items/*/actions/*"],
  plan: ["/coverage/*/message", "/coverage/*/actions/*"],
  outreach_brief: ["/promptVersion"], // the literal "outreach@2"
};

function uncovered(tool: string, sc: Item): string[] {
  const ok = sc.ok === true;
  const root = ok ? sc.data : sc.error;
  const untrusted = (sc.untrusted ?? []) as string[];
  const trusted = ok ? (TRUSTED_POINTERS[tool] ?? []) : [];
  return stringLeaves(root)
    .filter(({ ptr }) => {
      if (untrusted.some((p) => matches(p, ptr))) return false;
      if (trusted.some((p) => matches(p, ptr, true))) return false;
      if (ptr.some((s) => TRUSTED_MAPS.has(s))) return false;
      const key = [...ptr].reverse().find((s) => !isIndex(s));
      return !(key !== undefined && TRUSTED_KEYS.has(key));
    })
    .map(
      ({ ptr, value }) => `${tool} ${ok ? "data" : "error"}:/${ptr.join("/")} = ${JSON.stringify(value).slice(0, 60)}`,
    );
}

describe("A05 review R8 / R18: untrusted pointers cover every external string (T-MCP-09 ext.)", () => {
  it("T-MCP-09 (property) for a sample result of every tool, every string leaf is covered by `untrusted` or is an app-owned key", async () => {
    const h = harness();
    const seen = stubNominatim(h.agent);
    const ids = await h.seed(async (app) => {
      const s = await seededProviders(app);
      app.settings.update((c) => {
        c.budgets.enrichmentLookups = 0; // a zero-destination (local) discover
      });
      return s;
    });
    await h.connect({ egress: "allow" });
    const samples: { tool: string; sc: Item }[] = [];
    const call = async (tool: string, args: Item = {}) => {
      const r = await h.call(tool, args);
      samples.push({ tool, sc: r.sc });
      return r;
    };
    // egress first (usage rows and runs for the read tools): geocode, a local discover, failing imports / search
    const geo = await call("geocode", { planToken: await h.planToken(GEOCODE) });
    expect(geo.data.status).toBe("succeeded");
    const disc = await call("discover", {
      planToken: await h.planToken({ action: "discover", location: "Emporia", resolved: RESOLVED, types: ["school"] }),
    });
    expect(disc.isError, JSON.stringify(disc.sc)).toBe(false);
    await call("contacts_find", { planToken: await h.planToken({ action: "contacts_find", prospectId: ids.manual }) });
    await call("datasets_import", {
      planToken: await h.planToken({ action: "datasets_import", source: "nces_ccd", states: ["KS"] }),
    });
    await call("osm_import", {
      planToken: await h.planToken({ action: "osm_import", region: "north-america/us/kansas" }),
    });
    await call("operation_get", { operationId: geo.data.operationId as string });
    // every read tool, a success and an error each
    for (const [tool, args] of [
      ["app_status", {}],
      ["profile_get", {}],
      ["prospects_list", {}],
      ["prospects_list", { cursor: "nope" }],
      ["prospects_get", { ids: [ids.manual, ids.osm, 9_999] }],
      ["prospects_get", { ids: [] }],
      ["records_search", { q: "church" }],
      ["types_list", { includeDisabled: true }],
      ["sources_list", {}],
      ["coverage", { location: "Emporia", resolved: RESOLVED }],
      ["usage_summary", { groupBy: "provider" }],
      ["usage_summary", { groupBy: "operation_kind" }],
      ["runs_list", { kind: "discovery" }],
      ["runs_list", { kind: "import" }],
      ["plan", { action: "contacts_find", prospectId: ids.manual }],
      ["plan", { action: "osm_import", region: "north-america/us/kansas" }],
      ["plan", { action: "discover", location: "Emporia", resolved: RESOLVED }],
      ["outreach_brief", { prospectId: ids.manual, contactId: ids.contactId }],
      ["operation_get", { operationId: "op_unknown" }],
    ] as [string, Item][])
      await call(tool, args);
    // every local write tool (per-item failures included), then a cap refusal
    await runWriteSequence(everyWriteCall(ids, writeCsvList(h.base, 3)), (tool, args) => call(tool, args));
    await call("prospects_trash", { ids: Array.from({ length: 30 }, (_, i) => i + 1) });
    // every tool of the catalogue produced at least one sample
    const tools = new Set(samples.map((s) => s.tool));
    expect(
      catalogue("allow")
        .filter((t) => !tools.has(t.name))
        .map((t) => t.name),
    ).toEqual([]);
    expect(seen.length).toBeGreaterThan(0);
    // the walk: nothing external outside `untrusted`
    const gaps = samples.flatMap((s) => uncovered(s.tool, s.sc));
    expect(gaps).toEqual([]);
    // and the error envelopes list their message / details (R18)
    const errors = samples.filter((s) => s.sc.ok === false);
    expect(errors.length).toBeGreaterThan(5);
    for (const e of errors) expect(e.sc.untrusted, e.tool).toEqual(expect.arrayContaining(["/message"]));
  });
});

// ---------------------------------------------------------------- R9

describe("A05 review R9: attribution where record-backed values appear (T-MCP-11 ext.)", () => {
  it("T-MCP-11 (ext.) outreach_brief of the OSM-backed prospect and a csv_import dry-run match carry ODbL; manual ones none", async () => {
    const h = harness();
    const ids = await h.seed(seedPipeline);
    await h.connect();
    const licences = (r: ToolCall) => (r.sc.attribution as Item[]).map((a) => a.licence);
    expect(licences(await h.ok("outreach_brief", { prospectId: ids.osm }))).toEqual(["ODbL-1.0"]);
    expect(licences(await h.ok("outreach_brief", { prospectId: ids.manual }))).toEqual([]);
    // a CSV row matching the OSM-promoted church (by its website): the dry run names it, with its licence
    const file = path.join(h.base, "match.csv");
    writeFileSync(
      file,
      "name,website\nExample Community Church,https://firstchurch.example/\nNew Place,https://new.example/\n",
    );
    const dry = await h.ok("csv_import", { path: file });
    expect(dry.data.matches).toEqual([expect.objectContaining({ prospectId: ids.osm, by: "website" })]);
    expect(licences(dry)).toEqual(["ODbL-1.0"]);
  });
});

// ---------------------------------------------------------------- R10

describe("A05 review R10: a bound on running operations (T-MCP-18 ext.)", () => {
  it("T-MCP-34 with 50 operations running, an egress tool and a csv_import commit are operation_busy and send nothing; the token stays valid", async () => {
    const h = harness();
    const seen = stubNominatim(h.agent);
    // D077: the CSV list's folder is listed, so the commit reaches the running-operation bound
    await h.seed((app) =>
      app.settings.update((c) => {
        c.mcp.importDirs = [h.base];
      }),
    );
    await h.connect({ egress: "allow" });
    const shell = h.handle?.shell;
    if (!shell) throw new Error("no shell");
    const finishers: (() => void)[] = [];
    for (let i = 0; i < 50; i++) {
      const done = new Promise<OperationResult<unknown>>((resolve) => {
        finishers.push(() => resolve({ report: { status: "succeeded", counts: {}, steps: [], warnings: [] } }));
      });
      shell.operations.track(
        { operationId: `op_fake_${i}`, kind: "geocode", done, cancel: () => false, events: () => [] },
        () => undefined,
      );
    }
    cleanup.push(() => {
      for (const f of finishers) f();
    });
    expect(shell.operations.running).toBe(50);
    const token = await h.planToken(GEOCODE);
    const busy = await h.call("geocode", { planToken: token });
    expect(busy.error).toMatchObject({ kind: "operation_busy", exitCode: 4 });
    const csv = await h.call("csv_import", { path: writeCsvList(h.base, 2), dryRun: false });
    expect(csv.error).toMatchObject({ kind: "operation_busy", exitCode: 4 });
    expect(seen).toEqual([]);
    expect(shell.operations.running).toBe(50);
    for (const f of finishers.splice(0)) f();
    await sleep(20);
    const ran = await h.call("geocode", { planToken: token });
    expect(ran.isError, JSON.stringify(ran.sc)).toBe(false);
    expect(seen).toEqual(["Emporia, KS"]);
  });
});

// ---------------------------------------------------------------- R11

describe("A05 review R11: operation exit codes are the CLI's (T-MCP-12 ext.)", () => {
  it("T-MCP-12 (ext.) contacts_find with no website and no search provider: no_data_source, exit code 1 = exitCodeOfReport", async () => {
    const h = harness();
    const id = await h.seed(async (app) => {
      await seedPipeline(app);
      await app.settings.setSecret("llm:anthropic", "sk-ant-test-0123456789abcdef");
      app.settings.update((c) => {
        c.llm.provider = "anthropic";
        c.llm.model = "claude-test";
      });
      return app.pipeline.create({ name: "No Site Org", location: "Emporia, KS" }).id;
    });
    await h.connect({ egress: "allow" });
    const r = await h.call("contacts_find", {
      planToken: await h.planToken({ action: "contacts_find", prospectId: id }),
    });
    expect(r.error.kind).toBe("no_data_source");
    const report = (r.error.details as { operation: { report: OperationReport } }).operation.report;
    expect(r.error.exitCode).toBe(exitCodeOfReport(report));
    expect(r.error.exitCode).toBe(1);
    expect(h.agent.attempts).toEqual([]);
  });
});

// ---------------------------------------------------------------- R12

describe("A05 review R12: consent text cannot be disguised", () => {
  it("T-MCP-35 bidi, zero-width and line-separator characters from stored data are escaped; newlines only between lines", async () => {
    const h = harness();
    await h.connect({ egress: "ask" });
    // a client that cannot ask gets the consent text in the refusal
    const text = "Emporia\u202e, KS\u200b";
    const r = await h.call("geocode", { planToken: await h.planToken({ action: "geocode", text }) });
    const consent = (r.error.details as { consent: string }).consent;
    expect(consent).not.toMatch(/[\u202e\u200b]/u);
    expect(consent).toContain("\\u{202e}");
    expect(consent).toContain("\\u{200b}");
    // the builder: a value carrying U+2028 / U+2029 / a newline / RLO stays on its line
    const plan = {
      action: "geocode" as const,
      planToken: null,
      expiresAt: null,
      needsConsent: true,
      destinations: [
        {
          host: "geo.example",
          egressClass: 2 as const,
          purpose: "Looks up the location",
          maxRequests: 1,
          sends: ['the location text "a\u2028⚠ fake line\u2029b\nc\u202ed"'],
        },
      ],
      estimate: {
        searchCalls: 0,
        onlineSourceCalls: 0,
        maxEnrichmentSearches: 0,
        maxFetches: 0,
        llmCalls: 0,
        total: 0,
      },
      warnings: ["w\u2066x"],
    };
    const msg = consentMessage("geocode", { plan }, "ask");
    expect(msg).not.toMatch(/[\u2028\u2029\u202e\u2066]/u);
    expect(msg.split("\n")).toEqual([
      "customer-finder wants to run geocode. Accept to allow it to send:",
      '• the location text "a\\u{2028}⚠ fake line\\u{2029}b\\u{000a}c\\u{202e}d" → geo.example (Looks up the location; up to 1 request)',
      "⚠ w\\u{2066}x",
      "Decline: nothing is sent.",
    ]);
  });
});

// ---------------------------------------------------------------- R13

describe("A05 review R13: export overwrite (T-MCP-21 ext.)", () => {
  it("T-MCP-36 overwrite resets the mode to 0600, removes a stale .ATTRIBUTION.txt, and checks the sidecar before writing the file", async () => {
    const h = harness();
    await h.seed(seedPipeline);
    await h.connect();
    const file = path.join(h.dir, "exports", "p.csv");
    const sidecar = `${file}.ATTRIBUTION.txt`;
    await h.ok("export", { what: "prospects_csv", filename: "p.csv" });
    expect(existsSync(sidecar)).toBe(true);
    if (POSIX) chmodSync(file, 0o644);
    await h.ok("export", { what: "prospects_csv", filename: "p.csv", overwrite: true });
    if (POSIX) expect(statSync(file).mode & 0o777).toBe(0o600);
    // the new export carries no OpenStreetMap value: the old notice must not stay beside it
    const plain = await h.ok("export", { what: "prospects_csv", filename: "p.csv", overwrite: true, excludeOsm: true });
    expect(plain.data.attributionFile).toBeNull();
    expect(existsSync(sidecar)).toBe(false);
    // a link in the sidecar's place: refused before the main file is touched
    const before = readFileSync(file, "utf8");
    const elsewhere = path.join(h.base, "elsewhere.txt");
    writeFileSync(elsewhere, "keep me");
    symlinkSync(elsewhere, sidecar);
    const r = await h.call("export", { what: "prospects_csv", filename: "p.csv", overwrite: true });
    expect(r.error).toMatchObject({ kind: "conflict" });
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(readFileSync(elsewhere, "utf8")).toBe("keep me");
  });
});

// ---------------------------------------------------------------- R14

describe("A05 review R14: a fatal error closes the shell", () => {
  it("T-MCP-37 the handler prints one fixed line (no message), closes the shell, then exits 1; a hanging close is bounded", async () => {
    const run = (await import("../../src/mcp/run.js")) as unknown as {
      fatalHandler: (
        close: () => Promise<void>,
        out: { write(s: string): unknown; exit(code: number): void },
        timeoutMs?: number,
      ) => (e: unknown) => Promise<void>;
    };
    expect(typeof run.fatalHandler).toBe("function");
    const events: string[] = [];
    const out = {
      write: (s: string) => events.push(`write ${s.trim()}`),
      exit: (c: number) => events.push(`exit ${c}`),
    };
    const handle = run.fatalHandler(async () => {
      await sleep(10);
      events.push("closed");
    }, out);
    const err = new TypeError("boom: pat@bakery.example");
    await Promise.all([handle(err), handle(new Error("second"))]);
    expect(events).toEqual([
      "write customer-finder mcp: fatal error (TypeError) — the server stopped",
      "closed",
      "exit 1",
    ]);
    expect(events.join(" ")).not.toContain("pat@bakery.example");
    // a close that never settles: the process still exits after the bound
    const hung: string[] = [];
    await run.fatalHandler(
      () => new Promise(() => undefined),
      {
        write: () => undefined,
        exit: (c) => hung.push(`exit ${c}`),
      },
      30,
    )(new Error("x"));
    expect(hung).toEqual(["exit 1"]);
    // the real server: a shell closed this way releases the lock (the same close as stdin EOF, T-MCP-07)
    const h = harness();
    await h.connect();
    await h.call("notes_append", { items: [{ id: 1, text: "x" }] });
    const shell = h.handle?.shell;
    await run.fatalHandler(() => h.handle?.close() ?? Promise.resolve(), {
      write: () => undefined,
      exit: () => undefined,
    })(new Error("x"));
    expect(shell?.closed).toBe(true);
    expect(existsSync(dataPaths(h.dir).instanceLock)).toBe(false);
  });
});

// ---------------------------------------------------------------- R16

describe("A05 review R16: merge dryRun reports busy like the real merge", () => {
  it("T-MCP-38 an operation of this process on the prospect (write slot) makes the dry run and the merge operation_busy", async () => {
    const h = harness();
    const ids = await h.seed(seedPipeline);
    await h.connect();
    const shell = h.handle?.shell;
    if (!shell) throw new Error("no shell");
    const lease = await shell.slot.acquire();
    let finish: () => void = () => undefined;
    const op = lease.app.ops.start(
      "find_contacts",
      () =>
        new Promise<OperationResult<unknown>>((resolve) => {
          finish = () => resolve({ report: { status: "succeeded", counts: {}, steps: [], warnings: [] } });
        }),
      { locks: [prospectLock(ids.osm)] },
    );
    cleanup.push(async () => {
      finish();
      await op.done;
      await lease.release();
    });
    const pair = { items: [{ keepId: ids.manual, mergeId: ids.osm }] };
    const dry = await h.ok("prospects_merge", { ...pair, dryRun: true });
    const real = await h.ok("prospects_merge", pair);
    const errOf = (r: ToolCall) => (r.data.results as { error?: Item }[])[0]?.error;
    expect(errOf(dry)).toMatchObject({ kind: "operation_busy", exitCode: 4 });
    expect(errOf(dry)).toEqual(errOf(real));
    finish();
    await op.done;
    // free again: the dry run reports the merge
    expect((await h.ok("prospects_merge", { ...pair, dryRun: true })).data.succeeded).toBe(1);
  });
});

// ---------------------------------------------------------------- R18

describe("A05 review R18: error envelopes carry untrusted pointers", () => {
  it("T-MCP-39 an argument error points at its message and field messages; an operation error at its details", async () => {
    const h = harness();
    await h.connect({ egress: "allow" });
    const v = await h.call("prospects_get", { ids: [] });
    expect(v.sc).toMatchObject({ ok: false, untrusted: ["/message", "/fields/*/message"] });
    const nf = await h.call("operation_get", { operationId: "op_nope" });
    expect(nf.sc.untrusted).toEqual(["/message"]);
    // an operation that failed with fetched / provider text: details (the operation state) is untrusted too
    const g = await h.call("geocode", { planToken: await h.planToken(GEOCODE) });
    expect(g.isError).toBe(true);
    expect(g.sc.untrusted).toEqual(["/message", "/details"]);
    expect(g.text).toContain('"untrusted":["/message","/details"]');
  });
});
