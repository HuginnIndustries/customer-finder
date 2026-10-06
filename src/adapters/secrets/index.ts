// spec-M17 adapters/secrets — the `SecretStore` backends (spec-R015, R021, R022; PH3, PH4; D031): the OS keychain
// through @napi-rs/keyring (service `customer-finder`, account = slot) or, only after the user's explicit choice, a
// plaintext `secrets.json` written atomically with mode 0600 in a 0700 data directory (a group/other-readable file is
// refused on POSIX). Backend `auto` probes the keychain with a throw-away entry; when the probe fails every secret
// operation fails with `config_error` and nothing is written to disk. Values never appear in errors.
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { Entry, findCredentials } from "@napi-rs/keyring";
import { ServiceError } from "../../domain/model/index.js";
import type { SecretSlot, SecretStore } from "../../ports/secrets.js";

export const KEYCHAIN_SERVICE = "customer-finder";
export const SECRETS_FILE = "secrets.json";
const SLOT_RE = /^(llm|search):[a-z0-9_]{1,40}$/;

export function isSecretSlot(s: string): s is SecretSlot {
  return SLOT_RE.test(s);
}

function slotOrThrow(slot: string): SecretSlot {
  if (!isSecretSlot(slot)) throw new ServiceError("validation", `Unknown secret slot ${JSON.stringify(slot)}`);
  return slot;
}

/** The minimal keychain surface the store needs; production = @napi-rs/keyring, tests inject an in-memory one. */
export interface KeyringBackend {
  get(service: string, account: string): string | null;
  set(service: string, account: string, value: string): void;
  /** true when something was deleted. */
  delete(service: string, account: string): boolean;
  accounts(service: string): string[];
}

export const napiKeyring: KeyringBackend = {
  get: (service, account) => new Entry(service, account).getPassword() ?? null,
  set: (service, account, value) => new Entry(service, account).setPassword(value),
  delete: (service, account) => new Entry(service, account).deletePassword(),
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

  constructor(opts: { keyring?: KeyringBackend; service?: string } = {}) {
    this.#k = opts.keyring ?? napiKeyring;
    this.#service = opts.service ?? KEYCHAIN_SERVICE;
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

/** Set / get / delete of a throw-away entry (spec-R021). Never throws. */
export function probeKeychain(keyring: KeyringBackend = napiKeyring, service = KEYCHAIN_SERVICE): boolean {
  const account = `probe-${randomUUID()}`;
  const value = randomUUID();
  try {
    keyring.set(service, account, value);
    const ok = keyring.get(service, account) === value;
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
  const service = opts.service ?? KEYCHAIN_SERVICE;
  if (!probeKeychain(keyring, service)) return new UnavailableSecretStore(path.join(opts.dataDir, SECRETS_FILE));
  return new KeychainSecretStore({ keyring, service });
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
