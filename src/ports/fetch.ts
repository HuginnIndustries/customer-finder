// spec-M12 ports/fetch — the untrusted-URL fetcher (spec §FetchGate, step 8 result shape).

export interface FetchBudgets {
  maxBytes: number;
  maxRedirects: number;
  connectTimeoutMs: number;
  totalTimeoutMs: number;
}

export type FetchErrorKind = "timeout" | "network" | "too_large" | "content_type" | "cancelled" | "http_status" | "tls";

export type FetchOutcome =
  | {
      kind: "ok";
      finalUrl: string;
      status: number;
      hops: string[];
      bytes: number;
      truncated: boolean;
      contentType: string;
      body: string;
    }
  | { kind: "blocked"; reason: string }
  | { kind: "error"; error: FetchErrorKind; message: string; status?: number };

export interface PageFetcher {
  /** Never rejects; every attempt is recorded in `api_usage` by the implementation (service "fetch"). */
  fetch(url: string, budgets: FetchBudgets, signal: AbortSignal): Promise<FetchOutcome>;
}
