// spec-M33 cli/commands — config, secrets (stdin only, spec-R187), business profile, connection tests.
import { PLAINTEXT_ACK_MESSAGE, type SecretBackendChoice } from "../../app/container.js";
import { validateConfig } from "../../services/settings/index.js";
import { fields, UsageError } from "../output.js";
import type { Command, Ctx } from "../run.js";

function setPath(obj: Record<string, unknown>, dotted: string, value: unknown): void {
  const parts = dotted.split(".").filter((p) => p !== "");
  if (parts.length === 0) throw new UsageError("Give a config path such as budgets.concurrency");
  if (parts[0] === "secrets") throw new UsageError("Change the secret backend with `customer-finder secret backend`");
  if (parts[0] === "config_version") throw new UsageError("config_version cannot be set");
  let cur: Record<string, unknown> = obj;
  for (const p of parts.slice(0, -1)) {
    const next = cur[p];
    if (next === null || typeof next !== "object" || Array.isArray(next)) {
      cur[p] = {};
    }
    cur = cur[p] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1] as string] = value;
}

async function readSecretValue(ctx: Ctx, slot: string): Promise<string> {
  let raw: string;
  if (ctx.io.stdinIsTTY) {
    if (!ctx.io.readSecret) throw new UsageError("Pipe the secret on stdin");
    raw = await ctx.io.readSecret(`Value for ${slot} (input hidden): `);
  } else raw = await ctx.io.readStdin();
  return raw.replace(/\r?\n$/, "");
}

const BACKENDS: readonly SecretBackendChoice[] = ["auto", "keychain", "file"];

export const settingsCommands: Command[] = [
  {
    path: ["config", "show"],
    usage: "[--json]",
    access: "read",
    async run(ctx) {
      const view = await ctx.app.settings.view().catch(() => null);
      const value = view ?? { config: ctx.app.settings.current(), secrets: null, secretBackend: "unavailable" };
      ctx.print(
        { ...value, secretsStatus: ctx.app.secretsStatus() },
        () => `${JSON.stringify(value.config, null, 2)}\n`,
      );
      return 0;
    },
  },
  {
    path: ["config", "set"],
    usage: "<path> <json>",
    positionals: [2, 2],
    access: "write",
    async run(ctx) {
      const [p, raw] = ctx.args as [string, string];
      let value: unknown;
      try {
        value = JSON.parse(raw);
      } catch {
        throw new UsageError(`Not valid JSON: ${raw} (strings need quotes, e.g. '"text"')`);
      }
      const cfg = ctx.app.settings.update((c) => setPath(c as unknown as Record<string, unknown>, p, value));
      ctx.print({ config: cfg }, () => `Saved ${p}\n`);
      return 0;
    },
  },
  {
    path: ["config", "validate"],
    usage: "",
    access: "read",
    async run(ctx) {
      const v = validateConfig(ctx.app.settings.current());
      ctx.print(v.ok ? { ok: true } : { ok: false, errors: v.errors }, () =>
        v.ok ? "Configuration is valid\n" : v.errors.map((e) => `${e.path}: ${e.message}\n`).join(""),
      );
      return v.ok ? 0 : 3;
    },
  },
  {
    path: ["secret", "set"],
    usage: "<slot>   (value from stdin; never as an argument)",
    positionals: [1, 1],
    access: "write",
    async run(ctx) {
      const slot = ctx.args[0] as string;
      const value = await readSecretValue(ctx, slot);
      await ctx.app.settings.setSecret(slot, value);
      ctx.print({ slot, stored: true, backend: ctx.app.secretsStatus().active }, () => `Stored ${slot}\n`);
      return 0;
    },
  },
  {
    path: ["secret", "clear"],
    usage: "<slot>",
    positionals: [1, 1],
    access: "write",
    async run(ctx) {
      const slot = ctx.args[0] as string;
      await ctx.app.settings.clearSecret(slot);
      ctx.print({ slot, cleared: true }, () => `Cleared ${slot}\n`);
      return 0;
    },
  },
  {
    path: ["secret", "status"],
    usage: "",
    access: "read",
    async run(ctx) {
      const status = ctx.app.secretsStatus();
      const view = status.error === null ? await ctx.app.settings.view() : null;
      ctx.print({ ...status, secrets: view?.secrets ?? null }, () => {
        let s = fields({ backend: status.choice, active: status.active });
        if (status.error) s += `${status.error}\n`;
        for (const [slot, p] of Object.entries(view?.secrets ?? {})) s += `  ${slot}: ${p.present ? "set" : "-"}\n`;
        return s;
      });
      return 0;
    },
  },
  {
    path: ["secret", "backend"],
    usage: "auto|keychain|file [--yes]",
    positionals: [1, 1],
    access: "write",
    async run(ctx) {
      const choice = ctx.args[0] as SecretBackendChoice;
      if (!BACKENDS.includes(choice)) throw new UsageError("Choose auto, keychain or file");
      if (choice === "file") await ctx.confirm(PLAINTEXT_ACK_MESSAGE(ctx.app.secretsStatus().file));
      const r = await ctx.app.setSecretBackend(choice, { acknowledgePlaintext: choice === "file" });
      ctx.print(r, () => `Secret backend: ${r.backend} (${r.moved.length} secret(s) moved)\n`);
      return 0;
    },
  },
  {
    path: ["profile", "show"],
    usage: "",
    access: "read",
    async run(ctx) {
      const b = ctx.app.settings.current().business;
      ctx.print(b, () => fields(b as unknown as Record<string, unknown>));
      return 0;
    },
  },
  {
    path: ["profile", "set"],
    usage:
      "[--kind ..] [--offering ..] [--example .. …] [--role .. …] [--tone ..] [--region ..] [--name ..] [--email ..] [--phone ..]",
    options: {
      kind: { type: "string" },
      offering: { type: "string" },
      example: { type: "string", multiple: true },
      role: { type: "string", multiple: true },
      tone: { type: "string" },
      region: { type: "string" },
      name: { type: "string" },
      email: { type: "string" },
      phone: { type: "string" },
    },
    access: "write",
    async run(ctx) {
      const cfg = ctx.app.settings.update((c) => {
        const b = c.business;
        const s = (k: string) => ctx.str(k);
        if (s("kind") !== undefined) b.kind = s("kind") as string;
        if (s("offering") !== undefined) b.offering = s("offering") as string;
        if (ctx.strs("example").length > 0) b.offeringExamples = ctx.strs("example");
        if (ctx.strs("role").length > 0) b.buyerRoles = ctx.strs("role");
        if (s("tone") !== undefined) b.tone = s("tone") as string;
        if (s("region") !== undefined) b.region = s("region") as string;
        if (s("name") !== undefined) b.name = s("name") as string;
        if (s("email") !== undefined) b.email = s("email") as string;
        if (s("phone") !== undefined) b.phone = s("phone") as string;
      });
      ctx.print(cfg.business, () => fields(cfg.business as unknown as Record<string, unknown>));
      return 0;
    },
  },
  {
    path: ["test", "llm"],
    usage: "",
    access: "write",
    async run(ctx) {
      const start = ctx.app.settings.testLlm();
      const r = await ctx.op(start);
      return ctx.finish(start.operationId, r);
    },
  },
  {
    path: ["test", "search"],
    usage: "",
    access: "write",
    async run(ctx) {
      const start = ctx.app.settings.testSearch();
      const r = await ctx.op(start);
      return ctx.finish(start.operationId, r);
    },
  },
];
