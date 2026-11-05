// MS16 exit gate (release hardening): T-REL-01 (package contents via `npm pack --dry-run` on the staged package),
// T-PRM-11 on dist/ (no embroidery text ships; the denylist exemption of BUILD-LOG §MS4 applies to its built file),
// T-REL-03 (docs/privacy.md documents every egress class and destination: spec-R120 classes, every networked row of
// the `sources` seed, the fixed hosts, the default configured endpoints and every offered AI provider host; A05 ext.:
// the "MCP clients (AI agents)" section — stdio, no listener, the five egress tools, the client's model provider,
// `--egress` — and the README's agent setup; A06 ext.: the agent route subsection — 127.0.0.1 only, the token in
// `server.json` (0600), same-user trust, the D071 handshake — and the README's handshake sentence), and the packaging metadata (bin, engines, files). T-REL-02 (clean install of the packed tarball) needs the registry and
// runs as `scripts/install-check.mjs` (CI job `install-check`, BUILD-LOG §MS16) — tests never touch the internet.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATASET_HOSTS } from "../src/adapters/datasets/index.js";
import { FETCH_REFUSING_PROVIDERS } from "../src/adapters/llm-pi/index.js";
import { SEARCH_ORIGINS } from "../src/adapters/search/index.js";
import { EGRESS_TOOLS } from "../src/agent/egress-tools.js";
import { READ_TOOLS } from "../src/agent/read-tools.js";
import { WRITE_TOOLS } from "../src/agent/write-tools.js";
import { LLM_PROVIDERS } from "../src/domain/model/index.js";
import { DEFAULT_CONFIG, PUBLIC_OVERPASS_HOST } from "../src/services/settings/index.js";
import { type StagedPackage, stagePackage } from "./testkit/build-package.js";
import { tempDb } from "./testkit/temp-db.js";

const ROOT = path.resolve(import.meta.dirname, "..");
let pkg: StagedPackage;
beforeAll(async () => {
  pkg = await stagePackage();
}, 120_000);
afterAll(() => pkg?.dispose());

function npm(args: string[], cwd: string): string {
  const win = process.platform === "win32";
  return execFileSync(win ? "npm.cmd" : "npm", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    shell: win,
    env: { ...process.env, npm_config_update_notifier: "false", npm_config_fund: "false", npm_config_audit: "false" },
  });
}

function walk(dir: string, rel = ""): string[] {
  const out: string[] = [];
  for (const e of readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...walk(dir, r));
    else out.push(r);
  }
  return out;
}

describe("MS16 release hardening", () => {
  it("packaging metadata: bin, engines, files, licence, packageManager; the bin has a node shebang", () => {
    const p = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as Record<string, unknown>;
    expect(p.bin).toEqual({ "customer-finder": "dist/cli/main.js" });
    expect(p.engines).toEqual({ node: ">=22.19.0" });
    expect(p.license).toBe("Apache-2.0");
    expect(p.type).toBe("module");
    expect(p.private).toBe(true); // publishing needs the owner's approval (D028): npm refuses to publish a private package
    expect(p.files).toEqual(
      expect.arrayContaining(["dist", "!dist/**/*.map", "LICENSE", "NOTICE", "README.md", "docs/privacy.md"]),
    );
    expect(readFileSync(path.join(pkg.dist, "cli/main.js"), "utf8").startsWith("#!/usr/bin/env node\n")).toBe(true);
    expect(readFileSync(path.join(pkg.dist, "server/main.js"), "utf8").startsWith("#!/usr/bin/env node\n")).toBe(true);
    expect(readFileSync(path.join(pkg.dist, "mcp/main.js"), "utf8").startsWith("#!/usr/bin/env node\n")).toBe(true);
  });

  it("T-REL-01 package contents (npm pack --dry-run): dist incl. web + migrations, LICENSE, NOTICE, README; no tests, fixtures, sources, .codecarto, maps", () => {
    const out = npm(["pack", "--dry-run", "--json", "--ignore-scripts"], pkg.root);
    // npm ≤ 11 prints an array of pack results; npm 12 an object keyed by package name
    type PackInfo = { files: { path: string }[]; name: string };
    const parsed = JSON.parse(out.slice(Math.min(...["[", "{"].map((c) => out.indexOf(c)).filter((i) => i >= 0)))) as
      | PackInfo[]
      | Record<string, PackInfo>;
    const info = Array.isArray(parsed) ? parsed[0] : parsed["customer-finder"];
    expect(info?.name).toBe("customer-finder");
    const files = (info?.files ?? []).map((f) => f.path.replace(/\\/g, "/"));
    for (const required of [
      "package.json",
      "LICENSE",
      "NOTICE",
      "README.md",
      "CHANGELOG.md",
      "SECURITY.md",
      "docs/privacy.md",
      "dist/cli/main.js",
      "dist/server/main.js",
      "dist/mcp/main.js",
      "dist/mcp/run.js",
      "dist/mcp/server.js",
      "dist/app/container.js",
      "dist/adapters/llm-pi/index.js",
      "dist/adapters/osm-extract/pbf-worker.js",
      "dist/adapters/system/html-worker.js",
      "dist/adapters/sqlite/migrations/0001_init.sql",
      "dist/adapters/sqlite/migrations/0002_osm_extract_membership.sql",
      "dist/adapters/sqlite/migrations/0003_created_via.sql",
      "dist/web/index.html",
    ]) {
      expect(files, required).toContain(required);
    }
    expect(files.some((f) => /^dist\/web\/assets\/index-[\w-]+\.js$/.test(f))).toBe(true);
    expect(files.some((f) => /^dist\/web\/assets\/[\w-]+\.css$/.test(f))).toBe(true);
    const forbidden = files.filter(
      (f) =>
        f.startsWith("test/") ||
        f.startsWith("src/") ||
        f.includes("fixtures") ||
        f.includes(".codecarto") ||
        f.endsWith(".map") ||
        f.endsWith(".ts") ||
        f.startsWith("docs/spec") ||
        f === "pnpm-lock.yaml",
    );
    expect(forbidden).toEqual([]);
    // every shipped migration is packed
    const migrations = readdirSync(path.join(ROOT, "src/adapters/sqlite/migrations"));
    for (const m of migrations) expect(files).toContain(`dist/adapters/sqlite/migrations/${m}`);
  });

  it("T-PRM-11 on dist/: no embroidery text ships (the built denylist keeps its two seller hosts only)", () => {
    const terms = ["embroidery", "spirit wear", "booster club", "spiritshop.com", "customink.com"];
    const exempt: Record<string, string[]> = { "domain/heuristics/denylist.js": ["spiritshop.com", "customink.com"] };
    const files = walk(pkg.dist);
    expect(files.length).toBeGreaterThan(50);
    expect(files).toContain("web/index.html");
    const hits: string[] = [];
    for (const f of files) {
      const text = readFileSync(path.join(pkg.dist, f), "utf8").toLowerCase();
      for (const t of terms) if (text.includes(t) && !(exempt[f] ?? []).includes(t)) hits.push(`${f}: ${t}`);
    }
    expect(hits).toEqual([]);
  });

  it("T-REL-03 docs/privacy.md documents every egress class and destination (spec-R120, R257, the sources seed)", async () => {
    const doc = readFileSync(path.join(ROOT, "docs/privacy.md"), "utf8");
    const low = doc.toLowerCase();
    // the three spec-R120 classes, the identifying User-Agent and network.contact, and "only on an explicit action"
    for (const s of [
      "untrusted fetch",
      "configured endpoints",
      "fixed provider hosts",
      "user-agent",
      "network.contact",
    ]) {
      expect(low, s).toContain(s);
    }
    expect(low).toContain("nothing is sent at startup");
    // fixed hosts
    for (const o of Object.values(SEARCH_ORIGINS)) expect(doc, o).toContain(new URL(o).host);
    for (const h of DATASET_HOSTS) expect(doc, h).toContain(h);
    // default configured endpoints
    expect(doc).toContain(new URL(DEFAULT_CONFIG.location.nominatimEndpoint).host);
    expect(doc).toContain(new URL(DEFAULT_CONFIG.osm.extract.baseUrl).host);
    expect(doc).toContain(PUBLIC_OVERPASS_HOST);
    // every offered AI provider and its API host (pi-ai 1.0.4 catalogue); the refused one is documented as such
    const { builtinProviders } = await import("@earendil-works/pi-ai/providers/all");
    for (const id of LLM_PROVIDERS) {
      expect(doc, id).toContain(`\`${id}\``);
      if (id === "openai_compatible" || FETCH_REFUSING_PROVIDERS.has(id)) continue;
      const p = builtinProviders().find((x) => x.id === id);
      const hosts = new Set((p?.getModels() ?? []).map((m) => new URL(m.baseUrl).host));
      expect(hosts.size, id).toBeGreaterThan(0);
      for (const h of hosts) expect(doc, `${id} → ${h}`).toContain(h);
    }
    for (const id of FETCH_REFUSING_PROVIDERS) expect(low).toMatch(new RegExp(`\`${id}\`[^.]*not offered`));
    // every networked source of the seed has its destination documented; a new networked source fails until it is
    const documented: Record<string, string[]> = {
      nces_ccd: ["nces.ed.gov"],
      nces_pss: ["nces.ed.gov"],
      ipeds_hd: ["nces.ed.gov"],
      irs_bmf: ["www.irs.gov", "apps.irs.gov"],
      usgs_structures: ["carto.nationalmap.gov"],
      npi_registry: ["npiregistry.cms.hhs.gov"],
      osm_extract: ["download.geofabrik.de"],
      osm_overpass: ["overpass-api.de"],
      web_search: ["google.serper.dev", "serpapi.com", "www.googleapis.com"],
      ai_knowledge: ["api.anthropic.com", "openai_compatible"],
    };
    const db = await tempDb({ memory: true });
    try {
      const networked = db.store.repos.sources
        .list()
        .filter((s) => s.network !== "none")
        .map((s) => s.id)
        .sort();
      expect(networked).toEqual(Object.keys(documented).sort());
      for (const [id, hosts] of Object.entries(documented))
        for (const h of hosts) expect(doc, `${id}: ${h}`).toContain(h);
    } finally {
      db.dispose();
    }
  });

  it("T-REL-03 (A05 ext.) privacy.md's MCP section: stdio, no listener, the five egress tools, the model provider, --egress; README setup", () => {
    const doc = readFileSync(path.join(ROOT, "docs/privacy.md"), "utf8");
    const section = (text: string, heading: RegExp): string => {
      const m = heading.exec(text);
      expect(m, String(heading)).not.toBeNull();
      const rest = text.slice((m?.index ?? 0) + (m?.[0].length ?? 0));
      const next = rest.search(/^## /m);
      return next < 0 ? rest : rest.slice(0, next);
    };
    const mcp = section(doc, /^## MCP clients \(AI agents\)$/m);
    const low = mcp.toLowerCase();
    for (const s of ["stdio", "no network listener", "model provider", "--egress", "`ask`", "`allow`", "`off`", "plan"])
      expect(low, s).toContain(s.toLowerCase());
    // every egress tool is named (a new one fails until it is documented), and only those
    expect(EGRESS_TOOLS.map((t) => t.name)).toEqual([
      "geocode",
      "discover",
      "contacts_find",
      "datasets_import",
      "osm_import",
    ]);
    for (const t of EGRESS_TOOLS) expect(mcp, t.name).toContain(`\`${t.name}\``);
    expect(low).toContain("secrets never cross mcp");
    expect(low).toContain("privacy.verboselog");
    // README: the agent section with both client setups, the Hermes protocol note, the lock limitation, every tool
    const readme = section(readFileSync(path.join(ROOT, "README.md"), "utf8"), /^## Use it from an AI agent \(MCP\)$/m);
    expect(readme).toContain("claude mcp add customer-finder --env CUSTOMER_FINDER_HOME=");
    expect(readme).toContain("-- customer-finder mcp --egress allow");
    expect(readme).toMatch(/mcp_servers:\n\s+customer_finder:\n\s+command: customer-finder\n\s+args: \[mcp\]/);
    expect(readme).toContain("DBUS_SESSION_BUS_ADDRESS");
    expect(readme).toContain("protocol: auto");
    expect(readme).toContain("customer-finder serve");
    for (const t of [...READ_TOOLS, ...WRITE_TOOLS, ...EGRESS_TOOLS]) expect(readme, t.name).toContain(`\`${t.name}\``);
    expect(readme).toContain("docs/privacy.md#mcp-clients-ai-agents");
  });

  it("T-REL-03 (A06 ext.) privacy.md documents the agent route: 127.0.0.1 only, the token in server.json (0600), same-user trust, the handshake", () => {
    const doc = readFileSync(path.join(ROOT, "docs/privacy.md"), "utf8");
    const heading = /^### The local agent route \(while `serve` runs\)$/m;
    const m = heading.exec(doc);
    expect(m, String(heading)).not.toBeNull();
    const rest = doc.slice((m?.index ?? 0) + (m?.[0].length ?? 0));
    const end = rest.search(/^#{2,3} /m);
    const route = (end < 0 ? rest : rest.slice(0, end)).toLowerCase();
    for (const s of [
      "`127.0.0.1`",
      "`post /api/v1/agent/call`",
      "no new egress",
      "`server.json`",
      "`0600`",
      "`0700`",
      "same-user trust",
      // review S1 / D071: serve proves it holds the token before anything is sent, and signs its answers
      "handshake",
      "`post /api/v1/agent/hello`",
      "signed",
      "neither the token nor",
    ])
      expect(route, s).toContain(s);
    // the claim the review found false (a crash leftover was trusted while its pid looked alive) is gone
    expect(route).not.toContain("a file left behind by a crash is ignored");
    // README: the agent section says the same in one plain sentence
    const readme = readFileSync(path.join(ROOT, "README.md"), "utf8");
    const r = /^## Use it from an AI agent \(MCP\)$/m.exec(readme);
    expect(r).not.toBeNull();
    const agent = readme.slice(r?.index ?? 0);
    expect(agent.slice(0, agent.slice(3).search(/^## /m) + 3).toLowerCase()).toContain("handshake");
  });
});
