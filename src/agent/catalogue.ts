// A06 D066 agent/catalogue — the agent tool catalogue in its fixed order (A05 §8): the §8.1 read tools, the §8.2 local
// write tools (MS21c), then the §8.3 egress tools (MS21d) — left out with `--egress off` (§7.3). A shell lists and runs
// exactly these (MCP: mcp/server registers them in this order).
import type { EgressMode } from "../domain/model/index.js";
import { EGRESS_TOOLS } from "./egress-tools.js";
import { READ_TOOLS } from "./read-tools.js";
import type { ToolSpec } from "./tool.js";
import { WRITE_TOOLS } from "./write-tools.js";

/** The tools a host with egress mode `egress` offers, in order. */
export function catalogue(egress: EgressMode): readonly ToolSpec[] {
  return [...READ_TOOLS, ...WRITE_TOOLS, ...(egress === "off" ? [] : EGRESS_TOOLS)];
}
