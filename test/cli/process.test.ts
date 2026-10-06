// The real `customer-finder` entry (built `dist/cli/main.js`) as a child process: version / usage errors without opening the
// app, and T-CLI-03 with a real SIGINT (exit 130 within 2 s). The data directory is a temp dir whose stored config
// selects the file secret backend first, so the child never probes the developer's OS keychain.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app/container.js";
import { type BuiltDist, buildDist } from "../testkit/build-dist.js";
import { MemoryKeyring } from "../testkit/memory-keyring.js";
import { silentTcp } from "../testkit/stub-web-server.js";

let dist: BuiltDist;
beforeAll(() => {
  dist = buildDist();
}, 120_000);
afterAll(() => dist?.dispose());
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

function cli(
  args: string[],
  home: string,
): { child: ChildProcess; done: Promise<{ code: number | null; out: string; err: string }> } {
  const child = spawn(process.execPath, [dist.main, ...args], {
    env: { ...process.env, CUSTOMER_FINDER_HOME: home },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout?.on("data", (d) => {
    out += String(d);
  });
  child.stderr?.on("data", (d) => {
    err += String(d);
  });
  const done = new Promise<{ code: number | null; out: string; err: string }>((resolve) =>
    child.once("exit", (code) => resolve({ code, out, err })),
  );
  cleanup.push(() => child.kill("SIGKILL"));
  return { child, done };
}

function tempHome(): string {
  const d = mkdtempSync(path.join(tmpdir(), "cf-proc-"));
  cleanup.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

describe("MS13 CLI process (src/cli/main.ts)", () => {
  it("--version prints the package version; an unknown flag exits 2 before the app opens", async () => {
    const home = tempHome();
    const v = await cli(["--version"], home).done;
    expect(v.code).toBe(0);
    expect(v.out.trim()).toMatch(/^\d+\.\d+\.\d+/);
    const bad = await cli(["list", "--bogus"], home).done;
    expect(bad.code).toBe(2);
    expect(bad.err).toContain("Unknown option '--bogus'");
  });

  it.skipIf(process.platform === "win32")(
    "T-CLI-03 real SIGINT during an operation → exit 130 within 2 s",
    async () => {
      const home = tempHome();
      const silent = await silentTcp();
      cleanup.push(() => silent.close());
      // seed: file secret backend (no keychain probe in the child) and a Nominatim endpoint that never answers
      const app = await createApp({ dataDir: home, access: "write", test: { keyring: new MemoryKeyring() } });
      await app.setSecretBackend("file", { acknowledgePlaintext: true });
      app.settings.update((c) => {
        c.location.nominatimEndpoint = `http://127.0.0.1:${silent.port}`;
      });
      await app.close();
      const { child, done } = cli(["locate", "Emporia"], home);
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("no disclosure printed")), 15_000);
        child.stderr?.on("data", (d) => {
          if (String(d).includes(`127.0.0.1:${silent.port}`)) {
            clearTimeout(t);
            resolve();
          }
        });
      });
      await new Promise((r) => setTimeout(r, 200));
      const sent = Date.now();
      child.kill("SIGINT");
      const r = await done;
      expect(r.code).toBe(130);
      expect(r.err).not.toContain("ExperimentalWarning");
      expect(Date.now() - sent).toBeLessThan(2_000);
    },
  );
});
