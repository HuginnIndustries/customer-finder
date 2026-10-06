// spec-M12 ports/secrets — secret slots `llm:<provider>` and `search:<provider>` (spec-R015, §Config object).

export type SecretSlot = `llm:${string}` | `search:${string}`;

export interface SecretStore {
  readonly backend: "keychain" | "file" | "memory";
  get(slot: SecretSlot): Promise<string | null>;
  set(slot: SecretSlot, value: string): Promise<void>;
  delete(slot: SecretSlot): Promise<void>;
  /** Slots that currently hold a value (presence only; values never leave through this call). */
  list(): Promise<SecretSlot[]>;
}
