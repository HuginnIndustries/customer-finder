// Static ring-rule checker (spec §Named Module Inventory, ring rule; spec-R001; T-ARCH-01).
// Pure: it takes file paths + sources and returns violations, so the guard itself is tested against synthetic
// violating and permitted files (test/architecture.test.ts) as well as the real tree.
import { builtinModules } from "node:module";
import path from "node:path";

export interface SourceFile {
  /** POSIX path relative to the repository root, e.g. `src/domain/url/index.ts`. */
  path: string;
  source: string;
}

export interface ImportRef {
  specifier: string;
  typeOnly: boolean;
}

export interface Violation {
  file: string;
  specifier: string;
  rule: string;
}

/** Third-party packages the pure domain ring may import (spec ring rule). */
export const DOMAIN_PACKAGES = new Set(["zod", "htmlparser2", "ipaddr.js"]);

/** Each adapter's own third-party packages (spec §Named Module Inventory "Depends On"); zod is allowed everywhere. */
export const ADAPTER_PACKAGES: Record<string, readonly string[]> = {
  sqlite: ["better-sqlite3"],
  "fetch-gate": ["undici"],
  search: ["undici"],
  "llm-pi": ["@earendil-works/pi-ai"],
  secrets: ["@napi-rs/keyring"],
  "geocoder-nominatim": ["undici"],
  system: [],
  download: ["undici"],
  tabular: ["csv-parse", "yauzl"],
  "osm-extract": ["osm-pbf-parser-node", "better-sqlite3"],
  overpass: ["undici"],
  datasets: [],
  "npi-registry": ["undici"],
};

/** Service layers S0–S3: a service may import only services of a strictly lower layer. */
export const SERVICE_LAYERS: Record<string, number> = {
  operations: 0,
  usage: 0,
  pipeline: 0,
  trash: 0,
  export: 0,
  backup: 0,
  geocode: 0,
  merge: 0,
  settings: 1,
  catalogue: 1,
  datasets: 1,
  sources: 2,
  contacts: 2,
  outreach: 2,
  "type-suggest": 2,
  discovery: 3,
  "csv-import": 3,
};

/** Node built-ins a service must not touch (spec: "no node:fs/net/http"). */
const SERVICE_BANNED_BUILTINS = new Set([
  "fs",
  "fs/promises",
  "net",
  "http",
  "https",
  "http2",
  "dgram",
  "dns",
  "dns/promises",
  "tls",
  // process / code-loading escape hatches (review A02 F5)
  "child_process",
  "worker_threads",
  "module",
  "vm",
  "cluster",
  "inspector",
  "inspector/promises",
]);

const SERVER_PACKAGES = new Set(["hono", "@hono/node-server", "zod"]);
/** A05 spec-M51: the MCP shell's packages — the SDK server (and its subpaths, e.g. `/stdio`) and zod (D050). */
export const MCP_PACKAGES = new Set(["@modelcontextprotocol/server", "zod"]);
/** A06 D066: the tool core's packages (zod only, never the SDK) and built-ins (file tools, plan fingerprint). */
export const AGENT_PACKAGES = new Set(["zod"]);
export const AGENT_BUILTINS = new Set(["fs", "path", "crypto"]);
/** A06 D066: the one server file that may import the tool core (the agent RPC route, MS22b). */
export const AGENT_ROUTE = "src/server/routes/agent.ts";
const WEB_PACKAGES = new Set(["preact", "preact/hooks"]);

const BUILTINS = new Set(builtinModules);

/** Removes comments while keeping string literals intact, so commented-out imports are ignored. */
export function stripComments(src: string): string {
  let out = "";
  let i = 0;
  let quote: string | null = null;
  while (i < src.length) {
    const c = src[i] as string;
    const n = src[i + 1];
    if (quote) {
      out += c;
      if (c === "\\") {
        out += n ?? "";
        i += 2;
        continue;
      }
      if (c === quote) quote = null;
      i++;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      quote = c;
      out += c;
      i++;
      continue;
    }
    if (c === "/" && n === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && n === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

export function extractImports(source: string): ImportRef[] {
  const code = stripComments(source);
  const refs: ImportRef[] = [];
  const staticRe = /(?:^|[;\n}])\s*(import|export)\s+(type\s+)?(?:([^'"`;]*?)\s+from\s+)?["']([^"']+)["']/g;
  for (const m of code.matchAll(staticRe)) {
    const clause = m[3];
    if (m[1] === "export" && clause === undefined) continue; // `export "x"` is not valid; skip defensively
    refs.push({ specifier: m[4] as string, typeOnly: m[2] !== undefined });
  }
  // dynamic imports and require() with a literal specifier: quotes or a backtick template without `${` (A02 F5)
  for (const m of code.matchAll(/\bimport\s*\(\s*(?:"([^"]+)"|'([^']+)'|`([^`$]+)`)\s*\)/g)) {
    refs.push({ specifier: (m[1] ?? m[2] ?? m[3]) as string, typeOnly: false });
  }
  for (const m of code.matchAll(/\brequire\s*\(\s*(?:"([^"]+)"|'([^']+)'|`([^`$]+)`)\s*\)/g)) {
    refs.push({ specifier: (m[1] ?? m[2] ?? m[3]) as string, typeOnly: false });
  }
  return refs;
}

/**
 * Module-loading forms the static check cannot follow (review A02 F5): `createRequire`, any `require(` and a
 * dynamic `import(` whose specifier is not a plain literal. Forbidden in domain, ports, services and (A06 D066) agent.
 */
export function loaderHazards(source: string): string[] {
  const code = stripComments(source);
  const out: string[] = [];
  if (/\bcreateRequire\b/.test(code)) out.push("createRequire");
  if (/(?<![.\w$])require\s*\(/.test(code)) out.push("require(");
  for (const m of code.matchAll(/\bimport\s*\(/g)) {
    const rest = code.slice((m.index as number) + m[0].length);
    if (!/^\s*(?:"[^"]+"|'[^']+'|`[^`$]+`)\s*\)/.test(rest)) out.push("import(<non-literal>)");
  }
  return out;
}

type Ring =
  | { ring: "domain"; module: string }
  | { ring: "ports" }
  | { ring: "adapters"; module: string }
  | { ring: "services"; module: string }
  | { ring: "app" }
  | { ring: "cli" }
  | { ring: "server" }
  | { ring: "mcp" }
  | { ring: "agent" }
  | { ring: "web" }
  | { ring: "other" };

export function ringOf(file: string): Ring {
  const parts = file.split("/");
  if (parts[0] === "web") return { ring: "web" };
  if (parts[0] !== "src") return { ring: "other" };
  const top = parts[1];
  const sub = (parts[2] ?? "").replace(/\.ts$/, "");
  switch (top) {
    case "domain":
      return { ring: "domain", module: sub };
    case "ports":
      return { ring: "ports" };
    case "adapters":
      return { ring: "adapters", module: sub };
    case "services":
      return { ring: "services", module: sub };
    case "app":
      return { ring: "app" };
    case "cli":
      return { ring: "cli" };
    case "server":
      return { ring: "server" };
    case "mcp":
      return { ring: "mcp" };
    case "agent":
      return { ring: "agent" };
    default:
      return { ring: "other" };
  }
}

function packageName(spec: string): string {
  if (spec.startsWith("@")) return spec.split("/").slice(0, 2).join("/");
  return spec.split("/")[0] as string;
}

function isBuiltin(spec: string): boolean {
  return spec.startsWith("node:") || BUILTINS.has(spec) || BUILTINS.has(packageName(spec));
}

function builtinName(spec: string): string {
  return spec.replace(/^node:/, "");
}

export function checkRings(files: readonly SourceFile[]): Violation[] {
  const violations: Violation[] = [];
  for (const f of files) {
    const from = ringOf(f.path);
    if (from.ring === "domain" || from.ring === "ports" || from.ring === "services" || from.ring === "agent") {
      for (const h of loaderHazards(f.source))
        violations.push({ file: f.path, specifier: h, rule: `${from.ring} must not load modules dynamically (${h})` });
    }
    for (const ref of extractImports(f.source)) {
      const v = (rule: string) => violations.push({ file: f.path, specifier: ref.specifier, rule });
      const relative = ref.specifier.startsWith(".");
      if (relative) {
        const target = path.posix.normalize(path.posix.join(path.posix.dirname(f.path), ref.specifier));
        const to = ringOf(target.replace(/\.js$/, ".ts"));
        checkRelative(f.path, from, to, target, ref, v);
      } else {
        checkPackage(from, ref.specifier, v);
      }
    }
  }
  return violations;
}

function checkRelative(
  file: string,
  from: Ring,
  to: Ring,
  target: string,
  ref: ImportRef,
  v: (rule: string) => void,
): void {
  switch (from.ring) {
    case "domain":
      if (to.ring !== "domain") v(`domain may import only domain (got ${to.ring})`);
      return;
    case "ports":
      if (to.ring !== "domain" && to.ring !== "ports") v(`ports may import only domain types (got ${to.ring})`);
      else if (!ref.typeOnly) v("ports may import types only (use `import type`)");
      return;
    case "adapters":
      if (to.ring === "adapters" && to.module !== from.module)
        v(`adapters never import another adapter (${to.module})`);
      else if (to.ring !== "domain" && to.ring !== "ports" && to.ring !== "adapters")
        v(`adapters may import only domain, ports and themselves (got ${to.ring})`);
      return;
    case "services": {
      if (to.ring === "domain" || to.ring === "ports") return;
      if (to.ring !== "services") {
        v(`services may import only domain, ports and lower-layer services (got ${to.ring})`);
        return;
      }
      const a = SERVICE_LAYERS[from.module];
      const b = SERVICE_LAYERS[to.module];
      if (a === undefined) v(`unknown service layer for ${from.module}`);
      else if (b === undefined) v(`unknown service layer for ${to.module}`);
      else if (to.module !== from.module && !(b < a))
        v(`service ${from.module} (S${a}) may import only strictly lower layers (${to.module} is S${b})`);
      return;
    }
    case "app":
      if (to.ring === "cli" || to.ring === "server" || to.ring === "mcp" || to.ring === "web")
        v(`app must not import shells (${to.ring})`);
      // A06 D066: the tool core sits above app
      else if (to.ring === "agent") v("app must not import agent");
      return;
    case "cli":
    case "server":
      if (to.ring === "adapters") v(`${from.ring} must not import adapters (only app constructs them)`);
      // A06 D066: of the shells below mcp, only the agent route of the server runs the tool core; the CLI never does
      else if (to.ring === "agent") {
        if (file !== AGENT_ROUTE) v(`${from.ring} must not import agent (only ${AGENT_ROUTE} may)`);
      } else if (
        to.ring === "web" ||
        to.ring === "mcp" ||
        (to.ring === "cli" && from.ring === "server") ||
        (to.ring === "server" && from.ring === "cli")
      )
        v(`${from.ring} must not import ${to.ring}`);
      return;
    case "mcp":
      // A05 spec-M51: app, services, domain and ports (types only); never adapters or another shell. A06 D066: and the
      // tool core (agent)
      if (
        to.ring === "mcp" ||
        to.ring === "agent" ||
        to.ring === "app" ||
        to.ring === "services" ||
        to.ring === "domain"
      )
        return;
      if (to.ring === "ports") {
        if (!ref.typeOnly) v("mcp may import ports types only (use `import type`)");
        return;
      }
      v(`mcp must not import ${to.ring}`);
      return;
    case "agent":
      // A06 D066: the SDK-free tool core — app, services, domain and ports (types only); never adapters or a shell
      if (to.ring === "agent" || to.ring === "app" || to.ring === "services" || to.ring === "domain") return;
      if (to.ring === "ports") {
        if (!ref.typeOnly) v("agent may import ports types only (use `import type`)");
        return;
      }
      v(`agent must not import ${to.ring}`);
      return;
    case "web":
      if (to.ring === "web") return;
      if (
        target === "src/server/api-types.js" ||
        target === "src/server/api-types.ts" ||
        target === "src/server/api-types"
      ) {
        if (!ref.typeOnly) v("web may import api-types.ts only with `import type`");
        return;
      }
      v("web may import only src/server/api-types.ts (type-only)");
      return;
    default:
      return;
  }
}

function checkPackage(from: Ring, spec: string, v: (rule: string) => void): void {
  const builtin = isBuiltin(spec);
  const pkg = packageName(spec);
  switch (from.ring) {
    case "domain":
      if (builtin) v("domain has no node:* import");
      else if (!DOMAIN_PACKAGES.has(pkg)) v(`domain may import only ${[...DOMAIN_PACKAGES].join(", ")}`);
      return;
    case "ports":
      v("ports import domain types only (no packages)");
      return;
    case "adapters": {
      if (builtin || pkg === "zod") return;
      const own = ADAPTER_PACKAGES[from.module];
      if (!own) v(`unknown adapter ${from.module}`);
      else if (!own.includes(pkg)) v(`adapter ${from.module} may not import ${pkg}`);
      return;
    }
    case "services":
      if (builtin) {
        if (SERVICE_BANNED_BUILTINS.has(builtinName(spec))) v(`services must not import ${spec}`);
      } else if (pkg !== "zod") v(`services may import only zod among packages (got ${pkg})`);
      return;
    case "server":
      if (!builtin && !SERVER_PACKAGES.has(pkg)) v(`server may not import ${pkg}`);
      return;
    case "cli":
      if (!builtin && pkg !== "zod") v(`cli may not import ${pkg}`);
      return;
    case "mcp":
      if (!builtin && !MCP_PACKAGES.has(pkg)) v(`mcp may not import ${pkg}`);
      return;
    case "agent":
      if (builtin) {
        if (!AGENT_BUILTINS.has(builtinName(spec)))
          v(`agent may import only node:fs, node:path and node:crypto among built-ins (got ${spec})`);
      } else if (!AGENT_PACKAGES.has(pkg)) v(`agent may not import ${pkg}`);
      return;
    case "web":
      if (builtin) v("web has no node:* import");
      else if (!WEB_PACKAGES.has(spec) && !WEB_PACKAGES.has(pkg)) v(`web may not import ${pkg}`);
      return;
    default:
      return;
  }
}
