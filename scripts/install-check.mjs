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
// 4. `customer-finder serve --no-open` in a temp data dir: the printed launch link answers 303 with the session
//    cookie, then `GET /api/v1/session` with that cookie answers 200; SIGTERM stops it.
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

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

  // 4. serve --no-open, launch, session
  const home = path.join(work, "home");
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
