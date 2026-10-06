// MS11 exit gate (part 1): T-GATE-01..12 and T-KIT-02 on the real FetchGate (spec-M14) against the stub web server
// on 127.0.0.1 and FakeResolver. No test touches the network: every host name is resolved by FakeResolver, and a
// socket only ever goes to the stub's loopback address. Negative-path tests run the real IP policy; positive-path
// tests use the test-only classifier of DNS answers (the stub's 127.0.0.1 counts as public) and a dial hook that maps
// port 80/443 to the stub's ephemeral port (spec §Acceptance Scenarios harness).
import { afterEach, describe, expect, it } from "vitest";
import { type DialTarget, decodeBody, FetchGate } from "../../src/adapters/fetch-gate/index.js";
import { WorkerHtmlExtractor } from "../../src/adapters/system/html-extractor.js";
import { ThreadWorkerHost } from "../../src/adapters/system/worker-host.js";
import { Redactor } from "../../src/domain/redact/index.js";
import type { FetchBudgets, FetchContext } from "../../src/ports/fetch.js";
import { pageFetcherContract } from "../contract/page-fetcher.js";
import { FakeClock } from "../testkit/fake-clock.js";
import { FakeLlm } from "../testkit/fake-llm.js";
import { MemoryUsageLedger } from "../testkit/fake-misc.js";
import { FakeResolver } from "../testkit/fake-resolver.js";
import { configureProviders, createTestServices, type TestServices } from "../testkit/services.js";
import {
  dialNever,
  dialTo,
  type StubRoute,
  StubWebServer,
  silentTcp,
  stubIsPublic,
} from "../testkit/stub-web-server.js";
import { createTestContainer } from "../testkit/test-container.js";
import { TS_WORKER_EXEC_ARGV } from "../testkit/worker-host.js";

const VERSION = "0.0.0-test";
const UA = `customer-finder/${VERSION} (+local install)`;
const CTX: FetchContext = { operationId: "op-gate", operationKind: "find_contacts", prospectId: null };
const B: FetchBudgets = { maxBytes: 2_000_000, maxRedirects: 5, connectTimeoutMs: 5000, totalTimeoutMs: 10_000 };
const sig = () => new AbortController().signal;

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

async function stub(routes: Record<string, StubRoute> = {}): Promise<StubWebServer> {
  const s = await StubWebServer.start(routes);
  cleanup.push(() => s.close());
  return s;
}

interface GateSetup {
  gate: FetchGate;
  resolver: FakeResolver;
  usage: MemoryUsageLedger;
  dials: DialTarget[];
}

/** A gate; `positive` enables the test-only classifier of DNS answers + the dial hook to `port`. */
function gateFor(opts: { hosts?: Record<string, string[]>; port?: number; positive?: boolean; tls?: boolean } = {}) {
  const resolver = new FakeResolver(opts.hosts ?? {});
  const clock = new FakeClock();
  const usage = new MemoryUsageLedger(clock);
  const dials: DialTarget[] = [];
  const testOnly: NonNullable<ConstructorParameters<typeof FetchGate>[0]["testOnly"]> = {
    // negative-path gates get a recording hook that never opens a socket, so "before any socket" is observable and
    // even a broken gate cannot reach a public address
    dial: opts.port === undefined ? dialNever(dials) : dialTo(opts.port, opts.tls ?? false, dials),
  };
  if (opts.positive) testOnly.classifyResolved = stubIsPublic;
  const gate = new FetchGate({ resolver, usage, clock, redactor: new Redactor(), version: VERSION, testOnly });
  return { gate, resolver, usage, dials } satisfies GateSetup;
}

const PAGE = "<html><head><title>Site</title></head><body><p>Hello from the site.</p></body></html>";

describe("FetchGate (MS11)", () => {
  // ------------------------------------------------------------------------------------------------ T-KIT-02 (real)
  pageFetcherContract("FetchGate against the stub web server", async () => {
    const s = await stub({
      "/page": { body: PAGE },
      "/redirect": { redirect: "/page" },
      "/big": { body: `<html>${"a".repeat(300_000 - 6)}`, contentLength: false },
      "/huge": { body: `<html>${"a".repeat(300_000 - 6)}` },
      "/pdf": { body: "%PDF-1.4", headers: { "content-type": "application/pdf" } },
    });
    const { gate } = gateFor({ hosts: { "site.test": ["127.0.0.1"] }, port: s.port, positive: true });
    return { fetcher: gate, base: "http://site.test" };
  });

  it("T-GATE-01 P6 table: every entry refused before any resolution or socket", async () => {
    const { gate, resolver, dials, usage } = gateFor();
    const table = [
      "http://[::1]/",
      "http://[::1]:8080/admin",
      "http://[::ffff:127.0.0.1]/",
      "http://[::ffff:169.254.169.254]/latest/meta-data/",
      "http://[fe80::1]/",
      "http://[fd00::1]/",
      "http://localhost./",
      "http://127.0.0.1/",
      "http://2130706433/",
      "http://0x7f.1/",
      "http://127.1/",
      "http://0.0.0.0/",
      "http://169.254.169.254/",
      "example.com",
    ];
    for (const u of table) {
      const out = await gate.fetch(u, B, sig(), CTX);
      expect(out.kind, u).toBe("blocked");
    }
    expect(resolver.lookups).toEqual([]);
    expect(dials).toEqual([]);
    expect(usage.entries.map((e) => e.outcome)).toEqual(table.map(() => "blocked_gate"));
  });

  it("T-GATE-02 DNS answers: a rebinding name and a mixed answer set are both refused", async () => {
    const { gate, dials } = gateFor({
      hosts: { "rebind.test": ["127.0.0.1"], "mixed.test": ["93.184.215.14", "10.0.0.5"] },
    });
    const a = await gate.fetch("http://rebind.test/", B, sig(), CTX);
    const b = await gate.fetch("http://mixed.test/", B, sig(), CTX);
    expect(a).toMatchObject({ kind: "blocked" });
    expect(b).toMatchObject({ kind: "blocked" });
    expect(a.kind === "blocked" && a.reason).toContain("127.0.0.1");
    expect(b.kind === "blocked" && b.reason).toContain("10.0.0.5");
    expect(dials).toEqual([]);
  });

  it("T-GATE-03 redirect hops are re-gated: → internal name and → metadata address refused at the hop", async () => {
    const s = await stub({
      "/to-internal": { redirect: "http://internal.test/" },
      "/to-metadata": { redirect: "http://169.254.169.254/latest/meta-data/" },
    });
    // the stub's address is public only for public.test; internal.test resolves to 10.0.0.1 (real policy applies)
    const { gate, dials } = gateFor({
      hosts: { "public.test": ["127.0.0.1"], "internal.test": ["10.0.0.1"] },
      port: s.port,
      positive: true,
    });
    const a = await gate.fetch("http://public.test/to-internal", B, sig(), CTX);
    const b = await gate.fetch("http://public.test/to-metadata", B, sig(), CTX);
    expect(a.kind === "blocked" && a.reason).toMatch(/internal\.test resolves to a non-public address \(10\.0\.0\.1/);
    expect(b.kind === "blocked" && b.reason).toMatch(/169\.254\.169\.254/);
    expect(s.paths()).toEqual(["public.test/to-internal", "public.test/to-metadata"]);
    expect(dials.map((d) => d.hostname)).toEqual(["public.test", "public.test"]);
  });

  it("T-GATE-04 hop limit (refused at the 6th redirect) and https → http downgrade refused", async () => {
    const routes: Record<string, StubRoute> = { "/final": { body: PAGE } };
    for (let i = 0; i < 7; i++) routes[`/r${i}`] = { redirect: `/r${i + 1}` };
    routes["/r7"] = { redirect: "/final" };
    routes["/five0"] = { redirect: "/five1" };
    for (let i = 1; i < 4; i++) routes[`/five${i}`] = { redirect: `/five${i + 1}` };
    routes["/five4"] = { redirect: "/final" };
    routes["/down"] = { redirect: "http://site.test/final" };
    const s = await stub(routes);
    const { gate } = gateFor({ hosts: { "site.test": ["127.0.0.1"] }, port: s.port, positive: true });
    const tooMany = await gate.fetch("http://site.test/r0", B, sig(), CTX);
    expect(tooMany).toEqual({ kind: "blocked", reason: "too many redirects (more than 5)" });
    expect(s.paths()).toEqual(["/r0", "/r1", "/r2", "/r3", "/r4", "/r5"].map((p) => `site.test${p}`));
    // exactly five redirects are fine
    const five = await gate.fetch("http://site.test/five0", B, sig(), CTX);
    expect(five.kind === "ok" && five.hops.length).toBe(6);
    s.requests.length = 0;
    const down = await gate.fetch("https://site.test/down", B, sig(), CTX);
    expect(down).toEqual({ kind: "blocked", reason: "redirect from https to http refused" });
    expect(s.paths()).toEqual(["site.test/down"]);
  });

  it("T-GATE-05 userinfo and non-standard ports are refused", async () => {
    const { gate, resolver, dials } = gateFor({ hosts: { "site.test": ["93.184.215.14"] } });
    expect(await gate.fetch("https://user@site.test/", B, sig(), CTX)).toMatchObject({ kind: "blocked" });
    expect(await gate.fetch("http://site.test:8080/", B, sig(), CTX)).toEqual({
      kind: "blocked",
      reason: "port 8080 not allowed",
    });
    expect([resolver.lookups, dials]).toEqual([[], []]);
  });

  it("T-GATE-06 pinning and identity: one resolution per hop, validated address, Host, UA, never a Cookie", async () => {
    const s = await stub({
      "/start": { redirect: "/next", headers: { "set-cookie": "session=abc; Path=/" } },
      "/next": { body: PAGE, headers: { "set-cookie": "again=1" } },
    });
    const { gate, resolver, dials } = gateFor({ hosts: { "site.test": ["127.0.0.1"] }, port: s.port, positive: true });
    const out = await gate.fetch("http://site.test/start", B, sig(), CTX);
    expect(out.kind === "ok" && out.hops).toEqual(["http://site.test/start", "http://site.test/next"]);
    expect(resolver.lookups).toEqual(["site.test", "site.test"]);
    expect(dials.map((d) => [d.hostname, d.address])).toEqual([
      ["site.test", "127.0.0.1"],
      ["site.test", "127.0.0.1"],
    ]);
    expect(s.requests).toHaveLength(2);
    for (const r of s.requests) {
      // site.test does not exist in DNS: the connection can only have used the pinned address
      expect([r.host, r.localAddress, r.headers["user-agent"]]).toEqual(["site.test", "127.0.0.1", UA]);
      expect(r.headers.cookie).toBeUndefined();
      expect(r.headers.authorization).toBeUndefined();
    }
    expect(gate.userAgent).toBe(UA);
  });

  it("T-GATE-07 byte cap: a 5 MB stream is cut at 2 MB; an announced 9 MB body is refused unread", async () => {
    const s = await stub({
      "/five-mb": { body: `<html>${"x".repeat(5_000_000)}`, contentLength: false },
      "/nine-mb": { body: PAGE, announcedLength: 9_000_000 },
    });
    const { gate } = gateFor({ hosts: { "site.test": ["127.0.0.1"] }, port: s.port, positive: true });
    const big = await gate.fetch("http://site.test/five-mb", B, sig(), CTX);
    expect(big.kind === "ok" && [big.truncated, big.bytes, big.body.length]).toEqual([true, 2_000_000, 2_000_000]);
    const nine = await gate.fetch("http://site.test/nine-mb", B, sig(), CTX);
    expect(nine).toMatchObject({ kind: "error", error: "too_large" });
  });

  it("T-GATE-08 content type outside the allowlist is refused after the headers", async () => {
    const s = await stub({
      "/img": { body: "\x89PNG", headers: { "content-type": "image/png" } },
      "/none": { body: "x", headers: { "content-type": "" } },
      "/xhtml": { body: PAGE, headers: { "content-type": "application/xhtml+xml" } },
      "/text": { body: "plain", headers: { "content-type": "text/plain; charset=utf-8" } },
    });
    const { gate } = gateFor({ hosts: { "site.test": ["127.0.0.1"] }, port: s.port, positive: true });
    expect(await gate.fetch("http://site.test/img", B, sig(), CTX)).toMatchObject({
      kind: "error",
      error: "content_type",
      message: "content type image/png refused",
    });
    expect(await gate.fetch("http://site.test/none", B, sig(), CTX)).toMatchObject({ error: "content_type" });
    expect((await gate.fetch("http://site.test/xhtml", B, sig(), CTX)).kind).toBe("ok");
    expect((await gate.fetch("http://site.test/text", B, sig(), CTX)).kind).toBe("ok");
  });

  it("T-GATE-09 charset: windows-1252 declared only by <meta charset> is decoded correctly", async () => {
    const cp1252 = Buffer.concat([
      Buffer.from('<html><head><meta charset="windows-1252"><title>t</title></head><body>Caf', "latin1"),
      Buffer.from([0xe9, 0x20, 0x93, 0x71, 0x94, 0x20, 0x80]),
      Buffer.from("</body></html>", "latin1"),
    ]);
    const s = await stub({
      "/cp1252": { body: cp1252, headers: { "content-type": "text/html" } },
      "/header-wins": { body: cp1252, headers: { "content-type": "text/html; charset=utf-8" } },
    });
    const { gate } = gateFor({ hosts: { "site.test": ["127.0.0.1"] }, port: s.port, positive: true });
    const out = await gate.fetch("http://site.test/cp1252", B, sig(), CTX);
    expect(out.kind === "ok" && out.body).toContain("Café “q” €");
    const hdr = await gate.fetch("http://site.test/header-wins", B, sig(), CTX);
    expect(hdr.kind === "ok" && hdr.body).toContain("Caf\uFFFD");
    // http-equiv form, UTF-8 default and the cut on a character boundary
    const enc = new TextEncoder();
    expect(
      decodeBody(
        Buffer.from('<meta http-equiv="Content-Type" content="text/html; charset=iso-8859-1">\xe9', "latin1"),
        "text/html",
        false,
      ),
    ).toContain("é");
    expect(decodeBody(enc.encode("plain é"), "text/html", false)).toBe("plain é");
    expect(decodeBody(enc.encode("ab€").subarray(0, 4), "text/html", true)).toBe("ab");
  });

  it("T-GATE-10 timeouts: a handshake that never completes → connect timeout; a 1 byte/s body → total timeout", async () => {
    const tcp = await silentTcp();
    cleanup.push(() => tcp.close());
    const slow = gateFor({ hosts: { "slow.test": ["127.0.0.1"] }, port: tcp.port, positive: true, tls: true });
    const t0 = Date.now();
    const c = await slow.gate.fetch("https://slow.test/", { ...B, connectTimeoutMs: 1000 }, sig(), CTX);
    expect(c).toMatchObject({ kind: "error", error: "timeout", message: "connect timeout after 1000 ms" });
    expect(Date.now() - t0).toBeLessThan(B.totalTimeoutMs);
    const s = await stub({ "/drip": { body: "<html>".padEnd(60, "x"), dripMs: 1000 } });
    const { gate } = gateFor({ hosts: { "site.test": ["127.0.0.1"] }, port: s.port, positive: true });
    const t1 = Date.now();
    const d = await gate.fetch("http://site.test/drip", { ...B, totalTimeoutMs: 1500 }, sig(), CTX);
    expect(d).toMatchObject({ kind: "error", error: "timeout", message: "total timeout after 1500 ms" });
    expect(Date.now() - t1).toBeLessThan(10_000);
  });

  it("T-GATE-11 metering: blocked and ok fetches are api_usage rows (service fetch) of the calling operation", async () => {
    const s = await stub({ "/page": { body: PAGE } });
    const { gate, usage } = gateFor({ hosts: { "site.test": ["127.0.0.1"] }, port: s.port, positive: true });
    const ctx: FetchContext = { operationId: "op-7", operationKind: "enrich", searchRunId: 3 };
    await gate.fetch("http://169.254.169.254/", B, sig(), ctx);
    await gate.fetch("http://site.test/page", B, sig(), ctx);
    const ac = new AbortController();
    ac.abort();
    await gate.fetch("http://site.test/page", B, ac.signal, ctx);
    expect(usage.entries.map((e) => [e.service, e.provider, e.outcome, e.operationId, e.operationKind])).toEqual([
      ["fetch", "169.254.169.254", "blocked_gate", "op-7", "enrich"],
      ["fetch", "site.test", "ok", "op-7", "enrich"],
      ["fetch", "site.test", "cancelled", "op-7", "enrich"],
    ]);
    expect(usage.entries[1]).toMatchObject({ searchRunId: 3, bytes: new TextEncoder().encode(PAGE).length });
  });

  it("T-GATE-12 link following: look-alike, userinfo and other-port links on a homepage are never fetched", async () => {
    const filler = "Springfield School serves families with programs, clubs and community events every week. ";
    const home = `<html><body><h1>Springfield School</h1><p>${filler.repeat(3)}</p>
      <a href="https://school.example.attacker.test/lookalike-only">Contact</a>
      <a href="https://user@school.example/userinfo-only">Contact</a>
      <a href="https://school.example:8443/port-only">Contact</a>
      <a href="http://school.example/scheme-only">Contact</a>
      <a href="/contact">Contact</a></body></html>`;
    const contact = `<html><body><h1>Contact</h1><p>${filler.repeat(2)}</p>
      <p>Athletic Director: Pat Example — pat@school.example — (217) 555-0123</p></body></html>`;
    const s = await stub({ "/": { body: home }, "/contact": { body: contact } });
    const host = new ThreadWorkerHost({ execArgv: TS_WORKER_EXEC_ARGV });
    const { gate, dials } = gateFor({
      hosts: { "school.example": ["127.0.0.1"], "school.example.attacker.test": ["127.0.0.1"] },
      port: s.port,
      positive: true,
    });
    const c = createTestContainer();
    const t: TestServices = await createTestServices({
      container: c,
      fetcher: gate,
      extractor: new WorkerHtmlExtractor({ host }),
    });
    cleanup.push(() => t.dispose());
    await configureProviders(t, { search: false });
    const id = t.pipeline.create({
      name: "Springfield School",
      location: "Springfield, IL",
      website: "https://school.example/",
    }).id;
    t.c.llm.push(
      FakeLlm.text(
        JSON.stringify({
          contacts: [
            {
              name: "Pat Example",
              title: "Athletic Director",
              email: "pat@school.example",
              phone: "(217) 555-0123",
              source_url: "https://school.example/contact",
            },
          ],
          general: null,
        }),
      ),
    );
    const r = await (await t.contacts.find(id)).done;
    expect(r.report.status).toBe("succeeded");
    expect(t.contacts.list(id)[0]).toMatchObject({ email: "pat@school.example", verified: true });
    const fetched = s.paths();
    expect(fetched).toContain("school.example/");
    expect(fetched).toContain("school.example/contact");
    for (const p of fetched) {
      expect(p.startsWith("school.example/")).toBe(true);
      expect(p).not.toMatch(/lookalike-only|userinfo-only|port-only|scheme-only/);
    }
    expect(dials.every((d) => d.hostname === "school.example" && d.port === 443)).toBe(true);
    expect(host.liveWorkers).toBe(0);
  });
});
