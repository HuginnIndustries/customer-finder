// In-memory keychain backends for tests (spec-M36): never the developer's OS keychain (owner rule, MS12).
import type { KeyringBackend } from "../../src/adapters/secrets/index.js";

/** Records every call so tests can see what reached the "keychain". */
export class MemoryKeyring implements KeyringBackend {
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

/** A keychain whose every call fails (no Secret Service). */
export class BrokenKeyring implements KeyringBackend {
  #fail(): never {
    throw new Error("org.freedesktop.DBus.Error.ServiceUnknown: no Secret Service");
  }
  get(): string | null {
    this.#fail();
  }
  set(): void {
    this.#fail();
  }
  delete(): boolean {
    this.#fail();
  }
  accounts(): string[] {
    this.#fail();
  }
}
