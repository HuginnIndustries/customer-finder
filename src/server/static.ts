// spec-M34 server/static — the UI shell: `/` (session required, CSP) and `/assets/*` from the Vite build (`dist/web`,
// MS15, `pnpm build`). Without a build a placeholder page is served. Paths are confined to the web root (no traversal,
// no dotfiles).
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_WEB_ROOT = fileURLToPath(new URL("../web/", import.meta.url));

const TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".json": "application/json",
  ".map": "application/json",
};

export const PLACEHOLDER_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>customer-finder</title></head>
<body><h1>customer-finder</h1><p>The local server is running, but the web interface was not built
(<code>pnpm build</code> writes it to <code>dist/web</code>). Use the <code>customer-finder</code> CLI or the JSON API
under <code>/api/v1</code>.</p></body></html>
`;

export function indexHtml(webRoot: string): string {
  const f = path.join(webRoot, "index.html");
  return existsSync(f) ? readFileSync(f, "utf8") : PLACEHOLDER_PAGE;
}

/** A file under `<webRoot>/assets/` or null. */
export function asset(webRoot: string, rel: string): { body: Uint8Array; type: string } | null {
  const decoded = (() => {
    try {
      return decodeURIComponent(rel);
    } catch {
      return null;
    }
  })();
  if (!decoded || decoded.includes("\0") || decoded.split(/[\\/]/).some((p) => p === ".." || p.startsWith(".")))
    return null;
  const base = path.resolve(webRoot, "assets");
  const file = path.resolve(base, decoded);
  if (!file.startsWith(base + path.sep)) return null;
  if (!existsSync(file) || !statSync(file).isFile()) return null;
  const type = TYPES[path.extname(file).toLowerCase()];
  if (!type) return null;
  return { body: new Uint8Array(readFileSync(file)), type };
}
