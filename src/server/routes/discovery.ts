// spec-M34 routes — explicit geocode (an operation), discovery plan (no network) and runs (the plan is recomputed
// server-side, spec-R052), run history with spend.
import { z } from "zod";
import { readJson } from "../body.js";
import { type Api, accepted, decodeCursor, encodeCursor, intQuery, type RouteDeps } from "./common.js";

export const ResolvedSchema = z.strictObject({
  osm_type: z.string().max(20),
  osm_id: z.number(),
  display_name: z.string().max(1000),
  lat: z.number(),
  lon: z.number(),
  short_name: z.string().max(300),
  boundingbox: z.tuple([z.number(), z.number(), z.number(), z.number()]).nullable(),
  state_code: z.string().max(2).nullable(),
});

const DiscoveryBody = z.strictObject({
  location: z.string().max(300),
  resolved: ResolvedSchema.nullable().optional(),
  types: z.array(z.string().max(40)).max(100).default([]),
  mode: z.enum(["sources", "web", "ai_knowledge"]).nullable().optional(),
  radiusKm: z.number().nullable().optional(),
  confirm: z.boolean().optional(),
});

type DiscoveryBodyT = z.infer<typeof DiscoveryBody>;
const toRequest = (b: DiscoveryBodyT) => ({
  location: b.location,
  resolved: b.resolved ?? null,
  types: b.types,
  mode: b.mode ?? null,
  ...(b.radiusKm !== undefined ? { radiusKm: b.radiusKm } : {}),
  ...(b.confirm !== undefined ? { confirm: b.confirm } : {}),
});

export function discoveryRoutes(api: Api, { app }: RouteDeps): void {
  api.post("/api/v1/geocode", async (c) => {
    const { text } = await readJson(c, z.strictObject({ text: z.string().max(300) }));
    return accepted(c, app.resolve(text));
  });
  api.post("/api/v1/discovery/plan", async (c) => {
    const p = app.discovery.plan(toRequest(await readJson(c, DiscoveryBody)));
    return c.json({ ...p, sourcePlan: p.sources });
  });
  api.post("/api/v1/discovery/runs", async (c) => {
    const start = await app.discovery.run(toRequest(await readJson(c, DiscoveryBody)));
    if (start.kind === "needs_confirmation") return c.json({ needsConfirmation: true, plan: start.plan });
    return accepted(c, start);
  });
  api.get("/api/v1/runs", (c) => {
    const limit = intQuery(c, "limit", 50, 200);
    const before = decodeCursor(
      c,
      (v): v is { startedAt: string; id: number } =>
        typeof (v as { startedAt?: unknown })?.startedAt === "string" &&
        typeof (v as { id?: unknown })?.id === "number",
    );
    const rows = app.discovery.history(limit, before);
    const last = rows.at(-1);
    return c.json({
      items: rows,
      nextCursor: rows.length === limit && last ? encodeCursor({ startedAt: last.startedAt, id: last.id }) : null,
    });
  });
}
