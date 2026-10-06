// Amendment A04 (code review @eef5614, orchestrator ruling D047): regression tests for the majors F1–F3 and the
// testable minors. F4 (complete-linkage grouping) lives in test/unit/d046-proximity.test.ts. Loopback servers and
// in-memory keyrings only: never the internet, never the developer's OS keychain or kernel keyring.
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, symlinkSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { HttpDownloader } from "../../src/adapters/download/index.js";
import {
  KeychainSecretStore,
  type KeyringDescriptor,
  keychainService,
  keychainUnavailableMessage,
  LEGACY_KEYCHAIN_SERVICE,
  napiDescriptor,
  napiEntryOptions,
  openSecretStore,
  probeKeychain,
  UnavailableSecretStore,
} from "../../src/adapters/secrets/index.js";
import { createApp } from "../../src/app/container.js";
import { CliHarness } from "../testkit/cli.js";
import { MemoryKeyring } from "../testkit/memory-keyring.js";

const tmp = (prefix: string) => mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), prefix));
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const sig = () => new AbortController().signal;

/** A loopback file host that honours `Range` + `If-Range` against its *current* ETag; the first GET is cut at 400 B. */
async function changingHost() {
  const state = { body: Buffer.alloc(1000, "A"), etag: '"v1"', cutFirst: true };
  const gets: Record<string, string | undefined>[] = [];
  const srv = http.createServer((req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { etag: state.etag, "content-length": state.body.length, "accept-ranges": "bytes" });
      return res.end();
    }
    gets.push({ range: req.headers.range, ifRange: req.headers["if-range"] as string | undefined });
    const range = req.headers.range;
    if (range && req.headers["if-range"] === state.etag) {
      const start = Number(/bytes=(\d+)-/.exec(range)?.[1]);
      const part = state.body.subarray(start);
      res.writeHead(206, {
        etag: state.etag,
        "content-length": part.length,
        "content-range": `bytes ${start}-${state.body.length - 1}/${state.body.length}`,
      });
      return res.end(part);
    }
    res.writeHead(200, { etag: state.etag, "content-length": state.body.length });
    if (state.cutFirst) {
      state.cutFirst = false;
      res.write(state.body.subarray(0, 400));
      setTimeout(() => res.destroy(), 20);
      return;
    }
    res.end(state.body);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/data.csv`;
  const d = new HttpDownloader({
    cacheDir: tmp("cf-a04-dl-"),
    hosts: ["127.0.0.1"],
    httpAllowed: () => true,
    version: "test",
    retryDelaysMs: [],
  });
  return { state, gets, url, d, close: () => new Promise<void>((r) => srv.close(() => r())) };
}

describe("A04 F1 downloader resume needs the validator stored with the part (D047)", () => {
  it("A04-F1 file replaced between runs (400 B of v1 kept): restart from zero, result is exactly v2 — no splice", async () => {
    const h = await changingHost();
    try {
      const h1 = await h.d.head(h.url, sig());
      await expect(
        h.d.fetchToCache(h.url, { maxBytes: 10_000, signal: sig(), validator: { etag: h1.etag } }),
      ).rejects.toThrow();
      const part = h.d.partPath(h.url);
      expect(readFileSync(part).length).toBe(400);
      expect(JSON.parse(readFileSync(h.d.metaPath(part), "utf8"))).toEqual({ url: h.url, etag: '"v1"' });
      // the publisher replaces the file under the same URL; the next run HEADs again and passes the NEW validator
      h.state.body = Buffer.alloc(1000, "B");
      h.state.etag = '"v2"';
      const h2 = await h.d.head(h.url, sig());
      const got = await h.d.fetchToCache(h.url, { maxBytes: 10_000, signal: sig(), validator: { etag: h2.etag } });
      const bytes = readFileSync(got.path);
      expect([bytes.filter((b) => b === 65).length, bytes.filter((b) => b === 66).length]).toEqual([0, 1000]);
      expect(got.sha256).toBe(sha(h.state.body));
      // the stale part was dropped before the request: no Range / If-Range was sent at all
      expect(h.gets.at(-1)).toEqual({ range: undefined, ifRange: undefined });
      expect(existsSync(part) || existsSync(h.d.metaPath(part))).toBe(false);
    } finally {
      await h.close();
    }
  });

  it("A04-F1 unchanged file between runs: resumed with Range + If-Range = the stored validator, bytes intact", async () => {
    const h = await changingHost();
    try {
      const h1 = await h.d.head(h.url, sig());
      await expect(
        h.d.fetchToCache(h.url, { maxBytes: 10_000, signal: sig(), validator: { etag: h1.etag } }),
      ).rejects.toThrow();
      const got = await h.d.fetchToCache(h.url, { maxBytes: 10_000, signal: sig(), validator: { etag: h1.etag } });
      expect(h.gets.at(-1)).toEqual({ range: "bytes=400-", ifRange: '"v1"' });
      expect([got.bytes, got.sha256, got.warnings]).toEqual([1000, sha(Buffer.alloc(1000, "A")), undefined]);
    } finally {
      await h.close();
    }
  });
});

/** An in-memory keyring that reports the store behind it (the injected backend descriptor of D047 F3). */
class DescribedKeyring extends MemoryKeyring {
  constructor(readonly descriptor: KeyringDescriptor) {
    super();
  }
  describe(): KeyringDescriptor {
    return this.descriptor;
  }
}

/** Writes and reads like a keychain but cannot list (keyutils behind a Secret-Service-only search). */
class NoListKeyring extends MemoryKeyring {
  override accounts(): string[] {
    throw new Error("zbus error: org.freedesktop.DBus.Error.ServiceUnknown");
  }
}

const KEY_PRIMARY = "REAL-PRIMARY-KEY-1234567890";

describe("A04 F2 keychain entries are namespaced per data directory (D047)", () => {
  it("A04-F2 a scratch data dir's backend switch / set / clear never touches the primary install's keys", async () => {
    const keyring = new MemoryKeyring(); // the user's one OS keychain
    const primaryDir = tmp("cf-a04-primary-");
    const scratchDir = tmp("cf-a04-scratch-");
    const primary = await createApp({ dataDir: primaryDir, access: "write", test: { keyring } });
    await primary.settings.setSecret("search:serper", KEY_PRIMARY);
    await primary.close();

    const scratch = await createApp({ dataDir: scratchDir, access: "write", test: { keyring } });
    await scratch.settings.setSecret("llm:anthropic", "scratch-key-0001");
    await scratch.settings.clearSecret("search:serper"); // nothing of its own to clear
    const r = await scratch.setSecretBackend("file", { acknowledgePlaintext: true });
    await scratch.close();
    expect(r.moved).toEqual(["llm:anthropic"]);
    expect(readFileSync(path.join(scratchDir, "secrets.json"), "utf8")).not.toContain("REAL-PRIMARY-KEY");

    const again = await createApp({ dataDir: primaryDir, access: "write", test: { keyring } });
    const view = await again.settings.view();
    expect(view.secrets["search:serper"]?.present).toBe(true);
    expect(view.secrets["llm:anthropic"]?.present).toBe(false);
    await again.close();
    expect([...keyring.entries.keys()]).toEqual([`${keychainService(primaryDir)}\nsearch:serper`]);
  });

  it("A04-F2 the service name is a stable hash of the resolved data dir (symlinks resolved), distinct per dir", () => {
    const a = tmp("cf-a04-svc-");
    const b = tmp("cf-a04-svc-");
    expect(keychainService(a)).toMatch(/^customer-finder:[0-9a-f]{16}$/);
    expect(keychainService(a)).toBe(keychainService(`${a}/./`));
    expect(keychainService(a)).not.toBe(keychainService(b));
    expect(keychainService(a)).not.toBe(LEGACY_KEYCHAIN_SERVICE);
    if (process.platform !== "win32") {
      const link = path.join(tmp("cf-a04-link-"), "home");
      symlinkSync(a, link);
      expect(keychainService(link)).toBe(keychainService(a));
    }
  });

  it("A04-F2 legacy un-namespaced entries migrate only into the default data dir; other dirs leave them alone", async () => {
    const keyring = new MemoryKeyring();
    keyring.set(LEGACY_KEYCHAIN_SERVICE, "search:serper", KEY_PRIMARY);
    keyring.set(LEGACY_KEYCHAIN_SERVICE, "not-a-slot", "foreign");
    const defaultDir = tmp("cf-a04-default-");
    const otherDir = tmp("cf-a04-other-");
    // a non-default data dir: no migration, the legacy entry stays where it is
    const other = await createApp({
      dataDir: otherDir,
      access: "write",
      test: { keyring, defaultDataDir: defaultDir },
    });
    expect((await other.settings.view()).secrets["search:serper"]?.present).toBe(false);
    await other.close();
    expect(keyring.entries.get(`${LEGACY_KEYCHAIN_SERVICE}\nsearch:serper`)).toBe(KEY_PRIMARY);
    // the default data dir: copied, verified, then removed from the legacy service (foreign accounts untouched)
    const def = await createApp({
      dataDir: defaultDir,
      access: "write",
      test: { keyring, defaultDataDir: defaultDir },
    });
    expect((await def.settings.view()).secrets["search:serper"]?.present).toBe(true);
    expect(def.redactor.redact(`key=${KEY_PRIMARY}`)).not.toContain(KEY_PRIMARY);
    await def.close();
    expect(keyring.entries.get(`${keychainService(defaultDir)}\nsearch:serper`)).toBe(KEY_PRIMARY);
    expect(keyring.entries.has(`${LEGACY_KEYCHAIN_SERVICE}\nsearch:serper`)).toBe(false);
    expect(keyring.entries.get(`${LEGACY_KEYCHAIN_SERVICE}\nnot-a-slot`)).toBe("foreign");
    // a slot the new namespace already holds is never overwritten by a legacy value
    keyring.set(LEGACY_KEYCHAIN_SERVICE, "search:serper", "OLDER-LEGACY-VALUE");
    const again = await createApp({
      dataDir: defaultDir,
      access: "write",
      test: { keyring, defaultDataDir: defaultDir },
    });
    await again.close();
    expect(keyring.entries.get(`${keychainService(defaultDir)}\nsearch:serper`)).toBe(KEY_PRIMARY);
  });
});

describe('A04 F3 a non-persistent keyring (Linux kernel keyring) is "keychain unavailable" (D047)', () => {
  it("A04-F3 injected keyutils descriptor: probe fails, store unavailable with the opt-in message, nothing written", async () => {
    const keyring = new DescribedKeyring({ store: "keyutils", persistent: false });
    const dataDir = tmp("cf-a04-keyutils-");
    expect(probeKeychain(keyring, keychainService(dataDir))).toBe(false);
    const s = openSecretStore({ backend: "auto", dataDir, keyring });
    expect(s).toBeInstanceOf(UnavailableSecretStore);
    await expect(s.set("llm:anthropic", "x")).rejects.toMatchObject({
      kind: "config_error",
      message: keychainUnavailableMessage(path.join(dataDir, "secrets.json")),
    });
    expect(openSecretStore({ backend: "keychain", dataDir, keyring })).toBeInstanceOf(UnavailableSecretStore);
    expect(keyring.calls).toEqual([]); // not even the probe's throw-away entry reached the volatile store
    // the same in-memory keyring described as persistent is a working keychain (negative control)
    const ok = new DescribedKeyring({ store: "secret-service", persistent: true });
    expect(openSecretStore({ backend: "auto", dataDir, keyring: ok })).toBeInstanceOf(KeychainSecretStore);
  });

  it("A04-F3 probe ok but list fails (keyutils behind a Secret-Service-only search): unavailable too", () => {
    const keyring = new NoListKeyring();
    const dataDir = tmp("cf-a04-nolist-");
    expect(openSecretStore({ backend: "auto", dataDir, keyring })).toBeInstanceOf(UnavailableSecretStore);
    expect(keyring.entries.size).toBe(0); // the probe cleaned up after itself
  });

  it("A04-F3 CLI: `secret set` never prints Stored on a non-persistent keyring; status agrees (unavailable)", async () => {
    const keyring = new DescribedKeyring({ store: "keyutils", persistent: false });
    const h = new CliHarness({ keyring });
    try {
      const st = (await h.ok(["secret", "status", "--json"])).json<{ active: string; error: string }>();
      expect(st.active).toBe("unavailable");
      expect(st.error).toBe(keychainUnavailableMessage(path.join(h.dir, "secrets.json")));
      const set = await h.run(["secret", "set", "llm:anthropic"], { stdin: "sk-ant-api03-SENTINEL-abcdef\n" });
      expect(set.code).toBe(3);
      expect(set.out).not.toContain("Stored");
      expect(set.err).toContain("OS keychain unavailable — choose 'Store keys in a file'");
      expect(keyring.entries.size).toBe(0);
      expect(existsSync(path.join(h.dir, "secrets.json"))).toBe(false);
    } finally {
      await h.dispose();
    }
  });

  it("A04-F3 the production backend pins Linux entries to the Secret Service and describes a persistent store", () => {
    expect(napiEntryOptions("linux")).toEqual({ linux: { store: "secret-service" } });
    expect(napiEntryOptions("darwin")).toBeUndefined();
    expect(napiEntryOptions("win32")).toBeUndefined();
    expect(napiDescriptor("linux")).toEqual({ store: "secret-service", persistent: true });
    expect(napiDescriptor("darwin").persistent).toBe(true);
  });
});
