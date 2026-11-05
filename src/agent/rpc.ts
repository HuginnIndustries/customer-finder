// A06 D064 / D065 / D067 / D071 agent/rpc — the agent RPC wire protocol between the MCP process and a running `serve`
// (`POST /api/v1/agent/hello` and `POST /api/v1/agent/call` on serve's 127.0.0.1 listener). SDK- and HTTP-free: the
// MCP side (mcp/router, mcp/agent-client) and the serve side (agent/rpc-host behind server/routes/agent) share these
// definitions, including the two HMAC constructions of D071 (node:crypto, allowed in the agent ring).
//
// **Hello** (D071, before every forwarded call, on the connection the call then uses): the MCP process sends
// `{rpc: 1, nonce}` (32 random bytes, base64url) with NO Authorization header and nothing else; serve answers
// `{rpc, proof}` with `proof = HMAC-SHA256(agentToken, "cf-agent-hello\n" + nonce + "\n" + pid + "\n" + port)`
// (base64url) over its own pid and port. The MCP process recomputes the proof from its own copy of the token and the
// pid and port `server.json` names; otherwise it sends nothing (a stale `server.json` whose port another program now
// holds gets neither the token nor the arguments). PR #3 review P3-6: the answer carries only what the client checks
// (no pid, port or app version for any local process to read); a hello of another `rpc` is refused with a signed
// `config_error` (422, signed over the hello's nonce like a call's answer).
//
// **Response signature** (D071, P3-5): every call carries a fresh nonce in `X-Customer-Finder-Nonce`; serve signs
// every answer of an authenticated call (200, refusal or server error) with `X-Customer-Finder-Signature:
// HMAC-SHA256(agentToken, "cf-agent-resp\n" + nonce + "\n" + status + "\n" + sha256hex(body))` (base64url; `status`
// the HTTP status code in decimal); the MCP process verifies it before parsing, so a status swapped in transit (a 5xx
// turned into a 4xx refusal that would give the plan token back) does not verify.
//
// Request body (JSON, ≤ AGENT_BODY_LIMIT — derived from the argument caps, see there):
//   {rpc: 1, version: "<appVersion>", tool, args, editor: "agent", waitMs?, consent?}
// - `rpc` / `version`: checked first; any mismatch is `config_error` naming both versions, nothing runs (§3.4).
// - `tool`: a write tool, an egress tool or `operation_get` (reads stay in the MCP process, D069).
// - `args`: the tool's arguments as the MCP client sent them (already validated and cap-checked by the MCP side;
//   serve validates again with the same schemas). For an egress tool `args` is `{}`: its own arguments are
//   `{planToken, waitMs}`, and plan tokens never leave the MCP process — `waitMs` travels at the top level instead.
// - `editor`: `"agent"` only (field_sources / created_via of every row the core writes).
// - `consent` (egress tools only, required for them): the approved execution the MCP process produced after its own
//   plan-token check and consent gate — `{request, plan, planFingerprint, followUp?}`: the plan arguments, the plan
//   the human saw (no token) and its fingerprint; `followUp: true` = the confirmed re-run of an oversized download
//   (§7.3). serve recomputes the plan for `request` on its own config and refuses drift (`conflict`, nothing sent).
//
// Response (HTTP 200; a refusal of the call itself is an HTTP error with the server's standard error body):
//   {rpc: 1, envelope, progress, operation?, followUp?, planSpent?, destructive?}
// - `envelope`: the tool's A05 §5 / §6 envelope (`{ok: true, data, untrusted, attribution, warnings}` or
//   `{ok: false, error, untrusted}`), redacted by serve; the MCP process wraps it (text block, its own redaction).
// - `progress`: the operation progress events serve saw while the call waited (relayed by the MCP process as
//   `notifications/progress`; there is no SSE on this route).
// - `operation`: the operation the call started (`started: true`) or looked at, with its status.
// - `followUp`: an oversized download that ended `needs_confirmation` — `{tool, request, planFingerprint, message}`;
//   the MCP process mints its own follow-up plan token for it (§7.3).
// - `planSpent`: whether serve used a forwarded consent (execution started, or drift refused it) — present on every
//   answer (false for a call without consent). Every refusal before execution says `planSpent: false` explicitly,
//   the HTTP refusals of the call too (`{error, planSpent: false}`). The MCP process restores its plan token only
//   on a signature-verified `planSpent: false` (or when no connection was made); anything else keeps it spent. An
//   operation refused at start (PR #2 review P2-7: no AI provider, a busy per-kind lock in serve) sent nothing and
//   answers `planSpent: false` too, like a local call that gives its token back.
// - `destructive` (PR #2 review P2-3): the destructive items the call kept against serve's per-token cap (every
//   answer; 0 when none) — trash / merge / contacts_remove / notes_replace items that succeeded, edit items that
//   really cleared or overwrote a stored value, an export that replaced a file. The MCP process settles its own
//   reservation for the call to it (never above what it reserved).
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { DEFAULT_WAIT_MS, MAX_WAIT_MS } from "./operations.js";
import { PlanRequestSchema } from "./plan.js";
import { PLAN_ACTIONS, PlanSchema } from "./schemas.js";

/** The protocol version of the agent route (`server.json` `agent.rpc`, the body's `rpc`). */
export const AGENT_RPC = 1;
export const AGENT_CALL_PATH = "/api/v1/agent/call";
/** D071: serve proves it holds the agent token before the MCP process sends anything else. */
export const AGENT_HELLO_PATH = "/api/v1/agent/hello";
/** The custom request header a browser page cannot send without a (refused) CORS preflight (§3.2). */
export const AGENT_HEADER = "x-customer-finder-agent";
/** D071: the per-call nonce the answer's signature covers. */
export const NONCE_HEADER = "x-customer-finder-nonce";
/** D071: the HMAC of an answer (see the header). */
export const SIGNATURE_HEADER = "x-customer-finder-signature";
/** A nonce: 32 random bytes, base64url (43 characters). */
export const NONCE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/**
 * D072 (review S3): the body cap of `POST /api/v1/agent/call`, derived from the argument caps — the agent route must
 * take every call that is valid locally (the browser routes keep their 1 MiB cap). The largest legal call is
 * `outreach_save` (and `outreach_update`): 50 items × (subject 1 000 + body 50 000 + notes 10 000 + promptVersion 40
 * characters), every character written as a 6-byte JSON escape (`\u0001`, a lone surrogate): 18 318 563 bytes of
 * arguments (test/server/agent-body-cap.test.ts derives this from the zod schemas of every routable tool), plus the
 * wire fields (< 1 KiB). An egress call's consent is the app's own plan, its fingerprint ≤ 200 000 characters
 * (≤ 1.2 MB escaped). 18.3 MB + 30 % margin, rounded up to the next MiB: 24 MiB.
 */
export const AGENT_BODY_LIMIT = 24 * 1024 * 1024;
/** The body cap of the hello (`{rpc, nonce}` is ~70 bytes). */
export const HELLO_BODY_LIMIT = 1024;

/** A fresh nonce (32 random bytes, base64url). */
export function newNonce(): string {
  return randomBytes(32).toString("base64url");
}

const hmac = (token: string, text: string): string =>
  createHmac("sha256", Buffer.from(token, "utf8")).update(text, "utf8").digest("base64url");

/** D071: serve's hello proof for `nonce` (bound to its pid and port). */
export function helloProof(token: string, nonce: string, pid: number, port: number): string {
  return hmac(token, `cf-agent-hello\n${nonce}\n${pid}\n${port}`);
}

/** D071 / P3-5: the signature of an answer (its HTTP status and body) for the call's nonce. */
export function responseSignature(token: string, nonce: string, status: number, body: Uint8Array): string {
  return hmac(token, `cf-agent-resp\n${nonce}\n${status}\n${createHash("sha256").update(body).digest("hex")}`);
}

/** Constant-time comparison of a presented MAC with the expected one (any other shape is false). */
export function macMatches(presented: unknown, expected: string): boolean {
  if (typeof presented !== "string") return false;
  const a = Buffer.from(presented, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** D071: the hello body (no token, no arguments). */
export const AgentHelloSchema = z.strictObject({ rpc: z.number().int(), nonce: z.string().regex(NONCE_PATTERN) });
/** D071 / P3-6: serve's hello answer — only what the client checks (the proof binds serve's pid and port). */
export const AgentHelloResponseSchema = z.strictObject({
  rpc: z.number().int(),
  proof: z.string().max(100),
});
export type AgentHelloResponse = z.infer<typeof AgentHelloResponseSchema>;
/** A06 §5: `operation_get` / `operation_cancel` of a routed operation after its `serve` exited. */
export const SERVER_STOPPED_MESSAGE = "Unknown operation handle: the server that ran this operation has stopped";
/** P3-7: a remote handle whose (live) serve could not be reached — retryable, the operation may still run. */
export function serverUnreachableMessage(pid: number): string {
  return `Cannot reach the customer-finder serve (pid ${pid}) that runs this operation; it may still be running — retry in a moment`;
}
/** Max progress events one response carries (the newest). */
export const MAX_PROGRESS_EVENTS = 100;

/** §3.4: the refusal of a call from another protocol or app version. */
export function versionMismatchMessage(
  pid: number,
  serve: { version: string; rpc: number },
  mcp: { version: string; rpc: number },
): string {
  const proto = serve.rpc !== mcp.rpc;
  const s = proto ? `${serve.version} (agent protocol ${serve.rpc})` : serve.version;
  const m = proto ? `${mcp.version} (agent protocol ${mcp.rpc})` : mcp.version;
  return `customer-finder serve (pid ${pid}) runs version ${s}, this MCP server runs ${m} — restart one of them`;
}

/** The first look at a body (§3.4): its protocol and app version, before anything else is read. */
export const AgentHandshakeSchema = z.object({ rpc: z.number(), version: z.string().max(100) });

/** An approved egress execution as forwarded (A06 §5): what to recompute, what the human saw, its fingerprint. */
export const ConsentWireSchema = z.strictObject({
  request: PlanRequestSchema,
  plan: PlanSchema,
  planFingerprint: z.string().min(1).max(200_000),
  followUp: z.literal(true).optional(),
});
export type ConsentWire = z.infer<typeof ConsentWireSchema>;

export const AgentCallSchema = z.strictObject({
  rpc: z.literal(AGENT_RPC),
  version: z.string().min(1).max(100),
  tool: z.string().min(1).max(60),
  args: z.record(z.string(), z.unknown()),
  editor: z.literal("agent"),
  waitMs: z.number().int().min(0).max(MAX_WAIT_MS).optional(),
  consent: ConsentWireSchema.optional(),
});
export type AgentCall = z.infer<typeof AgentCallSchema>;

export const ProgressWireSchema = z.strictObject({
  seq: z.number().int(),
  at: z.string(),
  event: z.string(),
  data: z.record(z.string(), z.unknown()).optional(),
});

/** §7.3 over the route: the follow-up of an oversized download (the MCP process mints the token). */
export const FollowUpWireSchema = z.strictObject({
  tool: z.enum(PLAN_ACTIONS),
  request: PlanRequestSchema,
  planFingerprint: z.string(),
  message: z.string(),
});
export type FollowUpWire = z.infer<typeof FollowUpWireSchema>;

export const AgentCallResponseSchema = z.strictObject({
  rpc: z.literal(AGENT_RPC),
  envelope: z.record(z.string(), z.unknown()),
  progress: z.array(ProgressWireSchema).max(MAX_PROGRESS_EVENTS),
  operation: z
    .strictObject({ operationId: z.string(), kind: z.string(), status: z.string(), started: z.boolean() })
    .optional(),
  followUp: FollowUpWireSchema.optional(),
  planSpent: z.boolean().optional(),
  destructive: z.number().int().min(0).optional(),
});
export type AgentCallResponse = z.infer<typeof AgentCallResponseSchema>;

export { DEFAULT_WAIT_MS };
