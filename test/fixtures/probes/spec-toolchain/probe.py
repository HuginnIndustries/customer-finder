#!/usr/bin/env python3
"""spec-toolchain probe (A01 review fix F02).

Executes pnpm 12.9.1 (the spec's `packageManager` pin) against the spec's exact runtime + dev pins in a scratch
directory under $TMPDIR and checks, with real installs:
  1. without an `allowBuilds` map, `pnpm install --frozen-lockfile` FAILS with ERR_PNPM_IGNORED_BUILDS (pnpm >= 11
     blocks unreviewed dependency build scripts) and names exactly the packages with lifecycle scripts;
  2. with `pnpm-workspace.yaml` `allowBuilds: {'@google/genai': false, protobufjs: false, fsevents: false}` the same
     frozen install SUCCEEDS and `pnpm ignored-builds` lists the three as explicitly denied;
  3. the lifecycle scripts being denied are not native compiles we need: protobufjs `postinstall` only prints a
     version-scheme warning, @google/genai `preinstall` is `echo 'preinstall: no-op'`, fsevents ships a prebuilt
     `fsevents.node` (its `install: node-gyp rebuild` is a rebuild we skip);
  4. better-sqlite3 13.0.3 declares no install script (prebuilds only).
pnpm 12 also applies a default `minimumReleaseAge` supply-chain policy (observed: 24 h). That check is time-dependent
(pins younger than the cutoff fail), so this probe disables it for its scratch install and only REPORTS the result.
Writes only output.txt next to this file. Needs network access to registry.npmjs.org.
"""
import json, os, pathlib, re, shutil, subprocess, sys, tempfile

HERE = pathlib.Path(__file__).resolve().parent
PNPM = ["npx", "-y", "pnpm@12.9.1"]
RUNTIME = {"@earendil-works/pi-ai": "1.0.4", "undici": "8.11.2", "hono": "4.13.13", "@hono/node-server": "2.1.3",
           "better-sqlite3": "13.0.3", "@napi-rs/keyring": "2.1.0", "zod": "4.6.5", "htmlparser2": "12.0.0",
           "ipaddr.js": "2.5.0", "osm-pbf-parser-node": "1.1.4", "csv-parse": "7.0.3", "yauzl": "3.4.0"}
DEV = {"vitest": "5.0.3", "vite": "8.3.2", "typescript": "7.0.2", "@biomejs/biome": "2.5.15", "happy-dom": "20.14.5",
       "preact": "10.29.8", "@preact/preset-vite": "2.10.6", "@babel/core": "7.29.7", "@types/node": "22.20.5",
       "@types/better-sqlite3": "9.6.0", "@types/yauzl": "3.4.0"}
ALLOW = "allowBuilds:\n  '@google/genai': false\n  protobufjs: false\n  fsevents: false\n"
NO_AGE = "minimumReleaseAge: 0\n"   # probe-only: isolate the build-script check from the time-dependent age policy

out, ok = [], True
def check(name, cond):
    global ok
    ok &= bool(cond)
    out.append(f"[{'PASS' if cond else 'FAIL'}] {name}")
def run(args, cwd, stdout_only=False):
    p = subprocess.run(args, cwd=cwd, capture_output=True, text=True)
    return p.returncode, (p.stdout if stdout_only else p.stdout + p.stderr)

base = pathlib.Path(os.environ.get("TMPDIR") or tempfile.gettempdir())
work = pathlib.Path(tempfile.mkdtemp(prefix="cf-toolchain-", dir=base))
try:
    (work / "package.json").write_text(json.dumps({"name": "cf-toolchain-probe", "private": True, "type": "module",
        "packageManager": "pnpm@12.9.1", "engines": {"node": ">=22.19.0"}, "dependencies": RUNTIME,
        "devDependencies": DEV}, indent=1))
    (work / ".npmrc").write_text("save-exact=true\nengine-strict=true\n")
    rc, txt = run(PNPM + ["--version"], work, stdout_only=True)
    check(f"pnpm pin runs: {txt.strip().splitlines()[-1]}", rc == 0 and txt.strip().endswith("12.9.1"))
    (work / "pnpm-workspace.yaml").write_text(NO_AGE + ALLOW)
    rc, txt = run(PNPM + ["install"], work)                       # resolve once, write the lockfile
    check("lockfile resolved with allowBuilds present (exit 0)", rc == 0 and (work / "pnpm-lock.yaml").exists())
    shutil.rmtree(work / "node_modules", ignore_errors=True)
    (work / "pnpm-workspace.yaml").write_text(NO_AGE)            # 1. no allowBuilds
    rc, txt = run(PNPM + ["install", "--frozen-lockfile"], work)
    blocked = sorted(set(re.findall(r"(@?[a-z0-9][\w./-]*)@\d+\.\d+\.\d+", txt.split("Ignored build scripts:")[-1].split("help:")[0]))) \
        if "Ignored build scripts:" in txt else []
    check(f"without allowBuilds: frozen install fails with ERR_PNPM_IGNORED_BUILDS, blocked = {blocked}",
          rc != 0 and "ERR_PNPM_IGNORED_BUILDS" in txt and blocked == ["@google/genai", "protobufjs"])
    shutil.rmtree(work / "node_modules", ignore_errors=True)
    (work / "pnpm-workspace.yaml").write_text(NO_AGE + ALLOW)    # 2. with allowBuilds (deny all three)
    rc, txt = run(PNPM + ["install", "--frozen-lockfile"], work)
    check("with allowBuilds {'@google/genai': false, protobufjs: false, fsevents: false}: frozen install exits 0", rc == 0)
    rc, txt = run(PNPM + ["ignored-builds"], work)
    denied = sorted(re.findall(r"^\s+(@?[\w./-]+)\s*$", txt.split("via allowBuilds")[-1], flags=re.M)) if "via allowBuilds" in txt else []
    check(f"pnpm ignored-builds lists the explicit denials {denied}", denied == ["@google/genai", "fsevents", "protobufjs"])
    # 3./4. what the denied scripts are
    nm = work / "node_modules/.pnpm"
    def pkg(name, ver):
        d = nm / f"{name.replace('/', '+')}@{ver}" / "node_modules" / name
        return json.loads((d / "package.json").read_text()), d
    pj, d = pkg("protobufjs", "7.6.6")
    post = (d / "scripts/postinstall.js").read_text()
    check("protobufjs@7.6.6 postinstall = version-scheme warning only (no build, no network, no file writes)",
          pj["scripts"].get("postinstall") == "node scripts/postinstall" and "process.stderr.write" in post
          and not re.search(r"writeFile|spawn|exec\(|https?\.|fetch\(", post))
    gj = json.loads(next(nm.glob("@google+genai@2.21.0*/node_modules/@google/genai/package.json")).read_text())
    check(f"@google/genai@2.21.0 preinstall = {gj['scripts'].get('preinstall')!r} (no-op)",
          gj["scripts"].get("preinstall") == "echo 'preinstall: no-op'")
    rc, txt = run(["npm", "view", "fsevents@2.3.3", "scripts.install", "gypfile", "--json"], work)
    rc2, files = run(["npm", "pack", "fsevents@2.3.3", "--dry-run"], work)
    check("fsevents@2.3.3 (macOS, optional, dev tree) ships a prebuilt fsevents.node; its install script is a node-gyp rebuild we deny",
          "node-gyp rebuild" in txt and "fsevents.node" in files)
    bj, _ = pkg("better-sqlite3", "13.0.3")
    check("better-sqlite3@13.0.3 declares no install/preinstall/postinstall script (prebuilds)",
          not ({"install", "preinstall", "postinstall"} & set(bj.get("scripts", {}))))
    lock = (work / "pnpm-lock.yaml").read_text()
    pk_section = lock.rsplit("\npackages:\n", 1)[-1].split("\nsnapshots:\n", 1)[0]
    n_pk = len(re.findall(r"^  \S.*:\s*$", pk_section, flags=re.M))
    out.append(f"       lockfile packages: {n_pk} (runtime + dev, all platforms)")
    # informational: pnpm 12 default release-age policy
    (work / "pnpm-workspace.yaml").write_text(ALLOW)
    shutil.rmtree(work / "node_modules", ignore_errors=True)
    rc, txt = run(PNPM + ["install", "--frozen-lockfile"], work)
    if "ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION" in txt:
        young = sorted(set(re.findall(r"(@?[\w./-]+@\d+\.\d+\.\d+) was published", txt)))
        cut = re.search(r"cutoff \(([^)]+)\)", txt.replace("\n", " "))
        out.append(f"       INFO default minimumReleaseAge active: rejects {young} (cutoff {cut.group(1).replace(' ', '') if cut else '?'}); "
                   "passes once the pins are older than the policy window — MS0 must not commit an override")
    else:
        out.append(f"       INFO default minimumReleaseAge: frozen install without override exit {rc}")
finally:
    shutil.rmtree(work, ignore_errors=True)

out.append("OVERALL: " + ("PASS" if ok else "FAIL"))
(HERE / "output.txt").write_text("\n".join(out) + "\n", encoding="utf-8")
print("\n".join(out))
sys.exit(0 if ok else 1)
