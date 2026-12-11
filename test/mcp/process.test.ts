// A05 MS21b/MS21c/MS21d — the MCP server as a real process (spec-M51; §3, §11 T8): T-MCP-03 (built `dist/mcp/main.js`:
// stdout carries JSON-RPC only across every read, local write and (token-less) egress tool — even when other code
// writes to console.log / console.info / process.stdout — and stderr has the one start line and no personal data), a
// spawned discover in both protocol eras (T-MCP-01 smoke; the stdio contract T-MCP-23 / -24 is contract.test.ts),
// shutdown on stdin EOF / SIGTERM (exit 0, lock released), `--egress` usage errors (exit 2) and `customer-finder mcp`
// spawning the server with inherited stdio.
// The data directory is a temp dir whose stored config selects the file secret backend first, so the child never
// probes the developer's OS keychain.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import type { JSONRPCMessage, Transport } from "@modelcontextprotocol/server";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app/container.js";
import { type BuiltDist, buildDist } from "../testkit/build-dist.js";
import {
  everyWriteCall,
  importableTmpdir,
  MCP_SECRET,
  runWriteSequence,
  type SeededPipeline,
  seedPipeline,
  writeCsvList,
} from "../testkit/mcp.js";
import { MemoryKeyring } from "../testkit/memory-keyring.js";

let dist: BuiltDist;
let mcpMain: string;
beforeAll(() => {
  dist = buildDist();
  mcpMain = path.join(dist.root, "dist/mcp/main.js");
}, 120_000);
afterAll(() => dist?.dispose());
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

/** A stdio client transport over a child we spawned ourselves, keeping every raw stdout line (T-MCP-03). */
class RawStdio implements Transport {
  readonly lines: string[] = [];
  stderr = "";
  onmessage?: (m: JSONRPCMessage) => void;
  onclose?: () => void;
  onerror?: (e: Error) => void;
  #buf = "";
  constructor(readonly child: ChildProcess) {
    child.stderr?.on("data", (d) => {
      this.stderr += String(d);
    });
  }
  async start(): Promise<void> {
    this.child.stdout?.on("data", (d) => {
      this.#buf += String(d);
      let i = this.#buf.indexOf("\n");
      while (i >= 0) {
        const line = this.#buf.slice(0, i);
        this.#buf = this.#buf.slice(i + 1);
        this.lines.push(line);
        try {
          this.onmessage?.(JSON.parse(line) as JSONRPCMessage);
        } catch (e) {
          this.onerror?.(e as Error);
        }
        i = this.#buf.indexOf("\n");
      }
    });
    this.child.once("exit", () => this.onclose?.());
  }
  async send(m: JSONRPCMessage): Promise<void> {
    this.child.stdin?.write(`${JSON.stringify(m)}\n`);
  }
  async close(): Promise<void> {
    this.child.stdin?.end();
  }
  /** Bytes after the last newline (a partial / stray write). */
  get rest(): string {
    return this.#buf;
  }
}

async function seededHome(): Promise<string> {
  return (await seededHomeWithIds()).home;
}

async function seededHomeWithIds(): Promise<{ home: string; base: string; ids: SeededPipeline }> {
  const base = mkdtempSync(path.join(importableTmpdir(), "cf-mcp-proc-"));
  cleanup.push(() => rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, "home");
  const app = await createApp({ dataDir: home, access: "write", test: { keyring: new MemoryKeyring() } });
  await app.setSecretBackend("file", { acknowledgePlaintext: true });
  const ids = await seedPipeline(app);
  await app.close();
  return { home, base, ids };
}

function spawnMcp(home: string, args: string[] = [], nodeArgs: string[] = []): { child: ChildProcess; t: RawStdio } {
  const child = spawn(process.execPath, [...nodeArgs, mcpMain, ...args], {
    env: { ...process.env, CUSTOMER_FINDER_HOME: home },
    stdio: ["pipe", "pipe", "pipe"],
  });
  cleanup.push(() => child.kill("SIGKILL"));
  return { child, t: new RawStdio(child) };
}

const exitOf = (child: ChildProcess) =>
  new Promise<number | null>((resolve) => {
    if (child.exitCode !== null) resolve(child.exitCode);
    else child.once("exit", (code) => resolve(code));
  });

/** Code another module runs in the server process after startup: every stdout path it could use. */
const STRAY =
  "data:text/javascript,setTimeout(()=>{console.log('STRAY-LOG');console.info('STRAY-INFO');console.debug('STRAY-DEBUG');process.stdout.write('STRAY-WRITE\\n')},400)";

describe("MS21b MCP server process (dist/mcp/main.js)", () => {
  it("T-MCP-03 stdout carries JSON-RPC only across every read and local write tool; stderr has one start line and no personal data", async () => {
    const { home, base, ids } = await seededHomeWithIds();
    const { child, t } = spawnMcp(home, ["--egress", "allow"], ["--import", STRAY]);
    const client = new Client({ name: "cf-proc", version: "0" }, { versionNegotiation: { mode: "auto" } });
    await client.connect(t);
    expect(client.getProtocolEra()).toBe("modern");
    expect(client.getServerVersion()?.name).toBe("customer-finder");
    await new Promise((r) => setTimeout(r, 500)); // the stray writes have run
    const tools = (await client.listTools()).tools.map((x) => x.name);
    expect(tools).toHaveLength(37);
    const args: Record<string, Record<string, unknown>> = {
      prospects_get: { ids: [1, 2] },
      records_search: { q: "church" },
      coverage: { location: "Emporia, KS" },
      plan: { action: "geocode", text: "Emporia, KS" },
      outreach_brief: { prospectId: 2 },
      operation_get: { operationId: "op_1" },
    };
    for (const name of tools.slice(0, 13)) {
      const r = await client.callTool({ name, arguments: args[name] ?? {} });
      if (name !== "operation_get") expect(r.isError, name).toBeFalsy();
    }
    // MS21c: every local write tool, including a csv_import operation and the export files
    const writes = await runWriteSequence(everyWriteCall(ids, writeCsvList(base, 4)), async (name, a) => {
      const r = await client.callTool({ name, arguments: a });
      return { sc: (r.structuredContent ?? {}) as Record<string, unknown>, isError: r.isError === true };
    });
    for (const { name, r } of writes) expect(r.isError, `${name}: ${JSON.stringify(r.sc).slice(0, 200)}`).toBe(false);
    expect(new Set(writes.map((w) => w.name))).toEqual(new Set(tools.slice(13, 32)));
    // MS21d: the five egress tools without a valid plan token — refused (not_found), nothing sent, stdout clean
    for (const name of tools.slice(32)) {
      const r = await client.callTool({ name, arguments: { planToken: "pln_AAAAAAAAAAAAAAAAAAAAAA" } });
      expect(r.isError, name).toBe(true);
      expect((r.structuredContent as { error: { kind: string } }).error.kind, name).toBe("not_found");
    }
    await client.close();
    expect(await exitOf(child)).toBe(0);
    // every stdout line is one JSON-RPC 2.0 message; nothing else, no partial line
    expect(t.lines.length).toBeGreaterThan(14 + 19 + 5);
    for (const line of t.lines) expect((JSON.parse(line) as { jsonrpc: string }).jsonrpc).toBe("2.0");
    expect(t.rest).toBe("");
    // the stray writes went to stderr
    for (const s of ["STRAY-LOG", "STRAY-INFO", "STRAY-DEBUG", "STRAY-WRITE"]) {
      expect(t.lines.join("\n")).not.toContain(s);
      expect(t.stderr).toContain(s);
    }
    // stderr: the start line (version, data directory, egress mode) and nothing about the data
    const own = t.stderr.split("\n").filter((l) => l && !l.startsWith("STRAY-"));
    expect(own).toEqual([
      expect.stringMatching(
        /^customer-finder \d+\.\d+\.\d+\S* MCP server \(stdio\) — data directory .+, egress allow$/,
      ),
    ]);
    expect(own[0]).toContain(home);
    for (const pd of [
      "Manual Bakery",
      "Pat Baker",
      "pat@bakery.example",
      "Acme Signs",
      "Example Community Church",
      "Sam Agent",
      "CSV Org",
      MCP_SECRET,
    ])
      expect(t.stderr).not.toContain(pd);
    // shutdown released everything: no lock left behind
    expect(existsSync(path.join(home, "instance.lock"))).toBe(false);
  }, 60_000);

  it("a 2025-era client (initialize) is served by the same process; SIGTERM (POSIX) / stdin EOF (Windows) exits 0", async () => {
    const home = await seededHome();
    const { child, t } = spawnMcp(home);
    const client = new Client({ name: "cf-proc", version: "0" }, { versionNegotiation: { mode: "legacy" } });
    await client.connect(t);
    expect(client.getProtocolEra()).toBe("legacy");
    expect(client.getServerCapabilities()).toEqual({ tools: { listChanged: false } });
    const s = await client.callTool({ name: "app_status", arguments: {} });
    expect((s.structuredContent as { data: { protocolEra: string; egressMode: string } }).data).toMatchObject({
      protocolEra: "legacy",
      egressMode: "ask",
    });
    // Windows has no catchable SIGTERM (`kill()` terminates the process, exit code null — CI run 41357246157); there
    // the portable shutdown a client uses is stdin EOF
    if (process.platform === "win32") child.stdin?.end();
    else child.kill("SIGTERM");
    expect(await exitOf(child)).toBe(0);
    for (const line of t.lines) expect((JSON.parse(line) as { jsonrpc: string }).jsonrpc).toBe("2.0");
  }, 60_000);

  it("--egress validation: an invalid mode is a usage error on stderr (exit 2) before anything opens", async () => {
    const base = mkdtempSync(path.join(importableTmpdir(), "cf-mcp-proc-"));
    cleanup.push(() => rmSync(base, { recursive: true, force: true }));
    const home = path.join(base, "home");
    for (const args of [["--egress", "sometimes"], ["--bogus"], ["positional"]]) {
      const { child, t } = spawnMcp(home, args);
      await t.start();
      expect(await exitOf(child), args.join(" ")).toBe(2);
      expect(t.lines).toEqual([]);
      expect(t.stderr).toContain("Usage: customer-finder mcp [--egress ask|allow|off]");
    }
    expect(existsSync(home)).toBe(false);
  }, 60_000);

  it("`customer-finder mcp` spawns the server with inherited stdio and passes its exit code", async () => {
    const home = await seededHome();
    const child = spawn(process.execPath, [dist.main, "mcp", "--egress", "off"], {
      env: { ...process.env, CUSTOMER_FINDER_HOME: home },
      stdio: ["pipe", "pipe", "pipe"],
    });
    cleanup.push(() => child.kill("SIGKILL"));
    const t = new RawStdio(child);
    const client = new Client({ name: "cf-proc", version: "0" }, { versionNegotiation: { mode: "auto" } });
    await client.connect(t);
    const s = await client.callTool({ name: "app_status", arguments: {} });
    expect((s.structuredContent as { data: { egressMode: string; dataDir: string } }).data).toMatchObject({
      egressMode: "off",
      dataDir: home,
    });
    await client.close();
    expect(await exitOf(child)).toBe(0);
    for (const line of t.lines) expect((JSON.parse(line) as { jsonrpc: string }).jsonrpc).toBe("2.0");
    // the CLI's own usage error for a bad mode (exit 2), without spawning the server
    const bad = spawn(process.execPath, [dist.main, "mcp", "--egress", "maybe"], {
      env: { ...process.env, CUSTOMER_FINDER_HOME: home },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let err = "";
    bad.stderr?.on("data", (d) => {
      err += String(d);
    });
    expect(await exitOf(bad)).toBe(2);
    expect(err).toContain("--egress must be ask, allow or off");
  }, 60_000);
});
