// A06 D066 agent/files — the tool core's file-system edge (A05 §11 T6, D059; moved from mcp/files in MS22a, so every
// host that runs the core enforces the same rules). Services never touch the file system, so the two path rules live
// here:
// - **export** writes only `<dataDir>/exports/<filename>`: `filename` is a bare basename matching
//   `^[A-Za-z0-9._-]{1,100}\.(csv|json)$` (checked by the tool schema), the directory is created `0700` (POSIX) and
//   must be a real directory (not a symlink), an existing file is a `conflict` unless `overwrite: true`, a symlink in
//   the target's place is always refused, files are written `0600`, and `<file>.ATTRIBUTION.txt` is written beside a
//   CSV when the export notice asks for it (spec-R253, the CLI's `writeExport` rule);
// - **csv_import** (D077, PR #2 review P2-1) reads only a file whose real path lies inside the real path of a folder
//   the user listed in the `mcp.importDirs` setting (none by default: every path is refused; the setting is not
//   readable or settable through MCP). Inside a listed folder D063 (review R3) still applies: a regular .csv / .tsv
//   file of 1 B…50 MiB whose real path has no dot-directory component and is not under /proc, /sys, /dev or the data
//   directory (the CLI keeps its own rules); the content is only ever parsed as CSV by the service. D081 (PR #2
//   second review Q2-2): the file is opened once, without following a final symbolic link, the descriptor is checked
//   to be the file the rule admitted (and to have one hard link), and the import reads the bytes read from that
//   descriptor — nothing re-opens the path by name. Q2-3: a missing path is "No such file" only where it would lie
//   inside a listed folder on real paths. D082 (PR #3 final review R3-2): the bytes read are held in memory while the
//   dry run or the import uses them, so at most CSV_IMPORT_CONTENTS_MAX (2) are held at once per process
//   (`csvImportContents`, ≤ 2 × 50 MiB): a call past that is refused before its file is read (`operation_busy`).
// Review R13: an overwrite also resets the file mode to 0600, removes a stale `.ATTRIBUTION.txt` when the new export
// needs none, and checks every target (file + sidecar) before writing either, with or without `overwrite`.
import {
  type BigIntStats,
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readlinkSync,
  readSync,
  realpathSync,
  rmSync,
  type Stats,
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

/** D063 / D077: the file extensions `csv_import` reads through MCP (case-insensitive; `.txt` dropped by D077). */
export const CSV_IMPORT_EXTENSIONS = [".csv", ".tsv"] as const;
/** D077: the setting that lists the folders MCP `csv_import` may read (CLI or web settings only). */
export const IMPORT_DIRS_SETTING = "mcp.importDirs";
/** D077: how the user lists a folder (the refusal quotes it; a placeholder, never the refused file's folder). */
export const IMPORT_DIRS_COMMAND = `customer-finder config set ${IMPORT_DIRS_SETTING} '["/absolute/path/to/lists"]'`;
const IMPORT_DIRS_HOW = `ask the user to list the folder with \`${IMPORT_DIRS_COMMAND}\` (or in the web app: Settings → AI agents (MCP)) — it cannot be set through MCP`;
export const NO_IMPORT_DIRS_MESSAGE = `csv_import reads files only from folders the user listed in the ${IMPORT_DIRS_SETTING} setting, and none is listed: ${IMPORT_DIRS_HOW}`;
export const OUTSIDE_IMPORT_DIRS_MESSAGE = `csv_import reads files only from folders the user listed in the ${IMPORT_DIRS_SETTING} setting, and this path is not inside one: move the list into a listed folder, or ${IMPORT_DIRS_HOW}`;
/** D063: system trees `csv_import` never reads through MCP (on their real path). */
export const CSV_IMPORT_REFUSED_ROOTS = ["/proc", "/sys", "/dev"] as const;

/**
 * PR #2 review P2-3: an `export` with `overwrite: true` would replace an existing non-empty file in the exports folder
 * (one destructive item). A missing, empty or non-regular target replaces nothing (a link is refused on write).
 */
export function exportReplaces(dataDir: string, filename: string): boolean {
  if (!EXPORT_FILENAME.test(filename) || path.basename(filename) !== filename) return false;
  const st = exists(path.join(dataDir, EXPORTS_DIR, filename));
  return st?.isFile() === true && st.size > 0;
}

function refuse(message: string, field = "Not importable"): ServiceError {
  return new ServiceError("validation", message, { fields: [{ path: "path", message: field }] });
}

/**
 * `p` is `root` or inside it, by whole path segments (`/a/lists-old` is not inside `/a/lists`); both already resolved.
 * Case-insensitive on Windows and macOS, whose default file systems are.
 */
export function isWithin(p: string, root: string): boolean {
  const fold = process.platform === "win32" || process.platform === "darwin";
  const norm = (x: string) => (fold ? x.toLowerCase() : x);
  const rel = path.relative(norm(root), norm(p));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function realOrResolved(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/** The real paths of the listed import folders that exist (a missing one is skipped). */
function realImportDirs(importDirs: readonly string[]): string[] {
  const out: string[] = [];
  for (const d of importDirs) {
    try {
      out.push(realpathSync.native(path.resolve(d)));
    } catch {
      // listed but missing (unplugged drive, removed folder): it admits nothing
    }
  }
  return out;
}

/** Links followed while locating where a missing path would lie (the kernel's own limit on Linux is 40). */
const MAX_LINK_HOPS = 40;

/**
 * Where a path that does not resolve would lie (PR #2 second review Q2-3): the real path of its deepest existing
 * ancestor joined with the missing rest, following links on the way — a dangling link's target included, so a link
 * inside a listed folder that leads out is judged by where it leads, whether its target exists or not. `null` for a
 * link loop or an unreadable link.
 */
function wouldBeReal(p: string): string | null {
  let cur = p;
  let rest: string[] = [];
  for (let hops = 0; hops <= MAX_LINK_HOPS; ) {
    try {
      return path.join(realpathSync.native(cur), ...rest);
    } catch {
      // `cur` does not resolve: missing, or a dangling link
    }
    let link = false;
    try {
      link = lstatSync(cur).isSymbolicLink();
    } catch {
      // missing (or not reachable): look at its parent
    }
    if (link) {
      let target: string;
      try {
        target = readlinkSync(cur);
        // `cur` exists, so its parent resolves; the target is relative to the parent's real path
        cur = path.resolve(realpathSync.native(path.dirname(cur)), target);
      } catch {
        return null;
      }
      hops++;
      continue;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    rest = [path.basename(cur), ...rest];
    cur = parent;
  }
  return null;
}

/** The checked file: its real path inside a listed folder, and the identity `lstat` saw there (D081, Q2-2). */
interface CheckedCsvFile {
  path: string;
  fileName: string;
  bytes: number;
  dev: bigint;
  ino: bigint;
}

/** D081 (Q2-2): the file was replaced, or a link put in its place or on its path, while it was being opened. */
const changedWhileOpening = () =>
  refuse(
    "The file changed while csv_import was opening it (it was replaced, or a link was put in its place) — check what is writing to the listed folder, then try again",
    "Changed while opening",
  );

/** D081 (Q2-2): a second hard link can make a file from outside the listed folders appear inside one. */
const hardLinked = () =>
  refuse(
    "csv_import does not read a file that has more than one hard link (a hard link can make a file from outside the listed folder appear inside it) — copy the list into the folder instead",
    "More than one hard link",
  );

const tooLarge = (bytes: number) =>
  new ServiceError("validation", FILE_TOO_LARGE_MESSAGE, {
    fields: [{ path: "path", message: FILE_TOO_LARGE_MESSAGE }],
    details: { bytes, maxBytes: CSV_MAX_BYTES },
  });

function sizeBounds(bytes: number): void {
  if (bytes < 1) throw refuse("The file is empty", "Empty file");
  if (bytes > CSV_MAX_BYTES) throw tooLarge(bytes);
}

function checkCsvImportFile(given: string, dataDir: string, importDirs: readonly string[]): CheckedCsvFile {
  const dirs = realImportDirs(importDirs);
  if (dirs.length === 0) {
    throw new ServiceError("validation", NO_IMPORT_DIRS_MESSAGE, {
      fields: [{ path: "path", message: `No folder is listed in ${IMPORT_DIRS_SETTING}` }],
      details: { setting: IMPORT_DIRS_SETTING },
    });
  }
  const outside = () =>
    new ServiceError("validation", OUTSIDE_IMPORT_DIRS_MESSAGE, {
      fields: [{ path: "path", message: `Not inside a folder listed in ${IMPORT_DIRS_SETTING}` }],
      details: { setting: IMPORT_DIRS_SETTING },
    });
  const resolved = path.resolve(given);
  let real: string;
  try {
    real = realpathSync.native(resolved);
  } catch {
    // only where the path would lie inside a listed folder — on real paths, links followed (Q2-3) — may the answer
    // say that a file is missing: no existence oracle elsewhere, a link inside a listed folder that leads out included
    const would = wouldBeReal(resolved);
    if (would === null || !dirs.some((d) => isWithin(would, d))) throw outside();
    throw refuse(`No such file: ${given}`, "No such file");
  }
  if (!dirs.some((d) => isWithin(real, d))) throw outside();
  const components = path
    .dirname(real)
    .split(path.sep)
    .filter((c) => c !== "");
  if (components.some((c) => c.startsWith("."))) {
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
  let st: BigIntStats;
  try {
    st = lstatSync(real, { bigint: true });
  } catch {
    throw refuse(`No such file: ${given}`, "No such file");
  }
  // a real path never ends in a link: one there now was put in place after `realpath`
  if (st.isSymbolicLink()) throw changedWhileOpening();
  if (!st.isFile()) throw refuse(`Not a regular file: ${given}`, "Not a regular file");
  const ext = path.extname(real).toLowerCase();
  if (!(CSV_IMPORT_EXTENSIONS as readonly string[]).includes(ext)) {
    throw refuse("csv_import reads only .csv or .tsv files", "Not a .csv or .tsv file");
  }
  if (st.nlink > 1n) throw hardLinked();
  sizeBounds(Number(st.size));
  return { path: real, fileName: path.basename(real), bytes: Number(st.size), dev: st.dev, ino: st.ino };
}

/**
 * The MCP `csv_import` path rule (the CLI keeps its own). D077 (PR #2 review P2-1) first: the file's real path
 * (symlinks resolved) must lie inside the real path of a folder listed in `mcp.importDirs`, by whole path segments —
 * outside them every path gets the same refusal, whether it exists or not (Q2-3: a missing path is judged by where it
 * would lie on real paths, so a link inside a listed folder that leads out answers the same either way). Then D063
 * (review R3): a regular file with extension .csv or .tsv (any case), 1 B…50 MiB, whose real path has no
 * dot-directory component (`~/.ssh`, `~/.aws`, …) and is not under /proc, /sys, /dev or the app's data directory; and
 * D081 (Q2-2) one hard link only. Checked with `realpath` / `lstat` only — nothing is opened: the pre-check that lets
 * a refused import take no lock. {@link readCsvImportFile} runs it again and reads the file.
 */
export function csvImportFile(
  given: string,
  dataDir: string,
  importDirs: readonly string[],
): { path: string; fileName: string; bytes: number } {
  const f = checkCsvImportFile(given, dataDir, importDirs);
  return { path: f.path, fileName: f.fileName, bytes: f.bytes };
}

/**
 * D082 (PR #3 final review R3-2): how many csv_import file contents (each ≤ 50 MiB, read whole by
 * {@link readCsvImportFile}) one process holds in memory at once — ≤ 100 MiB, whoever calls: the MCP process's local
 * calls and `serve`'s routed calls each share their process's one {@link csvImportContents}.
 */
export const CSV_IMPORT_CONTENTS_MAX = 2;
/** D082: the refusal of a csv_import call past CSV_IMPORT_CONTENTS_MAX (retryable `operation_busy`, exit 4). */
export const CSV_IMPORT_BUSY_MESSAGE = "another file import is being read; retry shortly";

/**
 * D082: a counting limit on the csv_import contents held in memory. `acquire()` takes one before the file is read (or
 * refuses the call with `operation_busy` when `max` are held) and returns the release, which the caller runs once the
 * content is no longer used — after the dry run's answer is built, or when the import operation ends — on every path
 * (success, error, cancel, abort). The release is idempotent.
 */
export class ContentSlots {
  #held = 0;

  constructor(readonly max: number) {}

  acquire(): () => void {
    if (this.#held >= this.max) {
      throw new ServiceError("operation_busy", CSV_IMPORT_BUSY_MESSAGE, {
        details: { maxFiles: this.max, maxBytes: this.max * CSV_MAX_BYTES },
      });
    }
    this.#held++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#held--;
    };
  }

  /** Contents held now (tests, diagnostics). */
  get held(): number {
    return this.#held;
  }
}

/** D082: this process's csv_import content slots (module state: one per process, shared by every host in it). */
export const csvImportContents = new ContentSlots(CSV_IMPORT_CONTENTS_MAX);

/** A `csv_import` file read once from a checked descriptor (D081, Q2-2). */
export interface CsvImportBytes {
  path: string;
  fileName: string;
  bytes: number;
  /** The file's bytes, read from the descriptor that was checked; the import parses these and never the path. */
  content: Uint8Array;
}

/**
 * The opened file is still the one at the checked real path, reached without a link (D081, Q2-2): on Linux the
 * descriptor's own path (`/proc/self/fd/N`, when readable) must be the real path; everywhere the real path must still
 * resolve to itself and `lstat` there must give the descriptor's device and inode.
 */
function stillAt(fd: number, real: string, st: BigIntStats): boolean {
  if (process.platform === "linux") {
    let opened: string | null = null;
    try {
      opened = readlinkSync(`/proc/self/fd/${fd}`);
    } catch {
      // no /proc: the portable check below
    }
    if (opened !== null && opened !== real) return false;
  }
  try {
    if (realpathSync.native(real) !== real) return false;
    const now = lstatSync(real, { bigint: true });
    return !now.isSymbolicLink() && now.dev === st.dev && now.ino === st.ino;
  } catch {
    return false;
  }
}

/** Reads the whole file from `fd` (positional, from byte 0); more than the cap — the file grew — is refused. */
function readAll(fd: number, size: number): Buffer {
  let buf = Buffer.alloc(Math.min(size, CSV_MAX_BYTES) + 1);
  let off = 0;
  for (;;) {
    if (off === buf.length) {
      if (off > CSV_MAX_BYTES) throw tooLarge(off);
      const next = Buffer.alloc(Math.min(buf.length * 2, CSV_MAX_BYTES + 1));
      buf.copy(next);
      buf = next;
    }
    const n = readSync(fd, buf, off, buf.length - off, off);
    if (n === 0) break;
    off += n;
  }
  if (off > CSV_MAX_BYTES) throw tooLarge(off);
  return buf.subarray(0, off);
}

/**
 * D081 (PR #2 second review Q2-2): the {@link csvImportFile} rule, then the file opened ONCE and read from that
 * descriptor, closing the check-then-reopen race:
 * - opened read-only with `O_NOFOLLOW` where the platform has it (Linux, macOS), so a final component swapped for a
 *   symbolic link after the check is refused (`ELOOP`); Windows has no `O_NOFOLLOW` — the `lstat` before and the
 *   `fstat` after the open are compared instead (a link put there resolves to another file);
 * - `fstat` of the descriptor: a regular file with the device and inode the check saw on the real path, one hard link
 *   (a hard link is not a path: `realpath` cannot see that the same file also lies outside), 1 B…50 MiB;
 * - the descriptor is still the file at the real path, reached without a link ({@link stillAt}) — a directory on the
 *   path swapped for a link while the file was opened gives another file or another path;
 * - the content is read from the descriptor (≤ 50 MiB; the file is never opened by name again).
 * Every refusal is `validation`; nothing of the content reaches the caller unless every check passed.
 */
export function readCsvImportFile(given: string, dataDir: string, importDirs: readonly string[]): CsvImportBytes {
  const f = checkCsvImportFile(given, dataDir, importDirs);
  let flags = constants.O_RDONLY;
  if (typeof constants.O_NOFOLLOW === "number") flags |= constants.O_NOFOLLOW;
  let fd: number;
  try {
    fd = openSync(f.path, flags);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    // ELOOP (Linux, macOS), EMLINK (FreeBSD): the final component is a link now
    if (code === "ELOOP" || code === "EMLINK") throw changedWhileOpening();
    if (code === "ENOENT" || code === "ENOTDIR") throw refuse(`No such file: ${given}`, "No such file");
    if (code === "EACCES" || code === "EPERM") throw refuse(`Cannot read ${given}: permission denied`, "Not readable");
    throw e;
  }
  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.dev !== f.dev || st.ino !== f.ino) throw changedWhileOpening();
    if (st.nlink > 1n) throw hardLinked();
    sizeBounds(Number(st.size));
    if (!stillAt(fd, f.path, st)) throw changedWhileOpening();
    const content = readAll(fd, Number(st.size));
    sizeBounds(content.length);
    return { path: f.path, fileName: f.fileName, bytes: content.length, content };
  } finally {
    closeSync(fd);
  }
}
