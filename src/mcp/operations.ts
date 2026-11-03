// A05 spec-M51 mcp/operations — the MCP shell's operation table (§7.5, D055; spec-R271). The table itself — tracking,
// `wait` with `waitMs`, cancel, the 1 h / ≤ 50 finished bounds, the running-operation cap, follow-up and attribution
// hooks — is the tool core's SDK-free implementation (agent/operation-table; A06 MS22b moved it there so `serve` runs
// the same one); the MCP process keeps one instance for the whole process.
export {
  KEEP_FINISHED_MS,
  MAX_FINISHED,
  MAX_RUNNING_OPERATIONS,
  OperationTable,
  PROGRESS_TAIL,
  TOO_MANY_OPERATIONS_MESSAGE,
} from "../agent/operation-table.js";
