// FakeSearch (spec-M36): a SearchProvider fed by recorded provider bodies (test/fixtures/search/*), normalised with
// the real domain normaliser, or by scripted outcomes. Records every request.
import { readFileSync } from "node:fs";
import path from "node:path";
import { normaliseSearchResponse } from "../../src/domain/search-normalise/index.js";
import type { SearchOutcome, SearchProvider, SearchProviderId, SearchRequest } from "../../src/ports/search.js";

export type SearchScript =
  | { body: unknown; status?: number }
  | { outcome: SearchOutcome }
  | ((req: SearchRequest) => SearchOutcome | Promise<SearchOutcome>);

const FIXTURES = path.resolve(import.meta.dirname, "../fixtures/search");

export function searchFixture(provider: "serper" | "serpapi" | "google-cse", name = "all-sections"): unknown {
  return JSON.parse(readFileSync(path.join(FIXTURES, provider, `${name}.json`), "utf8"));
}

export class FakeSearch implements SearchProvider {
  readonly requests: SearchRequest[] = [];
  readonly #byQuery = new Map<string, SearchScript>();
  constructor(
    readonly id: SearchProviderId = "serper",
    private readonly fallback: SearchScript = { outcome: { kind: "empty" } },
    readonly retrievedAt = "2026-10-06T08:00:00.000Z",
  ) {}
  on(query: string, s: SearchScript): this {
    this.#byQuery.set(query, s);
    return this;
  }
  async search(req: SearchRequest): Promise<SearchOutcome> {
    this.requests.push(req);
    if (req.signal.aborted) return { kind: "cancelled" };
    const s = this.#byQuery.get(req.query) ?? this.fallback;
    let out: SearchOutcome;
    if (typeof s === "function") out = await s(req);
    else if ("outcome" in s) out = s.outcome;
    else
      out = normaliseSearchResponse(this.id, s.status ?? 200, s.body, {
        query: req.query,
        retrievedAt: this.retrievedAt,
        cap: req.maxResults,
        idStart: req.idStart,
      });
    if (req.signal.aborted) return { kind: "cancelled" };
    return out;
  }
}
