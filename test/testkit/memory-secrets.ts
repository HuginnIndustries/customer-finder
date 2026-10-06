// MemorySecretStore (spec-M36): in-memory SecretStore for tests (and the MS1 in-memory store).
import type { SecretSlot, SecretStore } from "../../src/ports/secrets.js";

export class MemorySecretStore implements SecretStore {
  readonly backend = "memory" as const;
  readonly #values = new Map<SecretSlot, string>();
  constructor(initial: Partial<Record<SecretSlot, string>> = {}) {
    for (const [k, v] of Object.entries(initial)) if (v !== undefined) this.#values.set(k as SecretSlot, v);
  }
  async get(slot: SecretSlot): Promise<string | null> {
    return this.#values.get(slot) ?? null;
  }
  async set(slot: SecretSlot, value: string): Promise<void> {
    if (value === "") throw new Error("empty secret");
    this.#values.set(slot, value);
  }
  async delete(slot: SecretSlot): Promise<void> {
    this.#values.delete(slot);
  }
  async list(): Promise<SecretSlot[]> {
    return [...this.#values.keys()].sort();
  }
}
