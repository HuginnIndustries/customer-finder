// HTML → text (spec-M09 extractor core; spec §Web heuristics "HTML → text"; M1.5, R-SEM-04, R-SEM-05, ctr-A14).
// Streaming htmlparser2 callbacks (no DOM build, linear time). Runs in-process here (MS3) and inside the worker host
// (MS11) with the same input/output caps.
import { Parser } from "htmlparser2";
import { truncateCodePoints } from "../text/index.js";

export interface PageLink {
  href: string;
  text: string;
  rel?: string;
  type?: string;
}

export interface PageText {
  /** Final text handed to prompts: contact header (when anything was harvested) + page content, ≤ `maxChars`. */
  text: string;
  /** Visible content only (no header). */
  content: string;
  title: string;
  emails: string[];
  phones: string[];
  /** `<a href>` links (visible) and `<link rel type href>` feed hints. */
  links: PageLink[];
  truncated: boolean;
}

export interface ExtractOptions {
  /** Input cap in UTF-16 units applied before parsing (`fetch.maxBytes`; the byte cap is enforced by the fetcher). */
  maxInputChars?: number;
  /** Output cap in code points (`fetch.perPageTextChars`). */
  maxChars?: number;
}

const DROP_TAGS = new Set(["script", "style", "noscript", "template", "svg", "math", "iframe", "object"]);
const VOID = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);
const BLOCK = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "br",
  "dd",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "tr",
  "td",
  "th",
  "ul",
]);
const HIDDEN_STYLE = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!important)?\s*(?:;|$)/i;

function isHidden(name: string, a: Record<string, string>): boolean {
  if (DROP_TAGS.has(name)) return true;
  if ("hidden" in a) return true;
  if ((a["aria-hidden"] ?? "").trim().toLowerCase() === "true") return true;
  if (a.style && HIDDEN_STYLE.test(a.style)) return true;
  if (name === "input" && (a.type ?? "").toLowerCase() === "hidden") return true;
  return false;
}

function cleanMailto(href: string): string | null {
  const v = href.replace(/^mailto:/i, "").split("?")[0] ?? "";
  let d: string;
  try {
    d = decodeURIComponent(v);
  } catch {
    d = v;
  }
  const e = d.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : null;
}

function cleanTel(href: string): string | null {
  let v = href.replace(/^tel:/i, "");
  try {
    v = decodeURIComponent(v);
  } catch {}
  v = v.trim();
  return /\d{3,}/.test(v.replace(/\D/g, "")) ? v : null;
}

/**
 * Converts HTML to text: harvests `mailto:`/`tel:` from every rendered element first; drops `script`, `style`,
 * `noscript`, `template`, comments and elements with `hidden`, `aria-hidden="true"` or inline
 * `display:none`/`visibility:hidden` (with their subtrees); keeps every `main`/`article` region (all rendered text);
 * collapses whitespace; truncates on code points. Output contract:
 * `EXTRACTED CONTACT INFO:\nEmail: …\nPhone: …\n\nPAGE CONTENT:\n<text>` when anything was harvested, else `<text>`.
 */
export function htmlToText(html: string, opts: ExtractOptions = {}): PageText {
  const maxInput = opts.maxInputChars ?? 2_000_000;
  const maxChars = opts.maxChars ?? 10_000;
  const input = html.length > maxInput ? html.slice(0, maxInput) : html;

  const stack: { name: string; hidden: boolean }[] = [];
  const parts: string[] = [];
  let title = "";
  let inTitle = false;
  const emails: string[] = [];
  const phones: string[] = [];
  const links: PageLink[] = [];
  let openAnchor: { href: string; text: string[] } | null = null;
  let budget = maxChars * 4 + 1024; // stop collecting text long after the output cap (bounded memory)

  const hiddenNow = () => stack.length > 0 && (stack[stack.length - 1] as { hidden: boolean }).hidden;
  const pushUnique = (arr: string[], v: string | null) => {
    if (v && !arr.includes(v)) arr.push(v);
  };

  const parser = new Parser(
    {
      onopentag(name, attribs) {
        const hidden = hiddenNow() || isHidden(name, attribs);
        if (!VOID.has(name)) stack.push({ name, hidden });
        if (hidden) return;
        if (BLOCK.has(name)) parts.push("\n");
        if (name === "title") inTitle = true;
        if (name === "a" && typeof attribs.href === "string") {
          const href = attribs.href.trim();
          if (/^mailto:/i.test(href)) pushUnique(emails, cleanMailto(href));
          else if (/^tel:/i.test(href)) pushUnique(phones, cleanTel(href));
          openAnchor = { href, text: [] };
        }
        if (name === "link" && attribs.href && (attribs.type || attribs.rel)) {
          const l: PageLink = { href: attribs.href.trim(), text: "" };
          if (attribs.rel) l.rel = attribs.rel;
          if (attribs.type) l.type = attribs.type;
          links.push(l);
        }
      },
      ontext(data) {
        if (hiddenNow()) return;
        if (inTitle) {
          title += data;
          return;
        }
        if (budget <= 0) return;
        budget -= data.length;
        parts.push(data);
        if (openAnchor) openAnchor.text.push(data);
      },
      onclosetag(name) {
        // htmlparser2 reports implied closes too; pop to the matching element when it is open
        let idx = -1;
        for (let i = stack.length - 1; i >= 0; i--) {
          if ((stack[i] as { name: string }).name === name) {
            idx = i;
            break;
          }
        }
        const wasHidden = idx >= 0 ? (stack[idx] as { hidden: boolean }).hidden : hiddenNow();
        if (idx >= 0) stack.length = idx;
        if (wasHidden) return;
        if (name === "title") inTitle = false;
        if (name === "a" && openAnchor) {
          const a: { href: string; text: string[] } = openAnchor;
          links.push({ href: a.href, text: a.text.join("").replace(/\s+/g, " ").trim() });
          openAnchor = null;
        }
        if (BLOCK.has(name)) parts.push("\n");
      },
    },
    { decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true, recognizeSelfClosing: true },
  );
  parser.write(input);
  parser.end();

  const content = parts
    .join("")
    .replace(/[ \t\f\v\u00a0]+/g, " ")
    .replace(/ *\n[\s]*/g, "\n")
    .trim();
  let header = "";
  if (emails.length > 0 || phones.length > 0) {
    const lines = ["EXTRACTED CONTACT INFO:"];
    if (emails.length > 0) lines.push(`Email: ${emails.join(", ")}`);
    if (phones.length > 0) lines.push(`Phone: ${phones.join(", ")}`);
    header = `${lines.join("\n")}\n\nPAGE CONTENT:\n`;
  }
  const full = header + content;
  const text = truncateCodePoints(full, maxChars);
  return {
    text,
    content,
    title: title.replace(/\s+/g, " ").trim(),
    emails,
    phones,
    links,
    truncated: text.length < full.length || input.length < html.length || budget <= 0,
  };
}
