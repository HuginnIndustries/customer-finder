// spec-M34 server/sse — operation progress over Server-Sent Events (spec-R143, R160): the events so far are replayed,
// new ones streamed as `progress`, a heartbeat every 15 s, and the stream ends with one final event (`done`, `failed`
// or `cancelled`) carrying the final report. The session check runs in the security middleware.
import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import type { App } from "../app/container.js";
import type { ProgressEvent } from "../services/operations/index.js";
import { HttpError } from "./body.js";

export const HEARTBEAT_MS = 15_000;
/** The operation manager's final events (no service emits these names as progress). */
const FINAL_EVENTS = new Set(["done", "failed", "cancelled"]);

export function operationEvents(c: Context, app: App, id: string, heartbeatMs = HEARTBEAT_MS): Response {
  if (!app.ops.get(id)) throw new HttpError(404, "not_found", "Unknown operation");
  return streamSSE(c, async (stream) => {
    const queue: ProgressEvent[] = app.ops.events(id);
    let wake: (() => void) | null = null;
    let closed = false;
    const unsub = app.ops.subscribe(id, (e) => {
      queue.push(e);
      wake?.();
    });
    stream.onAbort(() => {
      closed = true;
      wake?.();
    });
    const hb = setInterval(() => {
      void stream.writeSSE({ event: "heartbeat", data: "{}" }).catch(() => undefined);
    }, heartbeatMs);
    try {
      for (;;) {
        while (queue.length > 0 && !closed) {
          const e = queue.shift() as ProgressEvent;
          if (FINAL_EVENTS.has(e.event)) {
            const info = app.ops.get(id);
            await stream.writeSSE({
              event: e.event,
              id: String(e.seq),
              data: JSON.stringify({ report: info?.report ?? null, value: info?.value ?? null }),
            });
            return;
          }
          await stream.writeSSE({ event: "progress", id: String(e.seq), data: JSON.stringify(e) });
        }
        if (closed || !app.ops.get(id)) return;
        await new Promise<void>((r) => {
          wake = r;
        });
        wake = null;
      }
    } finally {
      clearInterval(hb);
      unsub();
    }
  });
}
