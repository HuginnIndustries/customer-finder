// spec-M21 settings — the config object (spec §Config object): zod schema with the documented defaults and bounds,
// cross-field rules (spec-R012, R013, R014, A01 Overpass / NPI rules) and the pure, versioned migration (spec-R023).
// D077 (PR #2 review P2-1): `mcp.importDirs`, the folders MCP `csv_import` may read — set in the CLI or the web app
// only, never through MCP.
import path from "node:path";
import { z } from "zod";
import { configuredEndpointProblem } from "../../domain/ip-policy/index.js";
import { LLM_PROVIDERS, SEARCH_PROVIDERS } from "../../domain/model/index.js";
import { parseHttpUrl } from "../../domain/url/index.js";

export const CONFIG_VERSION = 1;
export const CRAWLER_REFUSED_MESSAGE = "Crawl4AI support is not available in this version";
export const GOOGLE_CX_MESSAGE = "Google Programmable Search needs a search engine id (cx)";
export const PUBLIC_OVERPASS_ENDPOINT = "https://overpass-api.de/api/interpreter";
export const PUBLIC_OVERPASS_HOST = "overpass-api.de";
export const PUBLIC_OVERPASS_MAX_REQUESTS = 100;
export const PUBLIC_OVERPASS_MAX_BYTES = 10_000_000;

const int = (min: number, max: number, def: number) => z.number().int().min(min).max(max).default(def);
const text = (max: number, def = "") => z.string().max(max).default(def);
const list = z.array(z.string().max(200)).max(12).default([]);

/**
 * A configured endpoint (spec-R013, R120 class 2), validated at save (A04 F10): http(s) without userinfo; `http://`
 * only for a loopback / LAN host; never a link-local or cloud-metadata address.
 */
export const HttpUrlSchema = z.string().superRefine((v, ctx) => {
  const problem = loadingStoredConfig ? basicUrlProblem(v) : configuredEndpointProblem(v);
  if (problem) ctx.addIssue({ code: "custom", message: problem });
});

/** Set only while a stored config is loaded: the A04 save-time endpoint rule never locks an older install out. */
let loadingStoredConfig = false;

function basicUrlProblem(v: string): string | null {
  const r = parseHttpUrl(v);
  return r.ok ? null : `Not a valid http(s) URL (${r.error})`;
}

const LlmSchema = z.strictObject({
  provider: z.enum(LLM_PROVIDERS).nullable().default(null),
  model: z.string().trim().min(1).max(200).nullable().default(null),
  baseUrl: HttpUrlSchema.nullable().default(null),
  temperature: z.number().min(0).max(2).nullable().default(null),
  maxOutputTokens: int(1, 200_000, 4096),
  timeoutMs: int(10_000, 600_000, 120_000),
  maxRetries: int(0, 1, 0),
});

const SearchSchema = z.strictObject({
  provider: z.enum(["none", ...SEARCH_PROVIDERS]).default("none"),
  googleCx: z.string().trim().max(200).nullable().default(null),
  resultsPerQuery: int(1, 10, 5),
  maxNormalisedResultsPerQuery: int(1, 20, 8),
});

const CrawlerSchema = z.strictObject({
  enabled: z.boolean().default(false),
  endpoint: z.string().max(500).nullable().default(null),
});

const BudgetsSchema = z.strictObject({
  discoveryQueries: int(1, 30, 8),
  enrichmentLookups: int(0, 30, 10),
  contactPages: int(0, 10, 6),
  concurrency: int(1, 6, 3),
  confirmAboveCalls: int(0, 200, 15),
  onlineSourceQueries: int(0, 30, 10),
});

const FetchSchema = z.strictObject({
  connectTimeoutMs: int(1_000, 60_000, 5_000),
  totalTimeoutMs: int(1_000, 120_000, 10_000),
  maxBytes: int(100_000, 5_000_000, 2_000_000),
  maxRedirects: int(0, 10, 5),
  perPageTextChars: int(1_000, 20_000, 10_000),
});

const BusinessSchema = z.strictObject({
  name: text(200),
  email: text(200),
  phone: text(200),
  kind: text(200),
  offering: text(200),
  offeringExamples: list,
  idealCustomers: text(200),
  buyerRoles: list,
  buyerScope: text(200),
  contactQueryHint: text(200),
  tone: text(200, "friendly but professional"),
  region: text(200),
  outreachMaxWords: int(50, 500, 200),
});

const LocationSchema = z.strictObject({
  geocoder: z.literal("nominatim").default("nominatim"),
  nominatimEndpoint: HttpUrlSchema.default("https://nominatim.openstreetmap.org"),
});

const NetworkSchema = z.strictObject({
  contact: z
    .string()
    .max(200)
    .refine((v) => !/[\r\n]/.test(v), "No line breaks")
    .default(""),
});

const SourcesSchema = z.strictObject({
  maxProspectsPerRun: int(1, 500, 50),
  radiusKm: z.number().min(0.5).max(100).nullable().default(null),
  includeUnverified: z.boolean().default(true),
  excludeChains: z.boolean().default(false),
});

const OsmSchema = z.strictObject({
  extract: z.strictObject({ baseUrl: HttpUrlSchema.default("https://download.geofabrik.de") }).prefault({}),
  overpass: z
    .strictObject({
      mode: z.enum(["off", "public", "custom"]).default("off"),
      endpoint: HttpUrlSchema.nullable().default(null),
      policyAcknowledgedAt: z.string().max(40).nullable().default(null),
      maxRequestsPerDay: int(1, 1000, 50),
      maxBytesPerDay: int(100_000, 1_000_000_000, 10_000_000),
      cacheTtlDays: int(7, 90, 7),
      maxAreaKm2: int(1, 10_000, 2500),
    })
    .prefault({}),
});

const DatasetsSchema = z.strictObject({
  maxDownloadBytes: int(1_000_000, 5_000_000_000, 500_000_000),
  keepDownloads: z.boolean().default(false),
});

const NpiSchema = z.strictObject({
  enabled: z.boolean().default(false),
  acknowledgedAt: z.string().max(40).nullable().default(null),
  cacheTtlDays: int(1, 365, 30),
});

const PrivacySchema = z.strictObject({
  trashRetentionDays: z.number().int().min(1).max(3650).nullable().default(null),
  verboseLog: z.boolean().default(false),
});

const SecretsSchema = z.strictObject({ backend: z.enum(["auto", "keychain", "file"]).default("auto") });

/** D077: at most this many folders in `mcp.importDirs`. */
export const MAX_IMPORT_DIRS = 20;
export const IMPORT_DIR_MESSAGE = "Use an absolute folder path, such as /home/you/lists or C:\\Users\\you\\lists";

/**
 * D077 (PR #2 review P2-1): one folder MCP `csv_import` may read from — an absolute path (on this platform), stored
 * normalised (`path.resolve`: no `.` / `..` segments, no trailing separator). The import resolves it with `realpath`
 * at each call; a listed folder that does not exist admits nothing.
 */
const ImportDirSchema = z
  .string()
  .min(1)
  .max(4_096)
  .refine((v) => !v.includes("\0") && path.isAbsolute(v), IMPORT_DIR_MESSAGE)
  .transform((v) => path.resolve(v));

const McpSchema = z.strictObject({
  importDirs: z
    .array(ImportDirSchema)
    .max(MAX_IMPORT_DIRS)
    .default([])
    .transform((dirs) => [...new Set(dirs)]),
});

const hostOf = (u: string | null): string | null => {
  if (!u) return null;
  const r = parseHttpUrl(u);
  return r.ok ? r.url.host.value : null;
};

export const ConfigSchema = z
  .strictObject({
    config_version: z.literal(CONFIG_VERSION).default(CONFIG_VERSION),
    llm: LlmSchema.prefault({}),
    search: SearchSchema.prefault({}),
    crawler: CrawlerSchema.prefault({}),
    budgets: BudgetsSchema.prefault({}),
    fetch: FetchSchema.prefault({}),
    business: BusinessSchema.prefault({}),
    location: LocationSchema.prefault({}),
    network: NetworkSchema.prefault({}),
    sources: SourcesSchema.prefault({}),
    osm: OsmSchema.prefault({}),
    datasets: DatasetsSchema.prefault({}),
    npi: NpiSchema.prefault({}),
    privacy: PrivacySchema.prefault({}),
    secrets: SecretsSchema.prefault({}),
    mcp: McpSchema.prefault({}),
  })
  .superRefine((c, ctx) => {
    if (c.crawler.enabled)
      ctx.addIssue({ code: "custom", path: ["crawler", "enabled"], message: CRAWLER_REFUSED_MESSAGE });
    if (c.search.provider === "google_cse" && !c.search.googleCx) {
      ctx.addIssue({ code: "custom", path: ["search", "googleCx"], message: GOOGLE_CX_MESSAGE });
    }
    if (c.llm.provider === "openai_compatible" && !c.llm.baseUrl) {
      ctx.addIssue({
        code: "custom",
        path: ["llm", "baseUrl"],
        message: "A base URL is required for an OpenAI-compatible server",
      });
    }
    const op = c.osm.overpass;
    if (op.mode === "public") {
      if (op.endpoint !== PUBLIC_OVERPASS_ENDPOINT) {
        ctx.addIssue({
          code: "custom",
          path: ["osm", "overpass", "endpoint"],
          message: `Public mode uses ${PUBLIC_OVERPASS_ENDPOINT}`,
        });
      }
      if (!op.policyAcknowledgedAt) {
        ctx.addIssue({
          code: "custom",
          path: ["osm", "overpass", "policyAcknowledgedAt"],
          message: "Acknowledge the public Overpass usage policy first",
        });
      }
    }
    if (op.mode === "custom" && !op.endpoint) {
      ctx.addIssue({
        code: "custom",
        path: ["osm", "overpass", "endpoint"],
        message: "A custom Overpass endpoint URL is required",
      });
    }
    if (hostOf(op.endpoint) === PUBLIC_OVERPASS_HOST) {
      if (op.maxRequestsPerDay > PUBLIC_OVERPASS_MAX_REQUESTS) {
        ctx.addIssue({
          code: "custom",
          path: ["osm", "overpass", "maxRequestsPerDay"],
          message: `At most ${PUBLIC_OVERPASS_MAX_REQUESTS} requests per day on overpass-api.de`,
        });
      }
      if (op.maxBytesPerDay > PUBLIC_OVERPASS_MAX_BYTES) {
        ctx.addIssue({
          code: "custom",
          path: ["osm", "overpass", "maxBytesPerDay"],
          message: `At most ${PUBLIC_OVERPASS_MAX_BYTES} bytes per day on overpass-api.de`,
        });
      }
    }
    if (c.npi.enabled && !c.npi.acknowledgedAt) {
      ctx.addIssue({
        code: "custom",
        path: ["npi", "acknowledgedAt"],
        message: "Acknowledge what is sent to CMS first",
      });
    }
  });

export type Config = z.output<typeof ConfigSchema>;
export type LlmSettings = Config["llm"];
export type SearchSettings = Config["search"];

export const DEFAULT_CONFIG: Config = ConfigSchema.parse({});

export interface ConfigFieldError {
  path: string;
  message: string;
}

export type ConfigValidation = { ok: true; config: Config } | { ok: false; errors: ConfigFieldError[] };

export function validateConfig(candidate: unknown): ConfigValidation {
  const r = ConfigSchema.safeParse(candidate);
  if (r.success) return { ok: true, config: r.data };
  return {
    ok: false,
    errors: r.error.issues.map((i) => ({ path: i.path.map(String).join("."), message: i.message })),
  };
}

/**
 * Validation of the config read back at start-up: the same schema, except that configured endpoints only need to be
 * valid http(s) URLs (the A04 save-time rule applies to every later save; `config validate` reports it).
 */
export function validateStoredConfig(candidate: unknown): ConfigValidation {
  loadingStoredConfig = true;
  try {
    return validateConfig(candidate);
  } finally {
    loadingStoredConfig = false;
  }
}

export type MigrationResult =
  | { ok: true; value: Record<string, unknown>; from: number }
  | { ok: false; error: "newer" | "invalid"; version: number | null };

/**
 * Pure config migration (spec-R023). Version 0 is the pre-A01 draft (no `config_version` key or `0`): its
 * `location.contact` moved to `network.contact`; A01 sections take their defaults when the result is parsed.
 * A newer version is refused (the caller refuses to start).
 */
export function migrateConfig(stored: unknown, storedVersion?: number): MigrationResult {
  if (!stored || typeof stored !== "object" || Array.isArray(stored))
    return { ok: false, error: "invalid", version: null };
  const raw = structuredClone(stored) as Record<string, unknown>;
  const declared = raw.config_version;
  const version =
    typeof declared === "number" && Number.isInteger(declared)
      ? declared
      : (storedVersion ?? (declared === undefined ? 0 : NaN));
  if (!Number.isInteger(version) || version < 0) return { ok: false, error: "invalid", version: null };
  if (version > CONFIG_VERSION) return { ok: false, error: "newer", version };
  if (version === 0) {
    const loc = (raw.location ?? {}) as Record<string, unknown>;
    if (typeof loc.contact === "string") {
      const net = (raw.network ?? {}) as Record<string, unknown>;
      if (net.contact === undefined) net.contact = loc.contact;
      raw.network = net;
    }
    delete loc.contact;
    if (raw.location !== undefined) raw.location = loc;
    raw.config_version = 1;
  }
  return { ok: true, value: raw, from: version };
}
