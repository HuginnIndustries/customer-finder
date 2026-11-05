// PR #2 second-review follow-ups (Q2-1 … Q2-3) at the MCP boundary — the in-process harness (the real shell, the SDK
// client over an in-memory pair; no network). The ids continue the A05 table:
// - T-MCP-50 (Q2-1) a phone edit that changes only the letters of a vanity number unverifies the contact; a
//   formatting-only edit (spacing, punctuation, letter case) keeps `verified`;
// - T-MCP-51 (Q2-2, D081) csv_import opens the file once and reads what it checked: a final component swapped for a
//   link, or a directory on the path swapped for a link, after the check is refused or reads the checked file — never
//   the swapped-in target; a hard-linked file is refused; a normal file still previews and imports;
// - T-MCP-52 (Q2-3) no existence oracle through a link inside a listed folder: a missing and an existing file behind
//   a directory link that leads out, or a dangling and a live file link that lead out, get the same refusal.
// The swap is the attacker's rename, run from a hook on the `node:fs` call that comes right before the read (patched
// on the module object and synced to its ES-module exports, which the code under test imports). The tests use
// literals, not the fix's new exports, so they fail on 54af5c7 on the behaviour, not on an import.
import fs, { linkSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { McpHarness, seedPipeline, type ToolCall } from "../testkit/mcp.js";

type Item = Record<string, unknown>;

const live: McpHarness[] = [];
const restore: (() => void)[] = [];
afterEach(async () => {
  for (const f of restore.splice(0).reverse()) f();
  for (const h of live.splice(0)) await h.dispose();
});
function harness(): McpHarness {
  const h = new McpHarness();
  live.push(h);
  return h;
}

const PASSWORDS =
  "name,url,username,password,note\nbank.example,https://bank.example/login,jdoe,Tr0ub4dor&3xyz,\n" +
  "mail.example,https://mail.example/,jdoe,correct-horse-battery,\n";
const LIST = "name,website,city,state,zip\nListed Org,https://listed-org.example/,Emporia,KS,66801\n";

type FsName = "open" | "openSync" | "lstatSync" | "statSync" | "realpathSync.native";

/**
 * Runs `swap` once, right before the `nth` (default first) call of one of `names` whose path argument is `target` (or,
 * with `when: "after"`, right after that call returned), then lets the call through. Returns whether it fired (the
 * race really happened: not an inert fixture). Restored after each test.
 */
function raceOn(
  names: FsName[],
  target: string,
  swap: () => void,
  when: "before" | "after" = "before",
  nth = 1,
): () => boolean {
  const mod = fs as unknown as Record<string, (...a: unknown[]) => unknown>;
  const native = fs.realpathSync as unknown as Record<string, (...a: unknown[]) => unknown>;
  // `realpathSync.native` is a property of the shared `realpathSync` function object: patched in place
  const host = (n: FsName) => (n === "realpathSync.native" ? native : mod);
  const key = (n: FsName) => (n === "realpathSync.native" ? "native" : n);
  const saved = names.map((n) => [n, host(n)[key(n)] as (...a: unknown[]) => unknown] as const);
  let calls = 0;
  let fired = false;
  for (const [n, orig] of saved) {
    host(n)[key(n)] = function (this: unknown, ...args: unknown[]) {
      const hit = !fired && String(args[0]) === target && ++calls === nth;
      if (hit) fired = true;
      if (hit && when === "before") swap();
      const out = orig.apply(this, args);
      if (hit && when === "after") swap();
      return out;
    };
  }
  syncBuiltinESMExports();
  restore.push(() => {
    for (const [n, orig] of saved) host(n)[key(n)] = orig;
    syncBuiltinESMExports();
  });
  return () => fired;
}

/** Refused (validation, on `path`) or the checked file's rows — never a byte of the swapped-in target. */
function expectNeverTheTarget(r: ToolCall, label: string): void {
  const raw = JSON.stringify(r.raw);
  expect(raw, label).not.toContain("Tr0ub4dor");
  expect(raw, label).not.toContain("bank.example");
  if (r.isError) expect(r.error, label).toMatchObject({ kind: "validation", fields: [{ path: "path" }] });
  // a dry run previews the checked rows; an import is an operation over them (the caller checks the rows it created)
  else if (r.data.dryRun === true) expect(raw, label).toContain("Listed Org");
  else expect(r.data.operation, label).toMatchObject({ status: "succeeded" });
}

const names = (h: McpHarness) => async () =>
  ((await h.ok("prospects_list", { limit: 200 })).data.items as Item[]).map((p) => p.name);

// ---------------------------------------------------------------- Q2-1

describe("PR #2 second review Q2-1: a vanity number's letters are part of the phone", () => {
  it("T-MCP-50 contacts_update 1-800-FLOWERS → 1-800-ATTACKR (same digits) unverifies; '1 800 flowers' (spacing, case) keeps verified", async () => {
    const h = harness();
    const ids = await h.seed(async (app) => {
      const s = await seedPipeline(app);
      app.store.repos.contacts.update(s.contactId, { phone: "1-800-FLOWERS", verified: true }, app.clock.nowIso());
      return s;
    });
    await h.connect();
    const update = async (phone: string) =>
      (
        (await h.ok("contacts_update", { items: [{ contactId: ids.contactId, phone }] })).data.results as {
          value: Item;
        }[]
      )[0]?.value;
    // formatting only: the same letters and digits
    expect(await update("1 800 flowers")).toMatchObject({
      phone: "1 800 flowers",
      verified: true,
      updatedVia: "agent",
    });
    // another number with the same digits
    expect(await update("1-800-ATTACKR")).toMatchObject({
      phone: "1-800-ATTACKR",
      verified: false,
      updatedVia: "agent",
    });
  });
});

// ---------------------------------------------------------------- Q2-2

describe("PR #2 second review Q2-2 / D081: csv_import opens the file once and reads what it checked", () => {
  async function listed() {
    const h = harness();
    const lists = path.join(h.base, "lists");
    const downloads = path.join(h.base, "Downloads");
    for (const d of [path.join(lists, "sub"), downloads]) mkdirSync(d, { recursive: true });
    await h.seed((app) => {
      app.settings.update((c) => {
        c.mcp.importDirs = [lists];
      });
    });
    await h.connect();
    const passwords = path.join(downloads, "a.csv");
    writeFileSync(passwords, PASSWORDS);
    return { h, lists, downloads, passwords };
  }

  it("T-MCP-51 the checked file swapped for a link to a file outside right before it is opened: refused or the checked rows, never the target (dry run and import)", async () => {
    const { h, lists, passwords } = await listed();
    const list = names(h);
    for (const dryRun of [true, false]) {
      const file = path.join(lists, `a-${dryRun}.csv`);
      writeFileSync(file, LIST);
      const real = realpathSync.native(file);
      const fired = raceOn(["open", "openSync"], real, () => {
        renameSync(real, `${real}.orig`);
        symlinkSync(passwords, real);
      });
      expectNeverTheTarget(await h.call("csv_import", { path: file, dryRun, waitMs: 20_000 }), `dryRun=${dryRun}`);
      expect(fired(), "the swap happened").toBe(true);
      restore.pop()?.();
    }
    expect(await list()).not.toContain("bank.example");
  });

  it("T-MCP-51 once read, the file is never opened by name again: a swap at a later (stream) open of the path has nothing to race — the checked rows are previewed and imported", async () => {
    const { h, lists, passwords } = await listed();
    for (const dryRun of [true, false]) {
      const file = path.join(lists, `late-${dryRun}.csv`);
      writeFileSync(file, LIST);
      const real = realpathSync.native(file);
      // `open` (callback) is what a read stream by name uses; the checked open is `openSync`
      const fired = raceOn(["open"], real, () => {
        renameSync(real, `${real}.orig`);
        symlinkSync(passwords, real);
      });
      const r = await h.call("csv_import", { path: file, dryRun, type: "business", waitMs: 20_000 });
      expectNeverTheTarget(r, `dryRun=${dryRun}`);
      expect(r.isError, `dryRun=${dryRun}: ${JSON.stringify(r.sc).slice(0, 300)}`).toBe(false);
      expect(fired(), "nothing opened the path by name").toBe(false);
      restore.pop()?.();
    }
    expect(await names(h)()).toContain("Listed Org");
  });

  it("T-MCP-51 swapped right after the folder check, before the file's own stat: refused or the checked rows, never the target", async () => {
    const { h, lists, passwords } = await listed();
    const file = path.join(lists, "b.csv");
    writeFileSync(file, LIST);
    const real = realpathSync.native(file);
    const fired = raceOn(["statSync", "lstatSync"], real, () => {
      renameSync(real, `${real}.orig`);
      symlinkSync(passwords, real);
    });
    const r = await h.call("csv_import", { path: file });
    expectNeverTheTarget(r, "dry run");
    expect(fired(), "the swap happened").toBe(true);
    // 54af5c7 read the target here; the fixed tree says what happened (not "Not a regular file")
    if (r.isError) expect(String(r.error.message)).toMatch(/changed while csv_import was opening it/);
  });

  it("T-MCP-51 a directory on the path swapped for a link to a folder outside holding a file of the same name: refused or the checked rows, never the target (dry run and import)", async () => {
    const { h, lists, downloads } = await listed();
    const list = names(h);
    for (const dryRun of [true, false]) {
      const sub = path.join(lists, "sub");
      const file = path.join(sub, "a.csv");
      writeFileSync(file, LIST);
      const real = realpathSync.native(file);
      const fired = raceOn(["open", "openSync"], real, () => {
        renameSync(sub, `${sub}-orig`);
        symlinkSync(downloads, sub);
      });
      expectNeverTheTarget(await h.call("csv_import", { path: file, dryRun, waitMs: 20_000 }), `dryRun=${dryRun}`);
      expect(fired(), "the swap happened").toBe(true);
      restore.pop()?.();
      rmSync(sub);
      renameSync(`${sub}-orig`, sub);
    }
    expect(await list()).not.toContain("bank.example");
  });

  it("T-MCP-51 a directory on the path swapped for a link while the file is stat'ed and opened, and swapped back right after the open: refused or the checked rows, never the target", async () => {
    const { h, lists, downloads } = await listed();
    const sub = path.join(lists, "sub");
    const file = path.join(sub, "a.csv");
    writeFileSync(file, LIST);
    const real = realpathSync.native(file);
    const swapped = raceOn(["statSync", "lstatSync"], real, () => {
      renameSync(sub, `${sub}-orig`);
      symlinkSync(downloads, sub);
    });
    const back = raceOn(
      ["openSync"],
      real,
      () => {
        rmSync(sub);
        renameSync(`${sub}-orig`, sub);
      },
      "after",
    );
    expectNeverTheTarget(await h.call("csv_import", { path: file }), "dry run");
    expect(swapped(), "the swap happened").toBe(true);
    // 54af5c7 opens asynchronously (no openSync): the swap-back never runs there, the read goes through the link
    if (back()) expect(realpathSync.native(file)).toBe(real);
  });

  // white-box: the hooks follow the fixed tree's order of calls (rule → lstat → open → fstat → the descriptor's path →
  // realpath + lstat again). Each layer alone would be raced here; on Linux the descriptor's own path is the answer
  it.runIf(process.platform === "linux")(
    "T-MCP-51 (Linux) a directory on the path toggled in step with the checks — a link at the stat and the open, the real folder at the second realpath, a link again at the second lstat: refused, never the target",
    async () => {
      const { h, lists, downloads } = await listed();
      const sub = path.join(lists, "sub");
      const file = path.join(sub, "a.csv");
      writeFileSync(file, LIST);
      const real = realpathSync.native(file);
      const toLink = () => {
        renameSync(sub, `${sub}-orig`);
        symlinkSync(downloads, sub);
      };
      const toReal = () => {
        rmSync(sub);
        renameSync(`${sub}-orig`, sub);
      };
      const swapped = raceOn(["statSync", "lstatSync"], real, toLink);
      raceOn(["openSync"], real, toReal, "after");
      // the first realpath of the path is the folder check's; the second one comes after the open
      raceOn(["realpathSync.native"], real, toLink, "after", 2);
      expectNeverTheTarget(await h.call("csv_import", { path: file }), "dry run");
      expect(swapped(), "the swap happened").toBe(true);
    },
  );

  // white-box, every platform: the stat sees the real folder, the open and the second lstat a link — where there is
  // no descriptor path to read (macOS, Windows), the descriptor's identity against the stat is what refuses
  it("T-MCP-51 a directory on the path swapped for a link only for the open and for the second lstat: refused, never the target", async () => {
    const { h, lists, downloads } = await listed();
    const sub = path.join(lists, "sub");
    const file = path.join(sub, "a.csv");
    writeFileSync(file, LIST);
    const real = realpathSync.native(file);
    const toLink = () => {
      renameSync(sub, `${sub}-orig`);
      symlinkSync(downloads, sub);
    };
    const toReal = () => {
      rmSync(sub);
      renameSync(`${sub}-orig`, sub);
    };
    // `open` too: 54af5c7 reads by name through a stream (its read then goes through the link)
    const opened = raceOn(["open", "openSync"], real, toLink);
    raceOn(["openSync"], real, toReal, "after");
    raceOn(["realpathSync.native"], real, toLink, "after", 2);
    expectNeverTheTarget(await h.call("csv_import", { path: file }), "dry run");
    expect(opened(), "the swap happened").toBe(true);
  });

  it("T-MCP-51 a hard link in a listed folder to a file outside is refused (dry run and import), naming hard links; nothing of it is read", async () => {
    const { h, lists, passwords } = await listed();
    const hard = path.join(lists, "hard.csv");
    linkSync(passwords, hard);
    for (const dryRun of [true, false]) {
      const r = await h.call("csv_import", { path: hard, dryRun, waitMs: 20_000 });
      expect(r.isError, `dryRun=${dryRun}: ${JSON.stringify(r.sc).slice(0, 300)}`).toBe(true);
      expect(r.error).toMatchObject({ kind: "validation", fields: [{ path: "path" }] });
      expect(String(r.error.message)).toMatch(/hard link/);
      expect(JSON.stringify(r.raw)).not.toContain("Tr0ub4dor");
    }
    expect(await names(h)()).not.toContain("bank.example");
  });

  it("T-MCP-51 a link as the final component that leads out stays refused; a normal file in the folder still previews and imports", async () => {
    const { h, lists, passwords } = await listed();
    const link = path.join(lists, "link.csv");
    symlinkSync(passwords, link);
    for (const dryRun of [true, false]) {
      const r = await h.call("csv_import", { path: link, dryRun });
      expect(r.error).toMatchObject({ kind: "validation", fields: [{ path: "path" }] });
      expect(JSON.stringify(r.raw)).not.toContain("Tr0ub4dor");
    }
    const file = path.join(lists, "sub", "orgs.csv");
    writeFileSync(file, LIST);
    const dry = await h.ok("csv_import", { path: file });
    expect(dry.data).toMatchObject({ dryRun: true, preview: { fileName: "orgs.csv", bytes: Buffer.byteLength(LIST) } });
    expect(JSON.stringify(dry.data.preview)).toContain("Listed Org");
    const commit = await h.ok("csv_import", { path: file, dryRun: false, type: "business", waitMs: 20_000 });
    expect((commit.data.operation as { status: string; value: { created: number[] } }).status).toBe("succeeded");
    expect((commit.data.operation as { value: { created: number[] } }).value.created).toHaveLength(1);
    expect(await names(h)()).toContain("Listed Org");
  });
});

// ---------------------------------------------------------------- Q2-3

describe("PR #2 second review Q2-3: no existence oracle through a link inside a listed folder", () => {
  it("T-MCP-52 behind a directory link that leads out, a missing and an existing file get the same refusal; so do a dangling and a live file link; a missing file that would lie inside is 'No such file'", async () => {
    const h = harness();
    const lists = path.join(h.base, "lists");
    const realLists = path.join(h.base, "real-lists");
    const symLists = path.join(h.base, "sym-lists");
    const downloads = path.join(h.base, "Downloads");
    for (const d of [lists, realLists, downloads]) mkdirSync(d);
    symlinkSync(realLists, symLists);
    await h.seed((app) => {
      app.settings.update((c) => {
        c.mcp.importDirs = [lists, symLists];
      });
    });
    await h.connect();
    writeFileSync(path.join(downloads, "Chrome Passwords.csv"), PASSWORDS);
    symlinkSync(downloads, path.join(lists, "dirlink"));
    symlinkSync(path.join(downloads, "Chrome Passwords.csv"), path.join(lists, "live.csv"));
    symlinkSync(path.join(downloads, "nothing.csv"), path.join(lists, "dangling.csv"));
    symlinkSync(path.join(lists, "nothing.csv"), path.join(lists, "inner-dangling.csv"));
    const answer = async (p: string) => {
      const r = await h.call("csv_import", { path: p });
      expect(r.isError, p).toBe(true);
      expect(JSON.stringify(r.raw), p).not.toContain("Tr0ub4dor");
      // the refusal minus the path the caller sent (only "No such file" quotes it)
      return JSON.stringify({ message: r.error.message, fields: r.error.fields, details: r.error.details });
    };
    const existing = await answer(path.join(lists, "dirlink", "Chrome Passwords.csv"));
    expect(existing).toContain("mcp.importDirs");
    expect(await answer(path.join(lists, "dirlink", "missing.csv"))).toBe(existing);
    expect(await answer(path.join(lists, "dirlink", "no-dir", "missing.csv"))).toBe(existing);
    expect(await answer(path.join(lists, "live.csv"))).toBe(existing);
    expect(await answer(path.join(lists, "dangling.csv"))).toBe(existing);
    // positive controls: where the file would lie inside a listed folder, it may be named missing
    for (const p of [
      path.join(lists, "gone.csv"),
      path.join(lists, "inner-dangling.csv"),
      path.join(symLists, "gone.csv"),
      path.join(realLists, "gone.csv"),
    ]) {
      expect(await answer(p), p).toContain("No such file");
    }
  });
});
