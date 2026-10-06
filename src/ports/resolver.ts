// spec-M12 ports/resolver — DNS resolution for the fetch gate (production: dns.promises.lookup all/verbatim).

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export interface Resolver {
  /** All A/AAAA answers (the gate requires every one to be public, spec-R122). Rejects on resolution failure. */
  lookup(host: string, signal?: AbortSignal): Promise<ResolvedAddress[]>;
}
