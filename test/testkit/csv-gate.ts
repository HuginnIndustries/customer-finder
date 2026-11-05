// PR #3 final review R3-2 (D082) test kit — the csv_import content-slot tests' fixtures: a large CSV, a gate after the
// file read (`CsvImportService.prototype.preview`, every App in this process: the MCP shell's and an in-process
// serve's), a held operation end (`commit`'s `done`), and concurrent dry runs. Uses only symbols that exist on
// 4c9edde, so the tests fail there on the behaviour, not on an import.
import { writeFileSync } from "node:fs";
import { expect } from "vitest";
import { CsvImportService } from "../../src/services/csv-import/index.js";
import type { ToolCall } from "./mcp.js";

export const MiB = 1024 * 1024;
export const CSV_BUSY_MESSAGE = "another file import is being read; retry shortly";

export async function until(cond: () => boolean, ms = 15_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  return cond();
}

/** A CSV of about `bytes` (rows of ~2 KiB), one organisation per row. */
export function largeCsv(file: string, bytes: number): number {
  const pad = "x".repeat(2_000);
  const rows = ["name,website,city,state,zip,description"];
  let size = rows[0]?.length ?? 0;
  for (let i = 0; size < bytes; i++) {
    const row = `Large List Org ${i},https://large-${i}.example/,Emporia,KS,66801,${pad}`;
    rows.push(row);
    size += row.length + 1;
  }
  const text = `${rows.join("\n")}\n`;
  writeFileSync(file, text);
  return Buffer.byteLength(text);
}

/**
 * Wraps `CsvImportService.prototype.preview` (every App in this process — the MCP shell's and an in-process serve's):
 * a call that reaches it has read its file; it waits at the gate until `open()` (or rejects when its call's signal
 * aborts), and while `failing > 0` it fails instead (a call that read its file and then failed).
 */
export function gatePreview(onRestore: (f: () => void) => void) {
  const proto = CsvImportService.prototype as unknown as {
    preview: (this: unknown, file: unknown, signal?: AbortSignal) => Promise<unknown>;
  };
  const orig = proto.preview;
  const state = { entered: 0, failing: 0, aborted: 0 };
  let open!: () => void;
  let gate = new Promise<void>((r) => {
    open = r;
  });
  proto.preview = async function (this: unknown, file: unknown, signal?: AbortSignal) {
    state.entered++;
    if (state.failing > 0) {
      state.failing--;
      throw new Error("the preview failed (test)");
    }
    await new Promise<void>((resolve, reject) => {
      void gate.then(resolve);
      signal?.addEventListener(
        "abort",
        () => {
          state.aborted++;
          reject(new Error("aborted (test)"));
        },
        { once: true },
      );
    });
    return orig.call(this, file, signal);
  };
  onRestore(() => {
    proto.preview = orig;
  });
  return {
    state,
    open: () => open(),
    /** A closed gate again and the count from zero. */
    reset() {
      open();
      gate = new Promise<void>((r) => {
        open = r;
      });
      state.entered = 0;
    },
  };
}

/** Wraps `CsvImportService.prototype.commit` so the started operation's `done` settles only once `open()` is called. */
export function holdOperationEnd(onRestore: (f: () => void) => void) {
  type Start = { kind: string; done?: Promise<unknown> };
  const proto = CsvImportService.prototype as unknown as {
    commit: (this: unknown, ...a: unknown[]) => Promise<Start>;
  };
  const orig = proto.commit;
  let open!: () => void;
  const gate = new Promise<void>((r) => {
    open = r;
  });
  const state = { held: 0 };
  proto.commit = async function (this: unknown, ...args: unknown[]) {
    const start = await orig.apply(this, args);
    if (start.kind !== "started" || !start.done) return start;
    state.held++;
    return {
      ...start,
      done: start.done.then(async (v) => {
        await gate;
        return v;
      }),
    };
  };
  onRestore(() => {
    open();
    proto.commit = orig;
  });
  return { state, open: () => open() };
}

/** Fires `n` csv_import dry runs at once; resolves when every call either reached the gate or answered. */
export async function concurrentDryRuns(
  call: () => Promise<ToolCall>,
  n: number,
  entered: () => number,
): Promise<{ answered: ToolCall[]; all: Promise<ToolCall[]> }> {
  const answered: ToolCall[] = [];
  const calls = Array.from({ length: n }, () =>
    call().then((r) => {
      answered.push(r);
      return r;
    }),
  );
  await until(() => entered() + answered.length >= n);
  // a little longer: a refused call that was slower than the others still answers before the check
  await new Promise((r) => setTimeout(r, 100));
  return { answered, all: Promise.all(calls) };
}

export function expectBusy(r: ToolCall | undefined, label: string): void {
  expect(r?.isError, `${label}: ${JSON.stringify(r?.sc).slice(0, 300)}`).toBe(true);
  expect(r?.error, label).toMatchObject({ kind: "operation_busy", exitCode: 4, message: CSV_BUSY_MESSAGE });
}
