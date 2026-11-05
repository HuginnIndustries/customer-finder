// spec-M35 web/components — small accessible building blocks. Text is always rendered as text nodes (spec-R170);
// external links only for validated http(s) URLs (spec-R171); dialogs trap nothing fancy but take focus, close on
// Escape and label themselves; every async button shows its pending state and is re-enabled after an error (R173).
import type { ComponentChildren, JSX } from "preact";
import { useEffect, useId, useRef } from "preact/hooks";
import type { ProgressEvent } from "../../../src/server/api-types.js";
import type { Action } from "../state.js";

export const UNSUPPORTED_LINK = "Not opened: unsupported link type";

/** The host of a validated http(s) URL, or null (spec-R171). */
export function httpHost(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (u.username || u.password || !u.hostname) return null;
    return u.host;
  } catch {
    return null;
  }
}

/** An external link: `target=_blank rel="noopener noreferrer"` with the host shown; other schemes as text. */
export function ExternalLink(props: { url: string | null | undefined; label?: string }) {
  const { url, label } = props;
  if (!url) return null;
  const host = httpHost(url);
  if (!host) {
    return (
      <span class="link-refused">
        <span class="mono">{url}</span> <span class="refused">{UNSUPPORTED_LINK}</span>
      </span>
    );
  }
  return (
    <span class="ext-link">
      <a href={url} target="_blank" rel="noopener noreferrer">
        {label ?? url}
      </a>{" "}
      <span class="host">({host})</span>
    </span>
  );
}

export function ErrorMessage(props: { error: string | null | undefined }) {
  if (!props.error) return null;
  return (
    <p class="error" role="alert">
      {props.error}
    </p>
  );
}

export function DoneMessage(props: { text: string | null | undefined }) {
  if (!props.text) return null;
  return (
    <p class="ok" role="status">
      {props.text}
    </p>
  );
}

/** A button bound to an `Action`: disabled and relabelled while pending, error / success shown beside it. */
export function ActionButton(props: {
  action: Action;
  onClick: () => void;
  children: ComponentChildren;
  pendingLabel?: string;
  kind?: "primary" | "secondary" | "danger";
  disabled?: boolean;
  showStatus?: boolean;
}) {
  const { action, onClick, children, pendingLabel, kind = "secondary", disabled, showStatus = true } = props;
  return (
    <span class="action">
      <button
        type="button"
        class={`btn btn-${kind}`}
        disabled={action.pending || disabled}
        aria-busy={action.pending}
        onClick={onClick}
      >
        {action.pending ? (pendingLabel ?? "Working…") : children}
      </button>
      {showStatus && <ErrorMessage error={action.error} />}
      {showStatus && <DoneMessage text={action.done} />}
    </span>
  );
}

/** A labelled form field (label element bound by id); `error` is the server's message for this field (spec-R173). */
export function Field(props: {
  label: string;
  hint?: string;
  error?: string | null | undefined;
  children: (id: string) => JSX.Element;
}) {
  const id = useId();
  return (
    <div class="field">
      <label for={id}>{props.label}</label>
      {props.children(id)}
      {props.hint && <small class="hint">{props.hint}</small>}
      {props.error && (
        <small class="field-error" role="alert">
          {props.error}
        </small>
      )}
    </div>
  );
}

/** A modal dialog: labelled, focus moves in on open, Escape and the close button call `onClose`. */
export function Modal(props: { title: string; onClose: () => void; children: ComponentChildren; wide?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const { onClose } = props;
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    const first = ref.current?.querySelector<HTMLElement>("button, input, select, textarea, a[href]");
    first?.focus();
    return () => prev?.focus?.();
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div class="backdrop">
      <div
        class={props.wide ? "modal modal-wide" : "modal"}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        ref={ref}
      >
        <div class="modal-head">
          <h2 id={titleId}>{props.title}</h2>
          <button type="button" class="btn btn-secondary" onClick={onClose} aria-label="Close">
            Close
          </button>
        </div>
        <div class="modal-body">{props.children}</div>
      </div>
    </div>
  );
}

/** A confirmation dialog (purge, restore, above-threshold runs, large downloads, removals). */
export function Confirm(props: {
  title: string;
  children: ComponentChildren;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
  danger?: boolean;
  disabled?: boolean;
}) {
  return (
    <Modal title={props.title} onClose={props.onCancel}>
      <div class="confirm-body">{props.children}</div>
      <div class="row">
        <button
          type="button"
          class={props.danger ? "btn btn-danger" : "btn btn-primary"}
          onClick={props.onConfirm}
          disabled={props.disabled}
        >
          {props.confirmLabel}
        </button>
        <button type="button" class="btn btn-secondary" onClick={props.onCancel}>
          Cancel
        </button>
      </div>
    </Modal>
  );
}

const PHASES: Record<string, string> = {
  started: "Started",
  planning: "Planning",
  searching: "Searching",
  querying_local: "Querying local data",
  querying_online: "Querying online sources",
  merging: "Merging records",
  persisting: "Saving",
  enriching: "Checking websites",
  extracting: "Reading results",
  downloading: "Downloading",
  importing: "Importing",
  parsing: "Parsing",
};

/** One readable line per progress event. */
export function progressLine(e: ProgressEvent): string {
  const label = PHASES[e.event] ?? e.event.replace(/[_.]/g, " ");
  const d = e.data ?? {};
  const parts: string[] = [];
  for (const [k, v] of Object.entries(d)) {
    if (typeof v === "number" || (typeof v === "string" && v.length <= 80)) parts.push(`${k} ${v}`);
  }
  return parts.length > 0 ? `${label} — ${parts.join(", ")}` : label;
}

/** Live progress of an operation (polite live region). */
export function Progress(props: { events: ProgressEvent[]; running: boolean; onCancel?: () => void }) {
  const { events, running, onCancel } = props;
  if (!running && events.length === 0) return null;
  const last = events.at(-1);
  return (
    <div class="progress" role="status" aria-live="polite">
      {running && <span class="spinner" aria-hidden="true" />}
      <span>{last ? progressLine(last) : running ? "Starting…" : ""}</span>
      {running && onCancel && (
        <button type="button" class="btn btn-secondary btn-small" onClick={onCancel}>
          Cancel
        </button>
      )}
      {events.length > 1 && (
        <details>
          <summary>Steps ({events.length})</summary>
          <ol class="steps">
            {events.map((e) => (
              <li key={e.seq}>{progressLine(e)}</li>
            ))}
          </ol>
        </details>
      )}
    </div>
  );
}

/** The final report of an operation: status, step messages, warnings and the error (never a silent empty, C02). */
export function ReportView(props: {
  report: {
    status: string;
    steps?: { step: string; outcome: string; message?: string }[];
    warnings?: string[];
    error?: { kind: string; message: string };
  } | null;
}) {
  const r = props.report;
  if (!r) return null;
  const failed = r.status === "failed";
  return (
    <div class={failed ? "report report-failed" : "report"} role={failed ? "alert" : "status"}>
      <strong>{REPORT_STATUS[r.status] ?? r.status}</strong>
      {r.error && <span> — {r.error.message}</span>}
      {(r.steps ?? []).filter((s) => s.message).length > 0 && (
        <ul>
          {(r.steps ?? [])
            .filter((s) => s.message)
            .map((s, i) => (
              <li key={`${s.step}-${i}`}>{s.message}</li>
            ))}
        </ul>
      )}
      {(r.warnings ?? []).length > 0 && (
        <ul class="warnings">
          {(r.warnings ?? []).map((w, i) => (
            <li key={`w${i}`}>{w}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

const REPORT_STATUS: Record<string, string> = {
  succeeded: "Done",
  empty: "Nothing found",
  failed: "Failed",
  cancelled: "Cancelled",
  needs_confirmation: "Needs confirmation",
};

export function formatBytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function formatDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  return iso.replace("T", " ").replace(/\.\d+Z$|Z$/, " UTC");
}
