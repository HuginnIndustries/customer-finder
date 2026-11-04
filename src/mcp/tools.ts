// A05 spec-M51 mcp/tools — the tool catalogue (§8). MS21b: the 13 read tools of §8.1, in this order in `tools/list`,
// with the §8.1 annotations (RO = readOnlyHint, I = idempotentHint; never destructive, never open-world: no read
// tool touches the network, T-MCP-13). Each read call opens a read-only App (§4) — except `operation_get`, which
// opens nothing and reads the shell's operation table (MS21c). No read tool takes a `resolve` flag: a resolved
// location is passed as `resolved` (the agent runs `plan` + `geocode` first). Lists take `limit` (default 50, max 200)
// and an opaque `cursor` and return `nextCursor`. The §8.2 local write tools (MS21c) live in write-tools.ts and share
// the tool shape and helpers exported here.
import type { InputRequiredResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { App } from "../app/container.js";
import { instanceLockHolder } from "../app/lock.js";
import { EGRESS_MODES, PROSPECT_STATUSES, ServiceError, SOURCE_IDS, type SourceId } from "../domain/model/index.js";
import { profileReady } from "../domain/prompts/index.js";
import type { ProspectRow } from "../ports/store.js";
import type { ProgressEvent } from "../services/operations/index.js";
import { aggregateUsage } from "../services/usage/index.js";
import { operationOutcome } from "./operations.js";
import { computePlan, PlanInputSchema, toPlanRequest } from "./plan.js";
import {
  type Attribution,
  CursorSchema,
  contactRow,
  DiscoveryRunSchema,
  discoveryRun,
  IdSchema,
  ImportRunSchema,
  importRun,
  LimitSchema,
  OperationStateSchema,
  outreachRow,
  PlanSchema,
  ProspectDetailSchema,
  ProspectSummarySchema,
  prospectRow,
  prospectSourceRow,
  prospectSummary,
  RecordRowSchema,
  ResolvedLocationSchema,
  recordLink,
  recordRow,
  SourceItemSchema,
  sourceItem,
  TypeCoverageSchema,
  TypeItemSchema,
  typeCoverage,
} from "./schemas.js";
import type { McpShell } from "./shell.js";

// ---------------------------------------------------------------- the tool shape

/** §8 annotations; every flag is emitted explicitly (a flag the table does not set is `false`). */
export interface ToolAnnotationFlags {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface ToolContext {
  shell: McpShell;
  /** The protocol era of the connection (2026-07-28 `modern` or 2025-era `legacy`, V6). */
  era: "modern" | "legacy";
  signal: AbortSignal;
  /** MS21d: the MRTR consent and progress plumbing of this request (server.ts fills it in). */
  request: RequestContext;
}

/** A05 §7.3, §3: what a tool needs of the MCP request beyond its arguments (MS21d). */
export interface RequestContext {
  /** The answers a retried request carries (MRTR on 2026-07-28, the legacy shim's re-entry on 2025-era). Untrusted. */
  inputResponses: Record<string, unknown> | undefined;
  /** The decoded consent `requestState` — the SDK seam ran the shell's HMAC codec before the handler — or undefined. */
  requestState: unknown;
  /** The client declared form elicitation (per request on 2026-07-28, at `initialize` on 2025-era connections). */
  canElicit: boolean;
  /** Sends `notifications/progress`; set only when the request carried a `progressToken` (§3). */
  progress?: (e: ProgressEvent) => void;
}

/** A tool's request for client input (MRTR `InputRequiredResult`; the legacy shim turns it into `elicitation/create`). */
export interface AskInput {
  readonly inputRequired: InputRequiredResult;
}

export function isAskInput(v: unknown): v is AskInput {
  return v !== null && typeof v === "object" && "inputRequired" in v;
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
  run(args: z.output<I>, ctx: ToolContext): Promise<ToolOutput<z.output<D>> | AskInput>;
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

const NONE = z.strictObject({});

// ---------------------------------------------------------------- cursors (§5: `before {createdAt, id}`, base64url)

function encodeCursor(v: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(v), "utf8").toString("base64url");
}

function badCursor(): ServiceError {
  return new ServiceError("validation", "Invalid cursor — pass the nextCursor of the previous page unchanged", {
    fields: [{ path: "cursor", message: "Not a cursor of this list" }],
  });
}

function decodeCursor<T>(cursor: string, schema: z.ZodType<T>): T {
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw badCursor();
  }
  const r = schema.safeParse(raw);
  if (!r.success) throw badCursor();
  return r.data;
}

const ProspectCursor = z.strictObject({ c: z.string().min(1).max(40), i: IdSchema });
const DiscoveryCursor = z.strictObject({ k: z.literal("discovery"), s: z.string().min(1).max(40), i: IdSchema });
const ImportCursor = z.strictObject({ k: z.literal("import"), i: IdSchema });

// ---------------------------------------------------------------- attribution (§5, spec-R253)

/**
 * The export's attribution rule for prospects (spec-R253): one entry per registry source behind the listed prospects
 * — their record links and any `field_sources` value naming a source (an OSM-derived field → ODbL). A manual-only
 * result has none (T-MCP-11).
 */
export function prospectsAttribution(app: App, ps: readonly ProspectRow[]): Attribution[] {
  const used = new Set<string>();
  for (const p of ps) {
    for (const l of app.store.repos.prospects.recordsOf(p.id)) used.add(l.sourceId);
    for (const src of Object.values(p.fieldSources)) used.add(src);
  }
  return used.size === 0 ? [] : app.exporter.attribution(used);
}

// ---------------------------------------------------------------- untrusted pointers (§5)

export const PROSPECT_TEXT = [
  "name",
  "location",
  "description",
  "eventName",
  "eventDate",
  "eventDateText",
  "website",
  "calendarFeedUrl",
  "mainEmail",
  "mainPhone",
  "address",
  "notes",
] as const;
export const CONTACT_TEXT = ["name", "title", "email", "phone", "notes", "sourceUrl"] as const;
export const OUTREACH_TEXT = ["recipientName", "recipientEmail", "subject", "body", "notes", "promptVersion"] as const;
const SOURCE_TEXT = ["url", "title", "snippet"] as const;
const RECORD_TEXT = [
  "sourceKey",
  "name",
  "altNames/*",
  "street",
  "city",
  "state",
  "postcode",
  "phone",
  "website",
  "email",
  "contactName",
  "contactTitle",
  "codes",
  // review R8: badges quote the import vintage (dataset metadata)
  "badges/*",
  // PR #2 review P2-5: the statement quotes the import run's vintage too (dataset metadata, a PBF header string)
  "statement",
] as const;
export const under = (prefix: string, keys: readonly string[]) => keys.map((k) => `${prefix}/${k}`);
/** Review R8: a type's catalogue texts (label, coverage note — possibly AI-suggested) and the sources' notes. */
const COVERAGE_UNTRUSTED = ["/label", "/coverageNote", "/notes/*"] as const;

// ---------------------------------------------------------------- app_status

const SecretPresence = z.enum(["set", "unset"]);

const AppStatusSchema = z.strictObject({
  version: z.string(),
  protocolEra: z.enum(["modern", "legacy"]),
  dataDir: z.string(),
  schemaVersion: z.number().int(),
  egressMode: z.enum(EGRESS_MODES),
  lock: z.strictObject({ held: z.boolean(), pid: z.number().int().optional(), mode: z.string().optional() }),
  secrets: z.strictObject({
    backend: z.enum(["auto", "keychain", "file"]),
    active: z.enum(["keychain", "file", "memory", "unavailable"]),
    error: z.string().nullable(),
    slots: z.record(z.string(), SecretPresence),
  }),
  llm: z.strictObject({ configured: z.boolean(), provider: z.string().nullable(), model: z.string().nullable() }),
  search: z.strictObject({ configured: z.boolean(), provider: z.string() }),
  profileComplete: z.boolean(),
  counts: z.record(z.enum(PROSPECT_STATUSES), z.number().int()),
  /** D077: how many folders the user listed in `mcp.importDirs` (csv_import reads only inside them; never the list). */
  csvImportDirs: z.number().int(),
});

const appStatus = tool({
  name: "app_status",
  title: "App status",
  description:
    "Version, data directory, schema, egress mode, who holds the write lock, which secret slots are set (presence only, never values), AI / search configuration, profile completeness, prospect counts per status and how many folders the user listed for csv_import (mcp.importDirs; 0 = csv_import reads nothing).",
  annotations: RO_I,
  input: NONE,
  data: AppStatusSchema,
  // review R8: the secret store's error text comes from the OS keychain library
  untrusted: ["/secrets/error"],
  async run(_args, { shell, era }) {
    return shell.read(async (app) => {
      const cfg = app.settings.current();
      const status = app.secretsStatus();
      const slots: Record<string, "set" | "unset"> = {};
      try {
        const view = await app.settings.view();
        for (const [slot, p] of Object.entries(view.secrets)) slots[slot] = p.present ? "set" : "unset";
      } catch {
        // the secret store is unavailable: no presence to report (`active` says so)
      }
      const ready = async (f: () => Promise<{ ok: boolean }>) => {
        try {
          return (await f()).ok;
        } catch {
          return false;
        }
      };
      const holder = instanceLockHolder(shell.dataDir, shell.options.test?.isAlive);
      return {
        data: {
          version: shell.version,
          protocolEra: era,
          dataDir: shell.dataDir,
          schemaVersion: app.store.schemaVersion,
          egressMode: shell.egress,
          lock: holder ? { held: true, pid: holder.pid, mode: holder.mode } : { held: false },
          secrets: { backend: status.choice, active: status.active, error: status.error, slots },
          llm: {
            configured: await ready(() => app.settings.llm()),
            provider: cfg.llm.provider,
            model: cfg.llm.model,
          },
          search: { configured: await ready(() => app.settings.search()), provider: cfg.search.provider },
          profileComplete: profileReady(cfg.business),
          counts: app.pipeline.stats(),
          csvImportDirs: cfg.mcp.importDirs.length,
        },
      };
    });
  },
});

// ---------------------------------------------------------------- profile_get

const ProfileSchema = z.strictObject({
  name: z.string(),
  email: z.string(),
  phone: z.string(),
  kind: z.string(),
  offering: z.string(),
  offeringExamples: z.array(z.string()),
  idealCustomers: z.string(),
  buyerRoles: z.array(z.string()),
  buyerScope: z.string(),
  contactQueryHint: z.string(),
  tone: z.string(),
  region: z.string(),
  outreachMaxWords: z.number().int(),
});

const profileGet = tool({
  name: "profile_get",
  title: "Business profile",
  description:
    "The user's business profile (what they sell, to whom, tone) and whether it is complete enough for drafting.",
  annotations: RO_I,
  input: NONE,
  data: z.strictObject({ profile: ProfileSchema, complete: z.boolean() }),
  untrusted: [],
  async run(_args, { shell }) {
    return shell.read((app) => {
      const b = app.settings.current().business;
      return {
        data: {
          profile: {
            name: b.name,
            email: b.email,
            phone: b.phone,
            kind: b.kind,
            offering: b.offering,
            offeringExamples: [...b.offeringExamples],
            idealCustomers: b.idealCustomers,
            buyerRoles: [...b.buyerRoles],
            buyerScope: b.buyerScope,
            contactQueryHint: b.contactQueryHint,
            tone: b.tone,
            region: b.region,
            outreachMaxWords: b.outreachMaxWords,
          },
          complete: profileReady(b),
        },
      };
    });
  },
});

// ---------------------------------------------------------------- prospects_list

const prospectsList = tool({
  name: "prospects_list",
  title: "List prospects",
  description:
    "Prospects in the pipeline, newest first, filtered by status, type, text or trash state. Page with limit (≤ 200) and the returned nextCursor.",
  annotations: RO_I,
  input: z.strictObject({
    status: z.enum(PROSPECT_STATUSES).optional(),
    type: z.string().min(1).max(40).optional(),
    q: z.string().min(1).max(200).optional(),
    trashed: z.enum(["exclude", "only", "include"]).optional(),
    limit: LimitSchema,
    cursor: CursorSchema.optional(),
  }),
  data: z.strictObject({ items: z.array(ProspectSummarySchema), nextCursor: z.string().nullable() }),
  untrusted: under("/items/*", ["name", "location", "website", "mainEmail", "mainPhone"]),
  async run(a, { shell }) {
    const before = a.cursor ? decodeCursor(a.cursor, ProspectCursor) : null;
    return shell.read((app) => {
      const rows = app.pipeline.list({
        ...(a.status ? { status: a.status } : {}),
        ...(a.type ? { type: a.type } : {}),
        ...(a.q ? { q: a.q } : {}),
        ...(a.trashed ? { trashed: a.trashed } : {}),
        ...(before ? { before: { createdAt: before.c, id: before.i } } : {}),
        limit: a.limit + 1,
      });
      const page = rows.slice(0, a.limit);
      const last = page.at(-1);
      return {
        data: {
          items: page.map(prospectSummary),
          nextCursor: rows.length > a.limit && last ? encodeCursor({ c: last.createdAt, i: last.id }) : null,
        },
        attribution: prospectsAttribution(app, page),
      };
    });
  },
});

// ---------------------------------------------------------------- prospects_get

const prospectsGet = tool({
  name: "prospects_get",
  title: "Get prospects",
  description:
    "Full records of up to 50 prospects: fields, contacts, outreach drafts, evidence sources and source-record links. Unknown ids come back in `missing`.",
  annotations: RO_I,
  input: z.strictObject({
    ids: z.array(IdSchema).min(1).max(50),
    includeTrashed: z.boolean().optional(),
  }),
  data: z.strictObject({ items: z.array(ProspectDetailSchema), missing: z.array(z.number().int()) }),
  untrusted: [
    ...under("/items/*/prospect", PROSPECT_TEXT),
    ...under("/items/*/contacts/*", CONTACT_TEXT),
    ...under("/items/*/outreach/*", OUTREACH_TEXT),
    ...under("/items/*/sources/*", SOURCE_TEXT),
    "/items/*/records/*/sourceKey",
  ],
  async run(a, { shell }) {
    return shell.read((app) => {
      const items: z.infer<typeof ProspectDetailSchema>[] = [];
      const found: ProspectRow[] = [];
      const missing: number[] = [];
      for (const id of [...new Set(a.ids)]) {
        let d: ReturnType<App["pipeline"]["get"]>;
        try {
          d = app.pipeline.get(id, { includeTrashed: a.includeTrashed === true });
        } catch (e) {
          if (e instanceof ServiceError && e.kind === "not_found") {
            missing.push(id);
            continue;
          }
          throw e;
        }
        found.push(d.prospect);
        items.push({
          prospect: prospectRow(d.prospect),
          contacts: d.contacts.map(contactRow),
          outreach: d.outreach.map(outreachRow),
          sources: d.sources.map(prospectSourceRow),
          records: d.records.map(recordLink),
        });
      }
      return { data: { items, missing }, attribution: prospectsAttribution(app, found) };
    });
  },
});

// ---------------------------------------------------------------- records_search

const AreaSchema = z.strictObject({
  location: z.string().min(1).max(300),
  resolved: ResolvedLocationSchema.optional(),
  radiusKm: z.number().min(0.5).max(100).optional(),
});

const recordsSearch = tool({
  name: "records_search",
  title: "Search source records",
  description:
    "Search the imported source records (OSM extract, datasets, CSV lists) by text, type, source and area. Text matching only — to search near a geocoded place, run plan + geocode first and pass the candidate as area.resolved.",
  annotations: RO_I,
  input: z.strictObject({
    q: z.string().min(1).max(200).optional(),
    typeIds: z.array(z.string().min(1).max(40)).max(50).optional(),
    sourceId: z.enum(SOURCE_IDS).optional(),
    area: AreaSchema.optional(),
    limit: LimitSchema,
  }),
  data: z.strictObject({ items: z.array(RecordRowSchema) }),
  untrusted: under("/items/*", RECORD_TEXT),
  async run(a, { shell }) {
    return shell.read((app) => {
      const rows = app.sources.browse({
        ...(a.q ? { q: a.q } : {}),
        ...(a.typeIds ? { typeIds: a.typeIds } : {}),
        ...(a.sourceId ? { sourceIds: [a.sourceId as SourceId] } : {}),
        ...(a.area
          ? {
              area: {
                location: a.area.location,
                resolved: a.area.resolved ?? null,
                ...(a.area.radiusKm !== undefined ? { radiusKm: a.area.radiusKm } : {}),
              },
            }
          : {}),
        limit: a.limit,
      });
      const used = new Set(rows.map((r) => r.sourceId as string));
      return {
        data: { items: rows.map(recordRow) },
        attribution: used.size === 0 ? [] : app.exporter.attribution(used),
      };
    });
  },
});

// ---------------------------------------------------------------- types_list

const typesList = tool({
  name: "types_list",
  title: "Organisation types",
  description: "The organisation-type catalogue (ids to pass as types / typeIds), enabled types only by default.",
  annotations: RO_I,
  input: z.strictObject({ includeDisabled: z.boolean().optional() }),
  data: z.strictObject({ items: z.array(TypeItemSchema) }),
  untrusted: ["/items/*/label", "/items/*/plural"],
  async run(a, { shell }) {
    return shell.read((app) => ({
      data: {
        items: app.catalogue
          .list()
          .filter((t) => a.includeDisabled === true || t.enabled)
          .map((t) => ({
            id: t.id,
            label: t.label,
            plural: t.pluralLabel,
            enabled: t.enabled,
            origin: t.origin,
            templates: t.templates.length,
          })),
      },
    }));
  },
});

// ---------------------------------------------------------------- sources_list

const sourcesList = tool({
  name: "sources_list",
  title: "Data sources",
  description:
    "The source registry: licence, network class, enabled / opted-in state, and the imported dataset scopes and OSM regions with vintage and live record counts.",
  annotations: RO_I,
  input: NONE,
  data: z.strictObject({ items: z.array(SourceItemSchema) }),
  // review R8: an import's scope (an agent-chosen OSM region path) and vintage (dataset metadata)
  untrusted: ["/items/*/scopes/*/scope", "/items/*/scopes/*/vintage"],
  async run(_args, { shell }) {
    return shell.read((app) => ({
      data: {
        items: app.sources
          .list()
          .map((s) =>
            sourceItem(s, (scope) =>
              (SOURCE_IDS as readonly string[]).includes(s.id)
                ? app.store.repos.records.countLive(s.id as SourceId, scope as { state?: string; region?: string })
                : 0,
            ),
          ),
      },
    }));
  },
});

// ---------------------------------------------------------------- coverage

const coverage = tool({
  name: "coverage",
  title: "Coverage",
  description:
    "Per organisation type: which sources can find it in this area and what to do when none is ready (import a dataset or OSM region, opt in to a source).",
  annotations: RO_I,
  input: z.strictObject({
    location: z.string().min(1).max(300),
    resolved: ResolvedLocationSchema.optional(),
    types: z.array(z.string().min(1).max(40)).max(50).optional(),
  }),
  data: z.strictObject({ items: z.array(TypeCoverageSchema) }),
  untrusted: COVERAGE_UNTRUSTED.map((p) => `/items/*${p}`),
  async run(a, { shell }) {
    return shell.read((app) => ({
      data: {
        items: app.sources
          .coverage({
            location: a.location,
            resolved: a.resolved ?? null,
            ...(a.types && a.types.length > 0 ? { types: a.types } : {}),
          })
          .map(typeCoverage),
      },
    }));
  },
});

// ---------------------------------------------------------------- usage_summary

/** One aggregate row; `group` is the CLI's `key` (service, `service:provider`, operation kind or day). */
const UsageRowSchema = z.strictObject({
  group: z.string(),
  requests: z.number().int(),
  ok: z.number().int(),
  error: z.number().int(),
  skipped: z.number().int(),
  bytes: z.number().int(),
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
});

const usageSummary = tool({
  name: "usage_summary",
  title: "Usage summary",
  description:
    "Network and AI usage since a date (default: the last 30 days), grouped by service, provider, operation kind or day.",
  annotations: RO_I,
  input: z.strictObject({
    since: z.string().min(1).max(40).optional(),
    groupBy: z.enum(["service", "provider", "operation_kind", "day"]).default("provider"),
  }),
  data: z.strictObject({ rows: z.array(UsageRowSchema) }),
  // review R8: a group can name a fetched website's host (`fetch:<host>`)
  untrusted: ["/rows/*/group"],
  async run(a, { shell }) {
    const sinceDate = a.since !== undefined ? new Date(a.since) : null;
    if (sinceDate && Number.isNaN(sinceDate.getTime())) {
      throw new ServiceError("validation", "since must be a date (YYYY-MM-DD or an ISO timestamp)", {
        fields: [{ path: "since", message: "Not a date" }],
      });
    }
    return shell.read((app) => {
      const now = app.clock.now();
      const since = sinceDate ?? new Date(now.getTime() - 30 * 86_400_000);
      const rows = aggregateUsage(app.store, {
        since: since.toISOString(),
        until: new Date(now.getTime() + 1).toISOString(),
        groupBy: a.groupBy,
      });
      return {
        data: {
          rows: rows.map((r) => ({
            group: r.key,
            requests: r.requests,
            ok: r.ok,
            error: r.error,
            skipped: r.skipped,
            bytes: r.bytes,
            inputTokens: r.inputTokens,
            outputTokens: r.outputTokens,
          })),
        },
      };
    });
  },
});

// ---------------------------------------------------------------- runs_list

const runsList = tool({
  name: "runs_list",
  title: "Run history",
  description:
    "Discovery runs (default) or import runs, newest first, with status, counts and errors. Page with limit (≤ 200) and nextCursor.",
  annotations: RO_I,
  input: z.strictObject({
    kind: z.enum(["discovery", "import"]).default("discovery"),
    limit: LimitSchema,
    cursor: CursorSchema.optional(),
  }),
  data: z.strictObject({
    items: z.array(z.discriminatedUnion("run", [DiscoveryRunSchema, ImportRunSchema])),
    nextCursor: z.string().nullable(),
  }),
  untrusted: [
    "/items/*/locationInput",
    "/items/*/locationQuery",
    "/items/*/errorMessage",
    "/items/*/fileName",
    // review R8: an import's scope (an agent-chosen region) and vintage (dataset metadata)
    "/items/*/scope",
    "/items/*/vintage",
  ],
  async run(a, { shell }) {
    if (a.kind === "discovery") {
      const before = a.cursor ? decodeCursor(a.cursor, DiscoveryCursor) : null;
      return shell.read((app) => {
        const rows = app.discovery.history(a.limit + 1, before ? { startedAt: before.s, id: before.i } : undefined);
        const page = rows.slice(0, a.limit);
        const last = page.at(-1);
        return {
          data: {
            items: page.map(discoveryRun),
            nextCursor:
              rows.length > a.limit && last ? encodeCursor({ k: "discovery", s: last.startedAt, i: last.id }) : null,
          },
        };
      });
    }
    const before = a.cursor ? decodeCursor(a.cursor, ImportCursor) : null;
    return shell.read((app) => {
      const rows = app.datasets.history({ limit: a.limit + 1, ...(before ? { beforeId: before.i } : {}) });
      const page = rows.slice(0, a.limit);
      const last = page.at(-1);
      return {
        data: {
          items: page.map(importRun),
          nextCursor: rows.length > a.limit && last ? encodeCursor({ k: "import", i: last.id }) : null,
        },
      };
    });
  },
});

// ---------------------------------------------------------------- plan

const plan = tool({
  name: "plan",
  title: "Plan an egress action",
  description:
    "Shows what geocode, discover (sources mode), contacts_find, datasets_import or osm_import would send: every destination host, its purpose, request cap and what it receives, plus the estimate. Sends nothing. Returns a single-use planToken (valid 10 minutes, bound to that action) for the matching egress tool; null when egress is off.",
  annotations: RO,
  input: PlanInputSchema,
  data: PlanSchema,
  untrusted: [
    "/destinations/*/host",
    // review R8: a purpose names the region or the source scope the agent chose
    "/destinations/*/purpose",
    "/destinations/*/sends/*",
    ...COVERAGE_UNTRUSTED.map((p) => `/coverage/*${p}`),
    // review R8: plan warnings can quote a stored address or value
    "/warnings/*",
  ],
  async run(args, { shell }) {
    const a = toPlanRequest(args);
    return shell.read((app) => {
      const c = computePlan(app, a, shell.egress);
      const data = c.plan;
      // §7.2: the token binds the planned request server-side; with --egress off no tool could take it (§7.3)
      if (shell.egress !== "off") {
        const t = shell.planTokens.issue({
          action: data.action,
          input: a,
          request: c.request,
          plan: structuredClone(data),
          fingerprint: c.fingerprint,
        });
        data.planToken = t.planToken;
        data.expiresAt = t.expiresAt;
      }
      return { data };
    });
  },
});

// ---------------------------------------------------------------- outreach_brief

const outreachBrief = tool({
  name: "outreach_brief",
  title: "Outreach brief",
  description:
    "The app's own outreach@2 prompt (system and user text) for a prospect and its recipient, so you can draft in the user's voice; prospect values sit inside an escaped block. Sends nothing.",
  annotations: RO_I,
  input: z.strictObject({ prospectId: IdSchema, contactId: IdSchema.optional() }),
  data: z.strictObject({
    promptVersion: z.literal("outreach@2"),
    system: z.string(),
    user: z.string(),
    recipient: z
      .strictObject({
        contactId: z.number().int(),
        name: z.string(),
        title: z.string().nullable(),
        email: z.string().nullable(),
      })
      .nullable(),
  }),
  // review R8: the system text embeds catalogue labels (types_list marks them untrusted) and the profile
  untrusted: ["/system", "/user", "/recipient/name", "/recipient/title", "/recipient/email"],
  async run(a, { shell }) {
    return shell.read((app) => {
      const b = app.outreach.brief(a.prospectId, a.contactId ?? null);
      // review R9: the user text carries the prospect's (possibly OSM- or dataset-derived) values
      const p = app.store.repos.prospects.get(a.prospectId);
      return {
        data: { ...b, promptVersion: "outreach@2" as const },
        attribution: p ? prospectsAttribution(app, [p]) : [],
      };
    });
  },
});

// ---------------------------------------------------------------- operation_get

export const UNKNOWN_OPERATION_MESSAGE = "Unknown or expired operation handle — plan again";

/** The untrusted parts of an `OperationState` (progress data, report texts, the value). */
export const OPERATION_UNTRUSTED = [
  "/progress/*/data",
  // review R8: a step name can carry a query (`search: <query>`)
  "/report/steps/*/step",
  "/report/steps/*/message",
  "/report/warnings/*",
  "/report/error/message",
  "/value",
] as const;

/** §7.5: how long an operation-running call waits by default, and at most (Hermes's tool timeout is 120 s). */
export const DEFAULT_WAIT_MS = 25_000;
export const MAX_WAIT_MS = 100_000;
export const WaitMsSchema = z.number().int().min(0).max(MAX_WAIT_MS).default(DEFAULT_WAIT_MS);

const operationGet = tool({
  name: "operation_get",
  title: "Operation state",
  description:
    "The state of a long-running operation (an egress tool or a csv_import that outlived its waitMs); long-polls up to waitMs (default 25 000, max 100 000). Cancelling this call only stops the wait. An unknown or expired handle is not_found.",
  annotations: RO,
  input: z.strictObject({
    operationId: z.string().min(1).max(100),
    waitMs: WaitMsSchema,
  }),
  data: OperationStateSchema,
  untrusted: OPERATION_UNTRUSTED,
  async run(a, { shell, signal, request }) {
    // the shell's operation table (§7.5): opens nothing; cancelling this call only stops the wait
    const state = await shell.operations.wait(a.operationId, a.waitMs, signal, request.progress);
    if (state === null) throw new ServiceError("not_found", UNKNOWN_OPERATION_MESSAGE);
    return { data: operationOutcome(state), attribution: shell.operations.attribution(a.operationId) };
  },
});

// ---------------------------------------------------------------- the catalogue

/** §8.1, in `tools/list` order. */
export const READ_TOOLS: readonly ToolSpec[] = [
  appStatus,
  profileGet,
  prospectsList,
  prospectsGet,
  recordsSearch,
  typesList,
  sourcesList,
  coverage,
  usageSummary,
  runsList,
  plan,
  outreachBrief,
  operationGet,
] as unknown as readonly ToolSpec[];
