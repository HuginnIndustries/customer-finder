// spec-M19 adapters/system — the worker-thread protocol shared by the host and its worker entries: a worker posts
// exactly one result message `{ cfWorker: "result", value }`; any other message is progress (`onMessage`).
// Kept free of `node:*` imports so worker entries load it cheaply.

export const WORKER_RESULT_TAG = "result" as const;

export interface WorkerResultMessage<O> {
  cfWorker: typeof WORKER_RESULT_TAG;
  value: O;
}

export function resultMessage<O>(value: O): WorkerResultMessage<O> {
  return { cfWorker: WORKER_RESULT_TAG, value };
}

export function isResultMessage(m: unknown): m is WorkerResultMessage<unknown> {
  return typeof m === "object" && m !== null && (m as { cfWorker?: unknown }).cfWorker === WORKER_RESULT_TAG;
}
