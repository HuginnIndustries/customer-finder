// T-KIT-04 shared contract suite (A01): ProspectSource — ok / empty / truncated / skipped (needs_area, needs_opt_in,
// budget) / error / cancel. Run for FakeProspectSource (MS5), LocalRecordSource (MS18), Overpass + NPI under stub
// servers (MS20). `make` returns a source primed for the scenario; an error must never be an empty ok (C02).
import { describe, expect, it } from "vitest";
import type { SearchArea } from "../../src/domain/model/index.js";
import type { ProspectSource, SourceSelector } from "../../src/ports/sources.js";

export type SourceScenario = "ok" | "empty" | "truncated" | "needs_area" | "needs_opt_in" | "budget" | "error" | "slow";

export const EMPORIA_AREA: SearchArea = {
  label: "Emporia, KS",
  state: "KS",
  city: "emporia",
  bbox: { s: 38.317932, w: -96.242061, n: 38.440708, e: -96.140525 },
  osmRelationId: 129669,
};

export function prospectSourceContract(
  name: string,
  make: (s: SourceScenario) => ProspectSource | Promise<ProspectSource>,
  selectors: readonly SourceSelector[],
  /** Scenarios a real adapter cannot produce, each with the reason (shown as a skipped test; MS20). */
  opts: { unsupported?: Partial<Record<SourceScenario, string>> } = {},
): void {
  const unsupported = opts.unsupported ?? {};
  const sig = () => new AbortController().signal;
  describe(`T-KIT-04 ProspectSource contract: ${name}`, () => {
    it("ok: records of this source with a key, a name and a status", async () => {
      const src = await make("ok");
      const out = await src.query(EMPORIA_AREA, selectors, sig());
      expect(out.kind).toBe("ok");
      if (out.kind !== "ok") return;
      expect(out.records.length).toBeGreaterThan(0);
      expect(out.truncated).toBe(false);
      for (const r of out.records) {
        expect(r.sourceId).toBe(src.id);
        expect(r.sourceKey).not.toBe("");
        expect(r.name.trim()).not.toBe("");
        expect(["open", "closed", "inactive", "unknown"]).toContain(r.status);
      }
    });
    it("empty: ok with zero records and no error text", async () => {
      const out = await (await make("empty")).query(EMPORIA_AREA, selectors, sig());
      expect(out).toMatchObject({ kind: "ok", records: [], truncated: false });
    });
    it.skipIf(unsupported.truncated !== undefined)(
      `truncated is flagged with a warning${unsupported.truncated ? ` — n/a: ${unsupported.truncated}` : ""}`,
      async () => {
        const out = await (await make("truncated")).query(EMPORIA_AREA, selectors, sig());
        expect(out.kind === "ok" && out.truncated).toBe(true);
        expect(out.kind === "ok" && out.warnings.length).toBeGreaterThan(0);
      },
    );
    it.each(["needs_area", "needs_opt_in", "budget"] as const)("skipped: %s", async (reason) => {
      expect(await (await make(reason)).query(EMPORIA_AREA, selectors, sig())).toEqual({ kind: "skipped", reason });
    });
    it("error is an error with a message — never an empty ok (C02)", async () => {
      const out = await (await make("error")).query(EMPORIA_AREA, selectors, sig());
      expect(out.kind).toBe("error");
      expect(out.kind === "error" && out.message.length).toBeGreaterThan(0);
    });
    it('cancel during the query → error "Cancelled", never rejects', async () => {
      const src = await make("slow");
      const ac = new AbortController();
      const p = src.query(EMPORIA_AREA, selectors, ac.signal);
      setTimeout(() => ac.abort(), 5);
      await expect(p).resolves.toEqual({ kind: "error", message: "Cancelled", retryable: false });
    });
  });
}
