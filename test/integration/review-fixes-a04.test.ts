// Amendment A04 (code review @eef5614, orchestrator ruling D047): regression tests for the majors F1–F3 and the
// testable minors. F4 (complete-linkage grouping) lives in test/unit/d046-proximity.test.ts. Loopback servers and
// in-memory keyrings only: never the internet, never the developer's OS keychain or kernel keyring.
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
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
import { classifyIp, configuredEndpointProblem } from "../../src/domain/ip-policy/index.js";
import { MAX_SESSIONS, SESSION_IDLE_MS, SESSION_MAX_AGE_MS, SessionStore } from "../../src/server/session.js";
import { UPLOAD_MAX_AGE_MS, UploadRegistry } from "../../src/server/uploads.js";
import { validateConfig, validateStoredConfig } from "../../src/services/settings/config.js";
import { CliHarness } from "../testkit/cli.js";
import { MemoryKeyring } from "../testkit/memory-keyring.js";
import { raw, ServerHarness } from "../testkit/server.js";

/** Temp dirs made by this file; removed after the file's tests (they used to be left behind). */
const tmpDirs: string[] = [];
const tmp = (prefix: string) => {
  const d = mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
};
afterAll(() => {
  // best effort: a failed removal (e.g. a handle left open by an already failing test on Windows) must not hide that
  // test's own error or skip the remaining dirs
  for (const d of tmpDirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (e) {
      console.warn(`could not remove temp dir ${d}: ${(e as Error).message}`);
    }
  }
});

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

describe("A04 minors (D047)", () => {
  it("A04-F5 IPv4-compatible ::/96 addresses are non-public (::127.0.0.1, ::a00:1, ::8.8.8.8)", () => {
    for (const ip of ["::7f00:1", "::a00:1", "::a9fe:a9fe", "::808:808", "[::7f00:1]"]) {
      expect(classifyIp(ip), ip).toEqual({ public: false, reason: "IPv4-compatible (deprecated) (::/96)" });
    }
    // the dotted textual form is read as IPv4-mapped by ipaddr.js and refused by that rule
    expect(classifyIp("::127.0.0.1").public).toBe(false);
    expect(classifyIp("::").reason).toBe("unspecified (::/128)");
    expect(classifyIp("::1").reason).toBe("loopback (::1/128)");
    // negative controls: mapped public IPv4 and ordinary global IPv6 stay public
    expect(classifyIp("::ffff:93.184.215.14").public).toBe(true);
    expect(classifyIp("2606:2800:21f:cb07:6820:80da:af6b:8b2c").public).toBe(true);
  });

  it("A04-F13 sessions expire after 12 h idle or 7 days in total; at most 32 are kept (LRU evicted)", () => {
    let now = 1_000_000;
    const st = new SessionStore({ now: () => now });
    const login = () => {
      const r = st.launch(st.launchToken);
      if (r.kind !== "ok") throw new Error(r.kind);
      return r.session;
    };
    const a = login();
    now += SESSION_IDLE_MS - 1;
    expect(st.get(a.id)?.id).toBe(a.id); // touched: idle clock restarts
    now += SESSION_IDLE_MS - 1;
    expect(st.get(a.id)?.id).toBe(a.id);
    now += SESSION_IDLE_MS + 1;
    expect(st.get(a.id)).toBeNull(); // idle too long
    const b = login();
    for (let t = 0; t < SESSION_MAX_AGE_MS; t += SESSION_IDLE_MS / 2) {
      now += SESSION_IDLE_MS / 2;
      if (t + SESSION_IDLE_MS / 2 < SESSION_MAX_AGE_MS) expect(st.get(b.id)?.id).toBe(b.id);
    }
    now += 1;
    expect(st.get(b.id)).toBeNull(); // absolute limit even when active
    const first = login();
    now += 1;
    const others = Array.from({ length: MAX_SESSIONS - 1 }, () => {
      now += 1;
      return login();
    });
    now += 1;
    expect(st.get(first.id)?.id).toBe(first.id); // the oldest is now the most recently used
    login();
    expect(st.size).toBe(MAX_SESSIONS);
    expect(st.get(first.id)?.id).toBe(first.id);
    expect(st.get((others[0] as { id: string }).id)).toBeNull(); // the least recently used went
  });

  it("A04-F7 uploads expire after 24 h in a running server: registry entry + file, and stray old files in imports/", () => {
    let now = Date.now();
    const dir = tmp("cf-a04-imports-");
    const reg = new UploadRegistry({ dir, now: () => now });
    const f = path.join(dir, "u1.csv");
    writeFileSync(f, "a,b\n");
    reg.set("u1", { path: f, fileName: "list.csv" });
    now += UPLOAD_MAX_AGE_MS - 1000;
    expect(reg.get("u1")?.path).toBe(f);
    now += 2000;
    expect(reg.get("u1")).toBeNull();
    expect(existsSync(f)).toBe(false);
    // prune(): stray files older than 24 h go, fresh ones stay
    now = Date.now();
    const stray = path.join(dir, "stray.csv");
    const fresh = path.join(dir, "fresh.csv");
    writeFileSync(stray, "x");
    writeFileSync(fresh, "y");
    const old = (now - UPLOAD_MAX_AGE_MS - 60_000) / 1000;
    utimesSync(stray, old, old);
    reg.prune();
    expect([existsSync(stray), existsSync(fresh)]).toEqual([false, true]);
  });

  it("A04-F7 server: an upload older than 24 h is 404 on commit and its file is gone", async () => {
    let now = Date.now();
    const s = new ServerHarness();
    try {
      await s.start({ now: () => now });
      await s.login();
      const up = await raw(s.port, {
        method: "POST",
        path: "/api/v1/imports/csv",
        headers: { cookie: s.cookie, "x-csrf-token": s.csrf, "content-type": "text/csv", "x-file-name": "l.csv" },
        body: "Organization,City,State\r\nOrg 1,Emporia,KS\r\n",
      });
      expect(up.status, up.text).toBe(200);
      const { uploadId } = up.json<{ uploadId: string }>();
      const file = path.join(s.app.paths.imports, `${uploadId}.csv`);
      expect(existsSync(file)).toBe(true);
      now += UPLOAD_MAX_AGE_MS + 60_000;
      await s.login(); // the old session has expired meanwhile (12 h idle)
      const r = await s.api("POST", `/api/v1/imports/csv/${uploadId}/commit`, { mapping: { name: "Organization" } });
      expect(r.status).toBe(404);
      expect(existsSync(file)).toBe(false);
    } finally {
      await s.dispose();
    }
  });

  it("A04-F10 configured endpoints at save: http only for loopback/LAN; link-local and metadata refused", async () => {
    const ok = [
      "https://overpass.example.org/api/interpreter",
      "http://localhost:11434",
      "http://127.0.0.1:8080/api/interpreter",
      "http://192.168.1.20:12345",
      "http://nas.local/osm",
      "http://[fd00::5]:8080",
    ];
    for (const u of ok) expect(configuredEndpointProblem(u), u).toBeNull();
    const refused: [string, RegExp][] = [
      ["http://example.com/api/interpreter", /http:\/\/ is allowed only for a loopback or LAN host/],
      ["http://93.184.215.14/", /http:\/\/ is allowed only/],
      ["http://169.254.169.254/latest/meta-data", /Link-local and cloud-metadata/],
      ["https://169.254.169.254/", /Link-local and cloud-metadata/],
      ["https://[fe80::1]/", /Link-local and cloud-metadata/],
      ["http://100.100.100.200/", /Link-local and cloud-metadata/],
      ["https://[fd00:ec2::254]/", /Link-local and cloud-metadata/],
      ["https://user:pw@example.com/", /Not a valid http\(s\) URL \(userinfo\)/],
    ];
    for (const [u, why] of refused) expect(configuredEndpointProblem(u), u).toMatch(why);

    // through the real save paths of the server
    const s = new ServerHarness();
    try {
      await s.start();
      await s.login();
      const ovp = await s.api("PUT", "/api/v1/sources/overpass", {
        mode: "custom",
        endpoint: "http://example.com/api",
      });
      expect(ovp.status).toBe(422);
      const cfg = await s.api("PUT", "/api/v1/config", { osm: { extract: { baseUrl: "http://example.com" } } });
      expect(cfg.status).toBe(422);
      const meta = await s.api("PUT", "/api/v1/config", { location: { nominatimEndpoint: "http://169.254.169.254/" } });
      expect(meta.status).toBe(422);
      const lan = await s.api("PUT", "/api/v1/config", { osm: { extract: { baseUrl: "http://192.168.1.20:8000" } } });
      expect(lan.status, lan.text).toBe(200);
    } finally {
      await s.dispose();
    }

    // a config stored before A04 still loads (the rule applies at the next save; `config validate` reports it)
    const stored = { osm: { extract: { baseUrl: "http://example.com" } } };
    expect(validateStoredConfig(stored).ok).toBe(true);
    expect(validateConfig(stored).ok).toBe(false);
  });
});
