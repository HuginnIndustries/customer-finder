// spec-M19 system adapters (MS12): JSONL logger (rotation 5 × 5 MB, redaction always on, verbose gated), SystemClock,
// RandomIds and the instance lock (its shell test T-CLI-05 is MS13).
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RandomIds, SystemClock } from "../../src/adapters/system/clock.js";
import { acquireInstanceLock, LOCK_FILE } from "../../src/adapters/system/instance-lock.js";
import { JsonlLogger, LOG_FILE, LOG_MAX_BYTES, LOG_MAX_FILES } from "../../src/adapters/system/logger.js";
import { Redactor } from "../../src/domain/redact/index.js";
import { FakeClock } from "../testkit/fake-clock.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function temp(): string {
  const d = mkdtempSync(path.join(tmpdir(), "cf-system-"));
  dirs.push(d);
  return d;
}

describe("system adapters (MS12)", () => {
  it("JSONL logger: one JSON object per line; secrets and credential params redacted everywhere", () => {
    const dir = path.join(temp(), "logs");
    const redactor = new Redactor();
    redactor.register("serper-SENTINEL-0002");
    const log = new JsonlLogger({ dir, redactor, clock: new FakeClock(), verbose: () => false });
    log.error("search failed serper-SENTINEL-0002", {
      url: "https://serpapi.com/search.json?q=x&api_key=serpapi-SENTINEL-0003",
      status: 401,
      ok: false,
      missing: undefined,
    });
    log.info("plain");
    const text = readFileSync(path.join(dir, LOG_FILE), "utf8");
    expect(text).not.toMatch(/SENTINEL/);
    const lines = text
      .trimEnd()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(lines).toEqual([
      {
        at: "2026-10-06T08:00:00.000Z",
        level: "error",
        event: "search failed ***",
        url: "https://serpapi.com/search.json?q=x&api_key=***",
        status: 401,
        ok: false,
      },
      { at: "2026-10-06T08:00:00.000Z", level: "info", event: "plain" },
    ]);
    if (process.platform !== "win32") expect(statSync(path.join(dir, LOG_FILE)).mode & 0o777).toBe(0o600);
  });

  it("verbose lines (personal data) are written only while privacy.verboseLog is on (read per call)", () => {
    const dir = path.join(temp(), "logs");
    let verbose = false;
    const log = new JsonlLogger({ dir, redactor: new Redactor(), clock: new FakeClock(), verbose: () => verbose });
    log.verbose("page text", { name: "Pat Example", email: "pat@school.example" });
    verbose = true;
    log.verbose("page text", { name: "Pat Example" });
    const text = readFileSync(path.join(dir, LOG_FILE), "utf8");
    expect(text.trimEnd().split("\n")).toHaveLength(1);
    expect(text).toContain('"level":"verbose"');
    expect(text).not.toContain("pat@school.example");
  });

  it("rotation: at most 5 files of at most maxBytes each; the newest lines stay in the live file", () => {
    expect([LOG_MAX_BYTES, LOG_MAX_FILES]).toEqual([5 * 1024 * 1024, 5]);
    const dir = path.join(temp(), "logs");
    const log = new JsonlLogger({
      dir,
      redactor: new Redactor(),
      clock: new FakeClock(),
      verbose: () => false,
      maxBytes: 500,
    });
    for (let i = 0; i < 200; i++) log.info(`line ${String(i).padStart(3, "0")}`, { pad: "x".repeat(40) });
    const files = readdirSync(dir).sort();
    expect(files).toEqual([LOG_FILE, `${LOG_FILE}.1`, `${LOG_FILE}.2`, `${LOG_FILE}.3`, `${LOG_FILE}.4`]);
    for (const f of files) expect(statSync(path.join(dir, f)).size).toBeLessThanOrEqual(500);
    expect(readFileSync(path.join(dir, LOG_FILE), "utf8")).toContain("line 199");
    expect(readFileSync(path.join(dir, `${LOG_FILE}.1`), "utf8")).not.toContain("line 199");
    // a logger opened on an existing file continues its size accounting
    const again = new JsonlLogger({
      dir,
      redactor: new Redactor(),
      clock: new FakeClock(),
      verbose: () => false,
      maxBytes: 500,
    });
    for (let i = 0; i < 20; i++) again.info("more", { pad: "y".repeat(40) });
    for (const f of readdirSync(dir)) expect(statSync(path.join(dir, f)).size).toBeLessThanOrEqual(500);
    expect(readdirSync(dir)).toHaveLength(5);
  });

  it("a failing log write never throws", () => {
    const root = temp();
    const blocker = path.join(root, "not-a-dir");
    writeFileSync(blocker, "x");
    const log = new JsonlLogger({
      dir: blocker,
      redactor: new Redactor(),
      clock: new FakeClock(),
      verbose: () => true,
    });
    expect(() => log.error("x")).not.toThrow();
  });

  it("SystemClock: ISO-8601 UTC with ms and Z; sleep is cancellable. RandomIds: v4 UUIDs", async () => {
    const c = new SystemClock();
    expect(c.nowIso()).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    const ac = new AbortController();
    const p = c.sleep(60_000, ac.signal);
    ac.abort();
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
    await expect(c.sleep(1)).resolves.toBeUndefined();
    const ids = new RandomIds();
    const a = ids.uuid();
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(ids.uuid()).not.toBe(a);
  });

  it("instance lock: exclusive; a live holder is reported; a stale lock is taken over; release removes it", () => {
    const dir = temp();
    const a = acquireInstanceLock(dir, {
      mode: "serve",
      nowIso: "2026-10-06T08:00:00.000Z",
      pid: 1111,
      isAlive: () => true,
    });
    expect(a.ok).toBe(true);
    const b = acquireInstanceLock(dir, { mode: "cli", nowIso: "x", pid: 2222, isAlive: (pid) => pid === 1111 });
    expect(b).toEqual({ ok: false, holder: { pid: 1111, startedAt: "2026-10-06T08:00:00.000Z", mode: "serve" } });
    // holder 1111 died: 2222 takes over
    const c = acquireInstanceLock(dir, { mode: "cli", nowIso: "y", pid: 2222, isAlive: () => false });
    expect(c.ok).toBe(true);
    // 1111's release must not remove 2222's lock
    if (a.ok) a.release();
    expect(JSON.parse(readFileSync(path.join(dir, LOCK_FILE), "utf8")).pid).toBe(2222);
    if (c.ok) c.release();
    expect(existsSync(path.join(dir, LOCK_FILE))).toBe(false);
    // the real liveness check sees this process
    const d = acquireInstanceLock(dir, { mode: "serve", nowIso: "z" });
    expect(d.ok).toBe(true);
    expect(acquireInstanceLock(dir, { mode: "cli", nowIso: "z", pid: process.pid + 1 }).ok).toBe(false);
    if (d.ok) d.release();
  });
});
