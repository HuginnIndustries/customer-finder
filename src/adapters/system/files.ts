// spec-M19 adapters/system — file-backed ports of the data directory: `backups/` (`BackupDirectory`, MS10) and
// `state/reclassify-pending.json` (`PendingReclassifyStore`, spec-R214, written atomically: temp file + rename).
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { BackupDirectory, BackupFileInfo, PendingReclassifyStore } from "../../ports/files.js";

export class FsBackupDirectory implements BackupDirectory {
  constructor(readonly dir: string) {}
  pathOf(name: string): string {
    if (name !== path.basename(name)) throw new Error(`Invalid backup name ${name}`);
    return path.join(this.dir, name);
  }
  async list(): Promise<BackupFileInfo[]> {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((n) => n.endsWith(".sqlite3"))
      .map((name) => ({ name, bytes: statSync(path.join(this.dir, name)).size }));
  }
  async remove(name: string): Promise<void> {
    rmSync(this.pathOf(name), { force: true });
  }
}

export class FilePendingStore implements PendingReclassifyStore {
  constructor(readonly file: string) {}
  load(): string[] {
    if (!existsSync(this.file)) return [];
    try {
      const v = JSON.parse(readFileSync(this.file, "utf8")) as unknown;
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
    } catch {
      return [];
    }
  }
  save(ids: readonly string[]): void {
    mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify([...ids]), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}
