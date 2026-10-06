// spec-M34 routes (A01) — sources and opt-ins, coverage, datasets and OSM regions (SM7 as operations; removal with
// confirmation, spec-R239), import history, the CSV upload exception (spec-R156) with commit and undo, the records
// browser and promotion (spec-R208), attribution (spec-R252).
import { rmSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { ServiceError, type SourceId } from "../../domain/model/index.js";
import { HttpError, readJson, streamUpload } from "../body.js";
import {
  type Api,
  accepted,
  boolQuery,
  decodeCursor,
  encodeCursor,
  idParam,
  intQuery,
  type RouteDeps,
} from "./common.js";
import { ResolvedSchema } from "./discovery.js";

const Mapping = z.record(z.string(), z.string().max(200));

export function sourcesRoutes(api: Api, { app, uploads }: RouteDeps): void {
  api.get("/api/v1/sources", (c) => c.json(app.sources.list()));
  api.put("/api/v1/sources/overpass", async (c) => {
    const b = await readJson(
      c,
      z.strictObject({
        mode: z.enum(["off", "public", "custom"]),
        endpoint: z.string().max(2000).nullable().optional(),
        acknowledgePolicy: z.boolean().optional(),
      }),
    );
    return c.json(
      app.sources.configureOverpass({
        mode: b.mode,
        ...(b.endpoint !== undefined ? { endpoint: b.endpoint } : {}),
        ...(b.acknowledgePolicy !== undefined ? { acknowledgePolicy: b.acknowledgePolicy } : {}),
      }),
    );
  });
  api.put("/api/v1/sources/npi", async (c) => {
    const b = await readJson(c, z.strictObject({ enabled: z.boolean(), acknowledge: z.boolean().optional() }));
    return c.json(
      app.sources.configureNpi({
        enabled: b.enabled,
        ...(b.acknowledge !== undefined ? { acknowledge: b.acknowledge } : {}),
      }),
    );
  });
  api.patch("/api/v1/sources/:id", async (c) => {
    const b = await readJson(c, z.strictObject({ enabled: z.boolean() }));
    return c.json(app.sources.setEnabled(c.req.param("id"), b.enabled));
  });
  api.post("/api/v1/coverage", async (c) => {
    const b = await readJson(
      c,
      z.strictObject({
        location: z.string().max(300),
        types: z.array(z.string().max(40)).max(100).default([]),
        resolved: ResolvedSchema.nullable().optional(),
        radiusKm: z.number().nullable().optional(),
      }),
    );
    return c.json(
      app.sources.coverage({
        location: b.location,
        resolved: b.resolved ?? null,
        ...(b.radiusKm !== undefined ? { radiusKm: b.radiusKm } : {}),
        ...(b.types.length > 0 ? { types: b.types } : {}),
      }),
    );
  });

  // ---- datasets and OSM regions
  const datasetIds = () => new Set<string>(app.datasets.sourceIds());
  api.get("/api/v1/datasets", (c) => c.json(app.sources.list().filter((s) => datasetIds().has(s.id))));
  const StatesBody = z.strictObject({
    states: z.array(z.string().max(40)).max(60).optional(),
    confirm: z.boolean().optional(),
  });
  api.post("/api/v1/datasets/:source/import", async (c) => {
    const b = await readJson(c, StatesBody);
    return accepted(
      c,
      app.datasets.importDataset(c.req.param("source"), { states: b.states ?? [], confirm: b.confirm === true }),
    );
  });
  api.post("/api/v1/datasets/:source/update", async (c) => {
    const b = await readJson(c, StatesBody);
    const source = c.req.param("source");
    app.datasets.adapter(source);
    const states = b.states && b.states.length > 0 ? b.states : app.datasets.importedScopes(source).states;
    if (states.length === 0) throw new ServiceError("validation", "Nothing imported yet for this source");
    return accepted(c, app.datasets.importDataset(source, { states, confirm: b.confirm === true }));
  });
  api.delete("/api/v1/datasets/:source", async (c) => {
    const b = await readJson(c, StatesBody);
    const r = app.datasets.remove(c.req.param("source"), { states: b.states ?? [] }, { confirm: b.confirm === true });
    return c.json(
      r.kind === "removed"
        ? { removed: r.removed, keptLinked: r.keptLinked }
        : { needsConfirmation: true, message: r.message },
    );
  });
  api.get("/api/v1/osm/regions", (c) => c.json(app.sources.get("osm_extract").scopes));
  const RegionBody = z.strictObject({ path: z.string().min(1).max(200), confirm: z.boolean().optional() });
  api.post("/api/v1/osm/regions/import", async (c) => {
    const b = await readJson(c, RegionBody);
    return accepted(c, app.datasets.importOsmRegion(b.path, { confirm: b.confirm === true }));
  });
  api.post("/api/v1/osm/regions/update", async (c) => {
    const b = await readJson(c, RegionBody);
    return accepted(c, app.datasets.importOsmRegion(b.path, { confirm: b.confirm === true }));
  });
  api.delete("/api/v1/osm/regions", async (c) => {
    const b = await readJson(c, RegionBody);
    const r = app.datasets.remove("osm_extract", { region: b.path }, { confirm: b.confirm === true });
    return c.json(
      r.kind === "removed"
        ? { removed: r.removed, keptLinked: r.keptLinked }
        : { needsConfirmation: true, message: r.message },
    );
  });
  api.get("/api/v1/imports", (c) => {
    const source = c.req.query("source");
    const limit = intQuery(c, "limit", 50, 500);
    const before = decodeCursor(c, (v): v is { id: number } => typeof (v as { id?: unknown })?.id === "number");
    const rows = app.store.repos.importRuns.list({
      ...(source ? { sourceId: source } : {}),
      limit,
      ...(before ? { beforeId: before.id } : {}),
    });
    const last = rows.at(-1);
    return c.json({ items: rows, nextCursor: rows.length === limit && last ? encodeCursor({ id: last.id }) : null });
  });

  // ---- CSV import (the spec-R156 exception)
  api.post("/api/v1/imports/csv", async (c) => {
    const up = await streamUpload(c, app.paths.imports);
    const fileName =
      (c.req.header("x-file-name") ?? "upload.csv").replace(/[^\w .()-]/g, "_").slice(0, 200) || "upload.csv";
    try {
      const preview = await app.csvImport.preview({ path: up.path, fileName });
      const uploadId = path.basename(up.path, ".csv");
      uploads.set(uploadId, { path: up.path, fileName });
      return c.json({
        uploadId,
        preview,
        encoding: preview.encoding,
        delimiter: preview.delimiter,
        suggestedMapping: preview.mapping,
        fingerprint: preview.fingerprint,
      });
    } catch (e) {
      rmSync(up.path, { force: true });
      throw e;
    }
  });
  // MS15 (spec-R249 dedupe review): the rows of an upload that match an active prospect under a confirmed mapping;
  // nothing is written. The service method existed for the CLI's --dry-run; the UI needs it before the commit.
  api.post("/api/v1/imports/csv/:uploadId/matches", async (c) => {
    const up = uploads.get(c.req.param("uploadId"));
    if (!up) throw new HttpError(404, "not_found", "Unknown upload (uploads expire after 24 h)");
    const b = await readJson(c, z.strictObject({ mapping: Mapping }));
    return c.json({
      matches: await app.csvImport.matches({ path: up.path, fileName: up.fileName, mapping: b.mapping }),
    });
  });
  api.post("/api/v1/imports/csv/:uploadId/commit", async (c) => {
    const up = uploads.get(c.req.param("uploadId"));
    if (!up) throw new HttpError(404, "not_found", "Unknown upload (uploads expire after 24 h)");
    const b = await readJson(
      c,
      z.strictObject({
        mapping: Mapping,
        fixedType: z.string().max(40).optional(),
        typeValues: z.record(z.string(), z.string().max(40)).optional(),
        onDuplicate: z.enum(["skip", "merge", "keep"]).default("skip"),
        decisions: z.record(z.string().regex(/^\d+$/), z.enum(["skip", "merge", "keep"])).optional(),
        saveMappingAs: z.string().max(60).optional(),
        confirmReimport: z.boolean().optional(),
      }),
    );
    const start = await app.csvImport.commit({
      path: up.path,
      fileName: up.fileName,
      mapping: b.mapping,
      onDuplicate: b.onDuplicate,
      ...(b.fixedType !== undefined ? { fixedType: b.fixedType } : {}),
      ...(b.typeValues ? { typeValues: b.typeValues } : {}),
      ...(b.decisions
        ? { decisions: Object.fromEntries(Object.entries(b.decisions).map(([k, v]) => [Number(k), v])) }
        : {}),
      ...(b.saveMappingAs ? { saveMappingAs: b.saveMappingAs } : {}),
      ...(b.confirmReimport !== undefined ? { confirmReimport: b.confirmReimport } : {}),
    });
    if (start.kind === "needs_confirmation")
      return c.json({ needsConfirmation: true, message: start.message, previousRunId: start.previousRunId });
    void start.done.then((r) => {
      if (r.report.status === "succeeded" || r.report.status === "empty") {
        uploads.delete(c.req.param("uploadId"));
        rmSync(up.path, { force: true });
      }
    });
    return c.json({ operationId: start.operationId }, 202);
  });
  api.post("/api/v1/imports/:id/undo", async (c) => {
    const b = await readJson(c, z.strictObject({ removeProspects: z.boolean().optional(), confirm: z.literal(true) }));
    const r = app.csvImport.undo(idParam(c, "id"), { removeProspects: b.removeProspects === true });
    return c.json(r);
  });

  // ---- records browser and promotion
  api.get("/api/v1/records", (c) => {
    const near = c.req.query("near");
    const radius = c.req.query("radiusKm");
    const limit = intQuery(c, "limit", 100, 1000);
    const after = decodeCursor(c, (v): v is { id: number } => typeof (v as { id?: unknown })?.id === "number");
    const type = c.req.queries("type") ?? [];
    const source = c.req.query("source");
    const state = c.req.query("state")?.toUpperCase();
    let rows = app.sources.browse({
      ...(c.req.query("q") ? { q: c.req.query("q") } : {}),
      typeIds: type,
      ...(source ? { sourceIds: [source as SourceId] } : {}),
      ...(near ? { area: { location: near, ...(radius ? { radiusKm: Number(radius) } : {}) } } : {}),
      limit,
      ...(after ? { afterId: after.id } : {}),
    });
    if (state) rows = rows.filter((r) => r.state === state);
    if (!boolQuery(c, "includeStale")) rows = rows.filter((r) => r.staleSince === null);
    const last = rows.at(-1);
    return c.json({ items: rows, nextCursor: last && rows.length > 0 ? encodeCursor({ id: last.id }) : null });
  });
  api.post("/api/v1/records/promote", async (c) => {
    const b = await readJson(
      c,
      z.strictObject({
        recordIds: z.array(z.number().int().positive()).min(1).max(100),
        type: z.string().max(40).optional(),
      }),
    );
    const prospectIds: number[] = [];
    for (const id of b.recordIds) prospectIds.push(app.sources.promote(id, b.type ? { type: b.type } : {}).prospectId);
    return c.json({ prospectIds }, 201);
  });
  api.get("/api/v1/attribution", (c) => {
    const withData = new Set(
      app.sources
        .list()
        .filter((s) => s.scopes.length > 0)
        .map((s) => s.id),
    );
    return c.json(app.exporter.attribution(withData));
  });
}
