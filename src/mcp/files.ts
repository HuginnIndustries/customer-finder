// A05 spec-M51 mcp/files — the MCP shell's file-system edge (§11 T6, D059). Services never touch the file system,
// so the two path rules live here:
// - **export** writes only `<dataDir>/exports/<filename>`: `filename` is a bare basename matching
//   `^[A-Za-z0-9._-]{1,100}\.(csv|json)$` (checked by the tool schema), the directory is created `0700` (POSIX) and
//   must be a real directory (not a symlink), an existing file is a `conflict` unless `overwrite: true`, a symlink in
//   the target's place is always refused, files are written `0600`, and `<file>.ATTRIBUTION.txt` is written beside a
//   CSV when the export notice asks for it (spec-R253, the CLI's `writeExport` rule);
// - **csv_import** reads the given path with the CLI's rules: resolved against the working directory, it must exist
//   and be a regular file of at most 50 MiB (`CSV_MAX_BYTES`); the content is only ever parsed as CSV by the service.
import {
  chmodSync,
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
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

function writeOne(file: string, body: string, overwrite: boolean): void {
  const st = exists(file);
  if (st !== null) {
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new ServiceError("conflict", `${path.basename(file)} in the exports folder is not a regular file`, {
        fields: [{ path: "filename", message: "Not a regular file" }],
      });
    }
    if (!overwrite) throw conflict(file);
  }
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
    const buf = Buffer.from(body, "utf8");
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
  } finally {
    closeSync(fd);
  }
}

/**
 * Writes an export body (and the attribution text beside a CSV) into `<dataDir>/exports/` (§11 T6). Both targets are
 * checked before either is written, so a refusal writes nothing.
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
  const attribution = attributionText !== null ? `${file}${ATTRIBUTION_SUFFIX}` : null;
  if (!overwrite) {
    for (const f of [file, attribution]) if (f !== null && exists(f) !== null) throw conflict(f);
  }
  writeOne(file, body, overwrite);
  if (attribution !== null && attributionText !== null) writeOne(attribution, attributionText, overwrite);
  return { file, bytes: Buffer.byteLength(body), attributionFile: attribution };
}

/** The CLI's `import csv <file>` path rules (§11 T6): resolved, existing, a regular file, ≤ 50 MiB. */
export function csvImportFile(given: string): { path: string; fileName: string; bytes: number } {
  const file = path.resolve(given);
  let st: Stats;
  try {
    st = statSync(file);
  } catch {
    throw new ServiceError("validation", `No such file: ${given}`, {
      fields: [{ path: "path", message: "No such file" }],
    });
  }
  if (!st.isFile()) {
    throw new ServiceError("validation", `Not a regular file: ${given}`, {
      fields: [{ path: "path", message: "Not a regular file" }],
    });
  }
  if (st.size > CSV_MAX_BYTES) {
    throw new ServiceError("validation", FILE_TOO_LARGE_MESSAGE, {
      fields: [{ path: "path", message: FILE_TOO_LARGE_MESSAGE }],
      details: { bytes: st.size, maxBytes: CSV_MAX_BYTES },
    });
  }
  return { path: file, fileName: path.basename(file), bytes: st.size };
}
