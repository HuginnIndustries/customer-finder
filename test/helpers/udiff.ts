// Unified diff with n = 0 context in the exact format of Python's
// `difflib.unified_diff(a, b, fromfile, tofile, n=0, lineterm="")` — the tool the spec-prompts probe used to write the
// committed `.v1-to-v2.diff` files. Port of SequenceMatcher (no junk; autojunk only matters for ≥ 200 lines, which
// these texts never reach) → get_opcodes → get_grouped_opcodes(n=0) → unified_diff. Used by T-PRM-06.

type Block = [number, number, number];
type Opcode = ["equal" | "replace" | "delete" | "insert", number, number, number, number];

function matchingBlocks(a: readonly string[], b: readonly string[]): Block[] {
  if (b.length >= 200) throw new Error("udiff helper: autojunk not implemented (b has ≥ 200 lines)");
  const b2j = new Map<string, number[]>();
  b.forEach((line, j) => {
    const l = b2j.get(line);
    if (l) l.push(j);
    else b2j.set(line, [j]);
  });
  const longest = (alo: number, ahi: number, blo: number, bhi: number): Block => {
    let [besti, bestj, bestsize] = [alo, blo, 0];
    let j2len = new Map<number, number>();
    for (let i = alo; i < ahi; i++) {
      const next = new Map<number, number>();
      for (const j of b2j.get(a[i] as string) ?? []) {
        if (j < blo) continue;
        if (j >= bhi) break;
        const k = (j2len.get(j - 1) ?? 0) + 1;
        next.set(j, k);
        if (k > bestsize) [besti, bestj, bestsize] = [i - k + 1, j - k + 1, k];
      }
      j2len = next;
    }
    while (besti > alo && bestj > blo && a[besti - 1] === b[bestj - 1])
      [besti, bestj, bestsize] = [besti - 1, bestj - 1, bestsize + 1];
    while (besti + bestsize < ahi && bestj + bestsize < bhi && a[besti + bestsize] === b[bestj + bestsize]) bestsize++;
    return [besti, bestj, bestsize];
  };
  const queue: [number, number, number, number][] = [[0, a.length, 0, b.length]];
  const blocks: Block[] = [];
  while (queue.length > 0) {
    const [alo, ahi, blo, bhi] = queue.pop() as [number, number, number, number];
    const [i, j, k] = longest(alo, ahi, blo, bhi);
    if (k > 0) {
      blocks.push([i, j, k]);
      if (alo < i && blo < j) queue.push([alo, i, blo, j]);
      if (i + k < ahi && j + k < bhi) queue.push([i + k, ahi, j + k, bhi]);
    }
  }
  blocks.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const merged: Block[] = [];
  let [i1, j1, k1] = [0, 0, 0];
  for (const [i2, j2, k2] of blocks) {
    if (i1 + k1 === i2 && j1 + k1 === j2) k1 += k2;
    else {
      if (k1) merged.push([i1, j1, k1]);
      [i1, j1, k1] = [i2, j2, k2];
    }
  }
  if (k1) merged.push([i1, j1, k1]);
  merged.push([a.length, b.length, 0]);
  return merged;
}

function opcodes(a: readonly string[], b: readonly string[]): Opcode[] {
  let i = 0;
  let j = 0;
  const out: Opcode[] = [];
  for (const [ai, bj, size] of matchingBlocks(a, b)) {
    const tag = i < ai && j < bj ? "replace" : i < ai ? "delete" : j < bj ? "insert" : null;
    if (tag) out.push([tag, i, ai, j, bj]);
    i = ai + size;
    j = bj + size;
    if (size) out.push(["equal", ai, i, bj, j]);
  }
  return out;
}

function groupedOpcodes(a: readonly string[], b: readonly string[]): Opcode[][] {
  let codes = opcodes(a, b);
  if (codes.length === 0) codes = [["equal", 0, 1, 0, 1]];
  const first = codes[0] as Opcode;
  if (first[0] === "equal") codes[0] = ["equal", first[2], first[2], first[4], first[4]];
  const last = codes[codes.length - 1] as Opcode;
  if (last[0] === "equal") codes[codes.length - 1] = ["equal", last[1], last[1], last[3], last[3]];
  const groups: Opcode[][] = [];
  let group: Opcode[] = [];
  for (const [tag, i1, i2, j1, j2] of codes) {
    let [a1, b1] = [i1, j1];
    if (tag === "equal" && i2 - i1 > 0) {
      group.push([tag, i1, i1, j1, j1]);
      groups.push(group);
      group = [];
      [a1, b1] = [i2, j2];
    }
    group.push([tag, a1, i2, b1, j2]);
  }
  if (group.length > 0 && !(group.length === 1 && (group[0] as Opcode)[0] === "equal")) groups.push(group);
  return groups;
}

function rangeUnified(start: number, stop: number): string {
  let beginning = start + 1;
  const length = stop - start;
  if (length === 1) return `${beginning}`;
  if (length === 0) beginning -= 1;
  return `${beginning},${length}`;
}

export function unifiedDiff0(a: readonly string[], b: readonly string[], fromFile: string, toFile: string): string[] {
  const out: string[] = [];
  for (const group of groupedOpcodes(a, b)) {
    if (out.length === 0) out.push(`--- ${fromFile}`, `+++ ${toFile}`);
    const f = group[0] as Opcode;
    const l = group[group.length - 1] as Opcode;
    out.push(`@@ -${rangeUnified(f[1], l[2])} +${rangeUnified(f[3], l[4])} @@`);
    for (const [tag, i1, i2, j1, j2] of group) {
      if (tag === "equal") {
        for (let k = i1; k < i2; k++) out.push(` ${a[k]}`);
        continue;
      }
      if (tag === "replace" || tag === "delete") for (let k = i1; k < i2; k++) out.push(`-${a[k]}`);
      if (tag === "replace" || tag === "insert") for (let k = j1; k < j2; k++) out.push(`+${b[k]}`);
    }
  }
  return out;
}
