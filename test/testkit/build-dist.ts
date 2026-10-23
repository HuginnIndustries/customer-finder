// Builds the app (`tsc -p tsconfig.build.json`, TypeScript 7 native: ~1 s) into a throw-away directory under
// node_modules/.cache so child-process tests run the real built entry (`dist/cli/main.js`) — the TypeScript sources
// use non-erasable syntax (parameter properties) and cannot be type-stripped. node_modules resolution walks up to the
// repository's node_modules; a package.json with `"type": "module"` and the version marks the package scope.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../..");

export interface BuiltDist {
  root: string;
  main: string;
  dispose(): void;
}

export function buildDist(): BuiltDist {
  const root = path.join(ROOT, "node_modules", ".cache", `cf-test-dist-${process.pid}-${Date.now()}`);
  const out = path.join(root, "dist");
  mkdirSync(root, { recursive: true });
  execFileSync(
    process.execPath,
    [path.join(ROOT, "node_modules/typescript/bin/tsc"), "-p", path.join(ROOT, "tsconfig.build.json"), "--outDir", out],
    {
      cwd: ROOT,
      stdio: "pipe",
    },
  );
  cpSync(path.join(ROOT, "src/adapters/sqlite/migrations"), path.join(out, "adapters/sqlite/migrations"), {
    recursive: true,
  });
  const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { version: string };
  writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "customer-finder", version: pkg.version, type: "module" }),
  );
  return { root, main: path.join(out, "cli/main.js"), dispose: () => rmSync(root, { recursive: true, force: true }) };
}
