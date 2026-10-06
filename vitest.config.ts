import { defineConfig } from "vitest/config";

export default defineConfig({
  // web component tests (test/web/*.test.tsx) compile Preact JSX; they opt into happy-dom per file
  oxc: { jsx: { runtime: "automatic", importSource: "preact" } },
  test: {
    include: ["test/**/*.test.ts", "test/**/*.test.tsx"],
    exclude: ["test/fixtures/**", "node_modules/**", "dist/**"],
    environment: "node",
    testTimeout: 20_000,
  },
});
