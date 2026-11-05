// spec-M24 services/contacts — the contact cascade (SM5: website → search fallback → no_data_source, then LLM →
// decode → one upsert transaction) under a per-prospect lock, manual contacts, the primary marker and (A01, MS18)
// dataset contacts (spec-R070…R079, R210, R211). Layer S2.
import { type DecodedContact, decodeContacts, outcomeMessage } from "../../domain/decode/index.js";
import { contactDedupeKey } from "../../domain/dedupe/index.js";
import { contactPageUrls, contactQueries, sniffFeed } from "../../domain/heuristics/index.js";
import type {
  ContactProvenance,
  CreatedVia,
  FieldEditor,
  OperationReport,
  OperationStep,
  SearchResult,
} from "../../domain/model/index.js";
import { CREATED_VIA, editorShell, FIELD_EDITORS, ServiceError } from "../../domain/model/index.js";
import { contactPrompt, deriveSlots, type PromptPage } from "../../domain/prompts/index.js";
import type { Redactor } from "../../domain/redact/index.js";
import { redactAndTruncate } from "../../domain/redact/index.js";
import { codePointLength, normaliseEmail, phoneAlphanumerics } from "../../domain/text/index.js";
import { normaliseWebsite } from "../../domain/url/index.js";
import type { Clock } from "../../ports/clock.js";
import type { FetchBudgets, PageFetcher } from "../../ports/fetch.js";
import type { HtmlExtractor, PageText } from "../../ports/html.js";
import type { LlmClient } from "../../ports/llm.js";
import type { Logger } from "../../ports/logger.js";
import type { ContactRow, ProspectRow, Store, UnitOfWork } from "../../ports/store.js";
import type { UsageLedger } from "../../ports/usage.js";
import type { CatalogueService } from "../catalogue/index.js";
import {
  mapLimit,
  type OperationContext,
  type OperationManager,
  type OperationResult,
  prospectLock,
} from "../operations/index.js";
import { NOT_FOUND_MESSAGE, WEBSITE_INVALID_MESSAGE } from "../pipeline/index.js";
import { type Config, type SettingsService, searchFailureMessage } from "../settings/index.js";

export const NO_DATA_SOURCE_MESSAGE = "Add a website or configure web search";

/** Options of a manual contact edit (PR #2 review P2-2). */
export interface ContactEditOptions {
  /** `manual` (CLI, web; default) or `agent` (MCP): the edited row records its shell in `updated_via`. */
  editor?: FieldEditor;
}

function contactEditor(v: unknown): FieldEditor {
  if (v === undefined) return "manual";
  if (!(FIELD_EDITORS as readonly unknown[]).includes(v)) {
    throw new ServiceError("validation", "editor must be manual or agent", {
      fields: [{ path: "editor", message: "Invalid" }],
    });
  }
  return v as FieldEditor;
}
export const NO_CONTACTS_MESSAGE = "No contacts found";
export const MIN_PAGE_TEXT = 100;
export const PAGE_BUDGET_MS = 2_000;

export interface ContactsValue {
  inserted: number;
  updated: number;
  unchanged: number;
  contactIds: number[];
}

export interface ContactInput {
  name: string;
  title?: string | null;
  email?: string | null;
  phone?: string | null;
  notes?: string | null;
}

export interface ContactsDeps {
  store: Store;
  clock: Clock;
  ops: OperationManager;
  usage: UsageLedger;
  settings: SettingsService;
  catalogue: CatalogueService;
  fetcher: PageFetcher;
  extractor: HtmlExtractor;
  redactor: Redactor;
  logger?: Logger;
}

const blank = (v: string | null | undefined): string | null => {
  if (v === null || v === undefined) return null;
  const t = v.trim();
  return t === "" ? null : t;
};

export const CONTACT_SOURCE_URL_MAX = 2_000;
export const CONTACT_SOURCE_URL_MESSAGE = "Source URL is not a valid http(s) URL of at most 2 000 characters";

/** A05 §8.2: a manual contact's `sourceUrl` — a valid http(s) URL of at most 2 000 characters, else 422. */
export function contactSourceUrl(v: unknown): string {
  const invalid = () =>
    new ServiceError("validation", CONTACT_SOURCE_URL_MESSAGE, {
      fields: [{ path: "sourceUrl", message: CONTACT_SOURCE_URL_MESSAGE }],
    });
  if (typeof v !== "string" || v.length > CONTACT_SOURCE_URL_MAX) throw invalid();
  const r = normaliseWebsite(v);
  if (!r.ok || r.url.href.length > CONTACT_SOURCE_URL_MAX) throw invalid();
  return r.url.href;
}

/**
 * Upserts decoded / dataset contacts by dedupe key inside `tx` (spec-R076): an existing contact only gets its null
 * fields filled (manual edits are never overwritten); the first inserted contact with an email becomes primary when
 * the prospect has none (spec-R077).
 */
export function upsertContacts(
  tx: UnitOfWork,
  prospectId: number,
  contacts: readonly (Omit<DecodedContact, "verified"> & { verified: 0 | 1 | boolean })[],
  at: string,
): ContactsValue {
  const out: ContactsValue = { inserted: 0, updated: 0, unchanged: 0, contactIds: [] };
  let hasPrimary = tx.contacts.listFor(prospectId).some((c) => c.isPrimary);
  // one person named twice in one batch is one contact (review A02 F7): the first item wins, later ones with the
  // same dedupe key only fill its null fields
  const batch = new Map<string, (typeof contacts)[number]>();
  for (const c of contacts) {
    const key = contactDedupeKey({ email: c.email, name: c.name, title: c.title });
    const prev = batch.get(key);
    if (!prev) batch.set(key, { ...c });
    else
      batch.set(key, {
        ...prev,
        title: prev.title ?? c.title,
        email: prev.email ?? c.email,
        phone: prev.phone ?? c.phone,
        source_url: prev.source_url ?? c.source_url,
      });
  }
  for (const [key, c] of batch) {
    const existing = tx.contacts.findByKey(prospectId, key);
    if (existing) {
      const changed = tx.contacts.fillNulls(
        existing.id,
        { title: c.title, email: c.email, phone: c.phone, sourceUrl: c.source_url },
        at,
      );
      if (changed) out.updated++;
      else out.unchanged++;
      out.contactIds.push(existing.id);
      continue;
    }
    const makePrimary = !hasPrimary && c.email !== null;
    const id = tx.contacts.insert(
      {
        prospectId,
        name: c.name,
        title: c.title,
        email: c.email,
        phone: c.phone,
        provenance: c.provenance,
        sourceUrl: c.source_url,
        verified: c.verified === 1 || c.verified === true,
        isPrimary: makePrimary,
        notes: null,
        dedupeKey: key,
      },
      at,
    );
    if (makePrimary) hasPrimary = true;
    out.inserted++;
    out.contactIds.push(id);
  }
  return out;
}

/** spec-R078: copy organisation-level details only where the prospect's fields are null. */
export function fillProspectDetails(
  tx: UnitOfWork,
  p: ProspectRow,
  d: { email?: string | null; phone?: string | null; address?: string | null },
  at: string,
): boolean {
  const patch: Partial<ProspectRow> = {};
  if (p.mainEmail === null && blank(d.email)) patch.mainEmail = blank(d.email);
  if (p.mainPhone === null && blank(d.phone)) patch.mainPhone = blank(d.phone);
  if (p.address === null && blank(d.address)) patch.address = blank(d.address);
  if (Object.keys(patch).length === 0) return false;
  tx.prospects.update(p.id, patch, at);
  return true;
}

export class ContactsService {
  constructor(protected readonly deps: ContactsDeps) {}

  /** Active prospect or 404 (spec-R071: contact operations on trashed prospects → 404). */
  activeProspect(id: number): ProspectRow {
    const p = this.deps.store.repos.prospects.get(id);
    if (!p) throw new ServiceError("not_found", NOT_FOUND_MESSAGE);
    return p;
  }

  list(prospectId: number): ContactRow[] {
    this.activeProspect(prospectId);
    return this.deps.store.repos.contacts.listFor(prospectId);
  }

  /** Find contacts (SM5) as an operation (3 min) under the per-prospect lock (spec-R070, 409 for a second request). */
  async find(prospectId: number): Promise<{ operationId: string; done: Promise<OperationResult<ContactsValue>> }> {
    const p = this.activeProspect(prospectId);
    this.deps.settings.requireProfile();
    const llm = await this.deps.settings.llm();
    if (!llm.ok) throw new ServiceError("config_error", llm.message);
    const cfg = this.deps.settings.current();
    return this.deps.ops.start("find_contacts", (ctx) => this.#find(ctx, p, cfg, llm.client, llm.provider), {
      locks: [prospectLock(prospectId)],
    });
  }

  async #find(
    ctx: OperationContext,
    p: ProspectRow,
    cfg: Config,
    client: LlmClient,
    provider: string,
  ): Promise<OperationResult<ContactsValue>> {
    const steps: OperationStep[] = [];
    const warnings: string[] = [];
    const counts: Record<string, number> = { pages: 0, inserted: 0, updated: 0, unchanged: 0, rejected: 0 };
    const done = (status: OperationReport["status"], error?: OperationReport["error"], value?: ContactsValue) => {
      const report: OperationReport = { status, counts, steps, warnings };
      if (error) report.error = error;
      return value ? { report, value } : { report };
    };
    const fail = (kind: NonNullable<OperationReport["error"]>["kind"], message: string, step: string) => {
      const msg = redactAndTruncate(this.deps.redactor, message);
      steps.push({ step, outcome: kind === "cancelled" ? "cancelled" : "error", message: msg });
      return done(kind === "cancelled" ? "cancelled" : "failed", { kind, message: msg });
    };
    const budgets: FetchBudgets = {
      maxBytes: cfg.fetch.maxBytes,
      maxRedirects: cfg.fetch.maxRedirects,
      connectTimeoutMs: cfg.fetch.connectTimeoutMs,
      totalTimeoutMs: cfg.fetch.totalTimeoutMs,
    };

    // ---------------------------------------------------------------- WEBSITE stage (spec-R072)
    const pages: PromptPage[] = [];
    let feed: string | null = null;
    if (p.website) {
      const site = normaliseWebsite(p.website);
      if (!site.ok) return fail("validation", WEBSITE_INVALID_MESSAGE, "website");
      ctx.progress("fetching", { url: site.url.href });
      const home = await this.#page(ctx, site.url.href, budgets, cfg, p.id);
      if (ctx.signal.aborted) return fail("cancelled", "Cancelled", "website");
      if (home.ok) {
        if (p.calendarFeedUrl === null) feed = sniffFeed(home.finalUrl, home.page.links);
        if (codePointLength(home.page.content) >= MIN_PAGE_TEXT)
          pages.push({ finalUrl: home.finalUrl, text: home.page.text });
        const urls = contactPageUrls(home.finalUrl, home.page.links, cfg.budgets.contactPages);
        const fetched = await mapLimit(
          urls,
          cfg.budgets.concurrency,
          (u) => this.#page(ctx, u, budgets, cfg, p.id),
          ctx.signal,
        );
        for (const f of fetched) {
          if (f && !f.ok && f.warn) {
            // an extractor overrun / crash skips the page with a warning; the operation continues (T-OPS-04)
            steps.push({ step: "website", outcome: "warning", message: f.message });
            warnings.push(f.message);
          }
          if (
            f?.ok &&
            codePointLength(f.page.content) >= MIN_PAGE_TEXT &&
            !pages.some((x) => x.finalUrl === f.finalUrl)
          ) {
            pages.push({ finalUrl: f.finalUrl, text: f.page.text });
          }
        }
        steps.push({
          step: "website",
          outcome: pages.length > 0 ? "ok" : "empty",
          message: `${pages.length} usable page(s)`,
        });
      } else {
        steps.push({ step: "website", outcome: "warning", message: home.message });
        warnings.push(home.message);
      }
      if (ctx.signal.aborted) return fail("cancelled", "Cancelled", "website");
    }
    counts.pages = pages.length;

    // ---------------------------------------------------------------- SEARCH fallback (spec-R073)
    let results: SearchResult[] = [];
    let provenance: "website" | "search" = "website";
    if (pages.length === 0) {
      const search = await this.deps.settings.search();
      if (!search.ok) {
        steps.push({ step: "contacts", outcome: "error", message: NO_DATA_SOURCE_MESSAGE });
        if (feed) this.#saveFeed(p, feed, ctx);
        return done("failed", { kind: "no_data_source", message: NO_DATA_SOURCE_MESSAGE });
      }
      provenance = "search";
      const [q1, q2] = contactQueries(p.name, p.location ?? "", cfg.business.contactQueryHint);
      const outs = await mapLimit(
        [q1, q2],
        cfg.budgets.concurrency,
        async (query) => {
          const out = await search.provider.search({
            query,
            num: 5,
            maxResults: cfg.search.maxNormalisedResultsPerQuery,
            idStart: 1,
            signal: ctx.signal,
          });
          this.deps.settings.noteSearchOutcome(search.id, out);
          this.deps.usage.record({
            operationId: ctx.id,
            operationKind: "find_contacts",
            service: "search",
            provider: search.id,
            outcome:
              out.kind === "ok" || out.kind === "empty" ? "ok" : out.kind === "cancelled" ? "cancelled" : "error",
            prospectId: p.id,
          });
          if (out.kind !== "ok" && out.kind !== "empty" && out.kind !== "cancelled") {
            const msg = searchFailureMessage(out, search.id, this.deps.redactor);
            steps.push({ step: `search: ${query}`, outcome: "error", message: msg });
            warnings.push(msg);
          }
          return out;
        },
        ctx.signal,
      );
      if (ctx.signal.aborted) return fail("cancelled", "Cancelled", "search");
      for (const o of outs) if (o?.kind === "ok") results.push(...o.results);
      results = results.map((r, i) => ({ ...r, id: `R${i + 1}` }));
      if (results.length === 0) {
        if (feed) this.#saveFeed(p, feed, ctx);
        if (outs.every((o) => o && o.kind !== "ok" && o.kind !== "empty")) {
          return fail("provider_error", warnings[0] ?? "Web search failed", "search");
        }
        steps.push({
          step: "search",
          outcome: "empty",
          message: `${NO_CONTACTS_MESSAGE} (web search returned nothing)`,
        });
        return done("empty", undefined, { inserted: 0, updated: 0, unchanged: 0, contactIds: [] });
      }
    }

    // ---------------------------------------------------------------- LLM → decode
    ctx.progress("extracting");
    const slots = deriveSlots(cfg.business, this.deps.catalogue.promptCatalogue(), { location: p.location ?? "" });
    const prompt = contactPrompt(
      slots,
      { name: p.name, location: p.location, website: p.website },
      provenance === "website"
        ? { pages, perPageChars: cfg.fetch.perPageTextChars }
        : {
            results: results.map((r) => ({
              id: r.id,
              kind: r.kind,
              provider: r.provider,
              query: r.query,
              title: r.title,
              snippet: r.snippet,
              url: r.url,
            })),
          },
    );
    this.deps.logger?.verbose("contacts.prompt", { system: prompt.system, user: prompt.user });
    const started = this.deps.clock.now().getTime();
    const req = {
      promptId: prompt.promptId,
      system: prompt.system,
      user: prompt.user,
      signal: ctx.signal,
      timeoutMs: cfg.llm.timeoutMs,
      maxOutputTokens: cfg.llm.maxOutputTokens,
    };
    const call = await client.complete(
      cfg.llm.temperature === null ? req : { ...req, temperature: cfg.llm.temperature },
    );
    const content =
      provenance === "website"
        ? pages.map((x) => x.text).join("\n")
        : results.map((r) => `${r.title}\n${r.snippet}\n${r.url ?? ""}`).join("\n");
    const supplied = new Set(
      provenance === "website"
        ? pages.map((x) => x.finalUrl)
        : results.map((r) => r.url).filter((u): u is string => !!u),
    );
    const decoded = decodeContacts(call, {
      provider,
      aborted: ctx.signal.aborted,
      provenance,
      suppliedUrls: supplied,
      content,
    });
    this.deps.settings.recordLlmUsage(
      ctx.id,
      "find_contacts",
      provider,
      call,
      decoded.kind === "ok" || decoded.kind === "empty",
      started,
      ctx.signal.aborted,
      {
        prospectId: p.id,
      },
    );
    if (decoded.kind === "cancelled" || ctx.signal.aborted) return fail("cancelled", "Cancelled", "extract");
    if (decoded.kind !== "ok" && decoded.kind !== "empty") {
      if (feed) this.#saveFeed(p, feed, ctx);
      const kind =
        decoded.kind === "config_error"
          ? "config_error"
          : decoded.kind === "provider_error"
            ? "provider_error"
            : "unparseable";
      return fail(kind, outcomeMessage(decoded, "contacts"), "extract");
    }
    counts.rejected = decoded.rejected;

    // ---------------------------------------------------------------- upsert (one transaction, spec-R076…R078)
    ctx.progress("persisting");
    const at = this.deps.clock.nowIso();
    const items = decoded.kind === "ok" ? decoded.items : [];
    let value: ContactsValue;
    try {
      value = this.deps.store.transaction((tx) => {
        const current = tx.prospects.get(p.id);
        if (!current) throw new ServiceError("not_found", NOT_FOUND_MESSAGE);
        const v = upsertContacts(tx, p.id, items, at);
        if (decoded.general) fillProspectDetails(tx, current, decoded.general, at);
        if (feed && current.calendarFeedUrl === null) tx.prospects.update(p.id, { calendarFeedUrl: feed }, at);
        return v;
      }, ctx.signal);
    } catch (e) {
      if (ctx.signal.aborted) return fail("cancelled", "Cancelled", "persist");
      throw e;
    }
    counts.inserted = value.inserted;
    counts.updated = value.updated;
    counts.unchanged = value.unchanged;
    if (items.length === 0) {
      steps.push({ step: "extract", outcome: "empty", message: NO_CONTACTS_MESSAGE });
      return done("empty", undefined, value);
    }
    steps.push({
      step: "persist",
      outcome: "ok",
      message: `${value.inserted} new, ${value.updated} updated, ${value.unchanged} unchanged${decoded.rejected > 0 ? `, ${decoded.rejected} skipped (invalid)` : ""}`,
    });
    return done("succeeded", undefined, value);
  }

  #saveFeed(p: ProspectRow, feed: string, ctx: OperationContext): void {
    if (ctx.signal.aborted) return;
    const current = this.deps.store.repos.prospects.get(p.id);
    if (current && current.calendarFeedUrl === null) {
      this.deps.store.repos.prospects.update(p.id, { calendarFeedUrl: feed }, this.deps.clock.nowIso());
    }
  }

  async #page(
    ctx: OperationContext,
    url: string,
    budgets: FetchBudgets,
    cfg: Config,
    prospectId: number,
  ): Promise<{ ok: true; finalUrl: string; page: PageText } | { ok: false; message: string; warn?: boolean }> {
    const r = await this.deps.fetcher.fetch(url, budgets, ctx.signal, {
      operationId: ctx.id,
      operationKind: "find_contacts",
      prospectId,
    });
    if (r.kind !== "ok") {
      const why = r.kind === "blocked" ? `blocked: ${r.reason}` : `${r.error}: ${r.message}`;
      return { ok: false, message: `${url} not read (${redactAndTruncate(this.deps.redactor, why, 200)})` };
    }
    if (r.status >= 400) return { ok: false, message: `${url} not read (HTTP ${r.status})` };
    const ex = await this.deps.extractor.extract(
      r.body,
      { maxInputChars: cfg.fetch.maxBytes, maxChars: cfg.fetch.perPageTextChars, budgetMs: PAGE_BUDGET_MS },
      ctx.signal,
    );
    if (ex.kind !== "ok") return { ok: false, message: `${url} skipped (${ex.error})`, warn: ex.error !== "cancelled" };
    return { ok: true, finalUrl: r.finalUrl, page: ex.page };
  }

  // ---------------------------------------------------------------- manual contacts (spec-R079)

  /**
   * Manual contact (spec-R079); A05 spec-R277: `createdVia` `app` (default) or `agent`. A05 §8.2 (`contacts_add`): an
   * optional `sourceUrl` — the page the contact was read from — must be a valid http(s) URL (≤ 2 000 characters,
   * website normalisation), else 422 on `sourceUrl`.
   */
  add(
    prospectId: number,
    input: ContactInput,
    opts: { createdVia?: CreatedVia; sourceUrl?: string | null } = {},
  ): ContactRow {
    const createdVia = opts.createdVia ?? "app";
    if (!(CREATED_VIA as readonly string[]).includes(createdVia)) {
      throw new ServiceError("validation", "createdVia must be app or agent", {
        fields: [{ path: "createdVia", message: "Invalid" }],
      });
    }
    const sourceUrl = opts.sourceUrl === undefined || opts.sourceUrl === null ? null : contactSourceUrl(opts.sourceUrl);
    this.activeProspect(prospectId);
    const c = this.#clean(input);
    const key = contactDedupeKey(c);
    if (this.deps.store.repos.contacts.findByKey(prospectId, key)) {
      throw new ServiceError("duplicate", "This contact already exists", {
        details: { existingId: this.deps.store.repos.contacts.findByKey(prospectId, key)?.id },
      });
    }
    const id = this.deps.store.transaction((tx) => {
      const hasPrimary = tx.contacts.listFor(prospectId).some((x) => x.isPrimary);
      return tx.contacts.insert(
        {
          prospectId,
          name: c.name,
          title: c.title,
          email: c.email,
          phone: c.phone,
          provenance: "manual" as ContactProvenance,
          sourceUrl,
          verified: false,
          isPrimary: !hasPrimary && c.email !== null,
          notes: blank(input.notes),
          dedupeKey: key,
          createdVia,
        },
        this.deps.clock.nowIso(),
      );
    });
    return this.#contact(id);
  }

  /**
   * Edit in place (spec-R079). PR #2 review P2-2, every shell: a changed email or phone (the email as normalised, the
   * phone by its letters and digits, case-folded — review Q2-1: a vanity number's letters count, punctuation and
   * spacing do not) clears `verified` — verification attests the values it was made on (spec-R075, review R5) — and a
   * row whose values changed records the editor's shell in `updated_via`.
   */
  update(contactId: number, patch: Partial<ContactInput>, opts: ContactEditOptions = {}): ContactRow {
    const editor = contactEditor(opts.editor);
    const cur = this.#contact(contactId);
    this.activeProspect(cur.prospectId);
    const merged = this.#clean({
      name: patch.name ?? cur.name,
      title: patch.title === undefined ? cur.title : patch.title,
      email: patch.email === undefined ? cur.email : patch.email,
      phone: patch.phone === undefined ? cur.phone : patch.phone,
    });
    const key = contactDedupeKey(merged);
    const clash = this.deps.store.repos.contacts.findByKey(cur.prospectId, key);
    if (clash && clash.id !== contactId) {
      throw new ServiceError("duplicate", "Another contact has the same email or name", {
        details: { existingId: clash.id },
      });
    }
    const upd: Partial<ContactRow> = { ...merged, dedupeKey: key };
    if (patch.notes !== undefined) upd.notes = blank(patch.notes);
    const emailChanged = merged.email !== cur.email;
    const phoneChanged = phoneAlphanumerics(merged.phone) !== phoneAlphanumerics(cur.phone);
    if (cur.verified && (emailChanged || phoneChanged)) upd.verified = false;
    const changed =
      (["name", "title", "email", "phone"] as const).some((k) => merged[k] !== cur[k]) ||
      (upd.notes !== undefined && upd.notes !== cur.notes);
    if (changed) upd.updatedVia = editorShell(editor);
    this.deps.store.repos.contacts.update(contactId, upd, this.deps.clock.nowIso());
    return this.#contact(contactId);
  }

  /** Deleting a contact detaches its drafts (`contact_id → NULL`, recipient snapshot kept; spec-R079). */
  delete(contactId: number): void {
    const cur = this.#contact(contactId);
    this.activeProspect(cur.prospectId);
    this.deps.store.repos.contacts.delete(contactId);
  }

  /**
   * Atomic "set primary" (spec-R077): exactly one primary afterwards. PR #2 review P2-2: a contact that becomes primary
   * records the editor's shell in `updated_via`.
   */
  setPrimary(contactId: number, opts: ContactEditOptions = {}): ContactRow {
    const editor = contactEditor(opts.editor);
    const cur = this.#contact(contactId);
    this.activeProspect(cur.prospectId);
    const at = this.deps.clock.nowIso();
    this.deps.store.transaction((tx) => {
      tx.contacts.setPrimary(cur.prospectId, contactId, at);
      if (!cur.isPrimary) tx.contacts.update(contactId, { updatedVia: editorShell(editor) }, at);
    });
    return this.#contact(contactId);
  }

  #contact(id: number): ContactRow {
    const c = this.deps.store.repos.contacts.get(id);
    if (!c || !this.deps.store.repos.prospects.get(c.prospectId))
      throw new ServiceError("not_found", "Contact not found");
    return c;
  }

  #clean(input: ContactInput): { name: string; title: string | null; email: string | null; phone: string | null } {
    const name = blank(input.name);
    if (!name) {
      throw new ServiceError("validation", "A contact needs a name", {
        fields: [{ path: "name", message: "Required" }],
      });
    }
    const rawEmail = blank(input.email);
    const email = rawEmail === null ? null : normaliseEmail(rawEmail);
    if (rawEmail !== null && email === null) {
      throw new ServiceError("validation", "Not a valid email address", {
        fields: [{ path: "email", message: "Invalid email" }],
      });
    }
    return { name, title: blank(input.title), email, phone: blank(input.phone) };
  }
}
