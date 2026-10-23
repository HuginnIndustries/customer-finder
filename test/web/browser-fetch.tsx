// A browser-like `fetch` for the web UI against the REAL local server (MS15 / T-E2E-02): same-origin requests to
// 127.0.0.1:<port> with the Host header, the session cookie jar (HttpOnly cookie set by /launch, sent back like a
// browser does), `Origin` on state-changing requests and `Sec-Fetch-Site: same-origin` — so every request goes
// through the real port-H3 middleware (Host check, session, CSRF, Origin, JSON-only). Bodies stream (SSE works).
import http from "node:http";
import { Readable } from "node:stream";
import { Response as NodeResponse } from "undici";
import type { FetchLike } from "../../web/src/api.js";

export interface BrowserFetch {
  fetch: FetchLike;
  jar: { cookie: string };
  /** Every request as the server saw it: method, path and the security-relevant headers. */
  log: { method: string; path: string; csrf: boolean; origin: string | null; status: number }[];
  /** Exchanges a launch URL for the session cookie (the 303 is not followed, like `redirect: "manual"`). */
  launch(launchUrl: string): Promise<number>;
}

export function browserFetch(port: number): BrowserFetch {
  const jar = { cookie: "" };
  const log: BrowserFetch["log"] = [];
  const origin = `http://127.0.0.1:${port}`;
  const fetchImpl: FetchLike = async (input, init = {}) => {
    const url = new URL(input, origin);
    if (url.origin !== origin) throw new Error(`cross-origin fetch refused by the test browser: ${url.href}`);
    const method = (init.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = { host: `127.0.0.1:${port}`, "sec-fetch-site": "same-origin" };
    new Headers(init.headers ?? {}).forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    if (jar.cookie) headers.cookie = jar.cookie;
    if (method !== "GET" && method !== "HEAD") headers.origin = origin;
    let body: Buffer | undefined;
    if (typeof init.body === "string") body = Buffer.from(init.body, "utf8");
    else if (init.body && typeof (init.body as Blob).arrayBuffer === "function")
      body = Buffer.from(await (init.body as Blob).arrayBuffer());
    if (body) headers["content-length"] = String(body.length);
    return new Promise<Response>((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port, method, path: url.pathname + url.search, headers, agent: false },
        (res) => {
          const set = res.headers["set-cookie"];
          if (set?.[0]) jar.cookie = set[0].split(";")[0] as string;
          const status = res.statusCode ?? 0;
          log.push({
            method,
            path: url.pathname,
            csrf: headers["x-csrf-token"] !== undefined,
            origin: headers.origin ?? null,
            status,
          });
          const h: [string, string][] = [];
          for (const [k, v] of Object.entries(res.headers)) {
            if (v === undefined || k === "set-cookie") continue;
            h.push([k, Array.isArray(v) ? v.join(", ") : v]);
          }
          const noBody = status === 204 || status === 304 || method === "HEAD";
          if (noBody) res.resume();
          resolve(
            new NodeResponse(noBody ? null : (Readable.toWeb(res) as ReadableStream), {
              status,
              headers: h,
            }) as unknown as Response,
          );
        },
      );
      init.signal?.addEventListener("abort", () => req.destroy(new Error("aborted")), { once: true });
      req.on("error", (e) => reject(e));
      if (body) req.write(body);
      req.end();
    });
  };
  return {
    fetch: fetchImpl,
    jar,
    log,
    launch: async (launchUrl: string) => {
      const u = new URL(launchUrl);
      const r = await fetchImpl(u.pathname + u.search);
      await r.text();
      return r.status;
    },
  };
}
