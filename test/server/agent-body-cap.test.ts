// A06 review fix S3 (D072) — the agent route's body cap is derived from the argument caps, so every call that is
// valid locally is accepted when routed: the worst-case JSON size of each routable tool's arguments is computed from
// its zod schema (every array at its max length, every string at its max length with every character a 6-byte JSON
// escape such as `\u0001`), and AGENT_BODY_LIMIT must cover the largest plus the wire fields with margin — and stay a
// derived number (not more than twice the worst case). The largest legal call is then built for real (control
// characters, the 6-byte worst case), validated by the tool's own schema and measured.
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { EXPORT_FILENAME } from "../../src/agent/files.js";
import { READ_TOOLS } from "../../src/agent/read-tools.js";
import { AGENT_BODY_LIMIT, AGENT_RPC, AgentCallSchema } from "../../src/agent/rpc.js";
import { ROUTABLE_TOOLS } from "../../src/agent/rpc-host.js";
import { WRITE_TOOLS } from "../../src/agent/write-tools.js";

type Node = Record<string, unknown>;

/** Strings bounded only by a pattern: the pattern's own bound (asserted below, so a changed pattern fails here). */
const PATTERN_BOUNDS: Record<string, number> = { [EXPORT_FILENAME.source]: 105 };

/** The worst-case JSON byte size of any value the schema node accepts (Infinity: unbounded, with its path). */
function worst(n: Node | boolean | undefined, at: string, defs: Record<string, Node>, unbounded: string[]): number {
  if (n === undefined || n === true || n === false) {
    unbounded.push(`${at} (any)`);
    return Number.POSITIVE_INFINITY;
  }
  if (typeof n.$ref === "string") return worst(defs[n.$ref.replace("#/$defs/", "")], at, defs, unbounded);
  if (n.const !== undefined) return Buffer.byteLength(JSON.stringify(n.const));
  if (Array.isArray(n.enum)) return Math.max(...n.enum.map((e) => Buffer.byteLength(JSON.stringify(e))));
  const branches = (n.anyOf ?? n.oneOf) as Node[] | undefined;
  if (branches) return Math.max(...branches.map((b, i) => worst(b, `${at}|${i}`, defs, unbounded)));
  const types = Array.isArray(n.type) ? (n.type as string[]) : [n.type as string];
  let max = 0;
  for (const t of types) {
    let s: number;
    if (t === "null") s = 4;
    else if (t === "boolean") s = 5;
    else if (t === "integer" || t === "number")
      s = 24; // -1.7976931348623157e+308
    else if (t === "string") {
      const bound = typeof n.pattern === "string" ? PATTERN_BOUNDS[n.pattern] : undefined;
      if (typeof n.maxLength === "number") s = 2 + 6 * n.maxLength;
      else if (bound !== undefined) s = 2 + 6 * bound;
      else {
        unbounded.push(at);
        s = Number.POSITIVE_INFINITY;
      }
    } else if (t === "array") {
      if (typeof n.maxItems !== "number") {
        unbounded.push(`${at}[]`);
        s = Number.POSITIVE_INFINITY;
      } else s = 2 + n.maxItems * (worst(n.items as Node, `${at}/*`, defs, unbounded) + 1);
    } else if (t === "object") {
      s = 2;
      for (const [k, v] of Object.entries((n.properties ?? {}) as Record<string, Node>)) {
        s += Buffer.byteLength(JSON.stringify(k)) + 1 + worst(v, `${at}/${k}`, defs, unbounded) + 1;
      }
      const extra = n.additionalProperties as Node | boolean | undefined;
      if (extra !== undefined && extra !== false) {
        const keys = (n.propertyNames as Node | undefined)?.enum as string[] | undefined;
        if (!keys) {
          unbounded.push(`${at}{*}`);
          s = Number.POSITIVE_INFINITY;
        } else {
          for (const k of keys) {
            s += Buffer.byteLength(JSON.stringify(k)) + 1 + worst(extra as Node, `${at}/${k}`, defs, unbounded) + 1;
          }
        }
      }
    } else {
      unbounded.push(`${at} (type ${String(t)})`);
      s = Number.POSITIVE_INFINITY;
    }
    max = Math.max(max, s);
  }
  return max;
}

const routable = [...WRITE_TOOLS, ...READ_TOOLS.filter((t) => t.name === "operation_get")];

describe("A06 review fix S3 (D072) the agent route's body cap covers every legal call", () => {
  it("the cap is derived: ≥ the largest legal call (worst-case JSON escaping) + wire fields + 30 %, ≤ 2× it", () => {
    expect(new Set(routable.map((t) => t.name))).toEqual(
      new Set(
        ROUTABLE_TOOLS.filter(
          (t) => !["geocode", "discover", "contacts_find", "datasets_import", "osm_import"].includes(t),
        ),
      ),
    );
    expect(EXPORT_FILENAME.source).toBe("^[A-Za-z0-9._-]{1,100}\\.(csv|json)$");
    const sizes: [string, number][] = [];
    for (const t of routable) {
      const js = z.toJSONSchema(t.input, { io: "input", unrepresentable: "any" }) as Node;
      const unbounded: string[] = [];
      const size = worst(js, t.name, (js.$defs ?? {}) as Record<string, Node>, unbounded);
      expect(unbounded, t.name).toEqual([]);
      sizes.push([t.name, size]);
    }
    sizes.sort((a, b) => b[1] - a[1]);
    // the number documented on AGENT_BODY_LIMIT and in D072
    expect(sizes[0]).toEqual(["outreach_save", 18_318_563]);
    const wire = Buffer.byteLength(
      JSON.stringify({
        rpc: AGENT_RPC,
        version: "\u0001".repeat(100),
        tool: "x".repeat(60),
        args: {},
        editor: "agent",
      }),
    );
    const largest = (sizes[0]?.[1] as number) + wire + 64;
    expect(AGENT_BODY_LIMIT).toBe(24 * 1024 * 1024);
    expect(AGENT_BODY_LIMIT).toBeGreaterThanOrEqual(Math.ceil(largest * 1.3));
    expect(AGENT_BODY_LIMIT).toBeLessThanOrEqual(2 * largest);
  });

  it("the largest legal outreach_save call, built for real with 6-byte escapes, passes its schema and fits the cap", () => {
    const spec = WRITE_TOOLS.find((t) => t.name === "outreach_save");
    if (!spec) throw new Error("outreach_save missing");
    const ESC = "\u0001"; // JSON.stringify writes it as \u0001 (6 bytes)
    const args = {
      items: Array.from({ length: 50 }, () => ({
        prospectId: Number.MAX_SAFE_INTEGER,
        subject: ESC.repeat(1_000),
        body: ESC.repeat(50_000),
        contactId: Number.MAX_SAFE_INTEGER,
        notes: ESC.repeat(10_000),
        promptVersion: ESC.repeat(40),
      })),
    };
    expect(spec.input.safeParse(args).success).toBe(true);
    const call = { rpc: AGENT_RPC, version: "1.0.0-rc.1", tool: "outreach_save", args, editor: "agent" as const };
    expect(AgentCallSchema.safeParse(call).success).toBe(true);
    const bytes = Buffer.byteLength(JSON.stringify(call));
    expect(bytes).toBeGreaterThan(18_000_000);
    expect(bytes).toBeLessThan(AGENT_BODY_LIMIT);
  });
});
