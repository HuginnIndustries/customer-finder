// spec-M12 ports/ids.

export interface IdGen {
  /** Random UUID (production: crypto.randomUUID). */
  uuid(): string;
}
