// MS14 with real processes (built dist): `customer-finder serve --no-open` runs the server process. T-SRV-09
// (server.json 0600 with port / URL; removed after SIGTERM; a stale file with a dead pid is ignored by `open` and
// replaced by the next start), T-SRV-13 (SIGTERM during a discovery: operation cancelled, run `cancelled`, lock
// released, exit 0), T-CLI-05 against a real `serve`. The data directory selects the file secret backend first, so no
// child probes the developer's keychain; the only sockets are 127.0.0.1.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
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

interface Proc {
  child: ChildProcess;
  out: () => string;
  err: () => string;
  exit: Promise<number | null>;
}

function run(args: string[], home: string): Proc {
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
  const exit = new Promise<number | null>((resolve) => child.once("exit", (c) => resolve(c)));
  cleanup.push(() => child.kill("SIGKILL"));
  return { child, out: () => out, err: () => err, exit };
}

async function until(cond: () => boolean, what: string, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function seededHome(
  configure?: Parameters<Awaited<ReturnType<typeof createApp>>["settings"]["update"]>[0],
): Promise<string> {
  const home = mkdtempSync(path.join(tmpdir(), "cf-srv-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const app = await createApp({ dataDir: home, access: "write", test: { keyring: new MemoryKeyring() } });
  await app.setSecretBackend("file", { acknowledgePlaintext: true });
  if (configure) app.settings.update(configure);
  await app.close();
  return home;
}

function request(url: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }>((resolve, reject) => {
    const u = new URL(url);
    const req = http.request(
      {
        host: u.hostname,
        port: u.port,
        path: `${u.pathname}${u.search}`,
        method: opts.method ?? "GET",
        headers: { ...opts.headers, ...(opts.body ? { "content-length": String(Buffer.byteLength(opts.body)) } : {}) },
      },
      (res) => {
        let text = "";
        res.on("data", (d) => {
          text += String(d);
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
      },
    );
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

async function startServe(home: string): Promise<{ p: Proc; info: { pid: number; port: number; launchUrl: string } }> {
  const p = run(["serve", "--no-open"], home);
  await until(() => p.out().includes("customer-finder is running"), "the launch line");
  const info = JSON.parse(readFileSync(path.join(home, "server.json"), "utf8")) as {
    pid: number;
    port: number;
    launchUrl: string;
  };
  return { p, info };
}

describe.skipIf(process.platform === "win32")("MS14 server process", () => {
  it("T-SRV-09 server.json 0600 while running, removed after SIGTERM; T-CLI-05 against a real serve; `open` prints the URL", async () => {
    const home = await seededHome();
    const { p, info } = await startServe(home);
    const file = path.join(home, "server.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(info.launchUrl).toBe(
      `http://127.0.0.1:${info.port}/launch?token=${new URL(info.launchUrl).searchParams.get("token")}`,
    );
    expect(p.out()).toContain(info.launchUrl);
    const open = run(["open", "--no-open"], home);
    expect(await open.exit).toBe(0);
    expect(open.out().trim()).toBe(info.launchUrl);
    const busy = run(["note", "1", "hello"], home);
    expect(await busy.exit).toBe(4);
    expect(busy.err()).toContain(
      `customer-finder serve (pid ${info.pid}) holds the data directory — stop it or use the web app`,
    );
    const list = run(["list", "--json"], home);
    expect(await list.exit).toBe(0);
    p.child.kill("SIGTERM");
    expect(await p.exit).toBe(0);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(path.join(home, "instance.lock"))).toBe(false);
  });

  it("T-SRV-09 a stale server.json (dead pid) is ignored by `open` and replaced by the next start", async () => {
    const home = await seededHome();
    const file = path.join(home, "server.json");
    writeFileSync(
      file,
      JSON.stringify({ pid: 2_147_483_000, port: 1, launchUrl: "http://127.0.0.1:1/launch?token=old", startedAt: "x" }),
      {
        mode: 0o600,
      },
    );
    const open = run(["open", "--no-open"], home);
    expect(await open.exit).toBe(1);
    expect(open.err()).toContain("not running");
    const { p, info } = await startServe(home);
    expect(info.pid).not.toBe(2_147_483_000);
    expect(info.launchUrl).not.toContain("token=old");
    p.child.kill("SIGTERM");
    expect(await p.exit).toBe(0);
  });

  it("T-SRV-13 SIGTERM during a discovery: operation cancelled, run cancelled, lock released, exit 0", async () => {
    const silent = await silentTcp();
    cleanup.push(() => silent.close());
    const home = await seededHome((c) => {
      c.osm.overpass.mode = "custom";
      c.osm.overpass.endpoint = `http://127.0.0.1:${silent.port}/api/interpreter`;
    });
    const seed = await createApp({ dataDir: home, access: "write", test: { keyring: new MemoryKeyring() } });
    seed.store.repos.sources.setEnabled("osm_overpass", true);
    await seed.close();
    const { p, info } = await startServe(home);
    const launch = await request(info.launchUrl);
    expect(launch.status).toBe(303);
    const cookie = String(launch.headers["set-cookie"]?.[0]).split(";")[0] as string;
    const origin = `http://127.0.0.1:${info.port}`;
    const csrf = (
      JSON.parse((await request(`${origin}/api/v1/session`, { headers: { cookie } })).text) as { csrfToken: string }
    ).csrfToken;
    const resolved = {
      osm_type: "relation",
      osm_id: 123,
      display_name: "Emporia, Lyon County, Kansas, United States",
      lat: 38.4,
      lon: -96.18,
      short_name: "Emporia, Kansas, US",
      boundingbox: [38.36, 38.45, -96.25, -96.13],
      state_code: "KS",
    };
    const run1 = await request(`${origin}/api/v1/discovery/runs`, {
      method: "POST",
      headers: { cookie, "x-csrf-token": csrf, "content-type": "application/json" },
      body: JSON.stringify({ location: "Emporia", resolved, types: ["school"], confirm: true }),
    });
    expect(run1.status, run1.text).toBe(202);
    await new Promise((r) => setTimeout(r, 300));
    p.child.kill("SIGTERM");
    expect(await p.exit).toBe(0);
    expect(existsSync(path.join(home, "instance.lock"))).toBe(false);
    expect(existsSync(path.join(home, "server.json"))).toBe(false);
    const after = await createApp({ dataDir: home, access: "read", test: { keyring: new MemoryKeyring() } });
    try {
      const runs = after.discovery.history(5);
      expect(runs.map((r) => [r.mode, r.status])).toEqual([["sources", "cancelled"]]);
    } finally {
      await after.close();
    }
  });
});
