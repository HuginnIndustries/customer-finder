# Build log — customer-finder

Implementation record against `docs/spec/reimplementation-spec.md` (amendment A01 + review fixes F01–F29), branch
`build/v0`. One section per milestone: modules built, tests passing, deviations/ambiguities and how they were resolved,
and the recheck items (`spec-review-A01-recheck.md`, N1–N7) addressed. Orchestrator decision **D043** governs this run:
MS1 (pi-ai gate) is deferred until `@earendil-works/pi-ai@1.0.4` clears pnpm 12's default 24 h `minimumReleaseAge`
(after 2026-10-06T21:47Z); the pure milestones proceed in spec order (MS0 → MS2 → MS17 → MS3 → MS4 → MS5 → MS6).

Toolchain used locally: Node v22.22.3, pnpm 12.9.1 via `corepack pnpm` (`packageManager` field), TypeScript 7.0.2,
Biome 2.5.15, Vitest 5.0.3.

## MS0 — Bootstrap

**Modules / files:** `package.json` (exact pins, `engines`, `packageManager`, `license`), `.npmrc` (`save-exact`,
`engine-strict`), `.nvmrc` (24.21.0), `pnpm-workspace.yaml` (`allowBuilds` deny map only), `pnpm-lock.yaml`,
`tsconfig.json` / `tsconfig.build.json`, `vitest.config.ts`, `biome.json` (recommended preset +
`noDangerouslySetInnerHtml` as error), `NOTICE`, `src/app/paths.ts` (data directory per §Data directory),
`.github/workflows/ci.yml`, `test/architecture.test.ts`, `test/arch/rings.ts` (pure ring-rule checker),
`test/unit/app-paths.test.ts`.

**Tests:** T-ARCH-01 (real tree + planted violations for every rule + negative control), T-ARCH-02, T-ARCH-03,
T-ARCH-04, T-ARCH-05, T-ARCH-07, T-ARCH-08; app/paths unit tests. 13 tests passing.

**Deviations / ambiguities and resolutions**

1. *Runtime dependency count (T-ARCH-08 says 12).* `@earendil-works/pi-ai@1.0.4` (and its `pi-telemetry`) is not
   installed at MS0: pnpm 12's default 24 h `minimumReleaseAge` rejects it until ≈ 2026-10-06T21:47Z and the repo
   commits no override (D043, recheck N1 alternative). T-ARCH-08 asserts the 11 other Locked-Stack runtime pins
   exactly and that 11 + the deferred set = 12; MS1 removes pi-ai from `DEFERRED_RUNTIME` and the test then demands 12.
   Web-build dev deps (`preact`, `@preact/preset-vite`, `@babel/core`, `vite` as a direct pin, `happy-dom`) are added at
   MS15, their first consumer (their transitive pins were also too young on 2026-10-06). `vite@8.3.2` is present only
   transitively through Vitest.
2. *"Whole lockfile, all platforms" in T-ARCH-08.* The pnpm 12 lockfile (v9) records no build-script flags, so a
   test cannot see the lifecycle scripts of packages for other platforms without network. Resolution: the test checks
   every *installed* package's manifest (scripts / `gypfile`) against `allowBuilds`, checks the `allowBuilds` map is
   exactly the three denials, and the CI matrix's `pnpm install --frozen-lockfile` on Linux/macOS/Windows covers the
   other platforms (pnpm ≥ 11 fails with `ERR_PNPM_IGNORED_BUILDS` on any unreviewed build script). Note: with pi-ai
   deferred, `@google/genai` and `protobufjs` are not in today's tree; their denials stay so MS1 needs no policy edit.
   `fsevents@2.3.3` (macOS, optional, via Vite) is in the lockfile.
3. *Release-age override detection (recheck N1).* T-ARCH-08 refuses any `minimumReleaseAge*` key, including
   `minimumReleaseAgeExclude`, in `pnpm-workspace.yaml` or `.npmrc` (comment lines ignored; the detector is proven
   on planted keys). The lockfile was resolved under pnpm's default policy (never `minimumReleaseAge: 0`); pnpm wrote
   no exclusion because no pin in today's set is younger than 24 h. `CI=true pnpm install --frozen-lockfile` from an
   empty `node_modules` exits 0.
4. *Ports importing ports.* The ring rule says "ports imports domain types only"; `ports/sources.ts`
   (`DatasetAdapter.join(store: RecordsRepo …)`) needs the store port's types. The checker allows ports → ports and
   ports → domain, **type-only** in both cases (a value import from a port fails).
5. *Service built-in ban.* "no `node:fs/net/http`" is enforced as fs, fs/promises, net, http, https, http2, dgram, dns,
   dns/promises, tls (the network/file family; conservative reading).
6. *CI pnpm.* CI installs `corepack@0.34.6` (the version verified locally) before `corepack enable` so the pinned
   pnpm 12.9.1 is fetched by the same corepack release on Node 22.19.0 and 24.21.0.
7. *TypeScript 7.0.2 (spec-SP7).* `tsc -p tsconfig.build.json` emits `dist/` correctly for the MS0 tree; no fallback to
   6.x needed so far.

**Recheck items:** N1 handled (no `minimumReleaseAge*` key; detector test; frozen install verified). N2–N7 not touched
by MS0.
