// MockFileHost (spec-M36, MS19): serves files on the real public hostnames through an undici `MockAgent` with net
// connect disabled — the same `FakeFile` vocabulary as `FakeDownloader` (Content-Length present / omitted / wrong,
// Last-Modified, ETag, Range support, truncation, redirects, status) plus `Set-Cookie`, so the real `HttpDownloader`
// meets the measured host shapes (spec §Downloader; T-KIT-05, T-DS-02..04, T-DS-11, T-DS-16) without any network.
import { readFileSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import path from "node:path";
import { MockAgent } from "undici";
import type { FakeFile } from "./fake-downloader.js";

export const SOURCES_FIXTURES = path.resolve(import.meta.dirname, "../fixtures/sources");

export interface HostedFile extends FakeFile {
  setCookie?: string;
  /** Dynamic body (evaluated per request). */
  body?: () => Uint8Array;
  /** The first full GET is cut after this many bytes (Content-Length still announces the whole file). */
  cutOnceAt?: number;
}

export interface HostRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
}

function headerMap(h: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!h) return out;
  if (Array.isArray(h)) {
    for (let i = 0; i + 1 < h.length; i += 2) out[String(h[i]).toLowerCase()] = String(h[i + 1]);
    return out;
  }
  if (typeof (h as Headers).forEach === "function" && !(h as object).constructor?.name?.includes("Object")) {
    (h as Headers).forEach((v, k) => {
      out[k.toLowerCase()] = v;
    });
    return out;
  }
  for (const [k, v] of Object.entries(h as Record<string, unknown>)) out[k.toLowerCase()] = String(v);
  return out;
}

export class MockFileHost {
  readonly agent = new MockAgent();
  readonly requests: HostRequest[] = [];
  readonly #files = new Map<string, HostedFile>();
  readonly #origins = new Set<string>();
  readonly #cut = new Set<string>();

  constructor() {
    this.agent.disableNetConnect();
  }

  serve(url: string, f: HostedFile): this {
    const u = new URL(url);
    this.#files.set(u.href, f);
    if (!this.#origins.has(u.origin)) {
      this.#origins.add(u.origin);
      this.agent
        .get(u.origin)
        .intercept({ path: () => true, method: () => true })
        .reply((opts) => {
          const o = opts as { path: string; method: string; headers?: unknown };
          return this.respond(new URL(o.path, u.origin).href, o.method, headerMap(o.headers));
        })
        .persist();
    }
    return this;
  }

  /** Changes a served file in place (e.g. adds validators). */
  patch(url: string, p: Partial<HostedFile>): this {
    const href = new URL(url).href;
    const cur = this.#files.get(href);
    if (!cur) throw new Error(`not served: ${href}`);
    this.#files.set(href, { ...cur, ...p });
    return this;
  }

  bytesOf(f: HostedFile): Uint8Array {
    if (f.body) return f.body();
    if (f.bytes) return f.bytes;
    if (f.fixture) return new Uint8Array(readFileSync(path.join(SOURCES_FIXTURES, f.fixture)));
    return new Uint8Array();
  }

  count(method: string, url?: string): number {
    return this.requests.filter((r) => r.method === method && (url === undefined || r.url === new URL(url).href))
      .length;
  }

  /** The response for one request (also used by the loopback stub server of the class-2 variant). */
  respond(
    url: string,
    method: string,
    headers: Record<string, string>,
  ): { statusCode: number; data: string | Buffer; responseOptions?: { headers: Record<string, string> } } {
    this.requests.push({ method, url, headers });
    const f = this.#files.get(url);
    if (!f) return { statusCode: 404, data: "not found" };
    const base: Record<string, string> = {};
    if (f.setCookie) base["set-cookie"] = f.setCookie;
    if (f.redirect)
      return { statusCode: 302, data: "", responseOptions: { headers: { ...base, location: f.redirect } } };
    const status = f.status;
    if (status !== undefined && status >= 400) return { statusCode: status, data: "error" };
    const all = this.bytesOf(f);
    if (f.lastModified) base["last-modified"] = f.lastModified;
    if (f.etag) base.etag = f.etag;
    const ranges = f.acceptRanges ?? true;
    if (ranges) base["accept-ranges"] = "bytes";
    const lenOf = (n: number): Record<string, string> =>
      f.contentLength === null ? {} : { "content-length": String(f.contentLength ?? n) };
    if (method === "HEAD") {
      return { statusCode: 200, data: "", responseOptions: { headers: { ...base, ...lenOf(all.length) } } };
    }
    const range = /^bytes=(\d+)-$/.exec(headers.range ?? "");
    const ifRange = headers["if-range"];
    if (range && ranges && (ifRange === undefined || ifRange === f.etag || ifRange === f.lastModified)) {
      const start = Number(range[1]);
      let body = all.slice(start);
      const announced = all.length - start;
      if (f.truncateAt !== undefined) body = body.slice(0, Math.max(0, f.truncateAt - start));
      return {
        statusCode: 206,
        data: Buffer.from(body),
        responseOptions: {
          headers: {
            ...base,
            "content-range": `bytes ${start}-${all.length - 1}/${all.length}`,
            ...((f.contentLength === null ? {} : { "content-length": String(announced) }) as Record<string, string>),
          },
        },
      };
    }
    let cut = f.truncateAt;
    if (f.cutOnceAt !== undefined && !this.#cut.has(url)) {
      this.#cut.add(url);
      cut = f.cutOnceAt;
    }
    const body = cut !== undefined ? all.slice(0, cut) : all;
    return {
      statusCode: 200,
      data: Buffer.from(body),
      responseOptions: { headers: { ...base, ...lenOf(all.length) } },
    };
  }

  async close(): Promise<void> {
    await this.agent.close();
  }
}

/**
 * A 127.0.0.1 node:http server answering with the same files (the class-2 configured-endpoint case: an OSM extract
 * mirror on the loopback, `http` allowed per spec-R120). Files must be served under `http://127.0.0.1:<port>/…`.
 */
export async function startLoopback(host: MockFileHost): Promise<{ origin: string; close(): Promise<void> }> {
  const server = http.createServer((req, res) => {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers[k] = v;
    const r = host.respond(`http://127.0.0.1:${port}${req.url ?? "/"}`, req.method ?? "GET", headers);
    res.writeHead(r.statusCode, r.responseOptions?.headers ?? {});
    const declared = Number(r.responseOptions?.headers["content-length"] ?? Number.NaN);
    if (req.method === "HEAD") res.end();
    else if (declared > Buffer.byteLength(r.data)) {
      // a body shorter than its Content-Length: the connection closes early (as a real server's would)
      res.write(r.data, () => res.socket?.destroy());
    } else res.end(r.data);
  });
  const sockets = new Set<net.Socket>();
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}
