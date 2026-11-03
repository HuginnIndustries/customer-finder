// A06 D064 / D065 mcp/agent-client — the MCP process's client of `serve`'s agent route: one `POST
// /api/v1/agent/call` per routed tool call over node:http to 127.0.0.1:<port> (the port and token from
// `server.json`). The only network code in src/mcp, and it only ever dials the loopback listener of a `serve` that
// holds this data directory's lock (mcp/router decides). Headers: exactly Host, Authorization (bearer agent token),
// X-Customer-Finder-Agent: 1, Content-Type, Content-Length — never Origin or Cookie. Neither the token nor a header is
// logged or put into an error message.
// - A failure before the TCP connection was established (serve gone: ECONNREFUSED, …) is `NotConnectedError`: nothing
//   reached serve, so the router may retry the call locally once (A06 §2).
// - A failure after it (serve stopped mid-call) is an `internal` error naming serve's pid: the call may have run.
// - Cancelling the MCP call aborts the request; serve sees the connection close and cancels the call there
//   (an operation it started is cancelled, A05 §7.5).
// - A non-200 answer is the server's standard error body `{error: {kind, message}}` → a `CallRefusedError` of that
//   kind (call-level refusals, nothing ran: the version check's `config_error`, a refused body); a 200 answer is
//   validated against the wire schema (agent/rpc).
import http from "node:http";
import {
  AGENT_CALL_PATH,
  AGENT_HEADER,
  type AgentCall,
  type AgentCallResponse,
  AgentCallResponseSchema,
} from "../agent/rpc.js";
import { ERROR_KINDS, type ErrorKind, ServiceError } from "../domain/model/index.js";

/** The `serve` a call is routed to (from `server.json`, checked against the lock holder). */
export interface RouteTarget {
  pid: number;
  port: number;
  /** The agent token (never logged). */
  token: string;
  /** The app version serve announced in `server.json`. */
  version: string;
}

/** The connection to serve could not be established: nothing was sent (the router may run the call locally once). */
export class NotConnectedError extends Error {
  constructor(readonly code: string) {
    super(`customer-finder serve is not reachable (${code})`);
    this.name = "NotConnectedError";
  }
}

/**
 * serve refused the call itself (a non-200 answer: the version check, a refused body or credentials) — nothing ran
 * (the router keeps an egress plan token valid).
 */
export class CallRefusedError extends ServiceError {}

/** The largest answer the client reads (the envelopes of write tools are small; a CSV preview is 20 rows). */
export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
/** On top of the call's own `waitMs`: how long a routed call may take before the client gives up. */
export const CALL_GRACE_MS = 120_000;

export interface AgentClient {
  call(target: RouteTarget, body: AgentCall, signal: AbortSignal): Promise<AgentCallResponse>;
}

function waitOf(body: AgentCall): number {
  const w = body.waitMs ?? (body.args as { waitMs?: unknown }).waitMs;
  return typeof w === "number" && Number.isFinite(w) ? w : 25_000;
}

/** The node:http client of the agent route. */
export const httpAgentClient: AgentClient = {
  call(target, body, signal) {
    const payload = JSON.stringify(body);
    return new Promise<AgentCallResponse>((resolve, reject) => {
      let connected = false;
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      const done = (f: () => void) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        if (onAbort) signal.removeEventListener("abort", onAbort);
        f();
      };
      const req = http.request(
        {
          host: "127.0.0.1",
          port: target.port,
          method: "POST",
          path: AGENT_CALL_PATH,
          agent: false,
          headers: {
            host: `127.0.0.1:${target.port}`,
            authorization: `Bearer ${target.token}`,
            [AGENT_HEADER]: "1",
            "content-type": "application/json",
            "content-length": String(Buffer.byteLength(payload)),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (d: Buffer) => {
            size += d.length;
            if (size > MAX_RESPONSE_BYTES) {
              req.destroy();
              done(() => reject(new ServiceError("internal", "The answer of customer-finder serve was too large")));
              return;
            }
            chunks.push(d);
          });
          res.on("error", () => done(() => reject(stoppedError(target))));
          res.on("end", () =>
            done(() => {
              try {
                resolve(parse(res.statusCode ?? 0, Buffer.concat(chunks).toString("utf8"), target));
              } catch (e) {
                reject(e);
              }
            }),
          );
        },
      );
      req.on("socket", (socket) => {
        socket.once("connect", () => {
          connected = true;
        });
      });
      req.on("error", (e: NodeJS.ErrnoException) => {
        done(() => reject(connected ? stoppedError(target) : new NotConnectedError(e.code ?? "error")));
      });
      onAbort = () => {
        req.destroy();
        done(() => reject(new ServiceError("cancelled", "Cancelled")));
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => {
        req.destroy();
        done(() =>
          reject(new ServiceError("timeout", `customer-finder serve (pid ${target.pid}) did not answer in time`)),
        );
      }, waitOf(body) + CALL_GRACE_MS);
      timer.unref?.();
      req.end(payload);
    });
  },
};

function stoppedError(target: RouteTarget): ServiceError {
  return new ServiceError(
    "internal",
    `customer-finder serve (pid ${target.pid}) stopped answering during the call — check the web app before retrying`,
  );
}

function parse(status: number, text: string, target: RouteTarget): AgentCallResponse {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new ServiceError(
      "internal",
      `customer-finder serve (pid ${target.pid}) answered HTTP ${status} without JSON`,
    );
  }
  if (status !== 200) {
    const err = (json as { error?: { kind?: unknown; message?: unknown; details?: unknown; fields?: unknown } })?.error;
    const kind = typeof err?.kind === "string" ? err.kind : "";
    const message = typeof err?.message === "string" ? err.message : `HTTP ${status}`;
    if ((ERROR_KINDS as readonly string[]).includes(kind)) {
      const details =
        err?.details !== null && typeof err?.details === "object"
          ? (err.details as Record<string, unknown>)
          : undefined;
      throw new CallRefusedError(kind as ErrorKind, message, details ? { details } : {});
    }
    // an auth or transport refusal (401 / 403 / 413 / 415 / 429): server.json is stale or this build is broken
    throw new CallRefusedError(
      "internal",
      `customer-finder serve (pid ${target.pid}) refused the agent call (HTTP ${status} ${kind || "error"}: ${message})`,
    );
  }
  const r = AgentCallResponseSchema.safeParse(json);
  if (!r.success)
    throw new ServiceError("internal", `customer-finder serve (pid ${target.pid}) sent an invalid answer`);
  return r.data;
}
