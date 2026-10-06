// MS12 exit gate (part 3): the secret backends of spec-M17 — T-SEC-05, T-SEC-06 and T-KIT-03 (SecretStore contract
// on the keychain store and the file store). The developer's real keychain is never touched: the keychain store runs
// over an in-memory `KeyringBackend`; the run against the real OS keychain (service `customer-finder-test-<uuid>`,
// cleaned up) is opt-in with CF_TEST_REAL_KEYCHAIN=1, because CI's Linux runners have no Secret Service and a
// developer machine's keychain must not receive test entries (docs/BUILD-LOG.md MS12).
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FileSecretStore,
  fileBackendFixIt,
  KeychainSecretStore,
  type KeyringBackend,
  keychainService,
  keychainUnavailableMessage,
  moveSecrets,
  napiKeyring,
  openSecretStore,
  probeKeychain,
  UnavailableSecretStore,
} from "../../src/adapters/secrets/index.js";
import { isServiceError, type ServiceError } from "../../src/domain/model/index.js";
import { secretStoreContract } from "../contract/secret-store.js";

/** In-memory keychain (records every call so tests can see what reached it). */
class MemoryKeyring implements KeyringBackend {
  readonly entries = new Map<string, string>();
  readonly calls: string[] = [];
  get(service: string, account: string): string | null {
    this.calls.push(`get ${account}`);
    return this.entries.get(`${service}\n${account}`) ?? null;
  }
  set(service: string, account: string, value: string): void {
    this.calls.push(`set ${account}`);
    this.entries.set(`${service}\n${account}`, value);
  }
  delete(service: string, account: string): boolean {
    this.calls.push(`delete ${account}`);
    return this.entries.delete(`${service}\n${account}`);
  }
  accounts(service: string): string[] {
    return [...this.entries.keys()].filter((k) => k.startsWith(`${service}\n`)).map((k) => k.split("\n")[1] as string);
  }
}

class BrokenKeyring implements KeyringBackend {
  get(): string | null {
    throw new Error("org.freedesktop.DBus.Error.ServiceUnknown: no Secret Service");
  }
  set(): void {
    throw new Error("org.freedesktop.DBus.Error.ServiceUnknown: no Secret Service");
  }
  delete(): boolean {
    throw new Error("org.freedesktop.DBus.Error.ServiceUnknown: no Secret Service");
  }
  accounts(): string[] {
    throw new Error("org.freedesktop.DBus.Error.ServiceUnknown: no Secret Service");
  }
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempDataDir(): string {
  const root = mkdtempSync(path.join(tmpdir(), "cf-secrets-"));
  dirs.push(root);
  return path.join(root, "data");
}
const POSIX = process.platform !== "win32";
const mode = (p: string) => statSync(p).mode & 0o777;

async function rejection(p: Promise<unknown>): Promise<ServiceError> {
  try {
    await p;
  } catch (e) {
    if (isServiceError(e)) return e;
    throw e;
  }
  throw new Error("expected a rejection");
}

describe("secret backends (MS12)", () => {
  secretStoreContract(
    "KeychainSecretStore (in-memory keyring)",
    () => new KeychainSecretStore({ keyring: new MemoryKeyring(), service: "customer-finder:test" }),
  );
  secretStoreContract("FileSecretStore (temp data dir)", () => new FileSecretStore({ dataDir: tempDataDir() }));

  describe.skipIf(process.env.CF_TEST_REAL_KEYCHAIN !== "1")(
    "real OS keychain (opt-in: CF_TEST_REAL_KEYCHAIN=1)",
    () => {
      const service = `customer-finder-test-${randomUUID()}`;
      afterEach(() => {
        for (const a of napiKeyring.accounts(service)) napiKeyring.delete(service, a);
      });
      secretStoreContract(
        "KeychainSecretStore (OS keychain, throw-away service)",
        () => new KeychainSecretStore({ service }),
      );
      it("T-SEC-05 the probe succeeds against the OS keychain", () => {
        expect(probeKeychain(napiKeyring, service)).toBe(true);
      });
    },
  );

  it("T-SEC-05 keychain backend: set/get/delete under service customer-finder:<data-dir hash> (A04), account = slot; probe cleans up", async () => {
    const k = new MemoryKeyring();
    const dataDir = tempDataDir();
    const s = openSecretStore({ backend: "auto", dataDir, keyring: k });
    expect(s).toBeInstanceOf(KeychainSecretStore);
    expect(k.entries.size).toBe(0); // the probe's throw-away entry is gone
    await s.set("search:serper", "serper-SENTINEL-0002");
    expect(keychainService(dataDir)).toMatch(/^customer-finder:[0-9a-f]{16}$/);
    expect([...k.entries.keys()]).toEqual([`${keychainService(dataDir)}\nsearch:serper`]);
    expect(await s.get("search:serper")).toBe("serper-SENTINEL-0002");
    k.set(keychainService(dataDir), "probe-left-over", "x"); // foreign accounts are never listed as slots
    expect(await s.list()).toEqual(["search:serper"]);
    await s.delete("search:serper");
    expect(await s.get("search:serper")).toBeNull();
    await expect(s.get("bogus" as never)).rejects.toMatchObject({ kind: "validation" });
  });

  it("T-SEC-05 file backend: file 0600 in a 0700 dir, atomic write, a 0644 file refused with a fix-it", async () => {
    const dataDir = tempDataDir();
    const s = openSecretStore({ backend: "file", dataDir, keyring: new BrokenKeyring() });
    expect(s).toBeInstanceOf(FileSecretStore);
    await s.set("llm:anthropic", "sk-SENTINEL-0001");
    await s.set("search:serpapi", "serpapi-SENTINEL-0003");
    const file = path.join(dataDir, "secrets.json");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      version: 1,
      secrets: { "llm:anthropic": "sk-SENTINEL-0001", "search:serpapi": "serpapi-SENTINEL-0003" },
    });
    expect(readdirSync(dataDir)).toEqual(["secrets.json"]); // no temp file left behind
    if (POSIX) {
      expect([mode(file), mode(dataDir)]).toEqual([0o600, 0o700]);
      chmodSync(file, 0o644);
      const e = await rejection(s.get("llm:anthropic"));
      expect([e.kind, e.message]).toEqual(["config_error", fileBackendFixIt(file)]);
      expect(e.message).not.toContain("SENTINEL");
      await expect(s.set("llm:openai", "x")).rejects.toMatchObject({ kind: "config_error" });
      chmodSync(file, 0o600);
    }
    writeFileSync(file, "not json", { mode: 0o600 });
    if (POSIX) chmodSync(file, 0o600);
    expect((await rejection(s.list())).kind).toBe("config_error");
  });

  it("T-SEC-05 backend switch moves every secret and deletes it from the old backend (both directions)", async () => {
    const k = new MemoryKeyring();
    const keychain = new KeychainSecretStore({ keyring: k, service: "customer-finder:test" });
    const file = new FileSecretStore({ dataDir: tempDataDir() });
    await keychain.set("llm:anthropic", "sk-SENTINEL-0001");
    await keychain.set("search:serper", "serper-SENTINEL-0002");
    expect(await moveSecrets(keychain, file)).toEqual({ moved: ["llm:anthropic", "search:serper"] });
    expect([await keychain.list(), await file.list()]).toEqual([[], ["llm:anthropic", "search:serper"]]);
    expect(k.entries.size).toBe(0);
    await moveSecrets(file, keychain);
    expect([await keychain.list(), await file.list()]).toEqual([["llm:anthropic", "search:serper"], []]);
    expect(await keychain.get("search:serper")).toBe("serper-SENTINEL-0002");
    // a failing target leaves the source untouched
    const broken = new KeychainSecretStore({ keyring: new BrokenKeyring(), service: "customer-finder:test" });
    await expect(moveSecrets(keychain, broken)).rejects.toMatchObject({ kind: "config_error" });
    expect(await keychain.list()).toEqual(["llm:anthropic", "search:serper"]);
  });

  it("T-SEC-06 no keychain (probe failure injected, backend auto): config_error with the opt-in instruction; no file", async () => {
    const dataDir = tempDataDir();
    const s = openSecretStore({ backend: "auto", dataDir, keyring: new BrokenKeyring() });
    expect(s).toBeInstanceOf(UnavailableSecretStore);
    const file = path.join(dataDir, "secrets.json");
    const expected = keychainUnavailableMessage(file);
    expect(expected).toBe(
      `OS keychain unavailable — choose 'Store keys in a file' to keep them unencrypted in ${file}`,
    );
    for (const op of [
      s.set("llm:anthropic", "sk-SENTINEL-0001"),
      s.get("llm:anthropic"),
      s.delete("llm:anthropic"),
      s.list(),
    ]) {
      const e = await rejection(op);
      expect([e.kind, e.message]).toEqual(["config_error", expected]);
    }
    expect(existsSync(dataDir)).toBe(false); // nothing written, not even the directory
    // an explicit "keychain" choice without a keychain behaves the same
    expect(openSecretStore({ backend: "keychain", dataDir, keyring: new BrokenKeyring() })).toBeInstanceOf(
      UnavailableSecretStore,
    );
    // a probe whose read-back does not match also fails
    const liar: KeyringBackend = {
      ...new MemoryKeyring(),
      get: () => "other",
      set: () => {},
      delete: () => true,
      accounts: () => [],
    };
    expect(probeKeychain(liar)).toBe(false);
  });

  it("keychain errors name the operation, never the value", async () => {
    const s = new KeychainSecretStore({ keyring: new BrokenKeyring(), service: "customer-finder:test" });
    const e = await rejection(s.set("llm:anthropic", "sk-SENTINEL-0001"));
    expect(e.kind).toBe("config_error");
    expect(e.message).toMatch(/^OS keychain write failed: /);
    expect(e.message).not.toContain("SENTINEL");
  });
});
