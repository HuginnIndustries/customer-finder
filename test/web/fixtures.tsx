// Web UI test fixtures (MS15): API row builders with the shapes of src/server/api-types.ts.
import type {
  ConfigView,
  ContactRow,
  OutreachRow,
  ProspectDetailResponse,
  ProspectRow,
} from "../../src/server/api-types.js";

export function prospect(over: Partial<ProspectRow> = {}): ProspectRow {
  return {
    id: 1,
    name: "Emporia High School",
    type: "school",
    location: "Emporia, KS",
    description: null,
    eventName: null,
    eventDate: null,
    eventDateText: null,
    website: null,
    calendarFeedUrl: null,
    mainEmail: null,
    mainPhone: null,
    address: null,
    provenance: "web_search",
    fieldSources: {},
    searchRunId: null,
    status: "new",
    notes: null,
    dedupeKey: "name:x",
    createdVia: "app",
    updatedVia: null,
    deletedAt: null,
    createdAt: "2026-10-06T12:00:00.000Z",
    updatedAt: "2026-10-06T12:00:00.000Z",
    ...over,
  };
}

export function contact(over: Partial<ContactRow> = {}): ContactRow {
  return {
    id: 10,
    prospectId: 1,
    name: "Pat Example",
    title: "Principal",
    email: "pat@ehs.example",
    phone: null,
    provenance: "website",
    sourceUrl: "https://ehs.example/contact",
    verified: true,
    isPrimary: true,
    notes: null,
    dedupeKey: "email:pat@ehs.example",
    createdVia: "app",
    updatedVia: null,
    createdAt: "2026-10-06T12:00:00.000Z",
    updatedAt: "2026-10-06T12:00:00.000Z",
    ...over,
  };
}

export function draft(over: Partial<OutreachRow> = {}): OutreachRow {
  return {
    id: 100,
    prospectId: 1,
    contactId: 10,
    recipientName: "Pat Example",
    recipientEmail: "pat@ehs.example",
    subject: "Banners for game day",
    body: "Hi Pat,\nWe make banners.",
    status: "drafted",
    origin: "llm",
    promptVersion: "outreach@2",
    sentAt: null,
    notes: null,
    createdVia: "app",
    updatedVia: null,
    createdAt: "2026-10-06T12:00:00.000Z",
    updatedAt: "2026-10-06T12:00:00.000Z",
    ...over,
  };
}

export function detail(p: ProspectRow, over: Partial<ProspectDetailResponse> = {}): ProspectDetailResponse {
  return {
    prospect: p,
    contacts: [],
    outreach: [],
    sources: [],
    records: [],
    attribution: { statements: [], osmCredit: null, badges: [], caveats: [], labels: [] },
    ...over,
  };
}

/** A config view with the documented defaults that the views read. */
export function configView(over: Partial<ConfigView["config"]> = {}): ConfigView {
  const config = {
    config_version: 1,
    llm: {
      provider: null,
      model: null,
      baseUrl: null,
      temperature: null,
      maxOutputTokens: 4096,
      timeoutMs: 120000,
      maxRetries: 0,
    },
    search: { provider: "none", googleCx: null, resultsPerQuery: 5, maxNormalisedResultsPerQuery: 8 },
    crawler: { enabled: false, endpoint: null },
    budgets: {
      discoveryQueries: 8,
      enrichmentLookups: 10,
      contactPages: 6,
      concurrency: 3,
      confirmAboveCalls: 15,
      onlineSourceQueries: 10,
    },
    fetch: {
      connectTimeoutMs: 5000,
      totalTimeoutMs: 10000,
      maxBytes: 2000000,
      maxRedirects: 5,
      perPageTextChars: 10000,
    },
    business: {
      name: "",
      email: "",
      phone: "",
      kind: "",
      offering: "",
      offeringExamples: [],
      idealCustomers: "",
      buyerRoles: [],
      buyerScope: "",
      contactQueryHint: "",
      tone: "friendly but professional",
      region: "",
      outreachMaxWords: 200,
    },
    location: { geocoder: "nominatim", nominatimEndpoint: "https://nominatim.openstreetmap.org" },
    network: { contact: "" },
    sources: { maxProspectsPerRun: 50, radiusKm: null, includeUnverified: true, excludeChains: false },
    osm: {
      extract: { baseUrl: "https://download.geofabrik.de" },
      overpass: {
        mode: "off",
        endpoint: null,
        policyAcknowledgedAt: null,
        maxRequestsPerDay: 50,
        maxBytesPerDay: 10000000,
        cacheTtlDays: 7,
        maxAreaKm2: 2500,
      },
    },
    datasets: { maxDownloadBytes: 500000000, keepDownloads: false },
    npi: { enabled: false, acknowledgedAt: null, cacheTtlDays: 30 },
    privacy: { trashRetentionDays: null, verboseLog: false },
    mcp: { importDirs: [] },
    secrets: { backend: "auto" },
    ...over,
  } as ConfigView["config"];
  return {
    config,
    secrets: { "llm:anthropic": { present: false }, "search:serper": { present: false } },
    secretBackend: "memory",
    secretsStatus: { choice: "auto", active: "keychain", error: null, file: "/tmp/x/secrets.json" },
  };
}
