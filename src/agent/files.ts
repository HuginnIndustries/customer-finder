// A06 D066 agent/files — the tool core's file-system edge (A05 §11 T6, D059; moved from mcp/files in MS22a, so every
// host that runs the core enforces the same rules). Services never touch the file system, so the two path rules live
// here:
// - **export** writes only `<dataDir>/exports/<filename>`: `filename` is a bare basename matching
//   `^[A-Za-z0-9._-]{1,100}\.(csv|json)$` (checked by the tool schema), the directory is created `0700` (POSIX) and
//   must be a real directory (not a symlink), an existing file is a `conflict` unless `overwrite: true`, a symlink in
//   the target's place is always refused, files are written `0600`, and `<file>.ATTRIBUTION.txt` is written beside a
//   CSV when the export notice asks for it (spec-R253, the CLI's `writeExport` rule);
// - **csv_import** (D063, review R3) reads only a regular .csv / .tsv / .txt file of 1 B…50 MiB whose real path has no
//   dot-directory component and is not under /proc, /sys, /dev or the data directory (the CLI keeps its own rules);
//   the content is only ever parsed as CSV by the service.
// Review R13: an overwrite also resets the file mode to 0600, removes a stale `.ATTRIBUTION.txt` when the new export
// needs none, and checks every target (file + sidecar) before writing either, with or without `overwrite`.
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  rmSync,
  type Stats,
  statSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { CSV_MAX_BYTES, FILE_TOO_LARGE_MESSAGE } from "../domain/csv-import/index.js";
import { ServiceError } from "../domain/model/index.js";

export const EXPORT_FILENAME = /^[A-Za-z0-9._-]{1,100}\.(csv|json)$/;
export const EXPORTS_DIR = "exports";
export const ATTRIBUTION_SUFFIX = ".ATTRIBUTION.txt";
const POSIX = process.platform !== "win32";

export interface WrittenExport {
  file: string;
  bytes: number;
  attributionFile: string | null;
}

function exists(p: string): Stats | null {
  try {
    return lstatSync(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/** `<dataDir>/exports`, created `0700`; refused when something other than a real directory sits there. */
export function exportsDir(dataDir: string): string {
  const dir = path.join(dataDir, EXPORTS_DIR);
  const st = exists(dir);
  if (st === null) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } else if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new ServiceError("conflict", `${dir} is not a directory — move it away and export again`);
  }
  if (POSIX) chmodSync(dir, 0o700); // mkdir's mode is masked by the umask; the folder holds personal data
  return dir;
}

function conflict(file: string): ServiceError {
  return new ServiceError(
    "conflict",
    `${path.basename(file)} already exists in the exports folder — pass overwrite: true or choose another filename`,
    { fields: [{ path: "filename", message: "Exists" }], details: { file } },
  );
}

/** A target that may be (over)written: absent, or a regular file (never a link) when `overwrite` is set. */
function checkTarget(file: string, overwrite: boolean): void {
  const st = exists(file);
  if (st === null) return;
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new ServiceError("conflict", `${path.basename(file)} in the exports folder is not a regular file`, {
      fields: [{ path: "filename", message: "Not a regular file" }],
    });
  }
  if (!overwrite) throw conflict(file);
}

function writeOne(file: string, body: string, overwrite: boolean): void {
  checkTarget(file, overwrite);
  // O_EXCL without overwrite (no race with a file appearing meanwhile); O_NOFOLLOW where the platform has it
  let flags = constants.O_WRONLY | constants.O_CREAT | (overwrite ? constants.O_TRUNC : constants.O_EXCL);
  if (typeof constants.O_NOFOLLOW === "number") flags |= constants.O_NOFOLLOW;
  let fd: number;
  try {
    fd = openSync(file, flags, 0o600);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EEXIST") throw conflict(file);
    if (code === "ELOOP") throw new ServiceError("conflict", `${path.basename(file)} in the exports folder is a link`);
    throw e;
  }
  try {
    // review R13: an overwritten file keeps no wider mode than a new one (the open's mode applies on create only)
    if (POSIX) fchmodSync(fd, 0o600);
    const buf = Buffer.from(body, "utf8");
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
  } finally {
    closeSync(fd);
  }
}

/**
 * Writes an export body (and the attribution text beside a CSV) into `<dataDir>/exports/` (§11 T6). Every target —
 * the file, its `.ATTRIBUTION.txt` sidecar, and a stale sidecar an overwrite removes — is checked before anything is
 * written, so a refusal writes nothing (review R13: also with `overwrite`).
 */
export function writeExportFile(
  dataDir: string,
  filename: string,
  body: string,
  attributionText: string | null,
  overwrite: boolean,
): WrittenExport {
  if (!EXPORT_FILENAME.test(filename) || path.basename(filename) !== filename) {
    throw new ServiceError("validation", "filename must be a bare file name like prospects.csv", {
      fields: [{ path: "filename", message: "Not a valid export file name" }],
    });
  }
  const dir = exportsDir(dataDir);
  const file = path.join(dir, filename);
  const sidecar = `${file}${ATTRIBUTION_SUFFIX}`;
  const attribution = attributionText !== null ? sidecar : null;
  // review R13: when the new export needs no notice, an older sidecar of the overwritten file would mislabel it
  const stale = attribution === null && overwrite && exists(sidecar) !== null ? sidecar : null;
  for (const f of [file, attribution, stale]) if (f !== null) checkTarget(f, overwrite);
  writeOne(file, body, overwrite);
  if (attribution !== null && attributionText !== null) writeOne(attribution, attributionText, overwrite);
  if (stale !== null) rmSync(stale, { force: true });
  return { file, bytes: Buffer.byteLength(body), attributionFile: attribution };
}

/** D063: the file extensions `csv_import` reads through MCP (case-insensitive). */
export const CSV_IMPORT_EXTENSIONS = [".csv", ".tsv", ".txt"] as const;
/** D063: system trees `csv_import` never reads through MCP (on their real path). */
export const CSV_IMPORT_REFUSED_ROOTS = ["/proc", "/sys", "/dev"] as const;

function refuse(message: string, field = "Not importable"): ServiceError {
  return new ServiceError("validation", message, { fields: [{ path: "path", message: field }] });
}

/** `p` is `root` or inside it (both resolved; case-insensitive on Windows). */
function isWithin(p: string, root: string): boolean {
  const norm = (x: string) => (process.platform === "win32" ? x.toLowerCase() : x);
  const rel = path.relative(norm(root), norm(p));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function realOrResolved(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * The MCP `csv_import` path rule (D063, review R3; the CLI keeps its own): a regular file with extension .csv, .tsv or
 * .txt (any case), 1 B…50 MiB, whose resolved real path has no dot-directory component (`~/.ssh`, `~/.aws`, …) and is
 * not under /proc, /sys, /dev or the app's data directory. Checked with `realpath` / `stat` only, so a refusal
 * (`validation`) happens before the file is opened. Only the CSV parser ever reads the content.
 */
export function csvImportFile(given: string, dataDir: string): { path: string; fileName: string; bytes: number } {
  let real: string;
  try {
    real = realpathSync.native(path.resolve(given));
  } catch {
    throw refuse(`No such file: ${given}`, "No such file");
  }
  const dirs = path
    .dirname(real)
    .split(path.sep)
    .filter((c) => c !== "");
  if (dirs.some((c) => c.startsWith("."))) {
    throw refuse(
      "csv_import does not read files inside a hidden (dot) directory such as ~/.ssh — copy the list elsewhere",
      "Inside a dot-directory",
    );
  }
  if (process.platform !== "win32" && CSV_IMPORT_REFUSED_ROOTS.some((r) => isWithin(real, r))) {
    throw refuse("csv_import does not read files under /proc, /sys or /dev", "System path");
  }
  if (isWithin(real, realOrResolved(dataDir))) {
    throw refuse(
      "csv_import does not read files inside the customer-finder data directory — copy the list elsewhere",
      "Inside the data directory",
    );
  }
  let st: Stats;
  try {
    st = statSync(real);
  } catch {
    throw refuse(`No such file: ${given}`, "No such file");
  }
  if (!st.isFile()) throw refuse(`Not a regular file: ${given}`, "Not a regular file");
  const ext = path.extname(real).toLowerCase();
  if (!(CSV_IMPORT_EXTENSIONS as readonly string[]).includes(ext)) {
    throw refuse("csv_import reads only .csv, .tsv or .txt files", "Not a .csv, .tsv or .txt file");
  }
  if (st.size < 1) throw refuse("The file is empty", "Empty file");
  if (st.size > CSV_MAX_BYTES) {
    throw new ServiceError("validation", FILE_TOO_LARGE_MESSAGE, {
      fields: [{ path: "path", message: FILE_TOO_LARGE_MESSAGE }],
      details: { bytes: st.size, maxBytes: CSV_MAX_BYTES },
    });
  }
  return { path: real, fileName: path.basename(real), bytes: st.size };
}
