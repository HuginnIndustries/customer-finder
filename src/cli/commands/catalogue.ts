// spec-M33 cli/commands — organisation types, query templates, per-source mappings (review F13: parity with
// spec-R032 / R213) and AI type suggestions (spec-R217: nothing is saved without approval).
import type { Suggestion } from "../../domain/decode/index.js";
import { intArg } from "../args.js";
import { table, UsageError } from "../output.js";
import type { Command, Ctx } from "../run.js";

function parseSelector(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new UsageError(`The selector is not valid JSON: ${raw}`);
  }
}

function printChange(ctx: Ctx, change: { reclassify: string; operationId?: string; saved?: unknown }, what: string) {
  ctx.print(
    change,
    () => `${what}${change.reclassify !== "none" ? ` (re-classification ${change.reclassify})` : ""}\n`,
  );
}

export const catalogueCommands: Command[] = [
  {
    path: ["types", "list"],
    usage: "[--json]",
    access: "read",
    async run(ctx) {
      const types = ctx.app.catalogue.list();
      ctx.print(types, () =>
        table(
          types.map((t) => ({ ...t, templates: t.templates.length, mappings: t.mappings.length })),
          ["id", "label", "enabled", "origin", "sortOrder", "templates", "mappings"],
        ),
      );
      return 0;
    },
  },
  {
    path: ["types", "add"],
    usage: "<id> --label .. --plural ..",
    positionals: [1, 1],
    options: { label: { type: "string" }, plural: { type: "string" } },
    access: "write",
    async run(ctx) {
      const label = ctx.str("label");
      const t = ctx.app.catalogue.addType({
        id: ctx.args[0],
        label,
        pluralLabel: ctx.str("plural") ?? (label ? `${label}s` : undefined),
      });
      ctx.print(t, () => `Added type ${t.id}\n`);
      return 0;
    },
  },
  {
    path: ["types", "edit"],
    usage: "<id> [--label ..] [--plural ..] [--sort N]",
    positionals: [1, 1],
    options: { label: { type: "string" }, plural: { type: "string" }, sort: { type: "string" } },
    access: "write",
    async run(ctx) {
      const patch: Record<string, unknown> = {};
      if (ctx.str("label") !== undefined) patch.label = ctx.str("label");
      if (ctx.str("plural") !== undefined) patch.pluralLabel = ctx.str("plural");
      const sort = ctx.str("sort");
      if (sort !== undefined) {
        if (!/^-?\d+$/.test(sort)) throw new UsageError("--sort must be an integer");
        patch.sortOrder = Number(sort);
      }
      const t = ctx.app.catalogue.updateType(ctx.args[0] as string, patch);
      ctx.print(t, () => `Updated type ${t.id}\n`);
      return 0;
    },
  },
  ...(["enable", "disable"] as const).map(
    (verb): Command => ({
      path: ["types", verb],
      usage: "<id>",
      positionals: [1, 1],
      access: "write",
      async run(ctx) {
        const t = ctx.app.catalogue.updateType(ctx.args[0] as string, { enabled: verb === "enable" });
        ctx.print(t, () => `${verb === "enable" ? "Enabled" : "Disabled"} type ${t.id}\n`);
        return 0;
      },
    }),
  ),
  {
    path: ["types", "delete"],
    usage: "<id>",
    positionals: [1, 1],
    access: "write",
    async run(ctx) {
      const r = ctx.app.catalogue.deleteType(ctx.args[0] as string);
      printChange(ctx, r, `Deleted type ${ctx.args[0]}`);
      return 0;
    },
  },
  {
    path: ["types", "template", "add"],
    usage: '<type-id> "<text>"',
    positionals: [2, 2],
    access: "write",
    async run(ctx) {
      const t = ctx.app.catalogue.addTemplate(ctx.args[0] as string, { template: ctx.args[1] });
      ctx.print(t, () => `Added template ${t.id}\n`);
      return 0;
    },
  },
  {
    path: ["types", "template", "edit"],
    usage: '<template-id> "<text>"',
    positionals: [2, 2],
    access: "write",
    async run(ctx) {
      const t = ctx.app.catalogue.updateTemplate(intArg(ctx.args[0], "template-id"), { template: ctx.args[1] });
      ctx.print(t, () => `Updated template ${t.id}\n`);
      return 0;
    },
  },
  ...(["enable", "disable"] as const).map(
    (verb): Command => ({
      path: ["types", "template", verb],
      usage: "<template-id>",
      positionals: [1, 1],
      access: "write",
      async run(ctx) {
        const t = ctx.app.catalogue.updateTemplate(intArg(ctx.args[0], "template-id"), { enabled: verb === "enable" });
        ctx.print(t, () => `${verb === "enable" ? "Enabled" : "Disabled"} template ${t.id}\n`);
        return 0;
      },
    }),
  ),
  {
    path: ["types", "template", "delete"],
    usage: "<template-id>",
    positionals: [1, 1],
    access: "write",
    async run(ctx) {
      const id = intArg(ctx.args[0], "template-id");
      ctx.app.catalogue.deleteTemplate(id);
      ctx.print({ deleted: id }, () => `Deleted template ${id}\n`);
      return 0;
    },
  },
  {
    path: ["types", "mappings"],
    usage: "[<type-id>]",
    positionals: [0, 1],
    access: "read",
    async run(ctx) {
      const rows = ctx.app.catalogue.mappings(ctx.args[0] ? { orgTypeId: ctx.args[0] } : {});
      ctx.print(rows, () => table(rows, ["id", "orgTypeId", "sourceId", "enabled", "builtin", "selector"]));
      return 0;
    },
  },
  {
    path: ["types", "map"],
    usage: "<type-id> <source> '<selector-json>'",
    positionals: [3, 3],
    access: "write",
    async run(ctx) {
      const [type, sourceId, raw] = ctx.args as [string, string, string];
      const r = ctx.app.catalogue.addMapping(type, { sourceId, selector: parseSelector(raw) });
      printChange(ctx, r, `Added mapping ${(r.saved as { id?: number } | null)?.id ?? ""}`);
      return 0;
    },
  },
  {
    path: ["types", "mapping", "edit"],
    usage: "<mapping-id> '<selector-json>'",
    positionals: [2, 2],
    access: "write",
    async run(ctx) {
      const r = ctx.app.catalogue.updateMapping(intArg(ctx.args[0], "mapping-id"), {
        selector: parseSelector(ctx.args[1] as string),
      });
      printChange(ctx, r, `Updated mapping ${ctx.args[0]}`);
      return 0;
    },
  },
  ...(["enable", "disable"] as const).map(
    (verb): Command => ({
      path: ["types", "mapping", verb],
      usage: "<mapping-id>",
      positionals: [1, 1],
      access: "write",
      async run(ctx) {
        const r = ctx.app.catalogue.updateMapping(intArg(ctx.args[0], "mapping-id"), { enabled: verb === "enable" });
        printChange(ctx, r, `${verb === "enable" ? "Enabled" : "Disabled"} mapping ${ctx.args[0]}`);
        return 0;
      },
    }),
  ),
  {
    path: ["types", "unmap"],
    usage: "<mapping-id>",
    positionals: [1, 1],
    access: "write",
    async run(ctx) {
      const r = ctx.app.catalogue.deleteMapping(intArg(ctx.args[0], "mapping-id"));
      printChange(ctx, r, `Removed mapping ${ctx.args[0]}`);
      return 0;
    },
  },
  {
    path: ["types", "restore-builtins"],
    usage: "",
    access: "write",
    async run(ctx) {
      const r = ctx.app.catalogue.restoreBuiltins();
      ctx.print(r, () => `Restored built-ins: ${JSON.stringify(r)}\n`);
      return 0;
    },
  },
  {
    path: ["types", "suggest"],
    usage: "[--json] [--approve <id>,… | --approve-all]",
    options: { approve: { type: "string", multiple: true }, "approve-all": { type: "boolean" } },
    access: "write",
    async run(ctx) {
      const approveIds = ctx
        .strs("approve")
        .flatMap((s) => s.split(","))
        .map((s) => s.trim())
        .filter((s) => s !== "");
      const all = ctx.bool("approve-all");
      if (all && approveIds.length > 0) throw new UsageError("Use either --approve or --approve-all");
      const start = await ctx.app.suggest.suggest();
      const r = await ctx.op(start);
      const suggestions: Suggestion[] = r.value?.suggestions ?? [];
      if (r.report.status !== "succeeded" || (!all && approveIds.length === 0)) {
        return ctx.finish(start.operationId, r, () =>
          suggestions.length === 0
            ? ""
            : `${table(
                suggestions.map((s) => ({ ...s, label: s.action === "new_type" ? s.label : "" })),
                ["type_id", "action", "label", "rationale"],
              )}Nothing saved — approve with --approve <id>,… or --approve-all\n`,
        );
      }
      const unknown = approveIds.filter((id) => !suggestions.some((s) => s.type_id === id));
      if (unknown.length > 0) throw new UsageError(`Not among the suggestions: ${unknown.join(", ")}`);
      const chosen = all ? suggestions : suggestions.filter((s) => approveIds.includes(s.type_id));
      const saved = ctx.app.suggest.approve(chosen);
      ctx.print(
        { operationId: start.operationId, report: r.report, value: r.value, approved: saved },
        () => `Saved: ${[...saved.created, ...saved.enabled].join(", ") || "nothing"}\n`,
      );
      return 0;
    },
  },
];
