// spec-M19 adapters/system — the production `Resolver` port for the fetch gate (spec-R122): every A/AAAA answer via
// `dns.promises.lookup(host, {all: true, verbatim: true})`, raced against the caller's signal (the OS resolver call
// itself cannot be aborted; the gate also bounds it with its total timeout).
import { lookup } from "node:dns/promises";
import type { ResolvedAddress, Resolver } from "../../ports/resolver.js";

export class SystemResolver implements Resolver {
  async lookup(host: string, signal?: AbortSignal): Promise<ResolvedAddress[]> {
    if (signal?.aborted) throw abortError();
    const answers = lookup(host, { all: true, verbatim: true });
    const out = await (signal
      ? Promise.race([
          answers,
          new Promise<never>((_, reject) =>
            signal.addEventListener("abort", () => reject(abortError()), { once: true }),
          ),
        ])
      : answers);
    return out.map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }));
  }
}

function abortError(): Error {
  const e = new Error("The operation was aborted");
  e.name = "AbortError";
  return e;
}
