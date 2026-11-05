// A05 spec-M51 mcp/schemas — how the MCP shell lists the agent tools' zod schemas (agent/schemas, A06 D066): zod's
// 2020-12 JSON Schema output, compacted without changing its meaning (safe-integer bounds dropped, `anyOf [T, null]` →
// `type: [T, "null"]`, no `$schema` — 2020-12 is the MCP default dialect) because every byte of `tools/list` is read by
// the client's model (D061 ruling 2), wrapped as the SDK's `StandardSchemaWithJSON`.
import type { StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import { z } from "zod";

const MAX_SAFE = Number.MAX_SAFE_INTEGER;

/** Semantics-preserving compaction of zod's 2020-12 output (see the header). Exported for the tests. */
export function compactJsonSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map((n) => compactJsonSchema(n));
  if (node === null || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === "$schema") continue;
    // `properties` / `$defs` hold schemas keyed by name: compact the values, keep the keys
    if ((k === "properties" || k === "$defs") && v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, compactJsonSchema(pv)]));
      continue;
    }
    out[k] = compactJsonSchema(v);
  }
  if (out.type === "integer") {
    if (out.minimum === -MAX_SAFE) delete out.minimum;
    if (out.maximum === MAX_SAFE) delete out.maximum;
  }
  const pn = out.propertyNames as Record<string, unknown> | undefined;
  if (pn && Object.keys(pn).length === 1 && pn.type === "string") delete out.propertyNames;
  const any = out.anyOf;
  if (Array.isArray(any) && any.length === 2 && Object.keys(out).length === 1) {
    const [a, b] = any as Record<string, unknown>[];
    const nullFirst = a?.type === "null" && Object.keys(a).length === 1;
    const nullSecond = b?.type === "null" && Object.keys(b).length === 1;
    const other = nullFirst ? b : nullSecond ? a : null;
    if (other && typeof other.type === "string" && other.const === undefined && other.$ref === undefined) {
      const merged: Record<string, unknown> = { ...other, type: [other.type, "null"] };
      if (Array.isArray(other.enum)) merged.enum = [...other.enum, null];
      return merged;
    }
  }
  return out;
}

/** zod → the compact 2020-12 JSON Schema the SDK lists (input or output view). */
export function jsonSchemaOf(schema: z.ZodType, io: "input" | "output"): Record<string, unknown> {
  return compactJsonSchema(z.toJSONSchema(schema, { target: "draft-2020-12", io })) as Record<string, unknown>;
}

/**
 * The tool's `inputSchema` as the SDK sees it: the zod JSON Schema for `tools/list`, but a validator that lets every
 * argument object through — the handler validates with the same zod schema and answers a failure with the §6
 * envelope (`validation`, exit code 2) as a tool execution error. The SDK's own input validation would answer with a
 * bare text error instead (measured on 2.4.0).
 */
export function listedInput(schema: z.ZodType): StandardSchemaWithJSON {
  const json = jsonSchemaOf(schema, "input");
  return {
    "~standard": {
      version: 1,
      vendor: "customer-finder",
      validate: (value: unknown) => ({ value }),
      jsonSchema: { input: () => json, output: () => json },
    },
  } as StandardSchemaWithJSON;
}

/** The tool's `outputSchema`: zod validation (the SDK checks successes with it) and the compact JSON Schema. */
export function listedOutput(schema: z.ZodType): StandardSchemaWithJSON {
  const json = jsonSchemaOf(schema, "output");
  return {
    "~standard": {
      version: 1,
      vendor: "zod",
      validate: (value: unknown) => schema["~standard"].validate(value),
      jsonSchema: { input: () => json, output: () => json },
    },
  } as StandardSchemaWithJSON;
}
