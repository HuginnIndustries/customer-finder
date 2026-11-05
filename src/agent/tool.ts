// A06 D066 agent/tool — the shape of a tool of the agent catalogue (A05 §8; moved from mcp/tools in MS22a): name,
// title, description, the §8 annotation flags (plain data), the zod argument and data schemas, the `untrusted` pointers
// (§5), the per-call cap of a batch tool (§8.2) and `run(args, ctx)` against the `AgentContext` (agent/context). How a
// shell lists and wraps a tool (MCP: SDK registration, the text block) is the shell's.
import type { z } from "zod";
import { ServiceError } from "../domain/model/index.js";
import type { AgentContext, NeedsConsent } from "./context.js";
import type { Attribution } from "./schemas.js";

/** §8 annotations; every flag is emitted explicitly (a flag the table does not set is `false`). */
export interface ToolAnnotationFlags {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface ToolOutput<D> {
  data: D;
  /** Overrides the tool's static `untrusted` pointers (rarely needed). */
  untrusted?: readonly string[];
  attribution?: readonly Attribution[];
  warnings?: readonly string[];
}

export interface ToolSpec<I extends z.ZodType = z.ZodType, D extends z.ZodType = z.ZodType> {
  name: string;
  title: string;
  description: string;
  annotations: ToolAnnotationFlags;
  input: I;
  data: D;
  /** RFC 6901 pointers into `data` (`*` = any array index) of values from outside the user's own hand (§5). */
  untrusted: readonly string[];
  /**
   * §8.2 per-call cap of a batch tool: the array argument at `path` may hold at most `max` entries; more is a
   * whole-call `validation` error with `fields[0].path` = `path`, checked before anything else of the call.
   */
  cap?: { path: string; max: number };
  run(args: z.output<I>, ctx: AgentContext): Promise<ToolOutput<z.output<D>> | NeedsConsent>;
}

export function tool<I extends z.ZodType, D extends z.ZodType>(t: ToolSpec<I, D>): ToolSpec<I, D> {
  return t;
}

export const RO_I: ToolAnnotationFlags = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
export const RO: ToolAnnotationFlags = { ...RO_I, idempotentHint: false };

/** §8.2 / §6: more entries than a batch tool's per-call cap → whole-call `validation`, `fields[0].path` = the array. */
export function capError(cap: { path: string; max: number }, got: number): ServiceError {
  return new ServiceError("validation", `At most ${cap.max} entries per call in ${cap.path} (got ${got})`, {
    fields: [{ path: cap.path, message: `At most ${cap.max} entries` }],
    details: { max: cap.max, got },
  });
}

/** The §8.2 per-call cap check on the raw arguments (before the schema): the refusal, or null within the cap. */
export function overCap(spec: Pick<ToolSpec, "cap">, args: unknown): ServiceError | null {
  if (!spec.cap) return null;
  const list = (args as Record<string, unknown> | null | undefined)?.[spec.cap.path];
  return Array.isArray(list) && list.length > spec.cap.max ? capError(spec.cap, list.length) : null;
}
