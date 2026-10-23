// stub-web-server (spec-M36): node:http on 127.0.0.1 (ephemeral port) serving fixture HTML, redirects, slow and
// oversized bodies for the FetchGate tests (MS11). Routes are keyed by `host + path` (Host header) or by path alone.
// Every request is recorded with its peer address and headers. `silentTcp()` accepts TCP connections and never
// answers (a TLS handshake against it hangs: the connect-timeout case).
import http from "node:http";
import net from "node:net";
import type { DialTarget } from "../../src/adapters/fetch-gate/index.js";
import { classifyIp, type IpClass } from "../../src/domain/ip-policy/index.js";

export interface StubRoute {
  status?: number;
  headers?: Record<string, string | string[]>;
  body?: string | Uint8Array;
  /** Send `Content-Length` (default true). */
  contentLength?: boolean;
  /** Override the announced `Content-Length` (sent as given). */
  announcedLength?: number;
  /** Write the body one byte every `dripMs` (slow body). */
  dripMs?: number;
  /** Shorthand for a 302 with this `Location`. */
  redirect?: string;
}

export interface StubRequest {
  host: string;
  path: string;
  peer: string;
  localAddress: string;
  headers: http.IncomingHttpHeaders;
}

export class StubWebServer {
  readonly requests: StubRequest[] = [];
  readonly #routes = new Map<string, StubRoute>();
  readonly #server: http.Server;
  readonly #sockets = new Set<net.Socket>();
  port = 0;

  private constructor(routes: Record<string, StubRoute>) {
    for (const [k, r] of Object.entries(routes)) this.#routes.set(k, r);
    this.#server = http.createServer((req, res) => this.#handle(req, res));
    this.#server.on("connection", (s) => {
      this.#sockets.add(s);
      s.on("close", () => this.#sockets.delete(s));
    });
  }

  static async start(routes: Record<string, StubRoute> = {}): Promise<StubWebServer> {
    const s = new StubWebServer(routes);
    await new Promise<void>((resolve) => s.#server.listen(0, "127.0.0.1", resolve));
    s.port = (s.#server.address() as net.AddressInfo).port;
    return s;
  }

  route(key: string, r: StubRoute): this {
    this.#routes.set(key, r);
    return this;
  }

  paths(): string[] {
    return this.requests.map((r) => `${r.host}${r.path}`);
  }

  #handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const host = (req.headers.host ?? "").toLowerCase();
    const path = req.url ?? "/";
    this.requests.push({
      host,
      path,
      peer: req.socket.remoteAddress ?? "",
      localAddress: req.socket.localAddress ?? "",
      headers: req.headers,
    });
    const r = this.#routes.get(`${host}${path}`) ?? this.#routes.get(path);
    if (!r) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
      return;
    }
    if (r.redirect !== undefined) {
      res.writeHead(r.status ?? 302, { location: r.redirect, ...(r.headers ?? {}) });
      res.end();
      return;
    }
    const body = typeof r.body === "string" ? Buffer.from(r.body, "utf8") : Buffer.from(r.body ?? new Uint8Array());
    const headers: Record<string, string | string[]> = { "content-type": "text/html; charset=utf-8", ...r.headers };
    if (r.announcedLength !== undefined) headers["content-length"] = String(r.announcedLength);
    else if (r.contentLength !== false && r.dripMs === undefined) headers["content-length"] = String(body.length);
    res.writeHead(r.status ?? 200, headers);
    if (r.dripMs !== undefined) {
      let i = 0;
      const t = setInterval(() => {
        if (res.destroyed || i >= body.length) {
          clearInterval(t);
          if (!res.destroyed) res.end();
          return;
        }
        res.write(body.subarray(i, i + 1));
        i++;
      }, r.dripMs);
      res.on("close", () => clearInterval(t));
      return;
    }
    res.end(body);
  }

  async close(): Promise<void> {
    for (const s of this.#sockets) s.destroy();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }
}

/** A TCP server that accepts and never writes (handshake-hang / slow-accept stand-in). */
export async function silentTcp(): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Test-only classifier of DNS answers in positive-path tests: the stub's address counts as public. */
export function stubIsPublic(ip: string): IpClass {
  return ip === "127.0.0.1" ? { public: true, reason: "stub server (test only)" } : classifyIp(ip);
}

/**
 * Test-only dial hook: a connection to the stub's 127.0.0.1 goes to `port`, plain text unless `tls`. Any other pinned
 * address (which only a broken gate could produce) is refused without a socket, so no test can reach the network.
 */
export function dialTo(port: number, tls = false, seen: DialTarget[] = []) {
  return (t: DialTarget) => {
    seen.push(t);
    return t.address === "127.0.0.1" ? { port, tls } : null;
  };
}

/** Test-only dial hook of negative-path tests: records the attempt and never opens a socket. */
export function dialNever(seen: DialTarget[] = []) {
  return (t: DialTarget) => {
    seen.push(t);
    return null;
  };
}
