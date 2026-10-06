// MS19 exit gate (part 1): the real Downloader (spec-M41) — T-KIT-05 (shared contract on the real `HttpDownloader`
// under MockAgent on the real hostnames and against a 127.0.0.1 stub server as a class-2 endpoint), T-DS-03
// (downloader safety), the streamed-cap half of T-DS-16 (e)/(f), retries and the usage rows. No public network:
// MockAgent has net connect disabled and the stub listens on 127.0.0.1.
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { downloadError, formatBytes, HttpDownloader, NO_RESUME_WARNING } from "../../src/adapters/download/index.js";
import type { DownloadContext, DownloadFailure } from "../../src/ports/sources.js";
import { downloaderContract, seedPart } from "../contract/downloader.js";
import { FakeClock } from "../testkit/fake-clock.js";
import { MemoryUsageLedger } from "../testkit/fake-misc.js";
import { MockFileHost, startLoopback } from "../testkit/mock-file-host.js";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});
const tmp = () => {
  const d = mkdtempSync(path.join(tmpdir(), "cf-dl-"));
  cleanup.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};
const FIX = path.resolve(import.meta.dirname, "../fixtures/sources");
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const sig = () => new AbortController().signal;
const CTX: DownloadContext = { operationId: "op-dl", operationKind: "dataset_import" };
const HOSTS = ["nces.ed.gov", "www.irs.gov", "apps.irs.gov", "carto.nationalmap.gov", "npiregistry.cms.hhs.gov"];

function site(opts: { hosts?: string[]; retryDelaysMs?: number[] } = {}) {
  const host = new MockFileHost();
  cleanup.push(() => host.close());
  const clock = new FakeClock();
  const usage = new MemoryUsageLedger(clock);
  const sleeps: number[] = [];
  const downloader = new HttpDownloader({
    cacheDir: tmp(),
    hosts: opts.hosts ?? HOSTS,
    version: "0.0.0-test",
    usage,
    clock,
    dispatcher: host.agent,
    retryDelaysMs: opts.retryDelaysMs ?? [5_000, 20_000, 60_000],
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  return { host, downloader, usage, sleeps };
}

async function failure(p: Promise<unknown>): Promise<DownloadFailure> {
  try {
    await p;
  } catch (e) {
    const c = (e as Error).cause as DownloadFailure | undefined;
    if (c && typeof c.kind === "string") return c;
    throw e;
  }
  throw new Error("expected a rejection");
}

/** The contract's file set on a given origin set. */
function serveContractSet(host: MockFileHost, base: { irs: string; nces: string; offHost: string; http: string }) {
  host.serve(`${base.irs}/pub/irs-soi/eo_ks.csv`, {
    fixture: "datasets/irs_bmf/eo_ks_sample.csv",
    lastModified: "Mon, 14 Sep 2026 10:00:00 GMT",
    acceptRanges: false,
    setCookie: "ak_bmsc=tracking; Path=/",
  });
  host.serve(`${base.nces}/surveys/pss/pss2324_pu.csv`, {
    fixture: "datasets/nces_pss/pss2324_pu_sample.csv",
    etag: '"pss-1"',
  });
  host.serve(`${base.nces}/ipeds/hd2025.csv`, { fixture: "datasets/ipeds_hd/hd2025_sample.csv", contentLength: null });
  const lea = readFileSync(path.join(FIX, "datasets/nces_ccd/ccd_lea_029_2526_w_0a_sample.csv"));
  host.serve(`${base.nces}/ccd/lea.csv`, { bytes: lea, contentLength: lea.length + 100 });
  host.serve(`${base.nces}/redirect/eo_ks.csv`, { redirect: `${base.irs}/pub/irs-soi/eo_ks.csv` });
  host.serve(`${base.nces}/offhost.csv`, { redirect: base.offHost });
  return {
    ok: `${base.irs}/pub/irs-soi/eo_ks.csv`,
    etag: `${base.nces}/surveys/pss/pss2324_pu.csv`,
    noLength: `${base.nces}/ipeds/hd2025.csv`,
    short: `${base.nces}/ccd/lea.csv`,
    redirect: `${base.nces}/redirect/eo_ks.csv`,
    offHost: `${base.nces}/offhost.csv`,
    http: base.http,
  };
}

downloaderContract("HttpDownloader on MockAgent (real hostnames)", () => {
  const s = site({ retryDelaysMs: [0, 0, 0] });
  const urls = serveContractSet(s.host, {
    irs: "https://www.irs.gov",
    nces: "https://nces.ed.gov",
    offHost: "https://evil.example/x.csv",
    http: "http://nces.ed.gov/ccd/lea.csv",
  });
  return { downloader: s.downloader, urls, partPath: (u) => s.downloader.partPath(u) };
});

downloaderContract("HttpDownloader against a 127.0.0.1 stub (class-2 loopback endpoint)", async () => {
  const host = new MockFileHost();
  const loop = await startLoopback(host);
  cleanup.push(() => loop.close());
  const downloader = new HttpDownloader({
    cacheDir: tmp(),
    hosts: ["127.0.0.1"],
    httpAllowed: (h) => h === "127.0.0.1",
    version: "0.0.0-test",
    retryDelaysMs: [0, 0, 0],
  });
  const urls = serveContractSet(host, {
    irs: loop.origin,
    nces: loop.origin,
    offHost: "http://download.geofabrik.example/x.pbf",
    // an http:// URL on a fixed host (not this endpoint's host) is refused
    http: "http://nces.ed.gov/ccd/lea.csv",
  });
  return { downloader, urls, partPath: (u) => downloader.partPath(u) };
});

describe("MS19 Downloader safety (T-DS-03) and caps (T-DS-16 e/f)", () => {
  it("T-DS-03 http refused; off-list redirect refused; allow-listed https redirect followed; https→http refused", async () => {
    const { host, downloader } = site();
    host.serve("https://nces.ed.gov/a.csv", { redirect: "https://www.irs.gov/pub/irs-soi/eo_ks.csv" });
    host.serve("https://www.irs.gov/pub/irs-soi/eo_ks.csv", { fixture: "datasets/irs_bmf/eo_ks_sample.csv" });
    host.serve("https://nces.ed.gov/b.csv", { redirect: "https://attacker.example/b.csv" });
    host.serve("https://nces.ed.gov/c.csv", { redirect: "http://nces.ed.gov/c.csv" });
    expect(
      (await failure(downloader.fetchToCache("http://nces.ed.gov/a.csv", { maxBytes: 1e6, signal: sig() }))).kind,
    ).toBe("refused");
    expect(
      (await failure(downloader.fetchToCache("https://nces.ed.gov/b.csv", { maxBytes: 1e6, signal: sig() }))).message,
    ).toMatch(/attacker\.example is not allowed/);
    expect(
      (await failure(downloader.fetchToCache("https://nces.ed.gov/c.csv", { maxBytes: 1e6, signal: sig() }))).message,
    ).toMatch(/https → http/);
    const ok = await downloader.fetchToCache("https://nces.ed.gov/a.csv", { maxBytes: 1e6, signal: sig() });
    expect(ok.sha256).toBe(sha(readFileSync(path.join(FIX, "datasets/irs_bmf/eo_ks_sample.csv"))));
    // the refused hosts were never contacted
    expect(host.requests.map((r) => new URL(r.url).host)).not.toContain("attacker.example");
  });

  it("T-DS-03 Content-Length shorter / longer than the body → network; Range ignored → restart from zero with a warning", async () => {
    const { host, downloader } = site({ retryDelaysMs: [0, 0, 0] });
    const body = readFileSync(path.join(FIX, "datasets/nces_pss/pss2324_pu_sample.csv"));
    host.serve("https://nces.ed.gov/long.csv", { bytes: body, contentLength: body.length + 10 });
    host.serve("https://nces.ed.gov/shortcl.csv", { bytes: body, contentLength: body.length - 10 });
    const a = await failure(downloader.fetchToCache("https://nces.ed.gov/long.csv", { maxBytes: 1e6, signal: sig() }));
    expect([a.kind, a.message]).toEqual(["network", `received ${body.length} of ${body.length + 10} bytes`]);
    const b = await failure(
      downloader.fetchToCache("https://nces.ed.gov/shortcl.csv", { maxBytes: 1e6, signal: sig() }),
    );
    expect(b.kind).toBe("network");
    // network failures are retried 3 times (4 GETs in total)
    expect(host.count("GET", "https://nces.ed.gov/long.csv")).toBe(4);
    // a host that ignores Range: the stale .part is discarded and the download restarts from zero
    host.serve("https://www.irs.gov/pub/irs-soi/eo_ks.csv", {
      fixture: "datasets/irs_bmf/eo_ks_sample.csv",
      lastModified: "Mon, 14 Sep 2026 10:00:00 GMT",
      acceptRanges: false,
    });
    const url = "https://www.irs.gov/pub/irs-soi/eo_ks.csv";
    seedPart(downloader.partPath(url), url, Buffer.from("stale-prefix"), {
      lastModified: "Mon, 14 Sep 2026 10:00:00 GMT",
    });
    const got = await downloader.fetchToCache(url, {
      maxBytes: 1e6,
      signal: sig(),
      validator: { lastModified: "Mon, 14 Sep 2026 10:00:00 GMT" },
    });
    expect(got.warnings).toEqual([NO_RESUME_WARNING]);
    expect(got.sha256).toBe(sha(readFileSync(path.join(FIX, "datasets/irs_bmf/eo_ks_sample.csv"))));
    const sent = host.requests.filter((r) => r.url === url && r.method === "GET").at(-1);
    expect(sent?.headers).toMatchObject({ range: "bytes=12-", "if-range": "Mon, 14 Sep 2026 10:00:00 GMT" });
  });

  it("T-DS-03 cookies are never stored or sent; every request is one api_usage `download` row with its bytes", async () => {
    const { host, downloader, usage } = site();
    const url = "https://www.irs.gov/pub/irs-soi/eo_ks.csv";
    host.serve(url, {
      fixture: "datasets/irs_bmf/eo_ks_sample.csv",
      lastModified: "Mon, 14 Sep 2026 10:00:00 GMT",
      setCookie: "ak_bmsc=abc123; Domain=.irs.gov; Path=/",
    });
    await downloader.head(url, sig(), CTX);
    const got = await downloader.fetchToCache(url, { maxBytes: 1e6, signal: sig(), ctx: CTX });
    await downloader.fetchToCache(url, { maxBytes: 1e6, signal: sig(), ctx: CTX });
    expect(host.requests).toHaveLength(3);
    for (const r of host.requests) {
      expect(r.headers.cookie).toBeUndefined();
      expect(r.headers["user-agent"]).toBe("customer-finder/0.0.0-test (+local install)");
    }
    expect(usage.entries.map((e) => [e.service, e.provider, e.outcome, e.bytes, e.operationKind])).toEqual([
      ["download", "www.irs.gov", "ok", 0, "dataset_import"],
      ["download", "www.irs.gov", "ok", got.bytes, "dataset_import"],
      ["download", "www.irs.gov", "ok", got.bytes, "dataset_import"],
    ]);
  });

  it("T-DS-16 (e)/(f) unannounced size: aborted at cap + 1, .part deleted, 'size not announced; larger than 1 MB'; the confirmed cap passes", async () => {
    const { host, downloader } = site();
    const big = new Uint8Array(1_000_001).fill(65);
    const url = "https://www.irs.gov/pub/irs-soi/eo_ks.csv";
    host.serve(url, { bytes: big, contentLength: null, lastModified: "Mon, 14 Sep 2026 10:00:00 GMT" });
    const f = await failure(downloader.fetchToCache(url, { maxBytes: 1_000_000, signal: sig() }));
    expect([f.kind, f.message]).toEqual(["needs_confirmation", "size not announced; larger than 1 MB"]);
    expect(existsSync(downloader.partPath(url))).toBe(false);
    const ok = await downloader.fetchToCache(url, { maxBytes: 10_000_000, signal: sig() });
    expect([ok.bytes, ok.sha256]).toEqual([big.length, sha(big)]);
    expect(formatBytes(500_000_000)).toBe("500 MB");
  });

  it("retries: 5xx and network errors are retried 3 times with 5 s / 20 s / 60 s backoff; 4xx is not", async () => {
    const { host, downloader, sleeps } = site();
    let n = 0;
    host.serve("https://nces.ed.gov/flaky.csv", {
      body: () => new TextEncoder().encode("a,b\n1,2\n"),
      get status() {
        n++;
        return n <= 2 ? 503 : undefined;
      },
    } as never);
    const ok = await downloader.fetchToCache("https://nces.ed.gov/flaky.csv", { maxBytes: 1e6, signal: sig() });
    expect(ok.bytes).toBe(8);
    expect(sleeps).toEqual([5_000, 20_000]);
    host.serve("https://nces.ed.gov/down.csv", { status: 503 });
    expect(
      (await failure(downloader.fetchToCache("https://nces.ed.gov/down.csv", { maxBytes: 1e6, signal: sig() }))).status,
    ).toBe(503);
    expect(sleeps).toEqual([5_000, 20_000, 5_000, 20_000, 60_000]);
    host.serve("https://nces.ed.gov/gone.csv", { status: 404 });
    expect((await failure(downloader.head("https://nces.ed.gov/gone.csv", sig()))).status).toBe(404);
    expect(sleeps).toHaveLength(5);
    expect(downloadError({ kind: "network", message: "x" }).cause).toEqual({ kind: "network", message: "x" });
  });
});
