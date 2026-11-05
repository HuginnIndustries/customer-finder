// MS21a exit gate (A05 §9.4, §9.5): T-MRG-01..06 (prospect merge, spec-M52 services/merge, spec-R278) and T-DISC-24
// (plan destinations per mode and opt-in, spec-R279) — over a real SQLite store and the testkit fakes.

import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { afterEach, describe, expect, it } from "vitest";
import { NPI_HOST } from "../../src/adapters/npi-registry/index.js";
import { OVERPASS_BACKOFF_MS } from "../../src/adapters/overpass/index.js";
import { SEARCH_ORIGINS } from "../../src/adapters/search/index.js";
import {
  isServiceError,
  LLM_PROVIDER_HOSTS,
  NPI_REGISTRY_HOST,
  SEARCH_PROVIDER_ORIGINS,
  type ServiceError,
} from "../../src/domain/model/index.js";
import { OVERPASS_MAX_ATTEMPTS, PROSPECT_WEBSITES_HOST } from "../../src/domain/planner/index.js";
import { toResolvedLocation } from "../../src/services/geocode/index.js";
import { MERGE_RESTORE_NOTICE } from "../../src/services/merge/index.js";
import { emptyReport, type OperationResult, prospectLock } from "../../src/services/operations/index.js";
import { nominatimFixture } from "../testkit/fake-geocoder.js";
import { seedRecords } from "../testkit/seed-records.js";
import { configureProviders, createTestServices, type TestServices } from "../testkit/services.js";

const live: TestServices[] = [];
afterEach(() => {
  for (const t of live.splice(0)) t.dispose();
});
async function services(): Promise<TestServices> {
  const t = await createTestServices();
  live.push(t);
  return t;
}
function errOf(fn: () => unknown): ServiceError {
  try {
    fn();
  } catch (e) {
    if (isServiceError(e)) return e;
    throw e;
  }
  throw new Error("expected a ServiceError");
}
const add = (t: TestServices, name: string, extra: Record<string, unknown> = {}) =>
  t.pipeline.create({ name, location: "Emporia, KS", ...extra }).id;
/** A snapshot of every row a merge may touch (dryRun / rollback checks). */
function snapshot(t: TestServices, ...ids: number[]) {
  return ids.map((id) => ({
    p: t.store.repos.prospects.get(id, { includeTrashed: true }),
    contacts: t.store.repos.contacts.listFor(id),
    outreach: t.store.repos.outreach.listFor(id),
    sources: t.store.repos.prospects.sourcesOf(id),
    records: t.store.repos.prospects.recordsOf(id),
  }));
}

describe("A05 §9.4 prospect merge (MS21a)", () => {
  it("T-MRG-01 preconditions: same id 422, unknown 404, trashed 409; nothing written", async () => {
    const t = await services();
    const a = add(t, "Alpha");
    const b = add(t, "Beta");
    const same = errOf(() => t.merge.merge(a, a));
    expect([same.kind, same.httpStatus, same.fields?.[0]?.path]).toEqual(["validation", 422, "mergeId"]);
    expect(errOf(() => t.merge.merge(a, 999)).httpStatus).toBe(404);
    expect(errOf(() => t.merge.merge(999, a)).httpStatus).toBe(404);
    expect(errOf(() => t.merge.merge(a, 1.5)).kind).toBe("validation");
    t.trash.trash(b);
    for (const [k, m] of [
      [a, b],
      [b, a],
    ] as const) {
      const e = errOf(() => t.merge.merge(k, m));
      expect([e.kind, e.httpStatus]).toEqual(["conflict", 409]);
    }
    expect(t.pipeline.getRow(a).notes).toBeNull();
    expect(errOf(() => t.merge.merge(a, b, { editor: "robot" as never })).kind).toBe("validation");
  });

  it("T-MRG-02 contacts: dedupe by key fills the keeper's nulls, drafts re-pointed, duplicate deleted; primary rule", async () => {
    const t = await services();
    const k = add(t, "Keeper School");
    const m = add(t, "Merged School");
    // keeper: Pat (email key, no phone), primary Ann; loser: Pat with a phone (same key, primary on the loser), Bob
    const kPat = t.contacts.add(k, { name: "Pat Lee", email: "pat@school.example" });
    const kAnn = t.contacts.add(k, { name: "Ann", email: "ann@school.example" });
    t.contacts.setPrimary(kAnn.id);
    const mPat = t.contacts.add(m, {
      name: "Patricia Lee",
      email: "PAT@school.example",
      phone: "620 555 0101",
      title: "Principal",
    });
    const mBob = t.contacts.add(m, { name: "Bob", title: "Coach" }, { createdVia: "agent" });
    expect(t.store.repos.contacts.get(mPat.id)?.isPrimary).toBe(true);
    const draft = t.outreach.save(m, { origin: "manual", subject: "Hi Pat", contactId: mPat.id });
    const r = t.merge.merge(k, m);
    expect(r.moved.contacts).toBe(1);
    expect(r.moved.contactsMergedInto).toEqual([{ from: mPat.id, into: kPat.id }]);
    const contacts = t.store.repos.contacts.listFor(k);
    expect(contacts.map((c) => [c.name, c.isPrimary]).sort()).toEqual([
      ["Ann", true],
      ["Bob", false],
      ["Pat Lee", false],
    ]);
    // only null fields filled: the name stays, title and phone come from the duplicate
    expect(t.store.repos.contacts.get(kPat.id)).toMatchObject({
      name: "Pat Lee",
      phone: "620 555 0101",
      title: "Principal",
    });
    expect(t.store.repos.contacts.get(mPat.id)).toBeNull();
    expect(t.store.repos.contacts.get(mBob.id)).toMatchObject({ prospectId: k, createdVia: "agent" });
    // the draft followed the person: re-pointed to the keeper's contact, recipient snapshot kept
    expect(t.store.repos.outreach.get(draft.id)).toMatchObject({
      prospectId: k,
      contactId: kPat.id,
      recipientName: "Patricia Lee",
    });

    // a keeper without a primary takes the loser's primary
    const k2 = add(t, "Keeper Two");
    const m2 = add(t, "Merged Two");
    t.contacts.add(k2, { name: "No Email" });
    const m2Primary = t.contacts.add(m2, { name: "Dee", email: "dee@two.example" });
    t.merge.merge(k2, m2);
    expect(t.store.repos.contacts.get(m2Primary.id)).toMatchObject({ prospectId: k2, isPrimary: true });
    // … also when the loser's primary was a duplicate of a keeper contact
    const k3 = add(t, "Keeper Three");
    const m3 = add(t, "Merged Three");
    const k3Eve = t.contacts.add(k3, { name: "Eve", title: "Clerk" });
    t.contacts.add(m3, { name: "Eve", title: "Clerk", email: null });
    const m3Eve = t.store.repos.contacts.listFor(m3)[0];
    if (!m3Eve) throw new Error("fixture");
    t.contacts.setPrimary(m3Eve.id);
    t.merge.merge(k3, m3);
    expect(t.store.repos.contacts.get(k3Eve.id)?.isPrimary).toBe(true);
  });

  it("T-MRG-03 outreach (every status), sources (insert-or-ignore on url) and record links (role merged) move", async () => {
    const t = await services();
    const { recordIds } = seedRecords(t.store);
    const [r1, r2, r3] = recordIds as [number, number, number];
    const k = add(t, "Keeper");
    const m = add(t, "Merged");
    const at = t.c.clock.nowIso();
    t.store.repos.prospects.linkRecords(k, [{ recordId: r1, role: "primary" }], at);
    t.store.repos.prospects.linkRecords(
      m,
      [
        { recordId: r2, role: "primary" },
        { recordId: r1, role: "merged" },
        { recordId: r3, role: "merged" },
      ],
      at,
    );
    t.pipeline.addEvidence(k, "https://shared.example/a", ["website"]);
    t.pipeline.addEvidence(m, "https://shared.example/a", ["mainPhone"]);
    t.pipeline.addEvidence(m, "https://loser.example/b", ["address"]);
    const sent = t.outreach.save(m, { origin: "manual", body: "sent one" });
    t.outreach.mark(sent.id, "sent");
    t.outreach.mark(sent.id, "replied");
    const drafted = t.outreach.save(m, { origin: "manual", body: "draft" });
    const r = t.merge.merge(k, m);
    expect(r.moved).toMatchObject({ outreach: 2, sources: 1, records: 2 });
    expect(
      t.store.repos.outreach
        .listFor(k)
        .map((o) => [o.id, o.status])
        .sort(),
    ).toEqual(
      [
        [sent.id, "replied"],
        [drafted.id, "drafted"],
      ].sort(),
    );
    // the keeper's evidence wins on a shared url; the loser keeps nothing
    expect(t.store.repos.prospects.sourcesOf(k).map((s) => [s.url, s.title])).toEqual([
      ["https://shared.example/a", "website"],
      ["https://loser.example/b", "address"],
    ]);
    expect(t.store.repos.prospects.sourcesOf(m)).toEqual([]);
    // the keeper keeps its single primary; the loser's links arrive as merged
    expect(t.store.repos.prospects.recordsOf(k).map((l) => [l.recordId, l.role])).toEqual([
      [r1, "primary"],
      [r2, "merged"],
      [r3, "merged"],
    ]);
    expect(t.store.repos.prospects.recordsOf(m)).toEqual([]);
    expect([t.store.repos.outreach.listFor(m), t.store.repos.contacts.listFor(m)]).toEqual([[], []]);
  });

  it("T-MRG-04 fields: keeper's non-null values win, nulls filled with their field_sources entry, conflicts reported", async () => {
    const t = await services();
    const k = add(t, "Emporia High", { website: "https://ehs.example/", mainPhone: "620 555 0100" });
    const m = add(t, "Emporia High School", {
      website: "https://emporia-high.example/",
      mainPhone: "620 555 0100",
      address: "3302 W 18th Ave",
      description: "Public high school",
    });
    t.pipeline.patch(m, { mainEmail: "office@ehs.example" }, { editor: "agent" });
    t.store.repos.prospects.update(
      m,
      { fieldSources: { ...t.pipeline.getRow(m).fieldSources, address: "nces_ccd" } },
      t.c.clock.nowIso(),
    );
    const before = t.pipeline.getRow(k).dedupeKey;
    const r = t.merge.merge(k, m, { editor: "agent" });
    expect(r.filledFields.sort()).toEqual(["address", "description", "mainEmail"]);
    expect(r.conflicts).toEqual([
      { field: "name", kept: "Emporia High", dropped: "Emporia High School" },
      { field: "website", kept: "https://ehs.example/", dropped: "https://emporia-high.example/" },
    ]);
    const p = t.pipeline.getRow(k);
    expect(p).toMatchObject({
      name: "Emporia High",
      website: "https://ehs.example/",
      address: "3302 W 18th Ave",
      description: "Public high school",
      mainEmail: "office@ehs.example",
      dedupeKey: before,
    });
    // the filled values carry the loser's entries; a value without one gets none
    expect(p.fieldSources).toEqual({ main_email: "agent", address: "nces_ccd", notes: "agent" });
  });

  it("T-MRG-05 notes: keeper gets 'Merged from #id (name)' + the loser's notes (10 000 refusal); loser trashed as a shell", async () => {
    const t = await services();
    const k = add(t, "Keeper", { notes: "Keeper note" });
    const m = add(t, "Loser Org", { notes: "Loser note\nline 2" });
    const r = t.merge.merge(k, m);
    expect(r.warnings).toEqual([MERGE_RESTORE_NOTICE]);
    expect(t.pipeline.getRow(k).notes).toBe(`Keeper note\n\nMerged from #${m} (Loser Org):\nLoser note\nline 2`);
    const loser = t.store.repos.prospects.get(m, { includeTrashed: true });
    expect(loser).toMatchObject({ notes: `Merged into #${k}`, deletedAt: t.c.clock.nowIso() });
    expect(t.pipeline.list().map((p) => p.id)).toEqual([k]);
    // the loser keeps its dedupe key while in the trash (D061: alias keys deferred)
    expect(t.store.repos.prospects.findByDedupeKey(loser?.dedupeKey as string)?.id).toBe(m);
    // an empty keeper note takes no leading separator; a loser without notes still leaves the merge line
    const k2 = add(t, "Keeper Two");
    const m2 = add(t, "Loser Two");
    t.merge.merge(k2, m2);
    expect(t.pipeline.getRow(k2).notes).toBe(`Merged from #${m2} (Loser Two)`);
    // over 10 000 characters → refused (422), nothing written
    const k3 = add(t, "Keeper Three", { notes: "k".repeat(6_000) });
    const m3 = add(t, "Loser Three", { notes: "m".repeat(4_000) });
    const before = snapshot(t, k3, m3);
    const e = errOf(() => t.merge.merge(k3, m3));
    expect([e.kind, e.httpStatus]).toEqual(["validation", 422]);
    expect(e.message).toMatch(/10 000/);
    expect(snapshot(t, k3, m3)).toEqual(before);
  });

  it("T-MRG-06 dryRun writes nothing and reports the same; a failure mid-transaction rolls back; busy → operation_busy", async () => {
    const t = await services();
    const k = add(t, "Keeper", { notes: "n" });
    const m = add(t, "Merged", { address: "1 Main St" });
    t.contacts.add(m, { name: "Pat", email: "pat@m.example" });
    t.outreach.save(m, { origin: "manual", body: "hello" });
    t.pipeline.addEvidence(m, "https://m.example/", ["address"]);
    const before = snapshot(t, k, m);
    const dry = t.merge.merge(k, m, { dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(snapshot(t, k, m)).toEqual(before);
    // a fault before commit (the trash step) rolls the whole merge back
    const trash = t.store.repos.prospects.trash;
    t.store.repos.prospects.trash = () => {
      throw new Error("disk full");
    };
    expect(() => t.merge.merge(k, m)).toThrow(/disk full/);
    t.store.repos.prospects.trash = trash;
    expect(snapshot(t, k, m)).toEqual(before);
    // a running operation on either prospect → operation_busy, nothing written
    let release: () => void = () => {};
    const op = t.ops.start(
      "find_contacts",
      () =>
        new Promise<OperationResult>((res) => {
          release = () => res({ report: emptyReport("succeeded") });
        }),
      { locks: [prospectLock(m)] },
    );
    const busy = errOf(() => t.merge.merge(k, m));
    expect([busy.kind, busy.httpStatus, busy.details]).toEqual(["operation_busy", 409, { prospectId: m }]);
    expect(errOf(() => t.merge.merge(m, k)).kind).toBe("operation_busy");
    expect(snapshot(t, k, m)).toEqual(before);
    release();
    await op.done;
    // the real merge reports exactly what the dry run did
    const real = t.merge.merge(k, m);
    expect({ ...real, dryRun: true }).toEqual(dry);
    expect(real.dryRun).toBe(false);
  });
});

const RESOLVED = toResolvedLocation(nominatimFixture()[0] as Parameters<typeof toResolvedLocation>[0]);
const EMPORIA = { location: "Emporia", resolved: RESOLVED };

describe("A05 §9.5 plan destinations (MS21a)", () => {
  it("T-DISC-24 sources mode: local-only plans list nothing or the prospect websites; opt-ins add their hosts", async () => {
    const t = await services();
    seedRecords(t.store);
    t.settings.update((c) => {
      c.budgets.enrichmentLookups = 0;
    });
    const local = t.discovery.plan({ ...EMPORIA, types: ["school"] });
    expect(local.mode).toBe("sources");
    expect(local.destinations).toEqual([]);
    t.settings.update((c) => {
      c.budgets.enrichmentLookups = 4;
    });
    expect(t.discovery.plan({ ...EMPORIA, types: ["school"] }).destinations).toEqual([
      {
        host: PROSPECT_WEBSITES_HOST,
        egressClass: 1,
        purpose: expect.stringMatching(/official site/i),
        maxRequests: 4,
        // review R1: the URLs are the run's own finds (plain GETs, nothing of the user's) and the redirect rule
        sends: [
          expect.stringMatching(/plain GET requests to the homepages of the prospects this run creates/),
          expect.stringMatching(/Redirects are followed \(at most 5 per page, each hop re-checked by the fetch gate/),
        ],
      },
    ]);
    // opt-ins: Overpass (public), NPI, and a search provider for the enrichment searches
    await configureProviders(t, { llm: false, profile: false });
    t.sources.configureOverpass({ mode: "public", acknowledgePolicy: true });
    t.sources.configureNpi({ enabled: true, acknowledge: true });
    const p = t.discovery.plan({ ...EMPORIA, types: ["school", "dental"] });
    expect(p.sources?.online.overpass).not.toBeNull();
    expect(p.sources?.online.npi).not.toBeNull();
    const byHost = new Map(p.destinations.map((d) => [d.host, d]));
    expect([...byHost.keys()]).toEqual([
      "overpass-api.de",
      NPI_REGISTRY_HOST,
      "google.serper.dev",
      PROSPECT_WEBSITES_HOST,
    ]);
    const budget = t.settings.current().budgets.onlineSourceQueries;
    expect(byHost.get("overpass-api.de")).toMatchObject({
      egressClass: 2,
      maxRequests: 1 + Math.min(budget, OVERPASS_MAX_ATTEMPTS),
    });
    expect(byHost.get("overpass-api.de")?.sends.join(" ")).toMatch(/bounding box|area/i);
    expect(byHost.get(NPI_REGISTRY_HOST)).toMatchObject({ egressClass: 3 });
    expect(byHost.get(NPI_REGISTRY_HOST)?.maxRequests).toBeLessThanOrEqual(budget);
    expect(byHost.get(NPI_REGISTRY_HOST)?.sends.join(" ")).toMatch(/taxonomy/i);
    expect(byHost.get("google.serper.dev")).toMatchObject({ egressClass: 3, maxRequests: 4 });
    // a custom Overpass endpoint is named by its host (and port)
    t.sources.configureOverpass({ mode: "custom", endpoint: "http://192.168.1.20:8080/api/interpreter" });
    expect(t.discovery.plan({ ...EMPORIA, types: ["school"] }).destinations[0]).toMatchObject({
      host: "192.168.1.20:8080",
      egressClass: 2,
    });
  });

  it('T-DISC-25 sources mode without a search provider estimates no enrichment searches (provider "none" is not configured)', async () => {
    const t = await services();
    seedRecords(t.store);
    t.settings.update((c) => {
      c.budgets.enrichmentLookups = 4;
    });
    expect(t.settings.current().search.provider).toBe("none");
    const p = t.discovery.plan({ ...EMPORIA, types: ["school"] });
    expect(p.estimate.maxEnrichmentSearches).toBe(0);
    expect(p.destinations.map((d) => d.host)).not.toContain("google.serper.dev");
    // with a provider the same plan counts them again
    await configureProviders(t, { llm: false, profile: false });
    expect(t.discovery.plan({ ...EMPORIA, types: ["school"] }).estimate.maxEnrichmentSearches).toBe(4);
  });

  it("T-DISC-24 web and AI-knowledge modes: search provider + LLM provider (+ websites); openai_compatible by base URL host", async () => {
    const t = await services();
    await configureProviders(t);
    const web = t.discovery.plan({ location: "Springfield, IL", mode: "web", types: ["school"] });
    expect(web.destinations.map((d) => [d.host, d.egressClass, d.maxRequests])).toEqual([
      ["google.serper.dev", 3, web.estimate.searchCalls + web.estimate.maxEnrichmentSearches],
      ["api.anthropic.com", 2, 1],
      [PROSPECT_WEBSITES_HOST, 1, web.estimate.maxFetches],
    ]);
    const ai = t.discovery.plan({ location: "Springfield, IL", mode: "ai_knowledge", types: ["school"] });
    expect(ai.destinations).toEqual([
      {
        host: "api.anthropic.com",
        egressClass: 2,
        purpose: expect.any(String),
        maxRequests: 1,
        sends: expect.any(Array),
      },
    ]);
    t.settings.update((c) => {
      c.llm.provider = "openai_compatible";
      c.llm.baseUrl = "http://127.0.0.1:11434/v1";
    });
    expect(t.discovery.plan({ location: "Springfield, IL", mode: "ai_knowledge" }).destinations[0]?.host).toBe(
      "127.0.0.1:11434",
    );
    // no ready source and no mode → no plan, no destination
    expect(t.discovery.plan({ location: "Springfield, IL", types: ["school"] }).destinations).toEqual([]);
  });

  it("T-DISC-24 host constants match the adapters and the pinned pi-ai provider descriptors", () => {
    expect(SEARCH_ORIGINS).toBe(SEARCH_PROVIDER_ORIGINS);
    expect(NPI_HOST).toBe(NPI_REGISTRY_HOST);
    expect(OVERPASS_BACKOFF_MS.length + 1).toBe(OVERPASS_MAX_ATTEMPTS);
    const hosts = new Map(builtinProviders().map((p) => [p.id, p.baseUrl ? new URL(p.baseUrl).host : null]));
    for (const [id, host] of Object.entries(LLM_PROVIDER_HOSTS)) expect(hosts.get(id), id).toBe(host);
  });
});
