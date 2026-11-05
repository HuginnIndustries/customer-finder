// PR #3 final review R3-1 at the service and domain level (a real SQLite store and the testkit fakes), for every
// shell — a vanity number's letters are part of the phone wherever a phone decides `verified` (A05 R5, the Q2-1 rule):
// - T-MRG-09 MergeService: a verified duplicate contact folded into a kept contact carries `verified` only when the
//   kept contact holds the same phone by letters and digits, case-folded — `1-800-FLOWERS` folded into
//   `1-800-ATTACKR` (both the digits `1800`) drops it; `1 800 flowers` keeps it; a filled phone keeps it;
// - T-DEC-10 the decoder's verbatim check (spec-R075): a phone with letters is verified only when its letters occur in
//   the supplied content too — `1-620-555-GROW` is not verified by a page that shows `1-620-555-FLOW`.
// The tests use literals and symbols that exist on 4c9edde, so they fail there on the behaviour, not on an import.
import { afterEach, describe, expect, it } from "vitest";
import { isVerified } from "../../src/domain/decode/index.js";
import { createTestServices, type TestServices } from "../testkit/services.js";

const live: TestServices[] = [];
afterEach(() => {
  for (const t of live.splice(0)) t.dispose();
});
async function services(): Promise<TestServices> {
  const t = await createTestServices();
  live.push(t);
  return t;
}

describe("PR #3 final review R3-1: a merge compares a folded contact's phone by letters and digits", () => {
  let n = 0;
  /** Two prospects with one contact each, the same person (no email: the same name → the same dedupe key). */
  function pair(t: TestServices, keptPhone: string | null, droppedPhone: string) {
    n++;
    const keep = t.pipeline.create({ name: `Florist ${n}`, location: "Emporia, KS" }).id;
    const drop = t.pipeline.create({ name: `Florist ${n} (dup)`, location: "Emporia, KS" }).id;
    const kept = t.contacts.add(keep, { name: "Flo", email: null, phone: keptPhone });
    const dropped = t.contacts.add(drop, { name: "Flo", email: null, phone: droppedPhone });
    t.store.repos.contacts.update(dropped.id, { verified: true }, t.c.clock.nowIso());
    // the precondition is persisted: the duplicate is verified, the kept contact is not
    expect(t.store.repos.contacts.get(dropped.id)).toMatchObject({ phone: droppedPhone, verified: true });
    expect(t.store.repos.contacts.get(kept.id)).toMatchObject({ phone: keptPhone, verified: false });
    return { keep, drop, kept: kept.id, dropped: dropped.id };
  }

  it("T-MRG-09 1-800-FLOWERS (verified) folded into 1-800-ATTACKR drops verified (dry run and merge, both editors); '1 800 flowers' and a filled phone keep it", async () => {
    const t = await services();
    for (const editor of ["manual", "agent"] as const) {
      const p = pair(t, "1-800-ATTACKR", "1-800-FLOWERS");
      const dry = t.merge.merge(p.keep, p.drop, { dryRun: true, editor });
      expect(dry.moved.contactsMergedInto).toEqual([{ from: p.dropped, into: p.kept }]);
      expect(dry.warnings.join("\n"), editor).toMatch(/verified flag dropped/);
      expect(dry.warnings.join("\n"), editor).not.toMatch(/verified flag carried over/);
      const r = t.merge.merge(p.keep, p.drop, { editor });
      expect(r.warnings.join("\n"), editor).toMatch(/verified flag dropped/);
      expect(t.store.repos.contacts.get(p.kept), editor).toMatchObject({ phone: "1-800-ATTACKR", verified: false });
      expect(t.store.repos.contacts.get(p.dropped), editor).toBeNull();
    }
    // formatting only — spacing, punctuation, letter case — is the same number
    const same = pair(t, "1-800-FLOWERS", "1 800 flowers");
    expect(t.merge.merge(same.keep, same.drop).warnings.join("\n")).toMatch(/verified flag carried over/);
    expect(t.store.repos.contacts.get(same.kept)).toMatchObject({ phone: "1-800-FLOWERS", verified: true });
    // the kept contact had no phone: it takes the verified one, and the flag with it
    const filled = pair(t, null, "1-800-FLOWERS");
    expect(t.merge.merge(filled.keep, filled.drop).warnings.join("\n")).toMatch(/verified flag carried over/);
    expect(t.store.repos.contacts.get(filled.kept)).toMatchObject({ phone: "1-800-FLOWERS", verified: true });
    // different digits still drop it, as before
    const digits = pair(t, "1-801-FLOWERS", "1-800-FLOWERS");
    t.merge.merge(digits.keep, digits.drop);
    expect(t.store.repos.contacts.get(digits.kept)?.verified).toBe(false);
  });
});

describe("PR #3 final review R3-1: the decoder's verbatim check counts a phone's letters", () => {
  it("T-DEC-10 a phone with letters is verified only when its letters occur in the content too; digits-only phones are unchanged", () => {
    const page = "Order flowers: call 1-620-555-FLOW (toll free) or write to us.";
    const v = (phone: string, content = page) => isVerified({ email: null, phone }, content);
    // the same digits (1620555), other letters: not on the page
    expect(v("1-620-555-GROW")).toBe(false);
    expect(v("1-620-555-FLOWERS")).toBe(false);
    // the number the page shows, however it is formatted or cased
    expect(v("1-620-555-FLOW")).toBe(true);
    expect(v("1 (620) 555 flow")).toBe(true);
    expect(v("1.620.555.Flow")).toBe(true);
    // a longer word on the page is not the number
    expect(v("1-620-555-FLOW", "call 1-620-555-FLOWERS now")).toBe(false);
    // digits-only phones: the digit rule as before (≥ 7 digits, a leading 1 optional)
    expect(v("620-555-0100", "Phone 620.555.0100")).toBe(true);
    expect(v("+1 620 555 0100", "Phone (620) 555-0100")).toBe(true);
    expect(v("620-555-0199", "Phone 620.555.0100")).toBe(false);
    // the email rule is untouched
    expect(isVerified({ email: "flo@florist.example", phone: "1-620-555-GROW" }, `${page} flo@florist.example`)).toBe(
      true,
    );
  });
});
