// spec-M12 ports/search — web-search providers (spec §Search provider protocol).
import type { SearchOutcome, SearchProviderId, SearchResult } from "../domain/model/index.js";

export type { SearchOutcome, SearchProviderId, SearchResult };

export interface SearchRequest {
  query: string;
  /** Results requested from the provider (`search.resultsPerQuery`). */
  num: number;
  /** Cap on normalised results across sections (`search.maxNormalisedResultsPerQuery`). */
  maxResults: number;
  /** First `R<n>` id of this call (ids are per run, in emission order). */
  idStart: number;
  signal: AbortSignal;
}

export interface SearchProvider {
  readonly id: SearchProviderId;
  /** Never rejects: every failure is a `SearchOutcome` (C02); an aborted signal yields `cancelled`. */
  search(req: SearchRequest): Promise<SearchOutcome>;
}
