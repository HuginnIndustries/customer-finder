// Stages the npm package exactly as `pnpm build` + `package.json#files` would ship it, into a throw-away directory
// under node_modules/.cache (never the repo's own dist/): `tsc -p tsconfig.build.json` (TypeScript 7 native), the SQL
// migrations, the Vite web build into dist/web, and the package metadata / docs. Used by test/release.test.ts
// (T-REL-01 package contents, T-PRM-11 on dist/, T-REL-02 install check).
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../..");
export const PACKAGE_DOCS = ["package.json", "LICENSE", "NOTICE", "README.md", "CHANGELOG.md", "SECURITY.md"];

export interface StagedPackage {
  root: string;
  dist: string;
  dispose(): void;
}

export async function stagePackage(): Promise<StagedPackage> {
  const root = path.join(ROOT, "node_modules", ".cache", `cf-test-pkg-${process.pid}-${Date.now()}`);
  const dist = path.join(root, "dist");
  mkdirSync(root, { recursive: true });
  execFileSync(
    process.execPath,
    [
      path.join(ROOT, "node_modules/typescript/bin/tsc"),
      "-p",
      path.join(ROOT, "tsconfig.build.json"),
      "--outDir",
      dist,
    ],
    { cwd: ROOT, stdio: "pipe" },
  );
  cpSync(path.join(ROOT, "src/adapters/sqlite/migrations"), path.join(dist, "adapters/sqlite/migrations"), {
    recursive: true,
  });
  const { build } = await import("vite");
  await build({
    configFile: path.join(ROOT, "vite.config.ts"),
    logLevel: "silent",
    build: { outDir: path.join(dist, "web"), emptyOutDir: true },
  });
  for (const f of PACKAGE_DOCS) cpSync(path.join(ROOT, f), path.join(root, f));
  mkdirSync(path.join(root, "docs"), { recursive: true });
  cpSync(path.join(ROOT, "docs/privacy.md"), path.join(root, "docs/privacy.md"));
  // decoys that must NOT be packed (T-REL-01): tests, fixtures, an analysis workspace, sources
  mkdirSync(path.join(root, "test/fixtures"), { recursive: true });
  cpSync(path.join(ROOT, "test/fixtures/prompts/v1"), path.join(root, "test/fixtures/prompts/v1"), { recursive: true });
  mkdirSync(path.join(root, ".codecarto"), { recursive: true });
  cpSync(path.join(ROOT, "README.md"), path.join(root, ".codecarto/README.md"));
  cpSync(path.join(ROOT, "src/cli"), path.join(root, "src/cli"), { recursive: true });
  return { root, dist, dispose: () => rmSync(root, { recursive: true, force: true }) };
}
