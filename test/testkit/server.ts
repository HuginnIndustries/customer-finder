// Server test harness (spec-M36, MS14): the real app container in a temp data directory (in-memory keychain, one
// MockAgent for the fixed hosts, scripted LLM — the CliHarness seams) behind the real HTTP server on 127.0.0.1:0, and a
// raw node:http client that can set any header (Host, Origin, Sec-Fetch-Site), so the port-H3 checks are exercised
// as a browser or an attacker would. No public network.
import http from "node:http";
import { type App, createApp } from "../../src/app/container.js";
import { type RunningServer, startServer } from "../../src/server/index.js";
import { CliHarness } from "./cli.js";

export interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  json<T = Record<string, unknown>>(): T;
}

export interface RawRequest {
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  /** Send the body chunked (no Content-Length), in 64 KiB writes. */
  chunked?: boolean;
}

export function raw(port: number, r: RawRequest): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: `127.0.0.1:${port}`, ...(r.headers ?? {}) };
    if (r.body !== undefined && !r.chunked) headers["content-length"] = String(Buffer.byteLength(r.body));
    const req = http.request(
      { host: "127.0.0.1", port, method: r.method ?? "GET", path: r.path, headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (d: Buffer) => chunks.push(d));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json: <T>() => JSON.parse(text) as T });
        });
        res.on("error", reject);
      },
    );
    req.on("error", (e: NodeJS.ErrnoException) => {
      // the server may answer (413) and close before a chunked upload is fully written: give the answer 2 s to
      // arrive, then fail instead of hanging until the test timeout
      if (r.chunked && (e.code === "EPIPE" || e.code === "ECONNRESET")) {
        setTimeout(() => reject(e), 2_000).unref();
        return;
      }
      reject(e);
    });
    if (r.body !== undefined && r.chunked) {
      const b = Buffer.from(r.body);
      for (let i = 0; i < b.length; i += 65_536) req.write(b.subarray(i, i + 65_536));
    } else if (r.body !== undefined) req.write(r.body);
    req.end();
  });
}

export class ServerHarness {
  readonly h: CliHarness;
  app!: App;
  srv!: RunningServer;
  cookie = "";
  csrf = "";

  constructor(h = new CliHarness()) {
    this.h = h;
  }

  async start(opts: { now?: () => number; heartbeatMs?: number } = {}): Promise<this> {
    this.app = await createApp({ dataDir: this.h.dir, access: "write", lockMode: "serve", test: this.h.hooks });
    this.srv = await startServer(this.app, opts);
    return this;
  }

  get port(): number {
    return this.srv.port;
  }

  /** Exchanges the launch token for a session and reads the CSRF token. */
  async login(): Promise<void> {
    const token = new URL(this.srv.launchUrl).searchParams.get("token") as string;
    const r = await raw(this.port, { path: `/launch?token=${encodeURIComponent(token)}` });
    if (r.status !== 303) throw new Error(`launch failed: ${r.status}`);
    this.cookie = String(r.headers["set-cookie"]?.[0] ?? "").split(";")[0] as string;
    this.csrf = (await this.api("GET", "/api/v1/session")).json<{ csrfToken: string }>().csrfToken;
  }

  /** An authenticated API call (session cookie, CSRF token, JSON body). */
  api(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<RawResponse> {
    const h: Record<string, string> = { cookie: this.cookie, ...headers };
    if (method !== "GET" && method !== "HEAD") h["x-csrf-token"] = this.csrf;
    let payload: string | undefined;
    if (body !== undefined) {
      payload = JSON.stringify(body);
      h["content-type"] = "application/json";
    }
    return raw(this.port, {
      method,
      path,
      headers: { ...h, ...headers },
      ...(payload !== undefined ? { body: payload } : {}),
    });
  }

  /** Waits for an operation's final report. */
  async finished<T = Record<string, unknown>>(
    operationId: string,
  ): Promise<{ state: string; report: { status: string; error?: { kind: string; message: string } }; value: T }> {
    for (let i = 0; i < 2000; i++) {
      const r = (await this.api("GET", `/api/v1/operations/${operationId}`)).json<{ state: string }>();
      if (r.state === "finished") return r as never;
      await new Promise((res) => setTimeout(res, 10));
    }
    throw new Error("operation did not finish");
  }

  async stop(): Promise<void> {
    await this.srv?.close();
    await this.app?.close();
  }

  async dispose(): Promise<void> {
    await this.stop();
    await this.h.dispose();
  }
}
