// Web UI test kit (MS15): a scripted same-origin API (`fakeApi`) behind the real `Api` client, SSE bodies, mounting
// Preact views into happy-dom and driving them like a user (click / type / select), and waiting for the DOM.
import { type ComponentChildren, render } from "preact";
import { Api, type FetchLike } from "../../web/src/api.js";
import { ApiContext } from "../../web/src/state.js";

export interface FakeRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
  headers: Headers;
  keepalive: boolean;
}

export type FakeReply =
  | { status?: number; json?: unknown; text?: string; headers?: Record<string, string>; stream?: ReadableStream }
  | undefined;

export type Route = [
  method: string,
  path: string | RegExp,
  reply: (req: FakeRequest, m: RegExpMatchArray | null) => FakeReply | Promise<FakeReply>,
];

export interface FakeApi {
  api: Api;
  fetch: FetchLike;
  calls: FakeRequest[];
  routes: Route[];
  /** Calls whose `METHOD path` matches. */
  called(method: string, path: string | RegExp): FakeRequest[];
}

export function sseText(events: { event: string; data: unknown }[]): string {
  return events.map((e, i) => `id: ${i}\nevent: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join("");
}

/** An SSE stream that stays open until `finish` is called (a slow operation). */
export function openSse(): {
  stream: ReadableStream<Uint8Array>;
  push(text: string): void;
  finish(text?: string): void;
} {
  let ctl!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      ctl = c;
    },
  });
  const enc = new TextEncoder();
  return {
    stream,
    push: (t) => ctl.enqueue(enc.encode(t)),
    finish: (t) => {
      try {
        if (t) ctl.enqueue(enc.encode(t));
        ctl.close();
      } catch {
        // already cancelled by the reader (the view stopped watching)
      }
    },
  };
}

/** A finished operation over SSE: progress events then `done` with the report and value. */
export function opEvents(value: unknown, opts: { status?: string; progress?: string[]; final?: string } = {}) {
  const progress = (opts.progress ?? ["started"]).map((p, i) => ({
    event: "progress",
    data: { seq: i + 1, at: "2026-10-06T12:00:00.000Z", event: p },
  }));
  const status = opts.status ?? "succeeded";
  return sseText([
    ...progress,
    {
      event: opts.final ?? (status === "failed" ? "failed" : status === "cancelled" ? "cancelled" : "done"),
      data: { report: { status, counts: {}, steps: [], warnings: [] }, value },
    },
  ]);
}

export function fakeApi(routes: Route[]): FakeApi {
  const calls: FakeRequest[] = [];
  const all: Route[] = [
    ...routes,
    ["GET", "/api/v1/session", () => ({ json: { csrfToken: "csrf-test", version: "0.0.0", schemaVersion: 1 } })],
  ];
  const fetchImpl: FetchLike = async (input, init = {}) => {
    const u = new URL(input, "http://127.0.0.1:4000");
    const method = (init.method ?? "GET").toUpperCase();
    let body: unknown = init.body;
    if (typeof body === "string") {
      try {
        body = JSON.parse(body);
      } catch {
        // raw text
      }
    }
    const req: FakeRequest = {
      method,
      path: u.pathname,
      query: u.searchParams,
      body,
      headers: new Headers(init.headers),
      keepalive: init.keepalive === true,
    };
    calls.push(req);
    for (const [m, p, reply] of all) {
      if (m !== method) continue;
      const match =
        typeof p === "string" ? (p === u.pathname ? ([u.pathname] as RegExpMatchArray) : null) : u.pathname.match(p);
      if (!match) continue;
      const r = (await reply(req, match)) ?? { status: 204 };
      const headers = new Headers(r.headers ?? {});
      if (r.stream) {
        headers.set("content-type", "text/event-stream");
        return new Response(r.stream, { status: r.status ?? 200, headers });
      }
      if (r.json !== undefined) {
        headers.set("content-type", "application/json");
        return new Response(JSON.stringify(r.json), { status: r.status ?? 200, headers });
      }
      if (r.text !== undefined) return new Response(r.text, { status: r.status ?? 200, headers });
      return new Response(null, { status: r.status ?? 204, headers });
    }
    return new Response(
      JSON.stringify({ error: { kind: "not_found", message: `No fake for ${method} ${u.pathname}` } }),
      {
        status: 404,
        headers: { "content-type": "application/json" },
      },
    );
  };
  const api = new Api(fetchImpl, null);
  api.pollMs = 5;
  return {
    api,
    fetch: fetchImpl,
    calls,
    routes: all,
    called: (method, path) =>
      calls.filter((c) => c.method === method && (typeof path === "string" ? c.path === path : path.test(c.path))),
  };
}

/** Mounts a view with the API context into a fresh container. */
export function mount(api: Api, ui: ComponentChildren): { root: HTMLElement; unmount(): void } {
  const root = document.createElement("div");
  document.body.append(root);
  render(<ApiContext.Provider value={api}>{ui}</ApiContext.Provider>, root);
  return {
    root,
    unmount: () => {
      render(null, root);
      root.remove();
    },
  };
}

export const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

/** Waits until `check` returns a truthy value (or throws the last error after `timeoutMs`). */
export async function waitFor<T>(check: () => T | null | undefined | false, timeoutMs = 10_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  let last: unknown = null;
  for (;;) {
    try {
      const v = check();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    if (Date.now() > end) throw last instanceof Error ? last : new Error("waitFor timed out");
    await tick(5);
  }
}

const norm = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();

/** The first element matching `selector` whose text contains `text`. */
export function byText<E extends Element = HTMLElement>(
  root: ParentNode,
  selector: string,
  text: string | RegExp,
): E | null {
  for (const el of root.querySelectorAll<E>(selector)) {
    const t = norm(el.textContent);
    if (typeof text === "string" ? t.includes(text) : text.test(t)) return el;
  }
  return null;
}

export async function button(root: ParentNode, text: string | RegExp): Promise<HTMLButtonElement> {
  return waitFor(() => byText<HTMLButtonElement>(root, "button", text));
}

/** The form control labelled `label` (label element `for` → id). */
export function field<E extends HTMLElement = HTMLInputElement>(root: ParentNode, label: string | RegExp): E | null {
  const l = byText<HTMLLabelElement>(root, "label", label);
  if (!l) return null;
  const id = l.getAttribute("for");
  if (id) return (root as Document | Element).querySelector<E>(`[id="${id}"]`);
  return l.querySelector<E>("input, select, textarea");
}

/** Types into a field and lets Preact re-render (its updates are batched), like a user's next event would. */
export async function type(el: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void> {
  el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  await tick();
}

export async function choose(el: HTMLSelectElement, value: string): Promise<void> {
  el.value = value;
  el.dispatchEvent(new Event("change", { bubbles: true }));
  await tick();
}

export async function check(el: HTMLInputElement, on = true): Promise<void> {
  if (el.checked !== on) el.click();
  await tick();
}

export function text(root: ParentNode): string {
  return norm((root as HTMLElement).textContent);
}
