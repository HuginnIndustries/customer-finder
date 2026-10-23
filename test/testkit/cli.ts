// CLI harness (spec-M36, MS13): runs `runCli` in-process against the real app container in a temp data directory,
// with the container's test seams only — an in-memory keychain, one undici MockAgent for every fixed host (net connect
// disabled), a scripted LLM, a fake resolver and the test-only fetch-gate dial hook towards a 127.0.0.1 stub.
// Never the developer's keychain or data directory; no public network.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { App, AppTestHooks } from "../../src/app/container.js";
import { type CliIo, runCli } from "../../src/cli/run.js";
import { FakeLlm } from "./fake-llm.js";
import { FakeResolver } from "./fake-resolver.js";
import { MemoryKeyring } from "./memory-keyring.js";
import { MockFileHost } from "./mock-file-host.js";
import { TS_WORKER_EXEC_ARGV } from "./worker-host.js";

export interface CliResult {
  code: number;
  out: string;
  err: string;
  /** stdout parsed as JSON. */
  json<T = Record<string, unknown>>(): T;
}

export interface RunOptions {
  stdin?: string;
  tty?: boolean;
  /** Answer to y/N questions on a TTY. */
  answer?: boolean;
  /** Called with a trigger that simulates SIGINT, once the app is open. */
  interrupt?: (sigint: () => void, app: App) => void;
}

export class CliHarness {
  readonly dir = mkdtempSync(path.join(tmpdir(), "cf-cli-"));
  readonly keyring = new MemoryKeyring();
  readonly llm = new FakeLlm();
  readonly files = new MockFileHost();
  readonly agent = this.files.agent;
  readonly resolver = new FakeResolver();
  llmBuilds = 0;
  hooks: AppTestHooks;
  lastApp: App | null = null;

  constructor(extra: Partial<AppTestHooks> = {}) {
    this.hooks = {
      keyring: this.keyring,
      dispatcher: this.agent,
      resolver: this.resolver,
      llmFactory: () => {
        this.llmBuilds++;
        return this.llm;
      },
      workerExecArgv: TS_WORKER_EXEC_ARGV,
      downloadRetryDelaysMs: [0, 0, 0],
      ...extra,
    };
  }

  async run(argv: readonly string[], o: RunOptions = {}): Promise<CliResult> {
    let out = "";
    let err = "";
    const handlers = new Set<() => void>();
    const sigint = () => {
      for (const h of [...handlers]) h();
    };
    const io: CliIo = {
      out: (s) => {
        out += s;
      },
      err: (s) => {
        err += s;
      },
      stdinIsTTY: o.tty === true,
      readStdin: async () => o.stdin ?? "",
      readSecret: async () => o.stdin ?? "",
      ask: async () => o.answer === true,
      onInterrupt(cb) {
        handlers.add(cb);
        return () => handlers.delete(cb);
      },
    };
    const code = await runCli(argv, io, {
      dataDir: this.dir,
      test: this.hooks,
      onApp: (app) => {
        this.lastApp = app;
        o.interrupt?.(sigint, app);
      },
    });
    return {
      code,
      out,
      err,
      json<T>() {
        return JSON.parse(out) as T;
      },
    };
  }

  /** Runs and fails the test with the output when the exit code differs. */
  async ok(argv: readonly string[], o: RunOptions = {}, expected = 0): Promise<CliResult> {
    const r = await this.run(argv, o);
    if (r.code !== expected)
      throw new Error(`exit ${r.code} (expected ${expected}) for ${argv.join(" ")}\n${r.out}\n${r.err}`);
    return r;
  }

  async dispose(): Promise<void> {
    await this.files.close();
    rmSync(this.dir, { recursive: true, force: true });
  }
}
