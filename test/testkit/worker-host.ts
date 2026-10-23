// Worker host for tests (spec-M36): the real `ThreadWorkerHost` with worker `execArgv` that let threads load the
// TypeScript sources (type stripping + the `.js` → `.ts` resolve hook in test/fixtures/workers/ts-hooks.mjs). The
// built app runs `dist/**/*.js` and passes no `execArgv`.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ThreadWorkerHost } from "../../src/adapters/system/worker-host.js";

const WORKERS = path.resolve(import.meta.dirname, "../fixtures/workers");

export const TS_WORKER_EXEC_ARGV = [
  "--experimental-strip-types",
  "--disable-warning=ExperimentalWarning",
  "--import",
  pathToFileURL(path.join(WORKERS, "ts-hooks.mjs")).href,
];

export function testWorkerHost(): ThreadWorkerHost {
  return new ThreadWorkerHost({ execArgv: TS_WORKER_EXEC_ARGV });
}

/** URL of a worker fixture in test/fixtures/workers/. */
export function workerFixture(name: string): string {
  return pathToFileURL(path.join(WORKERS, name)).href;
}
