// Run-row finalisation shared by the four run bodies (web / AI-knowledge discovery, sources-mode discovery, CSV
// import, dataset import): spec-R054 / SM4 / SM7 "inserted at start and finalised exactly once in every outcome"
// (review A02 F2). The success row is written inside the persist transaction, but the run only counts as finalised
// once that transaction has COMMITTED — a failing finish statement or COMMIT rolls the row back to `running`, so the
// failure path must still be able to finalise it as `failed`.

export class RunFinaliser {
  #done = false;
  #pending = false;

  /** True once a final status is durably written. */
  get done(): boolean {
    return this.#done;
  }

  /**
   * Finalises outside a transaction (failure / cancel paths and the abort listener). Writes at most once; when the
   * write itself throws the run stays unfinalised (a later path may try again) and the error propagates.
   */
  now(write: () => void): void {
    if (this.#done) return;
    write();
    this.#done = true;
  }

  /**
   * Inside the persist transaction: writes the success row unless the run is already final. Returns false when it
   * is (the caller throws to roll its transaction back). The run is final only after `committed()`.
   */
  inTransaction(write: () => void): boolean {
    if (this.#done) return false;
    write();
    this.#pending = true;
    return true;
  }

  /** Call right after the persist transaction returned (COMMIT succeeded). */
  committed(): void {
    if (this.#pending) this.#done = true;
    this.#pending = false;
  }

  /** Call when the persist transaction threw (everything, the success row included, rolled back). */
  rolledBack(): void {
    this.#pending = false;
  }
}
