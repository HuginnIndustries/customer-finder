// windows-1252 decoding (domain/text): the WHATWG table for 0x80–0x9F is applied by the code, because Node's
// TextDecoder decodes those bytes as C1 controls on Node 22.19.0 (CI failure of the MS11 push, T-GATE-09).
import { describe, expect, it } from "vitest";
import { decodeWindows1252, isWindows1252Label } from "../../src/domain/text/index.js";

describe("windows-1252 (domain/text)", () => {
  it("maps 0x80–0x9F per WHATWG index-windows-1252 and the rest as Latin-1", () => {
    const high = Uint8Array.from({ length: 32 }, (_, i) => 0x80 + i);
    expect(decodeWindows1252(high)).toBe("€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ");
    expect(decodeWindows1252(Uint8Array.from([0x41, 0xe9, 0xff, 0xa0]))).toBe("Aéÿ\u00a0");
    const long = new Uint8Array(20_000).fill(0x93);
    expect(decodeWindows1252(long)).toBe("“".repeat(20_000));
  });
  it("recognises the WHATWG labels of windows-1252", () => {
    for (const l of ["windows-1252", "latin1", "ISO-8859-1", "us-ascii", "cp1252"])
      expect(isWindows1252Label(l)).toBe(true);
    for (const l of ["utf-8", "iso-8859-2", "windows-1250"]) expect(isWindows1252Label(l)).toBe(false);
  });
});
