// spec-M19 adapters/system — WorkerHost over `node:worker_threads` (review F04; spec-R130, R144, PH16). One thread per
// run: started with `resourceLimits`, bounded by a deadline, terminated on overrun, cancel, error or completion; the
// promise settles only after the thread has stopped, so an overrun can never keep running in the background.
import { Worker } from "node:worker_threads";
import type { WorkerHost, WorkerOutcome, WorkerRunOptions } from "../../ports/worker.js";
import { isResultMessage } from "./worker-protocol.js";

export interface ThreadWorkerHostOptions {
  /** `execArgv` of every worker (default: none — the parent's flags are not inherited). */
  execArgv?: string[];
}

export class ThreadWorkerHost implements WorkerHost {
  readonly #execArgv: string[];
  readonly #live = new Set<Worker>();

  constructor(opts: ThreadWorkerHostOptions = {}) {
    this.#execArgv = opts.execArgv ?? [];
  }

  /** Threads currently alive (0 once every run has settled). */
  get liveWorkers(): number {
    return this.#live.size;
  }

  run<I, O>(moduleUrl: string, input: I, opts: WorkerRunOptions): Promise<WorkerOutcome<O>> {
    if (opts.signal.aborted) return Promise.resolve({ kind: "error", error: "cancelled", message: "Cancelled" });
    if (!Number.isFinite(opts.deadlineMs) || opts.deadlineMs <= 0) {
      return Promise.resolve({ kind: "error", error: "crash", message: "invalid worker deadline" });
    }
    return new Promise<WorkerOutcome<O>>((resolve) => {
      let worker: Worker;
      try {
        const limits: { maxOldGenerationSizeMb?: number; maxYoungGenerationSizeMb?: number } = {};
        if (opts.resourceLimits?.maxOldGenerationSizeMb !== undefined)
          limits.maxOldGenerationSizeMb = opts.resourceLimits.maxOldGenerationSizeMb;
        if (opts.resourceLimits?.maxYoungGenerationSizeMb !== undefined)
          limits.maxYoungGenerationSizeMb = opts.resourceLimits.maxYoungGenerationSizeMb;
        worker = new Worker(new URL(moduleUrl), {
          workerData: input,
          resourceLimits: limits,
          execArgv: this.#execArgv,
        });
      } catch (e) {
        resolve({ kind: "error", error: "crash", message: `worker failed to start: ${(e as Error).message}` });
        return;
      }
      this.#live.add(worker);
      let settled = false;
      let exited = false;
      const finish = (o: WorkerOutcome<O>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        opts.signal.removeEventListener("abort", onAbort);
        if (exited) {
          resolve(o);
          return;
        }
        worker.terminate().then(
          () => {
            this.#live.delete(worker);
            resolve(o);
          },
          () => {
            this.#live.delete(worker);
            resolve(o);
          },
        );
      };
      const onAbort = () => finish({ kind: "error", error: "cancelled", message: "Cancelled" });
      const timer = setTimeout(
        () => finish({ kind: "error", error: "timeout", message: `worker exceeded its ${opts.deadlineMs} ms budget` }),
        opts.deadlineMs,
      );
      opts.signal.addEventListener("abort", onAbort, { once: true });
      worker.on("message", (m: unknown) => {
        if (isResultMessage(m)) finish({ kind: "ok", value: m.value as O });
        else if (!settled) opts.onMessage?.(m);
      });
      worker.on("error", (e: Error) => {
        const oom = (e as { code?: string }).code === "ERR_WORKER_OUT_OF_MEMORY";
        finish({ kind: "error", error: "crash", message: oom ? "worker ran out of memory" : e.message });
      });
      worker.on("exit", (code: number) => {
        exited = true;
        this.#live.delete(worker);
        finish({
          kind: "error",
          error: "exit",
          message: `worker exited (code ${code}) without a result`,
          exitCode: code,
        });
      });
    });
  }
}
