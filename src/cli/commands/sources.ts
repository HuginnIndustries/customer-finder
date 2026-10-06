// spec-M33 cli/commands (A01) — sources and opt-ins (spec-R226, R246), coverage, dataset and OSM-region imports with
// size confirmation (spec-R236, R189; T-DS-04), removal (spec-R239), the records browser and promotion (spec-R208),
// and CSV import of user lists with dry run and undo (spec-R247…R251).
import { existsSync } from "node:fs";
import path from "node:path";
import type { CsvTarget } from "../../domain/csv-import/index.js";
import { ServiceError, type SourceId } from "../../domain/model/index.js";
import type { DuplicateDecision, HeaderMapping } from "../../services/csv-import/index.js";
import type { ImportValue } from "../../services/datasets/index.js";
import type { OperationResult } from "../../services/operations/index.js";
import { OVERPASS_DISCLOSURE } from "../../services/sources/index.js";
import { intArg } from "../args.js";
import { EXIT, exitCodeOf, exitCodeOfReport, table, UsageError } from "../output.js";
import type { Command, Ctx } from "../run.js";
import { LOCATION_OPTIONS, locationRequest } from "./discovery.js";

const OSM = "osm_extract";

/** One import with the size confirmation of spec-R236: without `--yes` a run that needs it is asked / refused. */
async function importWithConfirm(
  ctx: Ctx,
  start: (confirm: boolean) => { operationId: string; done: Promise<OperationResult<ImportValue>> },
  what: string,
): Promise<number> {
  let s = start(ctx.yes);
  let r = await ctx.op(s);
  const needs = (x: OperationResult<ImportValue>) =>
    x.report.status === "needs_confirmation" ||
    (x.value?.runs ?? []).some((run) => run.status === "needs_confirmation");
  if (!ctx.yes && needs(r)) {
    const msg = (r.value?.runs ?? []).find((run) => run.status === "needs_confirmation")?.message;
    await ctx.confirm(`${what}: ${msg ?? "the download is above datasets.maxDownloadBytes"}`);
    s = start(true);
    r = await ctx.op(s);
  }
  return ctx.finish(s.operationId, r, (v) =>
    v
      ? table(v.runs as unknown as Record<string, unknown>[], [
          "state",
          "status",
          "rowsIn",
          "rowsUpserted",
          "rowsStale",
          "message",
        ])
      : "",
  );
}

function regionsOf(ctx: Ctx): string[] {
  return ctx.app.datasets.importedScopes(OSM).regions;
}

function parseMap(entries: readonly string[]): HeaderMapping {
  const out: HeaderMapping = {};
  for (const e of entries) {
    const i = e.indexOf("=");
    if (i <= 0) throw new UsageError(`--map expects <field>=<column>, got ${e}`);
    out[e.slice(0, i).trim() as CsvTarget] = e.slice(i + 1).trim();
  }
  return out;
}

export const sourcesCommands: Command[] = [
  {
    path: ["sources", "list"],
    usage: "[--json]",
    access: "read",
    async run(ctx) {
      const rows = ctx.app.sources.list();
      ctx.print(rows, () =>
        table(
          rows.map((s) => ({
            ...s,
            scopes: s.scopes.map((x) => `${Object.values(x.scope).join("/")}@${x.vintage ?? "?"}`).join(", "),
          })),
          ["id", "enabled", "optedIn", "network", "scopes"],
        ),
      );
      return 0;
    },
  },
  ...(["enable", "disable"] as const).map(
    (verb): Command => ({
      path: ["sources", verb],
      usage: "<source-id>",
      positionals: [1, 1],
      access: "write",
      async run(ctx) {
        const s = ctx.app.sources.setEnabled(ctx.args[0] as string, verb === "enable");
        ctx.print(s, () => `${s.id}: ${s.enabled ? "enabled" : "disabled"}\n`);
        return 0;
      },
    }),
  ),
  {
    path: ["sources", "overpass"],
    usage: "off | public --acknowledge-policy | custom <url>",
    positionals: [1, 2],
    options: { "acknowledge-policy": { type: "boolean" } },
    access: "write",
    async run(ctx) {
      const [mode, url] = ctx.args as [string, string | undefined];
      if (mode !== "off" && mode !== "public" && mode !== "custom")
        throw new UsageError("Choose off, public or custom");
      if (mode === "custom" && !url) throw new UsageError("custom needs the endpoint URL");
      if (mode !== "custom" && url) throw new UsageError(`${mode} takes no URL`);
      if (mode === "public" && !ctx.bool("acknowledge-policy")) {
        if (!ctx.json) ctx.io.err(`${OVERPASS_DISCLOSURE}\n`);
        throw new ServiceError(
          "config_error",
          "Re-run with --acknowledge-policy to acknowledge the Overpass usage policy (overpass-api.de)",
        );
      }
      const s = ctx.app.sources.configureOverpass({
        mode,
        ...(url ? { endpoint: url } : {}),
        acknowledgePolicy: ctx.bool("acknowledge-policy"),
      });
      ctx.print(s, () => `${s.disclosure ? `${s.disclosure}\n` : ""}Overpass: ${mode}\n`);
      return 0;
    },
  },
  {
    path: ["sources", "npi"],
    usage: "on --acknowledge | off",
    positionals: [1, 1],
    options: { acknowledge: { type: "boolean" } },
    access: "write",
    async run(ctx) {
      const v = ctx.args[0];
      if (v !== "on" && v !== "off") throw new UsageError("Choose on or off");
      if (v === "on" && !ctx.bool("acknowledge") && !ctx.app.sources.optedIn("npi_registry")) {
        throw new ServiceError(
          "config_error",
          "Re-run with --acknowledge: the city, state and taxonomy of each query are sent to the CMS NPI Registry",
        );
      }
      const s = ctx.app.sources.configureNpi({ enabled: v === "on", acknowledge: ctx.bool("acknowledge") });
      ctx.print(s, () => `NPI Registry: ${s.enabled ? "on" : "off"}\n`);
      return 0;
    },
  },
  {
    path: ["coverage"],
    usage: '--location "<text>" [--resolve] [--type <id> …] [--radius-km N]',
    options: LOCATION_OPTIONS,
    access: (o) => (o.resolve === true ? "write" : "read"),
    async run(ctx) {
      const req = await locationRequest(ctx);
      const rows = ctx.app.sources.coverage({
        location: req.location,
        resolved: req.resolved ?? null,
        ...(req.radiusKm !== undefined ? { radiusKm: req.radiusKm } : {}),
        ...(req.types && req.types.length > 0 ? { types: req.types } : {}),
      });
      ctx.print(rows, () =>
        rows.map((c) => `${c.typeId}: ${c.status}${c.actions?.length ? ` — ${c.actions.join("; ")}` : ""}\n`).join(""),
      );
      return 0;
    },
  },
  {
    path: ["datasets", "list"],
    usage: "[--json]",
    access: "read",
    async run(ctx) {
      const ids = new Set<string>(ctx.app.datasets.sourceIds());
      const rows = ctx.app.sources.list().filter((s) => ids.has(s.id));
      ctx.print(rows, () =>
        table(
          rows.map((s) => ({
            ...s,
            imported: s.scopes.map((x) => `${String(x.scope.state ?? "")}@${x.vintage ?? "?"}`).join(", "),
          })),
          ["id", "enabled", "imported"],
        ),
      );
      return 0;
    },
  },
  {
    path: ["datasets", "import"],
    usage: "<source> --state <ST> [--state <ST> …] [--yes]",
    positionals: [1, 1],
    options: { state: { type: "string", multiple: true } },
    access: "write",
    async run(ctx) {
      const source = ctx.args[0] as string;
      const states = ctx.strs("state");
      return importWithConfirm(ctx, (confirm) => ctx.app.datasets.importDataset(source, { states, confirm }), source);
    },
  },
  {
    path: ["datasets", "update"],
    usage: "[<source>]",
    positionals: [0, 1],
    access: "write",
    async run(ctx) {
      const ids = ctx.args[0] ? [ctx.args[0]] : ctx.app.datasets.sourceIds();
      let code: number = EXIT.ok;
      let any = false;
      for (const id of ids) {
        ctx.app.datasets.adapter(id);
        const states = ctx.app.datasets.importedScopes(id).states;
        if (states.length === 0) continue;
        any = true;
        const c = await importWithConfirm(
          ctx,
          (confirm) => ctx.app.datasets.importDataset(id, { states, confirm }),
          id,
        );
        if (c !== EXIT.ok) code = c;
        if (c === EXIT.cancelled) break;
      }
      if (!any) ctx.print({ updated: [] }, () => "Nothing imported yet — nothing to update\n");
      return code;
    },
  },
  {
    path: ["datasets", "remove"],
    usage: "<source> --state <ST> [--state <ST> …] [--yes]",
    positionals: [1, 1],
    options: { state: { type: "string", multiple: true } },
    access: "write",
    async run(ctx) {
      const source = ctx.args[0] as string;
      const scope = { states: ctx.strs("state") };
      const first = ctx.app.datasets.remove(source, scope, { confirm: ctx.yes });
      let r = first;
      if (first.kind === "needs_confirmation") {
        await ctx.confirm(first.message);
        r = ctx.app.datasets.remove(source, scope, { confirm: true });
      }
      ctx.print(r, () =>
        r.kind === "removed" ? `Removed ${r.removed} record(s); ${r.keptLinked} linked record(s) kept as stale\n` : "",
      );
      return 0;
    },
  },
  {
    path: ["datasets", "runs"],
    usage: "[--source <id>] [--json]",
    options: { source: { type: "string" } },
    access: "read",
    async run(ctx) {
      const runs = ctx.app.datasets.history({
        ...(ctx.str("source") ? { sourceId: ctx.str("source") } : {}),
        limit: 100,
      });
      ctx.print(runs, () =>
        table(runs as unknown as Record<string, unknown>[], [
          "id",
          "sourceId",
          "kind",
          "status",
          "scope",
          "vintage",
          "rowsUpserted",
          "errorMessage",
        ]),
      );
      return 0;
    },
  },
  {
    path: ["osm", "regions"],
    usage: "[--json]",
    access: "read",
    async run(ctx) {
      const s = ctx.app.sources.get(OSM);
      ctx.print(s.scopes, () =>
        table(
          s.scopes.map((x) => ({ region: x.scope.region, vintage: x.vintage, importRunId: x.importRunId })),
          ["region", "vintage", "importRunId"],
        ),
      );
      return 0;
    },
  },
  {
    path: ["osm", "import"],
    usage: "<region-path | state> [--yes]",
    positionals: [1, 1],
    access: "write",
    async run(ctx) {
      const region = ctx.args[0] as string;
      return importWithConfirm(ctx, (confirm) => ctx.app.datasets.importOsmRegion(region, { confirm }), region);
    },
  },
  {
    path: ["osm", "update"],
    usage: "[<region-path>]",
    positionals: [0, 1],
    access: "write",
    async run(ctx) {
      const regions = ctx.args[0] ? [ctx.args[0]] : regionsOf(ctx);
      if (regions.length === 0) {
        ctx.print({ updated: [] }, () => "No region imported yet — nothing to update\n");
        return 0;
      }
      let code: number = EXIT.ok;
      for (const region of regions) {
        const c = await importWithConfirm(
          ctx,
          (confirm) => ctx.app.datasets.importOsmRegion(region, { confirm }),
          region,
        );
        if (c !== EXIT.ok) code = c;
        if (c === EXIT.cancelled) break;
      }
      return code;
    },
  },
  {
    path: ["osm", "remove"],
    usage: "<region-path> [--yes]",
    positionals: [1, 1],
    access: "write",
    async run(ctx) {
      const scope = { region: ctx.args[0] as string };
      const first = ctx.app.datasets.remove(OSM, scope, { confirm: ctx.yes });
      let r = first;
      if (first.kind === "needs_confirmation") {
        await ctx.confirm(first.message);
        r = ctx.app.datasets.remove(OSM, scope, { confirm: true });
      }
      ctx.print(r, () =>
        r.kind === "removed" ? `Removed ${r.removed} record(s); ${r.keptLinked} linked record(s) kept as stale\n` : "",
      );
      return 0;
    },
  },
  {
    path: ["records", "search"],
    usage:
      '[--q text] [--type <id> …] [--source <id>] [--location "<text>"] [--resolve] [--radius-km N] [--limit N] [--json]',
    options: { ...LOCATION_OPTIONS, q: { type: "string" }, source: { type: "string" }, limit: { type: "string" } },
    access: (o) => (o.resolve === true ? "write" : "read"),
    async run(ctx) {
      const area = ctx.str("location") !== undefined ? await locationRequest(ctx) : null;
      const source = ctx.str("source");
      const rows = ctx.app.sources.browse({
        ...(ctx.str("q") ? { q: ctx.str("q") } : {}),
        typeIds: ctx.strs("type"),
        ...(source ? { sourceIds: [source as SourceId] } : {}),
        ...(area
          ? {
              area: {
                location: area.location,
                resolved: area.resolved ?? null,
                ...(area.radiusKm !== undefined ? { radiusKm: area.radiusKm } : {}),
              },
            }
          : {}),
        ...(ctx.str("limit") ? { limit: intArg(ctx.str("limit"), "--limit") } : {}),
      });
      ctx.print(rows, () =>
        table(
          rows.map((r) => ({ ...r, types: r.types.join(","), vintage: r.statement.text })),
          ["id", "sourceId", "name", "city", "state", "types", "linkedProspectId"],
        ),
      );
      return 0;
    },
  },
  {
    path: ["records", "add"],
    usage: "<record-id> … [--type <id>]",
    positionals: [1, 1000],
    options: { type: { type: "string" } },
    access: "write",
    async run(ctx) {
      const out: { recordId: number; prospectId?: number; error?: string; existingId?: unknown }[] = [];
      let code: number = EXIT.ok;
      for (const a of ctx.args) {
        const recordId = intArg(a, "record-id");
        try {
          const r = ctx.app.sources.promote(recordId, ctx.str("type") ? { type: ctx.str("type") as string } : {});
          out.push({ recordId, prospectId: r.prospectId });
        } catch (e) {
          if (!(e instanceof ServiceError)) throw e;
          out.push({
            recordId,
            error: e.message,
            ...(e.details?.existingId ? { existingId: e.details.existingId } : {}),
          });
          code = Math.max(code, exitCodeOf(e));
        }
      }
      ctx.print(out, () =>
        out
          .map((o) =>
            o.prospectId ? `record ${o.recordId} → prospect ${o.prospectId}\n` : `record ${o.recordId}: ${o.error}\n`,
          )
          .join(""),
      );
      return code;
    },
  },
  {
    path: ["import", "csv"],
    usage:
      "<file> [--mapping <name> | --map <field>=<column> …] [--type <id> | --type-column <col>] [--on-duplicate skip|merge|keep] [--save-mapping <name>] [--dry-run] [--yes]",
    positionals: [1, 1],
    options: {
      mapping: { type: "string" },
      map: { type: "string", multiple: true },
      type: { type: "string" },
      "type-column": { type: "string" },
      "on-duplicate": { type: "string" },
      "save-mapping": { type: "string" },
      "dry-run": { type: "boolean" },
    },
    access: (o) => (o["dry-run"] === true ? "read" : "write"),
    async run(ctx) {
      const file = path.resolve(ctx.args[0] as string);
      if (!existsSync(file)) throw new UsageError(`No such file: ${ctx.args[0]}`);
      const f = { path: file, fileName: path.basename(file) };
      if (ctx.str("type") && ctx.str("type-column")) throw new UsageError("Use either --type or --type-column");
      const preview = await ctx.app.csvImport.preview(f);
      let mapping: HeaderMapping = ctx.str("mapping")
        ? ctx.app.csvImport.mappingByName(ctx.str("mapping") as string, preview.headers)
        : { ...preview.mapping };
      mapping = { ...mapping, ...parseMap(ctx.strs("map")) };
      if (ctx.str("type-column")) mapping.type = ctx.str("type-column") as string;
      const onDuplicate = (ctx.str("on-duplicate") ?? "skip") as DuplicateDecision;
      if (!["skip", "merge", "keep"].includes(onDuplicate))
        throw new UsageError("--on-duplicate must be skip, merge or keep");
      if (ctx.bool("dry-run")) {
        const matches = await ctx.app.csvImport.matches({ ...f, mapping });
        ctx.print(
          { preview, mapping, matches },
          () =>
            `${preview.fileName}: ${preview.encoding}, delimiter ${JSON.stringify(preview.delimiter)}\nmapping: ${JSON.stringify(mapping)}\n${table(
              preview.rows.map((r) => Object.fromEntries(preview.headers.map((h, i) => [h, r[i] ?? ""]))),
              preview.headers,
            )}${matches.length} row(s) match existing prospects (--on-duplicate ${onDuplicate})\nDry run — nothing imported\n`,
        );
        return 0;
      }
      const req = {
        ...f,
        mapping,
        onDuplicate,
        ...(ctx.str("type") ? { fixedType: ctx.str("type") as string } : {}),
        ...(ctx.str("save-mapping") ? { saveMappingAs: ctx.str("save-mapping") as string } : {}),
      };
      let start = await ctx.app.csvImport.commit(req);
      if (start.kind === "needs_confirmation") {
        await ctx.confirm(start.message);
        start = await ctx.app.csvImport.commit({ ...req, confirmReimport: true });
      }
      if (start.kind !== "started") throw new UsageError("The import needs confirmation — use --yes");
      const r = await ctx.op(start);
      return ctx.finish(start.operationId, r, (v) =>
        v
          ? `run ${v.runId}: ${v.records} record(s), ${v.created.length} new prospect(s), ${v.merged.length} merged\n`
          : "",
      );
    },
  },
  {
    path: ["import", "undo"],
    usage: "<run-id> [--remove-prospects] [--yes]",
    positionals: [1, 1],
    options: { "remove-prospects": { type: "boolean" } },
    access: "write",
    async run(ctx) {
      const runId = intArg(ctx.args[0], "run-id");
      await ctx.confirm(
        `Undo CSV import run ${runId}${ctx.bool("remove-prospects") ? " and remove the prospects it created (edited ones are kept)" : ""}?`,
      );
      const r = ctx.app.csvImport.undo(runId, { removeProspects: ctx.bool("remove-prospects") });
      ctx.print(r, () => `${JSON.stringify(r)}\n`);
      return exitCodeOfReport({ status: "succeeded", counts: {}, steps: [], warnings: [] });
    },
  },
];
