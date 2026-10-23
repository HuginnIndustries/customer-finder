// spec-M17 adapters/secrets — the `SecretStore` backends (spec-R015, R021, R022; PH3, PH4; D031): the OS keychain
// through @napi-rs/keyring (service `customer-finder:<hash of the resolved data dir>`, account = slot — D047 F2: each
// data directory owns its own namespace; on Linux pinned to the Secret Service, never the volatile kernel keyring —
// D047 F3) or, only after the user's explicit choice, a
// plaintext `secrets.json` written atomically with mode 0600 in a 0700 data directory (a group/other-readable file is
// refused on POSIX). Backend `auto` probes the keychain with a throw-away entry; when the probe fails every secret
// operation fails with `config_error` and nothing is written to disk. Values never appear in errors.
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { Entry, type EntryOptions, findCredentials } from "@napi-rs/keyring";
import { ServiceError } from "../../domain/model/index.js";
import type { SecretSlot, SecretStore } from "../../ports/secrets.js";

/** The pre-A04 service shared by every data directory; read only by the default data dir's one-time migration. */
export const LEGACY_KEYCHAIN_SERVICE = "customer-finder";
export const KEYCHAIN_SERVICE_PREFIX = "customer-finder:";

/**
 * The keychain service of one data directory (D047 F2): `customer-finder:` + the first 16 hex digits of the SHA-256
 * of the resolved directory (symlinks resolved when it exists; case-folded on Windows), so a scratch
 * `CUSTOMER_FINDER_HOME` never sees, moves or deletes another directory's keys.
 */
export function keychainService(dataDir: string, platform: NodeJS.Platform = process.platform): string {
  let resolved = path.resolve(dataDir);
  try {
    resolved = realpathSync.native(resolved);
  } catch {
    // not created yet: the plain resolved path
  }
  if (platform === "win32") resolved = resolved.toLowerCase();
  return `${KEYCHAIN_SERVICE_PREFIX}${createHash("sha256").update(resolved, "utf8").digest("hex").slice(0, 16)}`;
}
export const SECRETS_FILE = "secrets.json";
const SLOT_RE = /^(llm|search):[a-z0-9_]{1,40}$/;

export function isSecretSlot(s: string): s is SecretSlot {
  return SLOT_RE.test(s);
}

function slotOrThrow(slot: string): SecretSlot {
  if (!isSecretSlot(slot)) throw new ServiceError("validation", `Unknown secret slot ${JSON.stringify(slot)}`);
  return slot;
}

/** What a keyring backend really stores into (D047 F3). */
export interface KeyringDescriptor {
  /** e.g. `secret-service`, `keyutils`, `macos-keychain`, `windows-credential-manager`, `memory`. */
  store: string;
  /** false for stores that lose entries on reboot / expiry (the Linux kernel keyring): treated as unavailable. */
  persistent: boolean;
}

/** The minimal keychain surface the store needs; production = @napi-rs/keyring, tests inject an in-memory one. */
export interface KeyringBackend {
  /** The store behind this backend; absent = persistent. A non-persistent store is never used (D047 F3). */
  describe?(): KeyringDescriptor;
  get(service: string, account: string): string | null;
  set(service: string, account: string, value: string): void;
  /** true when something was deleted. */
  delete(service: string, account: string): boolean;
  accounts(service: string): string[];
}

/**
 * Entry options of the production backend: on Linux the entry is pinned to the Secret Service, so a machine without
 * one fails (→ "keychain unavailable") instead of silently falling back to the volatile kernel keyring (D047 F3).
 */
export function napiEntryOptions(platform: NodeJS.Platform = process.platform): EntryOptions | undefined {
  return platform === "linux" ? { linux: { store: "secret-service" } } : undefined;
}

export function napiDescriptor(platform: NodeJS.Platform = process.platform): KeyringDescriptor {
  const store =
    platform === "linux"
      ? "secret-service"
      : platform === "darwin"
        ? "macos-keychain"
        : platform === "win32"
          ? "windows-credential-manager"
          : "platform-default";
  return { store, persistent: true };
}

const entry = (service: string, account: string) => new Entry(service, account, napiEntryOptions());

export const napiKeyring: KeyringBackend = {
  describe: () => napiDescriptor(),
  get: (service, account) => entry(service, account).getPassword() ?? null,
  set: (service, account, value) => entry(service, account).setPassword(value),
  delete: (service, account) => entry(service, account).deletePassword(),
  accounts: (service) => findCredentials(service).map((c) => c.account),
};

function keychainError(op: string, e: unknown): ServiceError {
  // the backend's own message, never the value (no value is part of these calls' messages)
  const why = e instanceof Error ? e.message : String(e);
  return new ServiceError("config_error", `OS keychain ${op} failed: ${why}`);
}

export class KeychainSecretStore implements SecretStore {
  readonly backend = "keychain" as const;
  readonly #k: KeyringBackend;
  readonly #service: string;

  constructor(opts: { keyring?: KeyringBackend; service: string }) {
    this.#k = opts.keyring ?? napiKeyring;
    this.#service = opts.service;
  }

  get service(): string {
    return this.#service;
  }

  async get(slot: SecretSlot): Promise<string | null> {
    slotOrThrow(slot);
    try {
      return this.#k.get(this.#service, slot);
    } catch (e) {
      throw keychainError("read", e);
    }
  }

  async set(slot: SecretSlot, value: string): Promise<void> {
    slotOrThrow(slot);
    if (value === "") throw new ServiceError("validation", "A secret cannot be empty");
    try {
      this.#k.set(this.#service, slot, value);
    } catch (e) {
      throw keychainError("write", e);
    }
  }

  async delete(slot: SecretSlot): Promise<void> {
    slotOrThrow(slot);
    try {
      this.#k.delete(this.#service, slot);
    } catch (e) {
      throw keychainError("delete", e);
    }
  }

  async list(): Promise<SecretSlot[]> {
    try {
      return [...new Set(this.#k.accounts(this.#service).filter(isSecretSlot))].sort();
    } catch (e) {
      throw keychainError("list", e);
    }
  }
}

/**
 * spec-R021 probe, never throws: the backend must describe a persistent store (D047 F3 — the Linux kernel keyring is
 * not one), and set / get / list / delete of a throw-away entry must all work (a store that can write but not list,
 * e.g. keyutils behind a Secret-Service-only `findCredentials`, is unavailable too).
 */
export function probeKeychain(keyring: KeyringBackend = napiKeyring, service = LEGACY_KEYCHAIN_SERVICE): boolean {
  try {
    if (keyring.describe && keyring.describe().persistent !== true) return false;
  } catch {
    return false;
  }
  const account = `probe-${randomUUID()}`;
  const value = randomUUID();
  try {
    keyring.set(service, account, value);
    const ok = keyring.get(service, account) === value && keyring.accounts(service).includes(account);
    keyring.delete(service, account);
    return ok;
  } catch {
    try {
      keyring.delete(service, account);
    } catch {
      // nothing more to clean up
    }
    return false;
  }
}

const POSIX = process.platform !== "win32";

export function fileBackendFixIt(file: string): string {
  return `The secrets file ${file} is readable by other users — run: chmod 600 "${file}"`;
}

/** Plaintext `secrets.json` (explicit opt-in only; disclosed as unencrypted at rest). */
export class FileSecretStore implements SecretStore {
  readonly backend = "file" as const;
  readonly file: string;
  readonly #dir: string;

  constructor(opts: { dataDir: string }) {
    this.#dir = opts.dataDir;
    this.file = path.join(opts.dataDir, SECRETS_FILE);
  }

  #read(): Record<string, string> {
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(this.file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw new ServiceError("config_error", `Cannot read ${this.file}: ${(e as Error).message}`);
    }
    if (POSIX && (st.mode & 0o077) !== 0) throw new ServiceError("config_error", fileBackendFixIt(this.file));
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.file, "utf8"));
    } catch {
      throw new ServiceError("config_error", `${this.file} is not valid JSON — fix or remove it`);
    }
    const secrets = (parsed as { secrets?: unknown })?.secrets;
    if (!secrets || typeof secrets !== "object" || Array.isArray(secrets)) {
      throw new ServiceError("config_error", `${this.file} has an unexpected layout`);
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(secrets)) if (isSecretSlot(k) && typeof v === "string") out[k] = v;
    return out;
  }

  /** Temp file (0600, exclusive) + fsync + rename in the 0700 data directory. */
  #write(values: Record<string, string>): void {
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    if (POSIX) chmodSync(this.#dir, 0o700);
    const tmp = path.join(this.#dir, `.${SECRETS_FILE}.${randomUUID()}.tmp`);
    const sorted = Object.fromEntries(Object.entries(values).sort(([a], [b]) => a.localeCompare(b)));
    const fd = openSync(tmp, "wx", 0o600);
    try {
      writeSync(fd, `${JSON.stringify({ version: 1, secrets: sorted }, null, 2)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      if (POSIX) chmodSync(tmp, 0o600);
      renameSync(tmp, this.file);
    } catch (e) {
      try {
        unlinkSync(tmp);
      } catch {
        // already gone
      }
      throw new ServiceError("config_error", `Cannot write ${this.file}: ${(e as Error).message}`);
    }
  }

  async get(slot: SecretSlot): Promise<string | null> {
    slotOrThrow(slot);
    return this.#read()[slot] ?? null;
  }

  async set(slot: SecretSlot, value: string): Promise<void> {
    slotOrThrow(slot);
    if (value === "") throw new ServiceError("validation", "A secret cannot be empty");
    const all = this.#read();
    all[slot] = value;
    this.#write(all);
  }

  async delete(slot: SecretSlot): Promise<void> {
    slotOrThrow(slot);
    const all = this.#read();
    if (!(slot in all)) return;
    delete all[slot];
    this.#write(all);
  }

  async list(): Promise<SecretSlot[]> {
    return Object.keys(this.#read()).filter(isSecretSlot).sort();
  }
}

export function keychainUnavailableMessage(file: string): string {
  return `OS keychain unavailable — choose 'Store keys in a file' to keep them unencrypted in ${file}`;
}

/** Backend `auto` without a working keychain: every operation is a `config_error` with the opt-in instruction. */
export class UnavailableSecretStore implements SecretStore {
  readonly backend = "keychain" as const;
  readonly message: string;
  constructor(file: string) {
    this.message = keychainUnavailableMessage(file);
  }
  #fail(): never {
    throw new ServiceError("config_error", this.message);
  }
  async get(_slot: SecretSlot): Promise<string | null> {
    this.#fail();
  }
  async set(_slot: SecretSlot, _value: string): Promise<void> {
    this.#fail();
  }
  async delete(_slot: SecretSlot): Promise<void> {
    this.#fail();
  }
  async list(): Promise<SecretSlot[]> {
    this.#fail();
  }
}

export type SecretBackendChoice = "auto" | "keychain" | "file";

/**
 * Opens the configured backend (spec-R021): `file` only on that explicit choice; `auto` and `keychain` use the OS
 * keychain when the probe succeeds, else an `UnavailableSecretStore` (no file is ever created implicitly).
 */
export function openSecretStore(opts: {
  backend: SecretBackendChoice;
  dataDir: string;
  keyring?: KeyringBackend;
  service?: string;
}): SecretStore {
  if (opts.backend === "file") return new FileSecretStore({ dataDir: opts.dataDir });
  const keyring = opts.keyring ?? napiKeyring;
  const service = opts.service ?? keychainService(opts.dataDir);
  if (!probeKeychain(keyring, service)) return new UnavailableSecretStore(path.join(opts.dataDir, SECRETS_FILE));
  return new KeychainSecretStore({ keyring, service });
}

/**
 * One-time migration of the pre-A04 shared namespace (D047 F2), run only for the default data directory: every slot
 * of the legacy service that the new service does not hold yet is copied, verified and then deleted from the legacy
 * service. Slots the new service already holds are left alone in both places. Returns the migrated slots.
 */
export function migrateLegacyKeychain(keyring: KeyringBackend, toService: string): SecretSlot[] {
  if (toService === LEGACY_KEYCHAIN_SERVICE) return [];
  const moved: SecretSlot[] = [];
  for (const account of [...new Set(keyring.accounts(LEGACY_KEYCHAIN_SERVICE))].sort()) {
    if (!isSecretSlot(account)) continue;
    const value = keyring.get(LEGACY_KEYCHAIN_SERVICE, account);
    if (value === null || keyring.get(toService, account) !== null) continue;
    keyring.set(toService, account, value);
    if (keyring.get(toService, account) !== value) continue;
    keyring.delete(LEGACY_KEYCHAIN_SERVICE, account);
    moved.push(account);
  }
  return moved;
}

/**
 * Backend switch (spec-R022): copies every secret to the new backend, verifies each copy, then deletes it from the
 * old one. A failure before the deletions leaves the old backend intact.
 */
export async function moveSecrets(from: SecretStore, to: SecretStore): Promise<{ moved: SecretSlot[] }> {
  const slots = await from.list();
  const values = new Map<SecretSlot, string>();
  for (const s of slots) {
    const v = await from.get(s);
    if (v !== null) values.set(s, v);
  }
  for (const [s, v] of values) await to.set(s, v);
  for (const [s, v] of values) {
    if ((await to.get(s)) !== v)
      throw new ServiceError("config_error", `Moving the secret ${s} failed; nothing was deleted`);
  }
  for (const s of values.keys()) await from.delete(s);
  return { moved: [...values.keys()] };
}
