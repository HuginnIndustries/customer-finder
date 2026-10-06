// spec-M35 web build (Locked Stack: Vite 8.3.2 + @preact/preset-vite 2.10.6 + Preact 10.29.8): `web/` → `dist/web/`,
// served by the local server (spec-M34) under the CSP of spec-R155 — no inline script or style, no external origin,
// no data: assets, no module-preload polyfill (it would be inlined).
import preact from "@preact/preset-vite";
import { defineConfig } from "vite";

export default defineConfig({
  root: "web",
  base: "/",
  plugins: [
    preact({ devtoolsInProd: false, devToolsEnabled: false, prefreshEnabled: false, reactAliasesEnabled: false }),
  ],
  build: {
    outDir: "../dist/web",
    emptyOutDir: true,
    modulePreload: { polyfill: false },
    assetsInlineLimit: 0,
    sourcemap: false,
    cssCodeSplit: false,
  },
});
