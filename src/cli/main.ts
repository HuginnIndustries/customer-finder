#!/usr/bin/env node
// spec-M33 cli/main — process entry of the `customer-finder` binary: real stdio, TTY prompts (secrets without echo),
// SIGINT → cancel the running operation (exit 130 within 2 s, spec-R186), then exit with the command's code.
import { createInterface } from "node:readline";
import { EXIT } from "./output.js";
import { type CliIo, runCli } from "./run.js";

const handlers = new Set<() => void>();
let interrupted = false;

process.on("SIGINT", () => {
  if (handlers.size === 0 || interrupted) {
    process.exit(EXIT.cancelled);
  }
  interrupted = true;
  for (const h of [...handlers]) h();
  // a body that ignores the cancel cannot keep the process past the spec's 2 s bound
  setTimeout(() => process.exit(EXIT.cancelled), 1_800).unref();
});

function question(prompt: string, hidden: boolean): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    if (hidden) {
      const out = rl as unknown as { _writeToOutput?: (s: string) => void };
      out._writeToOutput = (s: string) => {
        if (s.startsWith(prompt)) process.stderr.write(prompt);
      };
    }
    rl.question(prompt, (answer) => {
      rl.close();
      if (hidden) process.stderr.write("\n");
      resolve(answer);
    });
  });
}

const io: CliIo = {
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
  stdinIsTTY: process.stdin.isTTY === true,
  async readStdin() {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  },
  readSecret: (prompt) => question(prompt, true),
  ask: async (q) => /^y(es)?$/i.test((await question(q, false)).trim()),
  onInterrupt(cb) {
    handlers.add(cb);
    return () => handlers.delete(cb);
  },
};

const code = await runCli(process.argv.slice(2), io);
process.stdout.write("", () => process.exit(code));
