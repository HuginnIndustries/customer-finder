// spec-M33 cli/commands — pipeline (list / show / status / note), contacts, drafts and outreach, trash with confirmed
// purge (spec-R189), exports (CSV + `<file>.ATTRIBUTION.txt` beside a CSV with OSM values, spec-R253) and backups
// (restore is offline and confirmed, spec-R101).
import { writeFileSync } from "node:fs";
import path from "node:path";
import { PROSPECT_STATUSES, type ProspectStatus } from "../../domain/model/index.js";
import { RESTORE_CONFIRM_MESSAGE } from "../../services/backup/index.js";
import type { ExportOptions } from "../../services/export/index.js";
import { PURGE_CONFIRMATION_TEXT } from "../../services/trash/index.js";
import { intArg } from "../args.js";
import { fields, table, UsageError } from "../output.js";
import type { Command, Ctx } from "../run.js";

const LIST_COLUMNS = ["id", "name", "type", "status", "location", "website", "mainEmail", "provenance"];

function exportOpts(ctx: Ctx): ExportOptions {
  return {
    includeTrashed: ctx.bool("include-trashed"),
    bom: ctx.bool("bom"),
    excludeOsmValues: ctx.bool("exclude-osm"),
  };
}

/** Writes an export; shows the share-alike warning and writes the attribution file beside a CSV (spec-R253). */
function writeExport(
  ctx: Ctx,
  file: string,
  body: string,
  notice: ReturnType<Ctx["app"]["exporter"]["notice"]>,
  csv: boolean,
) {
  const target = path.resolve(file);
  if (notice.warning && !ctx.json) ctx.io.err(`${notice.warning}\n`);
  writeFileSync(target, body);
  let attribution: string | null = null;
  if (csv && notice.attributionFile) {
    attribution = `${target}.ATTRIBUTION.txt`;
    writeFileSync(attribution, notice.attributionFile);
  }
  ctx.print(
    { file: target, bytes: Buffer.byteLength(body), attributionFile: attribution, warning: notice.warning },
    () => `Wrote ${target}${attribution ? ` and ${attribution}` : ""}\n`,
  );
}

const EXPORT_FLAGS = {
  "include-trashed": { type: "boolean" as const },
  bom: { type: "boolean" as const },
  "exclude-osm": { type: "boolean" as const },
};

export const pipelineCommands: Command[] = [
  {
    path: ["list"],
    usage: "[--status s] [--type t] [--q text] [--trashed exclude|only|include] [--limit N] [--json]",
    options: {
      status: { type: "string" },
      type: { type: "string" },
      q: { type: "string" },
      trashed: { type: "string" },
      limit: { type: "string" },
    },
    access: "read",
    async run(ctx) {
      const status = ctx.str("status");
      if (status !== undefined && !(PROSPECT_STATUSES as readonly string[]).includes(status))
        throw new UsageError(`--status must be one of ${PROSPECT_STATUSES.join(", ")}`);
      const trashed = ctx.str("trashed");
      if (trashed !== undefined && !["exclude", "only", "include"].includes(trashed))
        throw new UsageError("--trashed must be exclude, only or include");
      const rows = ctx.app.pipeline.list({
        ...(status ? { status: status as ProspectStatus } : {}),
        ...(ctx.str("type") ? { type: ctx.str("type") as string } : {}),
        ...(ctx.str("q") ? { q: ctx.str("q") as string } : {}),
        ...(trashed ? { trashed: trashed as "exclude" | "only" | "include" } : {}),
        ...(ctx.str("limit") ? { limit: intArg(ctx.str("limit"), "--limit") } : {}),
      });
      ctx.print(rows, () => table(rows as unknown as Record<string, unknown>[], LIST_COLUMNS));
      return 0;
    },
  },
  {
    path: ["show"],
    usage: "<id> [--json]",
    positionals: [1, 1],
    access: "read",
    async run(ctx) {
      const d = ctx.app.pipeline.get(intArg(ctx.args[0], "id"), { includeTrashed: true });
      const attribution = ctx.app.sources.prospectAttribution(d.prospect.id);
      ctx.print({ ...d, attribution }, () => {
        let s = fields(d.prospect as unknown as Record<string, unknown>);
        s += `contacts:\n${table(d.contacts as unknown as Record<string, unknown>[], ["id", "name", "title", "email", "phone", "provenance", "verified", "isPrimary"])}`;
        s += `outreach:\n${table(d.outreach as unknown as Record<string, unknown>[], ["id", "status", "subject", "createdAt"])}`;
        return s;
      });
      return 0;
    },
  },
  {
    path: ["status"],
    usage: "<id> <status>",
    positionals: [2, 2],
    access: "write",
    async run(ctx) {
      const p = ctx.app.pipeline.patch(intArg(ctx.args[0], "id"), { status: ctx.args[1] });
      ctx.print(p, () => `${p.id}: ${p.status}\n`);
      return 0;
    },
  },
  {
    path: ["note"],
    usage: '<id> "<text>"',
    positionals: [2, 2],
    access: "write",
    async run(ctx) {
      const p = ctx.app.pipeline.patch(intArg(ctx.args[0], "id"), { notes: ctx.args[1] });
      ctx.print(p, () => `Saved note for ${p.id}\n`);
      return 0;
    },
  },
  {
    path: ["contacts", "find"],
    usage: "<prospect-id>",
    positionals: [1, 1],
    access: "write",
    async run(ctx) {
      const start = await ctx.app.contacts.find(intArg(ctx.args[0], "prospect-id"));
      const r = await ctx.op(start);
      return ctx.finish(start.operationId, r);
    },
  },
  {
    path: ["contacts", "add"],
    usage: "<prospect-id> --name .. [--title ..] [--email ..] [--phone ..]",
    positionals: [1, 1],
    options: {
      name: { type: "string" },
      title: { type: "string" },
      email: { type: "string" },
      phone: { type: "string" },
    },
    access: "write",
    async run(ctx) {
      const name = ctx.str("name");
      if (!name) throw new UsageError("--name is required");
      const c = ctx.app.contacts.add(intArg(ctx.args[0], "prospect-id"), {
        name,
        title: ctx.str("title") ?? null,
        email: ctx.str("email") ?? null,
        phone: ctx.str("phone") ?? null,
      });
      ctx.print(c, () => `Added contact ${c.id}\n`);
      return 0;
    },
  },
  {
    path: ["contacts", "rm"],
    usage: "<contact-id>",
    positionals: [1, 1],
    access: "write",
    async run(ctx) {
      const id = intArg(ctx.args[0], "contact-id");
      ctx.app.contacts.delete(id);
      ctx.print({ deleted: id }, () => `Deleted contact ${id}\n`);
      return 0;
    },
  },
  {
    path: ["contacts", "primary"],
    usage: "<contact-id>",
    positionals: [1, 1],
    access: "write",
    async run(ctx) {
      const c = ctx.app.contacts.setPrimary(intArg(ctx.args[0], "contact-id"));
      ctx.print(c, () => `Contact ${c.id} is primary\n`);
      return 0;
    },
  },
  {
    path: ["draft"],
    usage: "<prospect-id> [--contact <cid>] [--save]",
    positionals: [1, 1],
    options: { contact: { type: "string" }, save: { type: "boolean" } },
    access: "write",
    async run(ctx) {
      const id = intArg(ctx.args[0], "prospect-id");
      const contact = ctx.str("contact") ? intArg(ctx.str("contact"), "--contact") : null;
      const start = await ctx.app.outreach.generate(id, contact);
      const r = await ctx.op(start);
      const d = r.value;
      if (ctx.bool("save") && d && r.report.status === "succeeded") {
        const saved = ctx.app.outreach.save(id, {
          subject: d.subject,
          body: d.body,
          contactId: d.contactId,
          origin: "llm",
          promptVersion: d.promptVersion,
        });
        ctx.print(
          { operationId: start.operationId, report: r.report, value: d, saved },
          () => `Subject: ${d.subject}\n\n${d.body}\n\nSaved as draft ${saved.id}\n`,
        );
        return 0;
      }
      return ctx.finish(start.operationId, r, (v) =>
        v ? `To: ${v.recipientEmail ?? "-"}\nSubject: ${v.subject}\n\n${v.body}\n` : "",
      );
    },
  },
  {
    path: ["outreach", "list"],
    usage: "<prospect-id>",
    positionals: [1, 1],
    access: "read",
    async run(ctx) {
      const rows = ctx.app.outreach.list(intArg(ctx.args[0], "prospect-id"));
      ctx.print(rows, () =>
        table(rows as unknown as Record<string, unknown>[], ["id", "status", "origin", "subject", "createdAt"]),
      );
      return 0;
    },
  },
  {
    path: ["outreach", "mark"],
    usage: "<outreach-id> sent|replied|bounced",
    positionals: [2, 2],
    access: "write",
    async run(ctx) {
      const status = ctx.args[1] as string;
      if (!["sent", "replied", "bounced"].includes(status)) throw new UsageError("Mark sent, replied or bounced");
      const o = ctx.app.outreach.mark(intArg(ctx.args[0], "outreach-id"), status as "sent" | "replied" | "bounced");
      ctx.print(o, () => `${o.id}: ${o.status}\n`);
      return 0;
    },
  },
  {
    path: ["outreach", "rm"],
    usage: "<outreach-id>",
    positionals: [1, 1],
    access: "write",
    async run(ctx) {
      const id = intArg(ctx.args[0], "outreach-id");
      ctx.app.outreach.delete(id);
      ctx.print({ deleted: id }, () => `Deleted draft ${id}\n`);
      return 0;
    },
  },
  {
    path: ["outreach", "mailto"],
    usage: "<outreach-id>",
    positionals: [1, 1],
    access: "read",
    async run(ctx) {
      const m = ctx.app.outreach.mailto(intArg(ctx.args[0], "outreach-id"));
      ctx.print(m, () => ("href" in m ? `${m.href}\n` : "Too long for a mailto: link — copy the text instead\n"));
      return 0;
    },
  },
  {
    path: ["trash"],
    usage: "<prospect-id>",
    positionals: [1, 1],
    access: "write",
    async run(ctx) {
      const id = intArg(ctx.args[0], "prospect-id");
      ctx.app.trash.trash(id);
      ctx.print({ trashed: id }, () => `Moved ${id} to the trash\n`);
      return 0;
    },
  },
  {
    path: ["trash", "restore"],
    usage: "<prospect-id>",
    positionals: [1, 1],
    access: "write",
    async run(ctx) {
      const id = intArg(ctx.args[0], "prospect-id");
      ctx.app.trash.restore(id);
      ctx.print({ restored: id }, () => `Restored ${id}\n`);
      return 0;
    },
  },
  {
    path: ["trash", "purge"],
    usage: "<prospect-id> [--yes]",
    positionals: [1, 1],
    access: "write",
    async run(ctx) {
      const id = intArg(ctx.args[0], "prospect-id");
      await ctx.confirm(`Delete prospect ${id} permanently? ${PURGE_CONFIRMATION_TEXT}`);
      ctx.app.trash.purge(id, { confirm: true });
      ctx.print({ purged: id }, () => `Deleted ${id} permanently\n`);
      return 0;
    },
  },
  {
    path: ["trash", "purge-expired"],
    usage: "",
    access: "write",
    async run(ctx) {
      const n = ctx.app.trash.purgeExpired(ctx.app.settings.current().privacy.trashRetentionDays);
      ctx.print({ purged: n }, () => `Purged ${n} expired prospect(s)\n`);
      return 0;
    },
  },
  ...(["prospects", "contacts"] as const).map(
    (what): Command => ({
      path: ["export", what],
      usage: `--csv <file> [--include-trashed] [--bom]${what === "prospects" ? " [--exclude-osm]" : ""}`,
      options: { csv: { type: "string" }, ...EXPORT_FLAGS },
      access: "read",
      async run(ctx) {
        const file = ctx.str("csv");
        if (!file) throw new UsageError("--csv <file> is required");
        const o = exportOpts(ctx);
        const body = what === "prospects" ? ctx.app.exporter.prospectsCsv(o) : ctx.app.exporter.contactsCsv(o);
        const notice =
          what === "prospects"
            ? ctx.app.exporter.notice(o)
            : { containsOsm: false, warning: null, attributionFile: null };
        writeExport(ctx, file, body, notice, true);
        return 0;
      },
    }),
  ),
  {
    path: ["export", "prospect"],
    usage: "<id> --json <file> [--include-trashed] [--exclude-osm]",
    positionals: [1, 2],
    options: { file: { type: "string" }, ...EXPORT_FLAGS },
    access: "read",
    async run(ctx) {
      return jsonExport(ctx, intArg(ctx.args[0], "id"));
    },
  },
  {
    path: ["export", "all"],
    usage: "--json <file> [--include-trashed] [--exclude-osm]",
    positionals: [0, 1],
    options: { file: { type: "string" }, ...EXPORT_FLAGS },
    access: "read",
    async run(ctx) {
      return jsonExport(ctx, null);
    },
  },
  {
    path: ["backup"],
    usage: "[--to <file>]",
    options: { to: { type: "string" } },
    access: "read",
    async run(ctx) {
      const to = ctx.str("to");
      const r = await ctx.app.backup.backupNow(to ? { to: path.resolve(to) } : {});
      ctx.print(r, () => `Backup written: ${r.path} (${r.bytes} bytes)\n`);
      return 0;
    },
  },
  {
    path: ["backup", "restore"],
    usage: "<file> [--yes]",
    positionals: [1, 1],
    access: "write",
    async run(ctx) {
      await ctx.confirm(RESTORE_CONFIRM_MESSAGE);
      const r = await ctx.app.restore(path.resolve(ctx.args[0] as string), { confirm: true });
      ctx.print(r, () => `Restored. The previous database was saved as ${r.preRestoreBackup ?? "(none)"}\n`);
      return 0;
    },
  },
];

/**
 * `export prospect <id> --json <file>` / `export all --json <file>`: `--json` is the global flag, so the file is the
 * trailing positional (`export all --json out.json` parses `out.json` as a positional) or `--file`.
 */
function jsonExport(ctx: Ctx, id: number | null): number {
  const pos = id === null ? ctx.args[0] : ctx.args[1];
  const file = ctx.str("file") ?? pos;
  if (!file) throw new UsageError("--json <file> is required");
  const o = { includeTrashed: ctx.bool("include-trashed"), excludeOsmValues: ctx.bool("exclude-osm") };
  const env = id === null ? ctx.app.exporter.allJson(o) : ctx.app.exporter.prospectJson(id, o);
  const notice = ctx.app.exporter.notice(id === null ? o : { ...o, prospectId: id });
  const target = path.resolve(file);
  if (notice.warning) ctx.io.err(`${notice.warning}\n`);
  const body = `${JSON.stringify(env, null, 2)}\n`;
  writeFileSync(target, body);
  ctx.io.out(`Wrote ${target}\n`);
  return 0;
}
