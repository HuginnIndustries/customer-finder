// A05 spec-M51 mcp/limits — the per-process rolling limits of the MCP shell (§11 T4 / T10, D058): 600 tool calls per
// rolling minute and 200 destructive items per rolling hour, on the shell's clock. The implementation is the tool
// core's (`RollingLimits`, agent/limits — A06 MS22b moved it there so `serve` keeps the same caps per agent token); the
// MCP process keeps one instance for the whole process, and its limits still apply to calls it routes to `serve`
// (A06 §5, D067), in addition to `serve`'s own per-token caps.
import { RollingLimits } from "../agent/limits.js";

export {
  CALL_RATE_LIMIT,
  CALL_RATE_MESSAGE,
  CALL_RATE_WINDOW_MS,
  DESTRUCTIVE_LIMIT,
  DESTRUCTIVE_MESSAGE,
  DESTRUCTIVE_WINDOW_MS,
} from "../agent/limits.js";

/** The MCP process's rolling limits (one per process). */
export class McpLimits extends RollingLimits {}
