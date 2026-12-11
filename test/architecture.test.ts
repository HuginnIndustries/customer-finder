// Architecture and release checks (spec §Acceptance Scenarios, Architecture and release): T-ARCH-01..05, 07, 08.
// T-ARCH-06 (no egress at startup) needs the container and the server and is gated at MS14.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { checkRings, extractImports, type SourceFile } from "./arch/rings.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (p: string) => readFileSync(path.join(ROOT, p), "utf8");
const pkg = JSON.parse(read("package.json")) as {
  name: string;
  license: string;
  engines: { node: string };
  packageManager: string;
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
};

function walk(dir: string, exts: readonly string[]): string[] {
  const abs = path.join(ROOT, dir);
  let entries: string[];
  try {
    entries = readdirSync(abs);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of entries) {
    const rel = `${dir}/${e}`;
    if (statSync(path.join(ROOT, rel)).isDirectory()) out.push(...walk(rel, exts));
    else if (exts.some((x) => e.endsWith(x))) out.push(rel);
  }
  return out;
}

function sourceFiles(): SourceFile[] {
  return [...walk("src", [".ts", ".tsx"]), ...walk("web", [".ts", ".tsx"])].map((p) => ({ path: p, source: read(p) }));
}

/** Locked Stack runtime dependencies (spec §Locked Stack: 12, + the MCP SDK server of A05 D050 = 13; security bumps D083). */
const LOCKED_RUNTIME: Record<string, string> = {
  "@earendil-works/pi-ai": "1.0.4",
  undici: "8.14.1",
  hono: "4.13.24",
  "@hono/node-server": "2.1.11",
  "better-sqlite3": "13.0.3",
  "@napi-rs/keyring": "2.1.0",
  zod: "4.6.7",
  htmlparser2: "12.0.0",
  "ipaddr.js": "2.5.0",
  "osm-pbf-parser-node": "1.1.4",
  "csv-parse": "7.0.3",
  yauzl: "3.4.0",
  "@modelcontextprotocol/server": "2.4.0",
};

describe("architecture (MS0)", () => {
  it("T-ARCH-01 ring rule: no violations in src/ and web/; domain has no node:* import", () => {
    const files = sourceFiles();
    expect(files.length).toBeGreaterThan(0);
    expect(checkRings(files)).toEqual([]);
  });

  it("T-ARCH-01 guard is not vacuous: each rule fires on a planted violation", () => {
    const plant = (p: string, source: string) => checkRings([{ path: p, source }]).map((v) => v.rule);
    expect(plant("src/domain/url/index.ts", 'import { x } from "node:fs";')).toEqual(["domain has no node:* import"]);
    expect(plant("src/domain/url/index.ts", 'import { x } from "undici";')[0]).toMatch(/domain may import only/);
    expect(plant("src/domain/url/index.ts", 'import { x } from "../../ports/llm.js";')[0]).toMatch(
      /domain may import only domain/,
    );
    expect(plant("src/ports/llm.ts", 'import { X } from "../domain/model/index.js";')[0]).toMatch(/types only/);
    expect(plant("src/ports/llm.ts", 'import type { X } from "zod";')[0]).toMatch(/no packages/);
    expect(plant("src/adapters/search/serper.ts", 'import { a } from "../fetch-gate/gate.js";')[0]).toMatch(
      /never import another adapter/,
    );
    expect(plant("src/adapters/search/serper.ts", 'import { a } from "better-sqlite3";')[0]).toMatch(/may not import/);
    expect(plant("src/services/operations.ts", 'import { a } from "./discovery.js";')[0]).toMatch(/strictly lower/);
    expect(plant("src/services/settings.ts", 'import { a } from "./catalogue.js";')[0]).toMatch(/strictly lower/);
    expect(plant("src/services/discovery.ts", 'import { a } from "../adapters/sqlite/db.js";')[0]).toMatch(
      /services may/,
    );
    expect(plant("src/services/discovery.ts", 'import { readFile } from "node:fs/promises";')[0]).toMatch(
      /must not import/,
    );
    expect(plant("src/cli/main.ts", 'import { a } from "../adapters/sqlite/db.js";')[0]).toMatch(
      /must not import adapters/,
    );
    expect(plant("web/src/main.tsx", 'import { a } from "../../src/services/pipeline.js";')[0]).toMatch(/api-types/);
    expect(plant("web/src/main.tsx", 'import { A } from "../../src/server/api-types.js";')[0]).toMatch(/import type/);
    // a dynamic import is seen too
    expect(plant("src/domain/x/y.ts", 'const m = await import("node:path");')).toEqual(["domain has no node:* import"]);
  });

  it("T-ARCH-01 (A05 spec-M51) the mcp ring: app / services / domain / ports types; SDK server + zod; no shell imports", () => {
    const plant = (p: string, source: string) => checkRings([{ path: p, source }]).map((v) => v.rule);
    const mcp = "src/mcp/tools.ts";
    expect(plant(mcp, 'import { a } from "../adapters/sqlite/db.js";')).toEqual(["mcp must not import adapters"]);
    expect(plant(mcp, 'import { a } from "../cli/output.js";')).toEqual(["mcp must not import cli"]);
    expect(plant(mcp, 'import { a } from "../server/app.js";')).toEqual(["mcp must not import server"]);
    expect(plant(mcp, 'import { a } from "../../web/src/main.js";')).toEqual(["mcp must not import web"]);
    expect(plant(mcp, 'import { Store } from "../ports/store.js";')).toEqual([
      "mcp may import ports types only (use `import type`)",
    ]);
    expect(plant(mcp, 'import { Hono } from "hono";')).toEqual(["mcp may not import hono"]);
    expect(plant(mcp, 'import { Client } from "@modelcontextprotocol/client";')).toEqual([
      "mcp may not import @modelcontextprotocol/client",
    ]);
    expect(plant(mcp, 'import { fetch } from "undici";')).toEqual(["mcp may not import undici"]);
    // and nothing imports mcp
    expect(plant("src/cli/commands/mcp.ts", 'import { runMcp } from "../../mcp/run.js";')).toEqual([
      "cli must not import mcp",
    ]);
    expect(plant("src/server/app.ts", 'import { a } from "../mcp/server.js";')).toEqual(["server must not import mcp"]);
    expect(plant("src/app/container.ts", 'import { a } from "../mcp/shell.js";')).toEqual([
      "app must not import shells (mcp)",
    ]);
    expect(plant("src/services/pipeline/index.ts", 'import { a } from "../../mcp/schemas.js";')[0]).toMatch(
      /services may import only/,
    );
    // permitted forms stay quiet
    expect(
      plant(
        mcp,
        [
          'import { McpServer } from "@modelcontextprotocol/server";',
          'import { serveStdio } from "@modelcontextprotocol/server/stdio";',
          'import { z } from "zod";',
          'import { createApp } from "../app/container.js";',
          'import { aggregateUsage } from "../services/usage/index.js";',
          'import { ServiceError } from "../domain/model/index.js";',
          'import type { ProspectRow } from "../ports/store.js";',
          'import { Writable } from "node:stream";',
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  it("T-ARCH-01 (A06 D066) the agent ring: app / services / domain / ports types; zod; node:fs/path/crypto; no shell", () => {
    const plant = (p: string, source: string) => checkRings([{ path: p, source }]).map((v) => v.rule);
    const agent = "src/agent/write-tools.ts";
    expect(plant(agent, 'import { a } from "../adapters/sqlite/db.js";')).toEqual(["agent must not import adapters"]);
    expect(plant(agent, 'import { a } from "../mcp/shell.js";')).toEqual(["agent must not import mcp"]);
    expect(plant(agent, 'import { a } from "../server/app.js";')).toEqual(["agent must not import server"]);
    expect(plant(agent, 'import { a } from "../server/routes/agent.js";')).toEqual(["agent must not import server"]);
    expect(plant(agent, 'import { a } from "../cli/output.js";')).toEqual(["agent must not import cli"]);
    expect(plant(agent, 'import { a } from "../../web/src/main.js";')).toEqual(["agent must not import web"]);
    expect(plant(agent, 'import { Store } from "../ports/store.js";')).toEqual([
      "agent may import ports types only (use `import type`)",
    ]);
    // never the SDK (any subpath), the client, another package
    for (const sdk of ["@modelcontextprotocol/server", "@modelcontextprotocol/server/stdio"]) {
      expect(plant(agent, `import type { X } from "${sdk}";`)).toEqual([
        "agent may not import @modelcontextprotocol/server",
      ]);
    }
    expect(plant(agent, 'import { Client } from "@modelcontextprotocol/client";')).toEqual([
      "agent may not import @modelcontextprotocol/client",
    ]);
    expect(plant(agent, 'import { Hono } from "hono";')).toEqual(["agent may not import hono"]);
    expect(plant(agent, 'import { fetch } from "undici";')).toEqual(["agent may not import undici"]);
    // built-ins: node:fs / node:path / node:crypto only (no network, no process or code loading)
    for (const b of ["node:net", "node:http", "node:child_process", "node:worker_threads", "node:fs/promises", "os"]) {
      expect(plant(agent, `import x from "${b}";`)).toEqual([
        `agent may import only node:fs, node:path and node:crypto among built-ins (got ${b})`,
      ]);
    }
    // a module load the static check cannot follow
    expect(plant(agent, "const name = 'node:' + 'net';\nconst m = await import(name);")).toEqual([
      "agent must not load modules dynamically (import(<non-literal>))",
    ]);
    // permitted forms stay quiet
    expect(
      plant(
        agent,
        [
          'import { z } from "zod";',
          'import { createHash } from "node:crypto";',
          'import { statSync } from "node:fs";',
          'import path from "node:path";',
          'import type { App } from "../app/container.js";',
          'import { prospectLock } from "../services/operations/index.js";',
          'import { ServiceError } from "../domain/model/index.js";',
          'import type { ProspectRow } from "../ports/store.js";',
          'import { tool } from "./tool.js";',
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  it("T-ARCH-01 (A06 D066) who imports agent: mcp and src/server/routes/agent.ts only", () => {
    const plant = (p: string, source: string) => checkRings([{ path: p, source }]).map((v) => v.rule);
    expect(plant("src/cli/commands/mcp.ts", 'import { catalogue } from "../../agent/catalogue.js";')).toEqual([
      "cli must not import agent (only src/server/routes/agent.ts may)",
    ]);
    expect(plant("src/server/app.ts", 'import { catalogue } from "../agent/catalogue.js";')).toEqual([
      "server must not import agent (only src/server/routes/agent.ts may)",
    ]);
    expect(plant("src/server/routes/pipeline.ts", 'import type { ToolSpec } from "../../agent/tool.js";')).toEqual([
      "server must not import agent (only src/server/routes/agent.ts may)",
    ]);
    expect(plant("src/app/container.ts", 'import { catalogue } from "../agent/catalogue.js";')).toEqual([
      "app must not import agent",
    ]);
    expect(plant("src/services/pipeline/index.ts", 'import { a } from "../../agent/plan.js";')[0]).toMatch(
      /services may import only/,
    );
    expect(plant("src/domain/model/index.ts", 'import { a } from "../../agent/plan.js";')[0]).toMatch(
      /domain may import only domain/,
    );
    expect(plant("src/adapters/sqlite/db.ts", 'import { a } from "../../agent/plan.js";')[0]).toMatch(
      /adapters may import only/,
    );
    expect(plant("web/src/main.tsx", 'import { a } from "../../src/agent/plan.js";')[0]).toMatch(/api-types/);
    // the shells still never import each other: the agent route may not reach mcp, nor mcp the route
    expect(plant("src/server/routes/agent.ts", 'import { a } from "../../mcp/consent.js";')).toEqual([
      "server must not import mcp",
    ]);
    expect(plant("src/mcp/tools.ts", 'import { a } from "../server/routes/agent.js";')).toEqual([
      "mcp must not import server",
    ]);
    // permitted: the MCP shell and the agent route
    expect(
      checkRings([
        {
          path: "src/mcp/server.ts",
          source:
            'import { catalogue } from "../agent/catalogue.js";\nimport type { AgentContext } from "../agent/context.js";',
        },
        {
          path: "src/server/routes/agent.ts",
          source: 'import { catalogue } from "../../agent/catalogue.js";\nimport { Hono } from "hono";',
        },
      ]),
    ).toEqual([]);
  });

  it("T-ARCH-01 (A02 F5) loader bypasses are caught: backtick import(), require, createRequire, process built-ins", () => {
    const plant = (p: string, source: string) => checkRings([{ path: p, source }]).map((v) => v.rule);
    const svc = "src/services/export/x.ts";
    expect(plant(svc, "const fs = await import(`node:fs`);")).toEqual(["services must not import node:fs"]);
    expect(plant("src/domain/text/x.ts", "const m = await import(`node:fs`);")).toEqual([
      "domain has no node:* import",
    ]);
    expect(
      plant(svc, 'import { createRequire } from "node:module";\nconst fs = createRequire(import.meta.url)("node:fs");'),
    ).toEqual(
      expect.arrayContaining([
        "services must not load modules dynamically (createRequire)",
        "services must not import node:module",
      ]),
    );
    expect(plant("src/domain/text/x.ts", 'const s = require("../../services/export/index.js");')).toEqual(
      expect.arrayContaining([
        "domain must not load modules dynamically (require()",
        "domain may import only domain (got services)",
      ]),
    );
    expect(plant(svc, "const name = 'node:' + 'fs';\nconst m = await import(name);")).toEqual([
      "services must not load modules dynamically (import(<non-literal>))",
    ]);
    expect(plant(svc, `const m = await import(\`node:$\{'fs'}\`);`)).toEqual([
      "services must not load modules dynamically (import(<non-literal>))",
    ]);
    for (const b of ["child_process", "worker_threads", "module", "vm", "cluster", "inspector"]) {
      expect(plant(svc, `import x from "node:${b}";`)).toEqual([`services must not import node:${b}`]);
    }
    expect(plant("src/ports/x.ts", "const m = await import(`./store.js`);")).toEqual(
      expect.arrayContaining(["ports may import types only (use `import type`)"]),
    );
    // adapters may use worker_threads / createRequire (the worker host); `import.meta` is not `import(`
    expect(
      plant(
        "src/adapters/system/x.ts",
        'import { Worker } from "node:worker_threads";\nimport { createRequire } from "node:module";\nconst u = import.meta.url;',
      ),
    ).toEqual([]);
    expect(plant(svc, "const u = new URL(import.meta.url); const s = obj.require(1);")).toEqual([]);
  });

  it("T-ARCH-01 negative control: permitted forms stay quiet", () => {
    const files: SourceFile[] = [
      { path: "src/domain/url/index.ts", source: 'import { z } from "zod";\nimport { t } from "../text/index.js";' },
      { path: "src/domain/ip-policy/index.ts", source: 'import ipaddr from "ipaddr.js"; // import "node:fs"' },
      { path: "src/ports/llm.ts", source: 'import type { LlmOutcome } from "../domain/model/index.js";' },
      { path: "src/ports/sources.ts", source: 'import type { RecordsRepo } from "./store.js";' },
      {
        path: "src/adapters/sqlite/db.ts",
        source:
          'import Database from "better-sqlite3";\nimport type { Store } from "../../ports/store.js";\nimport { readFileSync } from "node:fs";',
      },
      {
        path: "src/services/discovery.ts",
        source: 'import { x } from "./settings.js";\nimport { y } from "./sources.js";\nimport { z } from "zod";',
      },
      { path: "src/app/container.ts", source: 'import { open } from "../adapters/sqlite/db.js";' },
      {
        path: "web/src/api.ts",
        source: 'import type { Api } from "../../src/server/api-types.js";\nimport { h } from "preact";',
      },
    ];
    expect(checkRings(files)).toEqual([]);
    // the extractor reaches every import form it claims to read
    expect(
      extractImports(
        'import a from "a";\nexport { b } from "b";\nexport type { C } from "c";\nimport "d";\nawait import("e");',
      ),
    ).toEqual([
      { specifier: "a", typeOnly: false },
      { specifier: "b", typeOnly: false },
      { specifier: "c", typeOnly: true },
      { specifier: "d", typeOnly: false },
      { specifier: "e", typeOnly: false },
    ]);
  });

  it("T-ARCH-02 every dependency is pinned exactly and the lockfile is committed", () => {
    const lock = read("pnpm-lock.yaml");
    const all = { ...pkg.dependencies, ...pkg.devDependencies };
    expect(Object.keys(all).length).toBeGreaterThan(0);
    for (const [name, version] of Object.entries(all)) {
      expect(version, name).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
      expect(version, name).not.toMatch(/[\^~*x]|latest/);
      const esc = name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
      expect(lock, `${name} specifier in pnpm-lock.yaml`).toMatch(
        new RegExp(`\\n\\s+'?${esc}'?:\\n\\s+specifier: ${version.replace(/\./g, "\\.")}\\n`),
      );
    }
  });

  it("T-ARCH-03 runtime pins: engines, .nvmrc, packageManager", () => {
    expect(pkg.engines.node).toBe(">=22.19.0");
    expect(pkg.packageManager).toBe("pnpm@12.9.1");
    const nvmrc = read(".nvmrc").trim();
    const [maj, min, pat] = nvmrc.split(".").map(Number) as [number, number, number];
    expect(nvmrc).toMatch(/^\d+\.\d+\.\d+$/);
    expect(maj > 22 || (maj === 22 && (min > 19 || (min === 19 && pat >= 0)))).toBe(true);
    expect(nvmrc).toBe("24.21.0");
    const [rmaj, rmin] = process.versions.node.split(".").map(Number) as [number, number];
    expect(rmaj > 22 || (rmaj === 22 && rmin >= 19), `running Node ${process.versions.node}`).toBe(true);
  });

  it("T-ARCH-04 native modules load: better-sqlite3 opens :memory:, @napi-rs/keyring loads", async () => {
    const require = createRequire(import.meta.url);
    const Database = require("better-sqlite3") as typeof import("better-sqlite3");
    const db = new Database(":memory:");
    try {
      expect(db.prepare("SELECT 1 + 1 AS two").get()).toEqual({ two: 2 });
    } finally {
      db.close();
    }
    const keyring = await import("@napi-rs/keyring");
    expect(typeof keyring.Entry).toBe("function");
  });

  it("T-ARCH-05 no HTML injection sinks in src/ and web/", () => {
    const sinks = /dangerouslySetInnerHTML|\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML|document\.write/;
    const files = [...walk("src", [".ts", ".tsx"]), ...walk("web", [".ts", ".tsx", ".html"])];
    const hits = files.filter((f) => sinks.test(read(f)));
    expect(hits).toEqual([]);
    // the Biome rule is configured as an error, so a sink also fails `biome check`
    const biome = JSON.parse(read("biome.json")) as { linter: { rules: { security: Record<string, string> } } };
    expect(biome.linter.rules.security.noDangerouslySetInnerHtml).toBe("error");
  });

  it("T-ARCH-07 licence: Apache-2.0 text, package.json licence, NOTICE present", () => {
    const licence = read("LICENSE");
    expect(licence).toContain("Apache License");
    expect(licence).toContain("Version 2.0, January 2004");
    expect(licence).toContain("TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION");
    expect(pkg.license).toBe("Apache-2.0");
    expect(read("NOTICE")).toMatch(/customer-finder/);
  });

  it("T-ARCH-08 build scripts reviewed: allowBuilds denies every lifecycle script, no release-age override", () => {
    const ws = read("pnpm-workspace.yaml");
    const npmrc = read(".npmrc");
    // no minimumReleaseAge* key of any kind (incl. minimumReleaseAgeExclude) is committed (recheck N1)
    const releaseAgeKey = (text: string) =>
      text
        .split(/\r?\n/)
        .filter((l) => !/^\s*[#;]/.test(l))
        .some((l) => /minimum-?release-?age/i.test(l));
    expect(releaseAgeKey("allowBuilds:\n  x: false\nminimumReleaseAgeExclude:\n  - a@1.0.0\n")).toBe(true);
    expect(releaseAgeKey("minimum-release-age=0\n")).toBe(true);
    expect(releaseAgeKey(ws)).toBe(false);
    expect(releaseAgeKey(npmrc)).toBe(false);
    expect(npmrc).toMatch(/^save-exact=true$/m);
    expect(npmrc).toMatch(/^engine-strict=true$/m);
    // parse the allowBuilds map (flat YAML map of name: boolean)
    const allow = new Map<string, string>();
    let inMap = false;
    for (const line of ws.split(/\r?\n/)) {
      if (/^allowBuilds:\s*$/.test(line)) {
        inMap = true;
        continue;
      }
      if (inMap) {
        const m = /^\s+("?)([^":]+)\1:\s*(\S+)\s*$/.exec(line);
        if (m) allow.set(m[2] as string, m[3] as string);
        else if (/^\S/.test(line)) inMap = false;
      }
    }
    expect(Object.fromEntries(allow)).toEqual({ "@google/genai": "false", protobufjs: "false", fsevents: "false" });

    // every installed package (this platform) that declares a lifecycle script or gypfile is denied in allowBuilds;
    // the other platforms' packages are covered by `pnpm install --frozen-lockfile` on the CI OS matrix, which fails
    // with ERR_PNPM_IGNORED_BUILDS for any unreviewed build script (pnpm >= 11).
    const store = path.join(ROOT, "node_modules", ".pnpm");
    const scripted: string[] = [];
    const runtimeGyp: string[] = [];
    for (const entry of readdirSync(store)) {
      const nm = path.join(store, entry, "node_modules");
      let names: string[];
      try {
        names = readdirSync(nm).flatMap((n) =>
          n.startsWith("@") ? readdirSync(path.join(nm, n)).map((s) => `${n}/${s}`) : [n],
        );
      } catch {
        continue;
      }
      for (const n of names) {
        let manifest: { name?: string; scripts?: Record<string, string>; gypfile?: boolean };
        try {
          manifest = JSON.parse(readFileSync(path.join(nm, n, "package.json"), "utf8"));
        } catch {
          continue;
        }
        const s = manifest.scripts ?? {};
        if (s.install || s.preinstall || s.postinstall || manifest.gypfile) scripted.push(manifest.name ?? n);
        if (manifest.gypfile && manifest.name && manifest.name in pkg.dependencies) runtimeGyp.push(manifest.name);
      }
    }
    for (const name of new Set(scripted)) expect(allow.get(name), `${name} has a lifecycle script`).toBe("false");
    expect(runtimeGyp).toEqual([]);

    // runtime dependency set = the Locked Stack, exactly 12 (pi-ai joined at MS1 once it aged past pnpm's 24 h window),
    // + @modelcontextprotocol/server (A05 D050; its client is a dev dependency of the MCP tests only)
    expect(pkg.dependencies).toEqual(LOCKED_RUNTIME);
    expect(Object.keys(pkg.dependencies).length).toBe(13);
    expect(pkg.devDependencies["@modelcontextprotocol/client"]).toBe("2.4.0");
  });
});
