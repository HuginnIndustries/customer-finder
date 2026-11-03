// A05 spec-M51 mcp/tools — how the MCP shell runs the agent tool catalogue (A06 D066). The tools themselves — schemas,
// annotations, `untrusted` pointers, caps and run logic — are the SDK-free tool core in agent/ (agent/catalogue); this
// file builds the core's `AgentContext` for one MCP tool call:
// - access: the `McpShell` itself (a read-only App per read call, the shared write slot for writes; A05 §4, D051);
// - the shell's operation table, plan-token store and rolling destructive cap;
// - consent: the MRTR answer the call carries (mcp/consent);
// - host facts for `app_status`: version, data directory, egress mode, the connection's protocol era, the lock holder;
// - editor `agent`, the shell clock, the request's abort signal and its progress listener (§3: only with a
//   `progressToken`).
import type { AgentContext } from "../agent/context.js";
import { instanceLockHolder } from "../app/lock.js";
import type { ProgressEvent } from "../services/operations/index.js";
import { type ConsentInput, mcpConsent } from "./consent.js";
import type { McpShell } from "./shell.js";

/** A05 §7.3, §3: what a tool needs of the MCP request beyond its arguments (MS21d). */
export interface RequestContext extends ConsentInput {
  /** Sends `notifications/progress`; set only when the request carried a `progressToken` (§3). */
  progress?: (e: ProgressEvent) => void;
}

/** The core's context for one tool call on `shell` over a connection of protocol era `era`. */
export function agentContext(
  shell: McpShell,
  era: "modern" | "legacy",
  signal: AbortSignal,
  request: RequestContext,
): AgentContext {
  return {
    access: shell,
    operations: shell.operations,
    plans: shell.planTokens,
    limits: shell.limits,
    consent: mcpConsent(request, shell.planTokens),
    host: {
      version: shell.version,
      get dataDir() {
        return shell.dataDir;
      },
      get egress() {
        return shell.egress;
      },
      era,
      lockHolder: () => instanceLockHolder(shell.dataDir, shell.options.test?.isAlive),
    },
    editor: "agent",
    now: () => shell.now(),
    signal,
    ...(request.progress ? { progress: request.progress } : {}),
  };
}
