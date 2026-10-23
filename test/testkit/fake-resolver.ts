// FakeResolver (spec-M36): hostname → address map for the fetch-gate tests (no DNS).
import type { ResolvedAddress, Resolver } from "../../src/ports/resolver.js";

export class FakeResolver implements Resolver {
  readonly lookups: string[] = [];
  readonly #map = new Map<string, string[]>();
  constructor(map: Record<string, string[]> = {}) {
    for (const [h, a] of Object.entries(map)) this.#map.set(h.toLowerCase(), a);
  }
  set(host: string, addresses: string[]): this {
    this.#map.set(host.toLowerCase(), addresses);
    return this;
  }
  async lookup(host: string, signal?: AbortSignal): Promise<ResolvedAddress[]> {
    this.lookups.push(host);
    if (signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
    const a = this.#map.get(host.toLowerCase());
    if (!a || a.length === 0) throw Object.assign(new Error(`ENOTFOUND ${host}`), { code: "ENOTFOUND" });
    return a.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  }
}
