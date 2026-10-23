// T-KIT-05 shared contract suite (A01, part 1): Downloader over the fixture set. Run for FakeDownloader (MS5) and the
// real Downloader against stub servers + MockAgent (MS19). `setup` serves, under allow-listed https URLs:
//   ok        → datasets/irs_bmf/eo_ks_sample.csv (Last-Modified only, no ETag, Range ignored — the measured irs.gov case)
//   etag      → datasets/nces_pss/pss2324_pu_sample.csv (ETag, Range honoured)
//   noLength  → datasets/ipeds_hd/hd2025_sample.csv without Content-Length
//   short     → datasets/nces_ccd/ccd_lea_029_2526_w_0a_sample.csv with Content-Length longer than the body
//   redirect  → allow-listed same-scheme redirect to `ok`
//   offHost   → redirect to a host outside the allow-list
//   http      → an http:// URL on a fixed host
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Downloader, DownloadFailure } from "../../src/ports/sources.js";

/**
 * Simulates an interrupted earlier download of `url`: the `.part` bytes plus the validator stored next to them
 * (`<part>.meta`, D047 F1 — a part is resumed only when this equals the server's current validator).
 */
export function seedPart(
  partPath: string,
  url: string,
  bytes: Uint8Array,
  validator: { etag?: string | undefined; lastModified?: string | undefined },
): void {
  writeFileSync(partPath, bytes);
  writeFileSync(`${partPath}.meta`, JSON.stringify({ url, ...validator }));
}

export interface DownloaderSite {
  downloader: Downloader;
  urls: Record<"ok" | "etag" | "noLength" | "short" | "redirect" | "offHost" | "http", string>;
  /** Where an interrupted download of `url` leaves its `.part` file (to simulate a resume). */
  partPath(url: string): string;
}

const FIX = path.resolve(import.meta.dirname, "../fixtures/sources");
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

async function failure(p: Promise<unknown>): Promise<DownloadFailure> {
  try {
    await p;
  } catch (e) {
    const cause = (e as Error).cause as DownloadFailure | undefined;
    if (cause && typeof cause.kind === "string") return cause;
    throw e;
  }
  throw new Error("expected a rejection");
}

export function downloaderContract(name: string, setup: () => DownloaderSite | Promise<DownloaderSite>): void {
  const sig = () => new AbortController().signal;
  describe(`T-KIT-05 Downloader contract: ${name}`, () => {
    it("HEAD reports whichever validators the server sent; none is required", async () => {
      const s = await setup();
      const h = await s.downloader.head(s.urls.ok, sig());
      expect(h.lastModified).toBeDefined();
      expect(h.etag).toBeUndefined();
      expect(h.contentLength).toBe(readFileSync(path.join(FIX, "datasets/irs_bmf/eo_ks_sample.csv")).length);
      expect((await s.downloader.head(s.urls.noLength, sig())).contentLength).toBeUndefined();
    });
    it("fetchToCache: byte-exact file, size and SHA-256", async () => {
      const s = await setup();
      const want = readFileSync(path.join(FIX, "datasets/irs_bmf/eo_ks_sample.csv"));
      const got = await s.downloader.fetchToCache(s.urls.ok, { maxBytes: 1_000_000, signal: sig() });
      expect(readFileSync(got.path).equals(want)).toBe(true);
      expect([got.bytes, got.sha256]).toEqual([want.length, sha(want)]);
    });
    it("allow-listed redirect followed; off-list redirect and http refused", async () => {
      const s = await setup();
      expect(
        (await s.downloader.fetchToCache(s.urls.redirect, { maxBytes: 1_000_000, signal: sig() })).bytes,
      ).toBeGreaterThan(0);
      expect(
        (await failure(s.downloader.fetchToCache(s.urls.offHost, { maxBytes: 1_000_000, signal: sig() }))).kind,
      ).toBe("refused");
      expect((await failure(s.downloader.fetchToCache(s.urls.http, { maxBytes: 1_000_000, signal: sig() }))).kind).toBe(
        "refused",
      );
    });
    it("cap: announced or streamed size above maxBytes → needs_confirmation; Content-Length mismatch → network", async () => {
      const s = await setup();
      const a = await failure(s.downloader.fetchToCache(s.urls.ok, { maxBytes: 100, signal: sig() }));
      expect(a.kind).toBe("needs_confirmation");
      const b = await failure(s.downloader.fetchToCache(s.urls.noLength, { maxBytes: 100, signal: sig() }));
      expect([b.kind, b.message]).toEqual(["needs_confirmation", "size not announced; larger than 100"]);
      expect(
        (await failure(s.downloader.fetchToCache(s.urls.short, { maxBytes: 1_000_000, signal: sig() }))).kind,
      ).toBe("network");
    });
    it("resume with If-Range when the server honours Range; restart with a warning when it ignores it", async () => {
      const s = await setup();
      const etagFile = readFileSync(path.join(FIX, "datasets/nces_pss/pss2324_pu_sample.csv"));
      const head = await s.downloader.head(s.urls.etag, sig());
      seedPart(s.partPath(s.urls.etag), s.urls.etag, etagFile.subarray(0, 50), { etag: head.etag });
      const resumed = await s.downloader.fetchToCache(s.urls.etag, {
        maxBytes: 1_000_000,
        signal: sig(),
        validator: { etag: head.etag as string },
      });
      expect([resumed.sha256, resumed.warnings ?? []]).toEqual([sha(etagFile), []]);
      const okFile = readFileSync(path.join(FIX, "datasets/irs_bmf/eo_ks_sample.csv"));
      const h2 = await s.downloader.head(s.urls.ok, sig());
      seedPart(s.partPath(s.urls.ok), s.urls.ok, Buffer.from("garbage-prefix"), { lastModified: h2.lastModified });
      const restarted = await s.downloader.fetchToCache(s.urls.ok, {
        maxBytes: 1_000_000,
        signal: sig(),
        validator: { lastModified: h2.lastModified as string },
      });
      expect(restarted.sha256).toBe(sha(okFile));
      expect(restarted.warnings).toContain("server does not support resume");
    });
    it("D047 F1 a part stored under another validator (file replaced at the same URL) restarts from zero, no Range", async () => {
      const s = await setup();
      const etagFile = readFileSync(path.join(FIX, "datasets/nces_pss/pss2324_pu_sample.csv"));
      const head = await s.downloader.head(s.urls.etag, sig());
      seedPart(s.partPath(s.urls.etag), s.urls.etag, Buffer.from("OLD-VERSION-PREFIX"), { etag: '"an-older-etag"' });
      const got = await s.downloader.fetchToCache(s.urls.etag, {
        maxBytes: 1_000_000,
        signal: sig(),
        validator: { etag: head.etag as string },
      });
      expect([got.sha256, got.bytes, got.warnings ?? []]).toEqual([sha(etagFile), etagFile.length, []]);
      // a part without any stored validator (an older build's leftover) is not resumed either
      seedPart(s.partPath(s.urls.etag), s.urls.etag, Buffer.from("UNKNOWN-ORIGIN"), {});
      const again = await s.downloader.fetchToCache(s.urls.etag, {
        maxBytes: 1_000_000,
        signal: sig(),
        validator: { etag: head.etag as string },
      });
      expect(again.sha256).toBe(sha(etagFile));
    });
    it("aborted → cancelled", async () => {
      const s = await setup();
      const ac = new AbortController();
      ac.abort();
      expect(
        (await failure(s.downloader.fetchToCache(s.urls.ok, { maxBytes: 1_000_000, signal: ac.signal }))).kind,
      ).toBe("cancelled");
    });
  });
}
