// spec-M34 routes — prospects (SM1), trash (SM2, confirmed purge), contacts, outreach (SM3, mailto), exports (CSV
// attachments, JSON envelopes), backup (restore is CLI-only, offline), usage, retention purge. A05 §10 (MS21a): the
// PATCH takes email / phone / address (editor `manual`, spec-R275), `notes/append` (spec-R276) and `merge` with a dry
// run (spec-R278).
import { z } from "zod";
import type { ProspectStatus } from "../../domain/model/index.js";
import { PROSPECT_STATUSES, ServiceError } from "../../domain/model/index.js";
import { aggregateUsage } from "../../services/usage/index.js";
import { HttpError, readJson } from "../body.js";
import {
  type Api,
  accepted,
  boolQuery,
  decodeCursor,
  encodeCursor,
  idParam,
  intQuery,
  isCreatedCursor,
  type RouteDeps,
} from "./common.js";

const Any = z.record(z.string(), z.unknown());
const ContactBody = z.strictObject({
  name: z.string().max(300),
  title: z.string().max(300).nullable().optional(),
  email: z.string().max(300).nullable().optional(),
  phone: z.string().max(100).nullable().optional(),
  notes: z.string().max(10_000).nullable().optional(),
});

export function pipelineRoutes(api: Api, { app }: RouteDeps): void {
  api.get("/api/v1/prospects", (c) => {
    const status = c.req.query("status");
    if (status !== undefined && !(PROSPECT_STATUSES as readonly string[]).includes(status))
      throw new HttpError(422, "validation", "Unknown status", [{ path: "status", message: "Unknown status" }]);
    const trashed = c.req.query("trashed") ?? "exclude";
    if (!["exclude", "only", "include"].includes(trashed))
      throw new HttpError(422, "validation", "trashed must be exclude, only or include", [
        { path: "trashed", message: "Invalid" },
      ]);
    const limit = intQuery(c, "limit", 100, 500);
    const before = decodeCursor(c, isCreatedCursor);
    const rows = app.pipeline.list({
      ...(status ? { status: status as ProspectStatus } : {}),
      ...(c.req.query("type") ? { type: c.req.query("type") as string } : {}),
      ...(c.req.query("q") ? { q: c.req.query("q") as string } : {}),
      trashed: trashed as "exclude" | "only" | "include",
      limit,
      ...(before ? { before } : {}),
    });
    const last = rows.at(-1);
    return c.json({
      items: rows,
      nextCursor: rows.length === limit && last ? encodeCursor({ createdAt: last.createdAt, id: last.id }) : null,
    });
  });
  api.get("/api/v1/prospects/stats", (c) => c.json(app.pipeline.stats()));
  api.post("/api/v1/prospects", async (c) => c.json(app.pipeline.create(await readJson(c, Any)), 201));
  api.get("/api/v1/prospects/:id", (c) => {
    const id = idParam(c, "id");
    const d = app.pipeline.get(id, { includeTrashed: c.req.query("trashed") === "include" });
    return c.json({ ...d, attribution: app.sources.prospectAttribution(id) });
  });
  api.patch("/api/v1/prospects/:id", async (c) =>
    c.json(app.pipeline.patch(idParam(c, "id"), await readJson(c, Any), { editor: "manual" })),
  );
  api.post("/api/v1/prospects/:id/notes/append", async (c) => {
    const b = await readJson(c, z.strictObject({ text: z.string().max(5_000) }));
    return c.json(app.pipeline.appendNote(idParam(c, "id"), b.text, "manual"));
  });
  api.post("/api/v1/prospects/:id/merge", async (c) => {
    const b = await readJson(
      c,
      z.strictObject({ mergeId: z.number().int().positive(), dryRun: z.boolean().optional() }),
    );
    return c.json(app.merge.merge(idParam(c, "id"), b.mergeId, { dryRun: b.dryRun === true, editor: "manual" }));
  });
  api.post("/api/v1/prospects/:id/trash", (c) => {
    const id = idParam(c, "id");
    app.trash.trash(id);
    return c.json(app.pipeline.getRow(id, { includeTrashed: true }));
  });
  api.post("/api/v1/prospects/:id/restore", (c) => {
    const id = idParam(c, "id");
    app.trash.restore(id);
    return c.json(app.pipeline.getRow(id));
  });
  api.delete("/api/v1/prospects/:id", async (c) => {
    const b = await readJson(c, z.strictObject({ confirm: z.boolean().optional() }));
    app.trash.purge(idParam(c, "id"), { confirm: b.confirm === true });
    return c.body(null, 204);
  });
  api.post("/api/v1/prospects/:id/find-contacts", async (c) => accepted(c, await app.contacts.find(idParam(c, "id"))));
  api.post("/api/v1/prospects/:id/contacts", async (c) => {
    const b = await readJson(c, ContactBody);
    return c.json(app.contacts.add(idParam(c, "id"), b), 201);
  });
  api.patch("/api/v1/contacts/:cid", async (c) =>
    c.json(app.contacts.update(idParam(c, "cid"), await readJson(c, ContactBody.partial()))),
  );
  api.delete("/api/v1/contacts/:cid", (c) => {
    app.contacts.delete(idParam(c, "cid"));
    return c.body(null, 204);
  });
  api.post("/api/v1/contacts/:cid/primary", (c) => c.json(app.contacts.setPrimary(idParam(c, "cid"))));
  api.post("/api/v1/prospects/:id/outreach/generate", async (c) => {
    const b = await readJson(c, z.strictObject({ contactId: z.number().int().positive().nullable().optional() }));
    return accepted(c, await app.outreach.generate(idParam(c, "id"), b.contactId ?? null));
  });
  api.post("/api/v1/prospects/:id/outreach", async (c) => {
    const b = await readJson(
      c,
      z.strictObject({
        subject: z.string().max(1_000).nullable().optional(),
        body: z.string().max(50_000).nullable().optional(),
        contactId: z.number().int().positive().nullable().optional(),
        origin: z.enum(["llm", "manual"]),
        promptVersion: z.string().max(40).nullable().optional(),
        notes: z.string().max(10_000).nullable().optional(),
      }),
    );
    return c.json(app.outreach.save(idParam(c, "id"), b), 201);
  });
  api.patch("/api/v1/outreach/:oid", async (c) => {
    const b = await readJson(
      c,
      z.strictObject({
        subject: z.string().max(1_000).nullable().optional(),
        body: z.string().max(50_000).nullable().optional(),
        notes: z.string().max(10_000).nullable().optional(),
      }),
    );
    return c.json(app.outreach.update(idParam(c, "oid"), b));
  });
  api.delete("/api/v1/outreach/:oid", (c) => {
    app.outreach.delete(idParam(c, "oid"));
    return c.body(null, 204);
  });
  api.post("/api/v1/outreach/:oid/status", async (c) => {
    const b = await readJson(c, z.strictObject({ status: z.enum(["sent", "replied", "bounced"]) }));
    return c.json(app.outreach.mark(idParam(c, "oid"), b.status));
  });
  api.get("/api/v1/outreach/:oid/mailto", (c) => c.json(app.outreach.mailto(idParam(c, "oid"))));

  // ---- exports (attachments)
  const opts = (c: Parameters<typeof boolQuery>[0]) => ({
    includeTrashed: boolQuery(c, "includeTrashed"),
    bom: boolQuery(c, "bom"),
    excludeOsmValues: boolQuery(c, "excludeOsmValues"),
  });
  const attach = (name: string, type: string, body: string, notice?: string | null) => {
    const headers: Record<string, string> = {
      "Content-Type": type,
      "Content-Disposition": `attachment; filename="${name}"`,
    };
    if (notice) headers["X-Export-Notice"] = encodeURIComponent(notice);
    return new Response(body, { status: 200, headers });
  };
  api.get("/api/v1/export/prospects.csv", (c) => {
    const o = opts(c);
    return attach(
      "prospects.csv",
      "text/csv; charset=utf-8",
      app.exporter.prospectsCsv(o),
      app.exporter.notice(o).warning,
    );
  });
  api.get("/api/v1/export/contacts.csv", (c) =>
    attach("contacts.csv", "text/csv; charset=utf-8", app.exporter.contactsCsv(opts(c))),
  );
  api.get("/api/v1/export/all.json", (c) => {
    const o = { includeTrashed: boolQuery(c, "includeTrashed"), excludeOsmValues: boolQuery(c, "excludeOsmValues") };
    return attach(
      "customer-finder-export.json",
      "application/json",
      `${JSON.stringify(app.exporter.allJson(o), null, 2)}\n`,
    );
  });
  api.get("/api/v1/export/prospects/:file", (c) => {
    const m = /^(\d+)\.json$/.exec(c.req.param("file"));
    if (!m) throw new HttpError(404, "not_found", "Not found");
    const id = Number(m[1]);
    const o = { includeTrashed: boolQuery(c, "includeTrashed"), excludeOsmValues: boolQuery(c, "excludeOsmValues") };
    return attach(
      `prospect-${id}.json`,
      "application/json",
      `${JSON.stringify(app.exporter.prospectJson(id, o), null, 2)}\n`,
    );
  });

  api.post("/api/v1/backup", async (c) => c.json(await app.backup.backupNow()));
  api.get("/api/v1/usage", (c) => {
    const now = app.clock.now();
    const since = c.req.query("since") ?? new Date(now.getTime() - 30 * 86_400_000).toISOString();
    const until = c.req.query("until") ?? new Date(now.getTime() + 1).toISOString();
    const groupBy = c.req.query("groupBy") ?? "provider";
    if (!["service", "provider", "operation_kind", "day"].includes(groupBy))
      throw new ServiceError("validation", "groupBy must be service, provider, operation_kind or day");
    if (Number.isNaN(Date.parse(since)) || Number.isNaN(Date.parse(until)))
      throw new ServiceError("validation", "since / until must be ISO dates");
    return c.json(
      aggregateUsage(app.store, {
        since: new Date(since).toISOString(),
        until: new Date(until).toISOString(),
        groupBy: groupBy as "service" | "provider" | "operation_kind" | "day",
      }),
    );
  });
  api.post("/api/v1/trash/purge-expired", (c) =>
    c.json({ purged: app.trash.purgeExpired(app.settings.current().privacy.trashRetentionDays) }),
  );
}
