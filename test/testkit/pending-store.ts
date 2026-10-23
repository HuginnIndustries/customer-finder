// PendingReclassifyStore implementations for tests (spec-M36): a JSON file (restart scenario, T-CAT-11) and memory.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { PendingReclassifyStore } from "../../src/ports/files.js";

export class FilePendingStore implements PendingReclassifyStore {
  constructor(readonly file: string) {}
  load(): string[] {
    if (!existsSync(this.file)) return [];
    const v = JSON.parse(readFileSync(this.file, "utf8")) as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  }
  save(ids: readonly string[]): void {
    mkdirSync(path.dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify([...ids]));
  }
}

export class MemoryPendingStore implements PendingReclassifyStore {
  ids: string[] = [];
  load(): string[] {
    return [...this.ids];
  }
  save(ids: readonly string[]): void {
    this.ids = [...ids];
  }
}
