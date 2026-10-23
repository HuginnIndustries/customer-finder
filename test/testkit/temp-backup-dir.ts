// TempBackupDirectory (spec-M36): the BackupDirectory port over a real temp directory (tests only).
import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import type { BackupDirectory, BackupFileInfo } from "../../src/ports/files.js";

export class TempBackupDirectory implements BackupDirectory {
  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }
  pathOf(name: string): string {
    return path.join(this.dir, name);
  }
  async list(): Promise<BackupFileInfo[]> {
    return readdirSync(this.dir)
      .filter((n) => n.endsWith(".sqlite3"))
      .map((name) => ({ name, bytes: statSync(path.join(this.dir, name)).size }));
  }
  async remove(name: string): Promise<void> {
    rmSync(path.join(this.dir, name), { force: true });
  }
}
