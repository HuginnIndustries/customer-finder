// spec-M12 ports/worker — WorkerHost (review F04): runs a worker module with resource limits and a deadline and maps
// `error` / non-zero exit to an outcome. Implemented by adapters/system (M19); injected into M43 by the app.

export interface WorkerRunOptions {
  deadlineMs: number;
  /** Heap limits in MB (PH16: 64 MB for the HTML extractor). */
  resourceLimits?: { maxOldGenerationSizeMb?: number; maxYoungGenerationSizeMb?: number };
  signal: AbortSignal;
  /** Progress / record messages posted by the worker before its final result. */
  onMessage?: (msg: unknown) => void;
}

export type WorkerOutcome<O> =
  | { kind: "ok"; value: O }
  | { kind: "error"; error: "timeout" | "crash" | "exit" | "cancelled"; message: string; exitCode?: number };

export interface WorkerHost {
  /** Never rejects. `moduleUrl` is a file URL string of the worker entry. */
  run<I, O>(moduleUrl: string, input: I, opts: WorkerRunOptions): Promise<WorkerOutcome<O>>;
}
