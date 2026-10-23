// MS20 testkit: scripted HTTP APIs for the online sources (Overpass, NPI). `MockApi` answers on the real hostnames
// through an undici MockAgent with net connect disabled; `startStubApi` serves the same handler on a 127.0.0.1 port
// (concurrency probes, a hanging answer for cancel tests). Neither ever reaches the public internet.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { MockAgent } from "undici";

export interface ApiRequest {
  method: string;
  url: string;
  /** Path with query string. */
  path: string;
  body: string;
  headers: Record<string, string>;
}
export interface ApiAnswer {
  status: number;
  body?: string;
  headers?: Record<string, string>;
}
export type ApiHandler = (req: ApiRequest) => ApiAnswer | Promise<ApiAnswer>;

function headerMap(h: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!h) return out;
  if (Array.isArray(h)) {
    for (let i = 0; i + 1 < h.length; i += 2) out[String(h[i]).toLowerCase()] = String(h[i + 1]);
  } else if (typeof h === "object") {
    for (const [k, v] of Object.entries(h as Record<string, unknown>)) out[k.toLowerCase()] = String(v);
  }
  return out;
}

export class MockApi {
  readonly agent = new MockAgent();
  readonly requests: ApiRequest[] = [];

  constructor(origin: string, handler: ApiHandler) {
    this.agent.disableNetConnect();
    this.agent
      .get(origin)
      .intercept({ path: () => true, method: () => true })
      .reply(async (opts) => {
        const o = opts as { path: string; method: string; headers?: unknown; body?: unknown };
        const req: ApiRequest = {
          method: o.method,
          url: new URL(o.path, origin).href,
          path: o.path,
          body: typeof o.body === "string" ? o.body : o.body ? Buffer.from(o.body as Uint8Array).toString("utf8") : "",
          headers: headerMap(o.headers),
        };
        this.requests.push(req);
        const a = await handler(req);
        return { statusCode: a.status, data: a.body ?? "", responseOptions: { headers: a.headers ?? {} } };
      })
      .persist();
  }

  count(method: string, pathPrefix = ""): number {
    return this.requests.filter((r) => r.method === method && r.path.startsWith(pathPrefix)).length;
  }

  close(): Promise<void> {
    return this.agent.close();
  }
}

export interface StubApi {
  origin: string;
  requests: ApiRequest[];
  /** Highest number of requests handled at the same time. */
  maxInFlight: number;
  close(): Promise<void>;
}

export async function startStubApi(handler: ApiHandler): Promise<StubApi> {
  const stub: StubApi = { origin: "", requests: [], maxInFlight: 0, close: async () => undefined };
  let inFlight = 0;
  const sockets = new Set<import("node:net").Socket>();
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      inFlight++;
      stub.maxInFlight = Math.max(stub.maxInFlight, inFlight);
      const r: ApiRequest = {
        method: req.method ?? "GET",
        url: `${stub.origin}${req.url ?? "/"}`,
        path: req.url ?? "/",
        body: Buffer.concat(chunks).toString("utf8"),
        headers: headerMap(req.headers),
      };
      stub.requests.push(r);
      try {
        const a = await handler(r);
        res.writeHead(a.status, a.headers ?? {});
        res.end(a.body ?? "");
      } catch {
        res.destroy();
      } finally {
        inFlight--;
      }
    });
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stub.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  stub.close = () =>
    new Promise<void>((resolve) => {
      for (const s of sockets) s.destroy();
      server.close(() => resolve());
    });
  return stub;
}
