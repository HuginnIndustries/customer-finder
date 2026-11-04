// A06 D064 / D065 / D071 mcp/agent-client — the MCP process's client of `serve`'s agent route over node:http to
// 127.0.0.1:<port> (the port and token from `server.json`). The only network code in src/mcp, and it only ever dials
// the loopback listener `server.json` names for a `serve` that holds this data directory's lock (mcp/router decides).
// Neither the token nor a header is logged or put into an error message.
// - **Hello first** (D071): every call starts with `POST /api/v1/agent/hello` — `{rpc, nonce}` only, NO
//   Authorization header, no arguments — on a keep-alive connection of its own. The answer `{rpc, proof}` (P3-6) must
//   carry serve's proof of the agent token (HMAC over the nonce, pid and port; agent/rpc `helloProof`, recomputed here
//   for the pid and port `server.json` names and compared in constant time). Anything else — a foreign listener on a
//   stale `server.json`'s port, garbage, a wrong proof — is `UnverifiedServeError`: the token and the arguments were
//   never sent (the router then treats `server.json` as stale). The one exception (P3-6): serve's own refusal of
//   another agent protocol, a 422 `config_error` signed over the hello's nonce, is a `CallRefusedError`
//   `config_error` naming both versions (nothing but the hello was sent). No verification is cached: a listener that
//   took the port over after serve died would otherwise receive the next call.
// - **Then the call, on the same connection**: `POST /api/v1/agent/call` is written only once the request holds the
//   verified socket (else it is destroyed unsent); its headers are Host, Authorization (bearer agent token),
//   X-Customer-Finder-Agent: 1, X-Customer-Finder-Nonce (fresh per call), Content-Type and Content-Length (plus the
//   keep-alive Connection header) — never Origin or Cookie. A call body over AGENT_BODY_LIMIT is refused here
//   (`validation`, nothing sent; D072).
// - **Signed answers** (D071, P3-5): the answer's `X-Customer-Finder-Signature` (HMAC over the nonce, the HTTP status
//   and the body's SHA-256) is verified before anything is parsed; a missing or wrong signature — a status swapped in
//   transit included — is an `internal` error naming the port, and there is no fallback (the call may have reached
//   something).
// - A failure before the TCP connection was established (serve gone: ECONNREFUSED, …) is `NotConnectedError`: nothing
//   reached serve, so the router may retry the call locally once (A06 §2).
// - A failure after the call was sent (serve stopped mid-call) is an `internal` error naming serve's pid: the call may
//   have run.
// - Cancelling the MCP call aborts the request; serve sees the connection close and cancels the call there
//   (an operation it started is cancelled, A05 §7.5). P3-2: an abort before the call request was written (during
//   the hello, or before the verified socket was handed to the call) is `CancelledUnsentError` — nothing but the
//   hello was sent, so the router keeps the plan token valid; after the call was written it is a plain `cancelled`.
// - A signed 4xx answer is the server's standard error body `{error: {kind, message}, planSpent}` → a
//   `CallRefusedError` of that kind carrying `planSpent` (D073: serve refused before execution says `false`; a 413 is
//   `validation`, D072; P3-3: a 429 — serve's in-flight budget — is a retryable `operation_busy`, exit 4, with
//   `details {pid, mode: "serve"}` like a held lock). A 5xx (or any other non-200) is an `internal` error, never a
//   refusal: the call may have run, and an egress plan token stays spent. A 200 answer is validated against the wire
//   schema (agent/rpc).
import http from "node:http";
import {
  AGENT_BODY_LIMIT,
  AGENT_CALL_PATH,
  AGENT_HEADER,
  AGENT_HELLO_PATH,
  AGENT_RPC,
  type AgentCall,
  type AgentCallResponse,
  AgentCallResponseSchema,
  AgentHelloResponseSchema,
  helloProof,
  macMatches,
  NONCE_HEADER,
  newNonce,
  responseSignature,
  SIGNATURE_HEADER,
  versionMismatchMessage,
} from "../agent/rpc.js";
import { ERROR_KINDS, type ErrorKind, isServiceError, ServiceError } from "../domain/model/index.js";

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
 * D071: the listener on `server.json`'s port did not prove it is this data directory's `serve` (the hello failed, or
 * the verified connection closed before the call was written). Only the hello's nonce was sent — never the token or
 * the arguments — so the router treats `server.json` as stale.
 */
export class UnverifiedServeError extends Error {
  constructor(
    readonly port: number,
    readonly reason: string,
  ) {
    super(`the listener on 127.0.0.1:${port} did not prove it is customer-finder serve (${reason})`);
    this.name = "UnverifiedServeError";
  }
}

/**
 * P3-2: the MCP call was cancelled before the call request was written (during the hello, or before the verified
 * connection was handed to it): nothing but the hello reached serve. Still a `cancelled` ServiceError for any caller
 * that does not care; the router keeps the plan token valid and the destructive reservation refunded.
 */
export class CancelledUnsentError extends ServiceError {
  constructor() {
    super("cancelled", "Cancelled before the call was sent to customer-finder serve — nothing was sent");
    this.name = "CancelledUnsentError";
  }
}

/**
 * serve refused the call itself (a signed 4xx answer: the version check, a refused body, the routing rules) — nothing
 * ran. `planSpent` is what serve said (D073: the router restores an egress plan token only on `false`).
 */
export class CallRefusedError extends ServiceError {
  readonly planSpent: boolean | undefined;
  constructor(
    kind: ErrorKind,
    message: string,
    opts: { details?: Record<string, unknown>; planSpent?: boolean | undefined } = {},
  ) {
    super(kind, message, opts.details ? { details: opts.details } : {});
    this.planSpent = opts.planSpent;
  }
}

/**
 * D072: the largest answer the client reads. The largest legal answers are `outreach_save` / `outreach_update`
 * echoing 50 drafts of up to 61 040 characters each (subject, body, notes; ≤ 18.3 MB with every character a 6-byte
 * JSON escape) plus their row metadata, attribution and progress — 32 MiB keeps over 50 % margin.
 */
export const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
/** The largest hello answer read (a real one is ~200 bytes). */
export const MAX_HELLO_BYTES = 64 * 1024;
/** How long the hello may take before the listener counts as unverified. */
export const HELLO_TIMEOUT_MS = 10_000;
/** On top of the call's own `waitMs`: how long a routed call may take before the client gives up. */
export const CALL_GRACE_MS = 120_000;

export interface AgentClient {
  call(target: RouteTarget, body: AgentCall, signal: AbortSignal): Promise<AgentCallResponse>;
}

/** D072: the refusal of a call body above the agent route's cap (nothing is sent). */
export function tooLargeMessage(bytes: number): string {
  return `This call is ${bytes} bytes as JSON, above the ${AGENT_BODY_LIMIT}-byte limit of customer-finder serve's agent route — split it into smaller batches`;
}

function waitOf(body: AgentCall): number {
  const w = body.waitMs ?? (body.args as { waitMs?: unknown }).waitMs;
  return typeof w === "number" && Number.isFinite(w) ? w : 25_000;
}

type Socket = NonNullable<http.ClientRequest["socket"]>;

interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  socket: Socket | null;
}

interface Exchange {
  target: RouteTarget;
  agent: http.Agent;
  path: string;
  headers: Record<string, string>;
  payload: string;
  signal: AbortSignal;
  timeoutMs: number;
  maxBytes: number;
  /** Runs when the request holds its socket, before anything is written: false → destroyed unsent (`unsent`). */
  gate?: (socket: Socket) => boolean;
  /** A failure after the TCP connection (before it: NotConnectedError). */
  broken: () => Error;
  timedOut: () => Error;
  tooLarge: () => Error;
  unsent?: () => Error;
}

/** The request options of every request of this client: 127.0.0.1 and nothing else. */
function requestOptions(target: RouteTarget, agent: http.Agent, pathName: string, headers: Record<string, string>) {
  return {
    host: "127.0.0.1",
    port: target.port,
    method: "POST",
    path: pathName,
    agent,
    headers: { host: `127.0.0.1:${target.port}`, [AGENT_HEADER]: "1", "content-type": "application/json", ...headers },
  };
}

/** One request on `o.agent`; resolves with the whole answer (≤ `maxBytes`). */
function exchange(o: Exchange): Promise<Answer> {
  return new Promise<Answer>((resolve, reject) => {
    let connected = false;
    /** P3-2: the request was handed its payload (from here on it may have reached the peer). */
    let written = false;
    let settled = false;
    let socket: Socket | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const done = (f: () => void) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort) o.signal.removeEventListener("abort", onAbort);
      f();
    };
    const headers = { ...o.headers, "content-length": String(Buffer.byteLength(o.payload)) };
    const req = http.request(requestOptions(o.target, o.agent, o.path, headers), (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (d: Buffer) => {
        size += d.length;
        if (size > o.maxBytes) {
          req.destroy();
          done(() => reject(o.tooLarge()));
          return;
        }
        chunks.push(d);
      });
      res.on("error", () => done(() => reject(o.broken())));
      res.on("end", () =>
        done(() => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks), socket })),
      );
    });
    req.on("socket", (s: Socket) => {
      socket = s;
      // nothing has been written yet: a socket that fails the gate gets no byte of this request
      if (o.gate && !o.gate(s)) {
        req.destroy();
        done(() => reject((o.unsent ?? o.broken)()));
        return;
      }
      if (s.connecting) {
        s.once("connect", () => {
          connected = true;
        });
      } else connected = true;
      written = true;
      req.end(o.payload);
    });
    req.on("error", (e: NodeJS.ErrnoException) => {
      done(() => reject(connected ? o.broken() : new NotConnectedError(e.code ?? "error")));
    });
    onAbort = () => {
      req.destroy();
      done(() => reject(written ? new ServiceError("cancelled", "Cancelled") : new CancelledUnsentError()));
    };
    if (o.signal.aborted) {
      onAbort();
      return;
    }
    o.signal.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      req.destroy();
      done(() => reject(o.timedOut()));
    }, o.timeoutMs);
    timer.unref?.();
  });
}

/**
 * D071: the hello — returns the verified connection, or throws (UnverifiedServeError / NotConnectedError; P3-6: serve's
 * signed refusal of this agent protocol → CallRefusedError `config_error`; P3-2: an abort → CancelledUnsentError).
 */
async function hello(target: RouteTarget, agent: http.Agent, signal: AbortSignal, version: string): Promise<Socket> {
  const nonce = newNonce();
  const unverified = (reason: string) => new UnverifiedServeError(target.port, reason);
  let a: Answer;
  try {
    a = await exchange({
      target,
      agent,
      path: AGENT_HELLO_PATH,
      headers: {},
      payload: JSON.stringify({ rpc: AGENT_RPC, nonce }),
      signal,
      timeoutMs: HELLO_TIMEOUT_MS,
      maxBytes: MAX_HELLO_BYTES,
      broken: () => unverified("the connection closed"),
      timedOut: () => unverified("no answer"),
      tooLarge: () => unverified("an oversized answer"),
    });
  } catch (e) {
    // P3-2: cancelled during the hello — the call was never written
    if (isServiceError(e, "cancelled")) throw new CancelledUnsentError();
    throw e;
  }
  let json: unknown;
  try {
    json = JSON.parse(a.body.toString("utf8"));
  } catch {
    throw unverified(a.status === 200 ? "not a hello answer" : `HTTP ${a.status} to the hello`);
  }
  if (a.status !== 200) {
    // P3-6: serve's own refusal of this protocol, signed over the hello's nonce — a definite answer, not a stranger
    const refusal = json as { error?: { kind?: unknown; details?: { rpc?: unknown } } } | null;
    const signed = macMatches(a.headers[SIGNATURE_HEADER], responseSignature(target.token, nonce, a.status, a.body));
    if (signed && a.status === 422 && refusal?.error?.kind === "config_error") {
      const rpc = typeof refusal.error.details?.rpc === "number" ? refusal.error.details.rpc : -1;
      const serve = { version: target.version, rpc };
      const mcp = { version, rpc: AGENT_RPC };
      throw new CallRefusedError("config_error", versionMismatchMessage(target.pid, serve, mcp), {
        details: { pid: target.pid, serve, mcp },
        planSpent: false,
      });
    }
    throw unverified(`HTTP ${a.status} to the hello`);
  }
  const h = AgentHelloResponseSchema.safeParse(json);
  if (!h.success) throw unverified("not a hello answer");
  // P3-6: the proof is bound to server.json's pid and port (recomputed here, never read from the answer)
  if (!macMatches(h.data.proof, helloProof(target.token, nonce, target.pid, target.port))) {
    throw unverified("no valid proof of the agent token");
  }
  if (h.data.rpc !== AGENT_RPC) throw unverified(`it speaks agent protocol ${h.data.rpc}`);
  if (!a.socket) throw unverified("no connection");
  return a.socket;
}

/** The node:http client of the agent route (stateless: one keep-alive connection per call, hello first). */
export class HttpAgentClient implements AgentClient {
  async call(target: RouteTarget, body: AgentCall, signal: AbortSignal): Promise<AgentCallResponse> {
    const payload = JSON.stringify(body);
    const bytes = Buffer.byteLength(payload);
    // D072: the route would answer 413; refused here before anything is sent
    if (bytes > AGENT_BODY_LIMIT) {
      throw new ServiceError("validation", tooLargeMessage(bytes), { details: { bytes, limit: AGENT_BODY_LIMIT } });
    }
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const verified = await hello(target, agent, signal, body.version);
      const nonce = newNonce();
      const a = await exchange({
        target,
        agent,
        path: AGENT_CALL_PATH,
        headers: { authorization: `Bearer ${target.token}`, [NONCE_HEADER]: nonce },
        payload,
        signal,
        timeoutMs: waitOf(body) + CALL_GRACE_MS,
        maxBytes: MAX_RESPONSE_BYTES,
        // D071: the call goes out only on the connection the hello verified
        gate: (s) => s === verified,
        unsent: () => new UnverifiedServeError(target.port, "the verified connection closed before the call"),
        broken: () => stoppedError(target),
        timedOut: () => new ServiceError("timeout", `customer-finder serve (pid ${target.pid}) did not answer in time`),
        tooLarge: () => new ServiceError("internal", "The answer of customer-finder serve was too large"),
      });
      // D071 / P3-5: verified (status and body) before anything of the answer is read
      if (!macMatches(a.headers[SIGNATURE_HEADER], responseSignature(target.token, nonce, a.status, a.body))) {
        throw new ServiceError(
          "internal",
          `The answer on 127.0.0.1:${target.port} is not signed by customer-finder serve (pid ${target.pid}), so it is not trusted; the call may have reached another program — check the web app before retrying`,
        );
      }
      return parse(a.status, a.body.toString("utf8"), target);
    } finally {
      agent.destroy();
    }
  }
}

/** The default client (stateless, so one instance serves every router). */
export const httpAgentClient: AgentClient = new HttpAgentClient();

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
    const o = json as {
      error?: { kind?: unknown; message?: unknown; details?: unknown; fields?: unknown };
      planSpent?: unknown;
    } | null;
    const err = o?.error;
    const kind = typeof err?.kind === "string" ? err.kind : "";
    const message = typeof err?.message === "string" ? err.message : `HTTP ${status}`;
    const planSpent = typeof o?.planSpent === "boolean" ? o.planSpent : undefined;
    // D073 (review S5): only a 4xx is a refusal; a 5xx may have come after the call ran — never restore on it
    if (status < 400 || status >= 500) {
      throw new ServiceError(
        "internal",
        `customer-finder serve (pid ${target.pid}) failed the call (HTTP ${status} ${kind || "error"}: ${message}) — it may have run; check the web app before retrying`,
      );
    }
    // P3-3: serve's in-flight budget — nothing ran; retryable, shaped like a held lock (exit 4)
    if (status === 429) {
      throw new CallRefusedError(
        "operation_busy",
        `customer-finder serve (pid ${target.pid}) is busy with other agent calls (${message})`,
        { planSpent, details: { pid: target.pid, mode: "serve" } },
      );
    }
    // D072 (review S3): a body above the route's cap is the caller's to split
    if (status === 413) {
      throw new CallRefusedError(
        "validation",
        `This call is too large for customer-finder serve's agent route (${message}) — split it into smaller batches`,
        { planSpent },
      );
    }
    if ((ERROR_KINDS as readonly string[]).includes(kind)) {
      const details =
        err?.details !== null && typeof err?.details === "object"
          ? (err.details as Record<string, unknown>)
          : undefined;
      throw new CallRefusedError(kind as ErrorKind, message, { planSpent, ...(details ? { details } : {}) });
    }
    // an auth or transport refusal (401 / 403 / 415): server.json is stale or this build is broken
    throw new CallRefusedError(
      "internal",
      `customer-finder serve (pid ${target.pid}) refused the agent call (HTTP ${status} ${kind || "error"}: ${message})`,
      { planSpent },
    );
  }
  const r = AgentCallResponseSchema.safeParse(json);
  if (!r.success)
    throw new ServiceError("internal", `customer-finder serve (pid ${target.pid}) sent an invalid answer`);
  return r.data;
}
