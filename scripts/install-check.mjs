#!/usr/bin/env node
// T-REL-02 install check (spec §Acceptance Scenarios; MS16). Needs the npm registry, so it is NOT part of the test
// suite (tests never touch the internet): run it after `pnpm build` locally or in the CI `install-check` job.
//
//   node scripts/install-check.mjs
//
// 1. `pnpm pack` the built package into a temp dir.
// 2. `npm install --global --prefix <temp>` the tarball with `--foreground-scripts`, so every lifecycle script that
//    runs is visible; asserts no compiler / node-gyp ran. Under npm only the known no-op scripts of `protobufjs` and
//    `@google/genai` may run; under pnpm no dependency script runs at all (allowBuilds, T-ARCH-08).
// 3. `customer-finder --version` from the installed bin equals package.json's version.
// 4. (A05 §12) `customer-finder mcp` from the installed bin, over a raw JSON-RPC exchange on stdio (not the dev SDK
//    client, which a global install does not have), once per protocol era: 2026-07-28 `server/discover` + `tools/list`
//    with the `_meta` envelope, and 2025-era `initialize` + `notifications/initialized` + `tools/list`. serverInfo is
//    `customer-finder` at package.json's version, the list has the 37 tools (incl. `plan` and `geocode`), every
//    stdout line is JSON-RPC, and closing stdin ends the server with exit 0.
// 5. `customer-finder serve --no-open` in a temp data dir: the printed launch link answers 303 with the session
//    cookie, then `GET /api/v1/session` with that cookie answers 200; SIGTERM stops it.
// The temp data dirs of steps 4 and 5 select the file secret backend first, through the installed package's own
// container with an in-memory keyring (the tests' seam), so the check never probes or writes the OS keychain.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = path.resolve(import.meta.dirname, "..");
const WIN = process.platform === "win32";
const version = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
const work = mkdtempSync(path.join(tmpdir(), "cf-install-check-"));
const log = (m) => console.log(`[install-check] ${m}`);

function run(cmd, args, opts = {}) {
  return execFileSync(WIN && !/\.(exe|cmd)$/i.test(cmd) ? `${cmd}.cmd` : cmd, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    shell: WIN,
    maxBuffer: 64 * 1024 * 1024,
    ...opts,
  });
}

function get(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      res.resume();
      res.on("end", () => resolve(res));
    });
    req.on("error", reject);
  });
}

/** The tools a fresh install must list (A05 §8: 13 read + 19 local write + 5 egress) and the modern revision. */
const MCP_TOOL_COUNT = 37;
const MODERN = "2026-07-28";
const META = {
  "io.modelcontextprotocol/protocolVersion": MODERN,
  "io.modelcontextprotocol/clientInfo": { name: "install-check", version },
  "io.modelcontextprotocol/clientCapabilities": {},
};

/**
 * A fresh data dir whose stored config selects the file secret backend. Runs in a child node process (so this
 * process never loads the installed native modules) through the installed package's `createApp` with an in-memory
 * keyring: nothing touches the OS keychain.
 */
function fileBackendHome(pkgDir, home) {
  const container = pathToFileURL(path.join(pkgDir, "dist", "app", "container.js")).href;
  const script = `
    const { createApp } = await import(process.env.CF_CONTAINER_URL);
    const mem = new Map();
    const key = (s, a) => s + "\\n" + a;
    const keyring = {
      get: (s, a) => mem.get(key(s, a)) ?? null,
      set: (s, a, v) => void mem.set(key(s, a), v),
      delete: (s, a) => mem.delete(key(s, a)),
      accounts: (s) => [...mem.keys()].filter((k) => k.startsWith(key(s, ""))).map((k) => k.slice(key(s, "").length)),
    };
    const app = await createApp({ dataDir: process.env.CF_SEED_HOME, access: "write", test: { keyring } });
    await app.setSecretBackend("file", { acknowledgePlaintext: true });
    await app.close();`;
  execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, CF_CONTAINER_URL: container, CF_SEED_HOME: home },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** A raw newline-delimited JSON-RPC client over the installed `customer-finder mcp`'s stdio. */
function mcpProcess(bin, home) {
  const proc = spawn(bin, ["mcp"], {
    env: { ...process.env, CUSTOMER_FINDER_HOME: home },
    stdio: ["pipe", "pipe", "pipe"],
    shell: WIN,
  });
  const pending = new Map();
  const lines = [];
  let buf = "";
  let stderr = "";
  let next = 1;
  proc.stderr.on("data", (d) => {
    stderr += d;
  });
  proc.stdout.on("data", (d) => {
    buf += d;
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const line = buf.slice(0, i).replace(/\r$/, "");
      buf = buf.slice(i + 1);
      if (line === "") continue;
      lines.push(line);
      let msg = null;
      try {
        msg = JSON.parse(line);
      } catch {
        continue; // reported below: every stdout line must be JSON-RPC
      }
      if (msg && typeof msg.id === "number" && pending.has(msg.id)) pending.get(msg.id)(msg);
    }
  });
  const exited = new Promise((resolve) => proc.on("exit", (code) => resolve(code)));
  const send = (m) => proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
  return {
    proc,
    lines,
    stderr: () => stderr,
    notify: (method, params) => send(params === undefined ? { method } : { method, params }),
    request(method, params) {
      const id = next++;
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`no answer to ${method} within 60 s; stderr:\n${stderr}`)), 60_000);
        pending.set(id, (m) => {
          clearTimeout(t);
          if (m.error) reject(new Error(`${method} → JSON-RPC error ${JSON.stringify(m.error)}`));
          else resolve(m.result);
        });
        send({ id, method, params });
      });
    },
    /** Closes stdin (the client went away) and returns the exit code. */
    async end() {
      proc.stdin.end();
      const code = await Promise.race([exited, new Promise((r) => setTimeout(() => r("timeout"), 15_000))]);
      if (code === "timeout") proc.kill("SIGKILL");
      return code;
    },
  };
}

function checkTools(era, result) {
  const names = (result?.tools ?? []).map((t) => t.name);
  if (names.length !== MCP_TOOL_COUNT || new Set(names).size !== names.length) {
    throw new Error(
      `${era} tools/list: ${names.length} tools, expected ${MCP_TOOL_COUNT} distinct: ${names.join(", ")}`,
    );
  }
  for (const n of ["plan", "geocode", "prospects_list", "contacts_add", "outreach_save"]) {
    if (!names.includes(n)) throw new Error(`${era} tools/list lacks ${n}`);
  }
  return names;
}

async function mcpStep(bin, home, era) {
  const rpc = mcpProcess(bin, home);
  try {
    let info;
    let tools;
    if (era === "modern") {
      const d = await rpc.request("server/discover", { _meta: META });
      if (!(d?.supportedVersions ?? []).includes(MODERN)) {
        throw new Error(`server/discover: supportedVersions ${JSON.stringify(d?.supportedVersions)}`);
      }
      info = d?._meta?.["io.modelcontextprotocol/serverInfo"] ?? d?.serverInfo;
      if (!d?.capabilities?.tools) throw new Error(`server/discover: no tools capability ${JSON.stringify(d)}`);
      tools = await rpc.request("tools/list", { _meta: META });
    } else {
      const r = await rpc.request("initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "install-check", version },
      });
      info = r?.serverInfo;
      if (!r?.capabilities?.tools) throw new Error(`initialize: no tools capability ${JSON.stringify(r)}`);
      rpc.notify("notifications/initialized");
      tools = await rpc.request("tools/list", {});
    }
    if (info?.name !== "customer-finder" || info?.version !== version) {
      throw new Error(`${era}: serverInfo ${JSON.stringify(info)}, expected customer-finder ${version}`);
    }
    const names = checkTools(era, tools);
    const code = await rpc.end();
    if (code !== 0) throw new Error(`${era}: exit ${code} after stdin closed; stderr:\n${rpc.stderr()}`);
    const notRpc = rpc.lines.filter((l) => {
      try {
        return JSON.parse(l).jsonrpc !== "2.0";
      } catch {
        return true;
      }
    });
    if (notRpc.length) throw new Error(`${era}: non-JSON-RPC on stdout: ${notRpc.slice(0, 3).join(" | ")}`);
    if (!/MCP server \(stdio\)/.test(rpc.stderr())) throw new Error(`${era}: no start line on stderr: ${rpc.stderr()}`);
    return { names, stdoutLines: rpc.lines.length };
  } finally {
    if (rpc.proc.exitCode === null) {
      if (WIN) execFileSync("taskkill", ["/pid", String(rpc.proc.pid), "/T", "/F"], { stdio: "ignore" });
      else rpc.proc.kill("SIGKILL");
    }
  }
}

let child = null;
try {
  // 1. pack
  run("corepack", ["pnpm@12.9.1", "pack", "--pack-destination", work], { cwd: ROOT });
  const tgz = readdirSync(work).find((f) => f.endsWith(".tgz"));
  if (!tgz) throw new Error("pnpm pack produced no tarball");
  log(`packed ${tgz}`);

  // 2. clean install of the tarball (fresh prefix, fresh cache of nothing but the registry)
  const prefix = path.join(work, "prefix");
  const out = run(
    "npm",
    [
      "install",
      "--global",
      "--prefix",
      prefix,
      "--foreground-scripts",
      "--no-audit",
      "--no-fund",
      "--loglevel",
      "info",
      path.join(work, tgz),
    ],
    { env: { ...process.env, npm_config_update_notifier: "false" } },
  );
  const compiled = /node-gyp|gyp info|g\+\+|cc1plus|cl\.exe|make: Entering/i.test(out);
  if (compiled) throw new Error(`a native compilation ran during install:\n${out.slice(-4000)}`);
  const scripts = [...out.matchAll(/^> (\S+?)@[\d.]+ (preinstall|install|postinstall)/gm)].map(
    (m) => `${m[1]} ${m[2]}`,
  );
  const unexpected = scripts.filter((s) => !/^(protobufjs|@google\/genai) /.test(s));
  if (unexpected.length) throw new Error(`unexpected lifecycle scripts ran: ${unexpected.join(", ")}`);
  log(`installed; lifecycle scripts that ran under npm: ${scripts.length ? scripts.join(", ") : "none"}`);

  // 3. --version
  const bin = WIN ? path.join(prefix, "customer-finder.cmd") : path.join(prefix, "bin", "customer-finder");
  const v = run(bin, ["--version"]).trim();
  if (v !== version) throw new Error(`--version printed ${JSON.stringify(v)}, expected ${version}`);
  log(`customer-finder --version → ${v}`);

  // the installed package (npm's global layout under --prefix)
  const pkgDir = WIN
    ? path.join(prefix, "node_modules", "customer-finder")
    : path.join(prefix, "lib", "node_modules", "customer-finder");
  if (!existsSync(path.join(pkgDir, "dist", "mcp", "main.js"))) throw new Error(`no installed package at ${pkgDir}`);

  // 4. mcp over stdio, both protocol eras (raw JSON-RPC)
  const mcpHome = path.join(work, "home-mcp");
  fileBackendHome(pkgDir, mcpHome);
  for (const era of ["modern", "legacy"]) {
    const r = await mcpStep(bin, mcpHome, era);
    log(
      `mcp (${era === "modern" ? `${MODERN} server/discover` : "2025-era initialize"}): serverInfo customer-finder ${version}, ` +
        `tools/list ${r.names.length} tools incl. plan + geocode, ${r.stdoutLines} JSON-RPC lines on stdout, exit 0 on stdin EOF`,
    );
  }

  // 5. serve --no-open, launch, session
  const home = path.join(work, "home");
  fileBackendHome(pkgDir, home);
  child = spawn(bin, ["serve", "--no-open"], {
    env: { ...process.env, CUSTOMER_FINDER_HOME: home },
    stdio: ["ignore", "pipe", "pipe"],
    shell: WIN,
  });
  let printed = "";
  const launch = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`no launch link within 60 s:\n${printed}`)), 60_000);
    const onData = (d) => {
      printed += d;
      const m = /http:\/\/127\.0\.0\.1:\d+\/launch\?token=[A-Za-z0-9_-]+/.exec(printed);
      if (m) {
        clearTimeout(t);
        resolve(m[0]);
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("exit", (code) => reject(new Error(`serve exited early (${code}):\n${printed}`)));
  });
  const origin = new URL(launch).origin;
  const r1 = await get(launch);
  const cookie = (r1.headers["set-cookie"] ?? []).find((c) => c.startsWith("cf_session="));
  if (r1.statusCode !== 303 || !cookie) throw new Error(`launch answered ${r1.statusCode} without a session cookie`);
  const r2 = await get(`${origin}/api/v1/session`, { cookie: cookie.split(";")[0] });
  if (r2.statusCode !== 200) throw new Error(`/api/v1/session answered ${r2.statusCode}`);
  log(`serve: launch 303 + cf_session, /api/v1/session 200 (${origin})`);
  log("PASS");
} catch (e) {
  console.error(`[install-check] FAIL: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
} finally {
  if (child && child.exitCode === null) {
    const exited = new Promise((resolve) => child.on("exit", resolve));
    // Windows: the bin runs through a shell (.cmd); end the whole tree so the server releases the database file
    if (WIN) execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    else child.kill("SIGTERM");
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5_000))]);
  }
  try {
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  } catch (e) {
    console.warn(`[install-check] could not remove ${work}: ${e instanceof Error ? e.message : String(e)}`);
  }
}
