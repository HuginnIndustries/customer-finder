// A06 D064 / D065 / D067 agent/rpc — the agent RPC wire protocol between the MCP process and a running `serve`
// (`POST /api/v1/agent/call` on serve's 127.0.0.1 listener). SDK- and HTTP-free: the MCP side (mcp/router,
// mcp/agent-client) and the serve side (agent/rpc-host behind server/routes/agent) share these definitions.
//
// Request body (JSON, ≤ 1 MiB):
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
//   {rpc: 1, envelope, progress, operation?, followUp?, planSpent?}
// - `envelope`: the tool's A05 §5 / §6 envelope (`{ok: true, data, untrusted, attribution, warnings}` or
//   `{ok: false, error, untrusted}`), redacted by serve; the MCP process wraps it (text block, its own redaction).
// - `progress`: the operation progress events serve saw while the call waited (relayed by the MCP process as
//   `notifications/progress`; there is no SSE on this route).
// - `operation`: the operation the call started (`started: true`) or looked at, with its status.
// - `followUp`: an oversized download that ended `needs_confirmation` — `{tool, request, planFingerprint, message}`;
//   the MCP process mints its own follow-up plan token for it (§7.3).
// - `planSpent` (egress): whether serve used the forwarded consent (execution started, or drift refused it). When
//   false nothing was sent and the MCP process keeps the plan token valid, as a local call would.
import { z } from "zod";
import { DEFAULT_WAIT_MS, MAX_WAIT_MS } from "./operations.js";
import { PlanRequestSchema } from "./plan.js";
import { PLAN_ACTIONS, PlanSchema } from "./schemas.js";

/** The protocol version of the agent route (`server.json` `agent.rpc`, the body's `rpc`). */
export const AGENT_RPC = 1;
export const AGENT_CALL_PATH = "/api/v1/agent/call";
/** The custom request header a browser page cannot send without a (refused) CORS preflight (§3.2). */
export const AGENT_HEADER = "x-customer-finder-agent";
/** A06 §5: `operation_get` / `operation_cancel` of a routed operation after its `serve` exited. */
export const SERVER_STOPPED_MESSAGE = "Unknown operation handle: the server that ran this operation has stopped";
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
});
export type AgentCallResponse = z.infer<typeof AgentCallResponseSchema>;

export { DEFAULT_WAIT_MS };
