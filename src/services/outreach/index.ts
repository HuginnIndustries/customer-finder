// spec-M25 services/outreach — generate a draft (never saved by generation), save / edit / delete drafts, SM3
// (drafts-only: drafted → sent → replied | bounced), and the server-built `mailto:` hand-off (spec-R080…R086).
// Nothing is ever sent by the app (D027). Layer S2.
import { decodeOutreach, outcomeMessage } from "../../domain/decode/index.js";
import type {
  CreatedVia,
  FieldEditor,
  OperationReport,
  OutreachOrigin,
  OutreachStatus,
} from "../../domain/model/index.js";
import { CREATED_VIA, editorShell, FIELD_EDITORS, outreachTransition, ServiceError } from "../../domain/model/index.js";
import { deriveSlots, outreachPrompt } from "../../domain/prompts/index.js";
import type { Redactor } from "../../domain/redact/index.js";
import { redactAndTruncate } from "../../domain/redact/index.js";
import type { Clock } from "../../ports/clock.js";
import type { Logger } from "../../ports/logger.js";
import type { ContactRow, OutreachRow, ProspectRow, Store } from "../../ports/store.js";
import type { CatalogueService } from "../catalogue/index.js";
import type { OperationManager, OperationResult } from "../operations/index.js";
import { NOT_FOUND_MESSAGE } from "../pipeline/index.js";
import type { SettingsService } from "../settings/index.js";

export const MAILTO_MAX = 1_900;
export const OUTREACH_PROMPT_VERSION = "outreach@2";

export interface GeneratedDraft {
  subject: string;
  body: string;
  promptVersion: string;
  contactId: number | null;
  recipientName: string | null;
  recipientEmail: string | null;
}

export interface SaveDraftInput {
  subject?: string | null;
  body?: string | null;
  contactId?: number | null;
  origin: OutreachOrigin;
  promptVersion?: string | null;
  notes?: string | null;
}

/**
 * RFC 6068 `mailto:` (spec-R084): address and fields with `encodeURIComponent`, line breaks as `%0D%0A`;
 * `{tooLong: true}` above 1 900 characters (the UI then offers Copy).
 */
export function buildMailto(
  to: string | null,
  subject: string | null,
  body: string | null,
): { href: string } | { tooLong: true } {
  const crlf = (s: string) => s.replace(/\r\n|\r|\n/g, "\r\n");
  const params: string[] = [];
  if (subject) params.push(`subject=${encodeURIComponent(crlf(subject))}`);
  if (body) params.push(`body=${encodeURIComponent(crlf(body))}`);
  const href = `mailto:${to ? encodeURIComponent(to) : ""}${params.length ? `?${params.join("&")}` : ""}`;
  return href.length > MAILTO_MAX ? { tooLong: true } : { href };
}

const blank = (v: string | null | undefined): string | null => {
  if (v === null || v === undefined) return null;
  const t = v.trim();
  return t === "" ? null : t;
};

function outreachEditor(v: unknown): FieldEditor {
  if (v === undefined) return "manual";
  if (!(FIELD_EDITORS as readonly unknown[]).includes(v)) {
    throw new ServiceError("validation", "editor must be manual or agent", {
      fields: [{ path: "editor", message: "Invalid" }],
    });
  }
  return v as FieldEditor;
}

export class OutreachService {
  constructor(
    private readonly deps: {
      store: Store;
      clock: Clock;
      ops: OperationManager;
      settings: SettingsService;
      catalogue: CatalogueService;
      redactor: Redactor;
      logger?: Logger;
    },
  ) {}

  #prospect(id: number): ProspectRow {
    const p = this.deps.store.repos.prospects.get(id);
    if (!p) throw new ServiceError("not_found", NOT_FOUND_MESSAGE);
    return p;
  }

  /** Recipient (spec-R080): the given contact, else the primary, else the first contact with an email, else none. */
  recipient(prospectId: number, contactId?: number | null): ContactRow | null {
    const contacts = this.deps.store.repos.contacts.listFor(prospectId);
    if (contactId !== undefined && contactId !== null) {
      const c = contacts.find((x) => x.id === contactId);
      if (!c) throw new ServiceError("not_found", "Contact not found for this prospect");
      return c;
    }
    return contacts.find((c) => c.isPrimary) ?? contacts.find((c) => c.email !== null) ?? null;
  }

  list(prospectId: number): OutreachRow[] {
    this.#prospect(prospectId);
    return this.deps.store.repos.outreach.listFor(prospectId);
  }

  /** The rendered outreach@2 prompt for a prospect and its recipient (spec-R080); pure over the config in force. */
  #prompt(p: ProspectRow, to: ContactRow | null, cfg: ReturnType<SettingsService["current"]>) {
    const catalogue = this.deps.catalogue.promptCatalogue();
    const slots = deriveSlots(cfg.business, catalogue, { location: p.location ?? "" });
    const typeLabel = catalogue.find((t) => t.id === p.type)?.label ?? p.type;
    return outreachPrompt(slots, {
      name: p.name,
      type: typeLabel,
      description: p.description,
      eventName: p.eventName,
      eventDate: p.eventDate,
      eventDateText: p.eventDateText,
      contactName: to?.name ?? null,
      contactTitle: to?.title ?? null,
    });
  }

  /**
   * A05 `outreach_brief` (D060): the app's own outreach@2 system and user text for a prospect (prospect values inside
   * the escaped untrusted block) and the recipient, so an MCP client's model drafts in the app's voice. Nothing is
   * sent and no LLM is needed; the business profile is required as for every drafting use case (spec-R030).
   */
  brief(
    prospectId: number,
    contactId?: number | null,
  ): {
    promptVersion: string;
    system: string;
    user: string;
    recipient: { contactId: number; name: string; title: string | null; email: string | null } | null;
  } {
    const p = this.#prospect(prospectId);
    const to = this.recipient(prospectId, contactId);
    this.deps.settings.requireProfile();
    const prompt = this.#prompt(p, to, this.deps.settings.current());
    return {
      promptVersion: prompt.promptId,
      system: prompt.system,
      user: prompt.user,
      recipient: to ? { contactId: to.id, name: to.name, title: to.title, email: to.email } : null,
    };
  }

  /** Generate (spec-R080, R081): an operation (3 min) whose `ok` result is a draft preview — nothing is persisted. */
  async generate(
    prospectId: number,
    contactId?: number | null,
  ): Promise<{ operationId: string; done: Promise<OperationResult<GeneratedDraft>> }> {
    const p = this.#prospect(prospectId);
    const to = this.recipient(prospectId, contactId);
    this.deps.settings.requireProfile();
    const llm = await this.deps.settings.llm();
    if (!llm.ok) throw new ServiceError("config_error", llm.message);
    const cfg = this.deps.settings.current();
    return this.deps.ops.start("draft", async (ctx) => {
      const prompt = this.#prompt(p, to, cfg);
      this.deps.logger?.verbose("outreach.prompt", { system: prompt.system, user: prompt.user });
      const started = this.deps.clock.now().getTime();
      const req = {
        promptId: prompt.promptId,
        system: prompt.system,
        user: prompt.user,
        signal: ctx.signal,
        timeoutMs: cfg.llm.timeoutMs,
        maxOutputTokens: cfg.llm.maxOutputTokens,
      };
      const call = await llm.client.complete(
        cfg.llm.temperature === null ? req : { ...req, temperature: cfg.llm.temperature },
      );
      const out = decodeOutreach(call, { provider: llm.provider, aborted: ctx.signal.aborted });
      this.deps.settings.recordLlmUsage(
        ctx.id,
        "draft",
        llm.provider,
        call,
        out.kind === "ok",
        started,
        ctx.signal.aborted,
        {
          prospectId,
        },
      );
      const report: OperationReport = { status: "succeeded", counts: {}, steps: [], warnings: [] };
      if (out.kind !== "ok") {
        const kind =
          out.kind === "cancelled"
            ? "cancelled"
            : out.kind === "config_error"
              ? "config_error"
              : out.kind === "provider_error"
                ? "provider_error"
                : "unparseable";
        const message =
          out.kind === "empty"
            ? "The AI response could not be read"
            : redactAndTruncate(this.deps.redactor, outcomeMessage(out));
        report.status = kind === "cancelled" ? "cancelled" : "failed";
        report.steps.push({ step: "draft", outcome: kind === "cancelled" ? "cancelled" : "error", message });
        report.error = { kind, message };
        return { report };
      }
      const d = out.items[0] as { subject: string; body: string };
      report.steps.push({ step: "draft", outcome: "ok", message: "Draft ready (not saved)" });
      return {
        report,
        value: {
          subject: d.subject,
          body: d.body,
          promptVersion: OUTREACH_PROMPT_VERSION,
          contactId: to?.id ?? null,
          recipientName: to?.name ?? null,
          recipientEmail: to?.email ?? null,
        },
      };
    });
  }

  /**
   * Save (spec-R081): a `drafted` row with origin, contact, recipient snapshot and prompt version. A05 spec-R277:
   * `createdVia` `app` (default: the CLI's `outreach add`, the web app) or `agent` (an MCP client's own draft).
   */
  save(prospectId: number, input: SaveDraftInput, opts: { createdVia?: CreatedVia } = {}): OutreachRow {
    const createdVia = opts.createdVia ?? "app";
    if (!(CREATED_VIA as readonly string[]).includes(createdVia)) {
      throw new ServiceError("validation", "createdVia must be app or agent", {
        fields: [{ path: "createdVia", message: "Invalid" }],
      });
    }
    this.#prospect(prospectId);
    const subject = blank(input.subject);
    const body = input.body === null || input.body === undefined || input.body.trim() === "" ? null : input.body;
    if (!subject && !body) {
      throw new ServiceError("validation", "A draft needs a subject or a body", {
        fields: [{ path: "body", message: "Required" }],
      });
    }
    if (input.origin !== "llm" && input.origin !== "manual") {
      throw new ServiceError("validation", "origin must be llm or manual", {
        fields: [{ path: "origin", message: "Invalid" }],
      });
    }
    const promptVersion = blank(input.promptVersion);
    if (input.origin === "llm" && !promptVersion) {
      throw new ServiceError("validation", "An AI draft needs its prompt version", {
        fields: [{ path: "promptVersion", message: "Required" }],
      });
    }
    const contact =
      input.contactId === undefined || input.contactId === null ? null : this.recipient(prospectId, input.contactId);
    const id = this.deps.store.repos.outreach.insert(
      {
        prospectId,
        contactId: contact?.id ?? null,
        recipientName: contact?.name ?? null,
        recipientEmail: contact?.email ?? null,
        subject,
        body,
        origin: input.origin,
        promptVersion: input.origin === "llm" ? promptVersion : (promptVersion ?? null),
        notes: blank(input.notes),
        createdVia,
      },
      this.deps.clock.nowIso(),
    );
    return this.#row(id);
  }

  /**
   * Edit in place (spec-R082): subject / body only while `drafted`; notes any time. PR #2 review P2-2: a row whose
   * values changed records the editor's shell (`manual` → `app`, `agent`) in `updated_via`.
   */
  update(
    outreachId: number,
    patch: { subject?: string | null; body?: string | null; notes?: string | null },
    opts: { editor?: FieldEditor } = {},
  ): OutreachRow {
    const editor = outreachEditor(opts.editor);
    const cur = this.#row(outreachId);
    const upd: Partial<OutreachRow> = {};
    if (patch.subject !== undefined || patch.body !== undefined) {
      if (outreachTransition(cur.status, "edit") === null)
        throw new ServiceError("conflict", `A ${cur.status} message cannot be edited`);
      const subject = patch.subject === undefined ? cur.subject : blank(patch.subject);
      const body =
        patch.body === undefined ? cur.body : patch.body === null || patch.body.trim() === "" ? null : patch.body;
      if (!subject && !body) throw new ServiceError("validation", "A draft needs a subject or a body");
      upd.subject = subject;
      upd.body = body;
    }
    if (patch.notes !== undefined) upd.notes = blank(patch.notes);
    if ((["subject", "body", "notes"] as const).some((k) => upd[k] !== undefined && upd[k] !== cur[k])) {
      upd.updatedVia = editorShell(editor);
    }
    this.deps.store.repos.outreach.update(outreachId, upd, this.deps.clock.nowIso());
    return this.#row(outreachId);
  }

  /** Delete (SM3: drafts only; the shells confirm first). */
  delete(outreachId: number): void {
    const cur = this.#row(outreachId);
    if (outreachTransition(cur.status, "delete") === null)
      throw new ServiceError("conflict", `A ${cur.status} message cannot be deleted`);
    this.deps.store.repos.outreach.delete(outreachId);
  }

  /**
   * SM3 (spec-R083): drafted → sent (sets `sent_at`); sent → replied | bounced; anything else → 409. PR #2 review
   * P2-2: the marked row records the editor's shell in `updated_via`.
   */
  mark(
    outreachId: number,
    status: Exclude<OutreachStatus, "drafted">,
    opts: { editor?: FieldEditor } = {},
  ): OutreachRow {
    const editor = outreachEditor(opts.editor);
    const cur = this.#row(outreachId);
    const event =
      status === "sent"
        ? "mark_sent"
        : status === "replied"
          ? "mark_replied"
          : status === "bounced"
            ? "mark_bounced"
            : null;
    if (event === null) throw new ServiceError("validation", `Unknown status ${status}`);
    const next = outreachTransition(cur.status, event);
    if (next === null || next === "removed")
      throw new ServiceError("conflict", `Cannot mark a ${cur.status} message as ${status}`);
    const patch: Partial<OutreachRow> = { status: next, updatedVia: editorShell(editor) };
    if (next === "sent") patch.sentAt = this.deps.clock.nowIso();
    this.deps.store.repos.outreach.update(outreachId, patch, this.deps.clock.nowIso());
    return this.#row(outreachId);
  }

  /** The explicit "Open in email app" action (spec-R084). */
  mailto(outreachId: number): { href: string } | { tooLong: true } {
    const o = this.#row(outreachId);
    return buildMailto(o.recipientEmail, o.subject, o.body);
  }

  #row(id: number): OutreachRow {
    const o = this.deps.store.repos.outreach.get(id);
    if (!o || !this.deps.store.repos.prospects.get(o.prospectId))
      throw new ServiceError("not_found", "Draft not found");
    return o;
  }
}
