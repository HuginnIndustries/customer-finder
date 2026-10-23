// A happy-dom document for test files that also run the real server in-process (MS15). Those files stay in Vitest's
// node environment — the server modules need Node's module semantics (`import.meta.url` as a file URL) — and install
// happy-dom's browser globals for the Preact views only while a test runs.
import { Window } from "happy-dom";

const KEYS = [
  "window",
  "document",
  "navigator",
  "location",
  "Node",
  "Element",
  "HTMLElement",
  "HTMLInputElement",
  "HTMLSelectElement",
  "HTMLTextAreaElement",
  "HTMLAnchorElement",
  "HTMLButtonElement",
  "SVGElement",
  "Text",
  "DocumentFragment",
  "Event",
  "KeyboardEvent",
  "MouseEvent",
  "CustomEvent",
  "MutationObserver",
  "sessionStorage",
  "localStorage",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "addEventListener",
  "removeEventListener",
  "dispatchEvent",
] as const;

export function installDom(url = "http://127.0.0.1/"): { window: Window; uninstall(): Promise<void> } {
  const win = new Window({ url });
  const g = globalThis as unknown as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const k of KEYS) {
    saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
    const v = (win as unknown as Record<string, unknown>)[k];
    Object.defineProperty(globalThis, k, {
      value: typeof v === "function" && /^[a-z]/.test(k) ? (v as (...a: unknown[]) => unknown).bind(win) : v,
      configurable: true,
      writable: true,
    });
  }
  return {
    window: win,
    uninstall: async () => {
      for (const k of KEYS) {
        const d = saved.get(k);
        if (d) Object.defineProperty(globalThis, k, d);
        else delete g[k];
      }
      await win.happyDOM.abort();
      await win.happyDOM.close();
    },
  };
}
