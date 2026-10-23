import { describe, expect, it } from "vitest";
import {
  contactDedupeKey,
  firstWinsDuplicates,
  isSharedHost,
  namesMatch,
  prospectDedupeKey,
  recordMergeKeys,
  resolveProspectKey,
  websiteKey,
  zip5,
} from "../../src/domain/dedupe/index.js";
import { isDenylistedHost } from "../../src/domain/heuristics/denylist.js";
import { classifyIp, NON_PUBLIC_V4, NON_PUBLIC_V6 } from "../../src/domain/ip-policy/index.js";
import type { NormalisedRecord } from "../../src/domain/model/index.js";
import {
  OUTREACH_EVENTS,
  OUTREACH_STATUSES,
  type OutreachEvent,
  type OutreachStatus,
  outreachTransition,
  PROSPECT_STATUSES,
  prospectTransition,
} from "../../src/domain/model/index.js";
import { groupByMergeKeys } from "../../src/domain/records/index.js";
import { REDACTED, Redactor, redactAndTruncate } from "../../src/domain/redact/index.js";
import {
  codePointLength,
  csvField,
  csvWrite,
  normaliseEmail,
  normalisePhone,
  normKey,
  truncateCodePoints,
} from "../../src/domain/text/index.js";
import { normaliseWebsite, refusedHostName, sameOrigin } from "../../src/domain/url/index.js";

describe("domain kernel I (MS2)", () => {
  it("T-DOM-01 website normalisation", () => {
    const href = (s: string) => {
      const r = normaliseWebsite(s);
      return r.ok ? r.url.href : `invalid:${r.error}`;
    };
    expect(href("example.com")).toBe("https://example.com/");
    expect(href(" https://X.Example/a ")).toBe("https://x.example/a");
    expect(href("HTTP://Example.COM")).toBe("http://example.com/");
    expect(href("ftp://x")).toBe("invalid:unsupported_scheme");
    expect(href("javascript:alert(1)")).toBe("invalid:unsupported_scheme");
    expect(href("https://u:p@x.example")).toBe("invalid:userinfo");
    // further invalid shapes
    expect(href("")).toBe("invalid:empty");
    expect(href("mailto:a@b.example")).toBe("invalid:unsupported_scheme");
    expect(href("http://601 South Clinton Street")).toBe("invalid:whitespace");
    expect(href("example.com:8080/x")).toBe("https://example.com:8080/x");
  });

  it("T-DOM-02 exact origin", () => {
    const base = "https://school.example";
    expect(sameOrigin(base, "https://school.example/staff")).toBe(true);
    expect(sameOrigin(base, "https://school.example.attacker.test/contact")).toBe(false);
    expect(sameOrigin(base, "https://user@school.example/x")).toBe(false);
    expect(sameOrigin(base, "https://school.example:8443/x")).toBe(false);
    expect(sameOrigin(base, "http://school.example/x")).toBe(false);
    // relative links resolve against the base; explicit default port is the same origin
    expect(sameOrigin(base, "/contact")).toBe(true);
    expect(sameOrigin(base, "https://school.example:443/x")).toBe(true);
    expect(sameOrigin(base, "https://School.Example./x")).toBe(true);
  });

  it("T-DOM-03 code-point truncation never splits a surrogate pair", () => {
    const emoji = "ab😀😀cd"; // 😀 is a surrogate pair
    expect(codePointLength(emoji)).toBe(6);
    expect(truncateCodePoints(emoji, 3)).toBe("ab😀");
    expect(truncateCodePoints(emoji, 2)).toBe("ab");
    for (let n = 0; n <= 7; n++) {
      const t = truncateCodePoints(emoji, n);
      expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(t)).toBe(false);
      expect(codePointLength(t)).toBe(Math.min(n, 6));
    }
    const cjk = "東京都渋谷区";
    expect(truncateCodePoints(cjk, 4)).toBe("東京都渋");
    const combining = "e\u0301e\u0301e\u0301"; // é as e + combining acute: 6 code points
    expect(codePointLength(combining)).toBe(6);
    expect(truncateCodePoints(combining, 3)).toBe("e\u0301e");
    expect(truncateCodePoints("𝒳𝒴𝒵", 2)).toBe("𝒳𝒴");
  });

  it("T-DOM-04 dedupe keys", () => {
    expect(prospectDedupeKey({ website: "https://www.Lincoln.example./", name: "x" })).toBe("host:lincoln.example");
    expect(prospectDedupeKey({ website: "http://lincoln.example", name: "y" })).toBe("host:lincoln.example");
    expect(prospectDedupeKey({ name: "Lincoln  High!", location: "Springfield, IL" })).toBe(
      "name:lincoln high|springfield il",
    );
    expect(contactDedupeKey({ email: "Pat@X.example", name: "Pat" })).toBe("email:pat@x.example");
    expect(contactDedupeKey({ name: "Pat  Doe", title: "Athletic Director" })).toBe("name:pat doe|athletic director");
    // NFKC folds full-width forms
    expect(normKey("ＬＩＮＣＯＬＮ")).toBe("lincoln");
    // only one leading www. is removed
    expect(prospectDedupeKey({ website: "www.www.a.example", name: "a" })).toBe("host:www.a.example");
  });

  it("T-DOM-04 record merge keys (A01: host, tel ≥ 10 digits, nz)", () => {
    expect(
      recordMergeKeys({
        website: "ehs.example",
        phone: "(620) 341-2365",
        name: "Emporia High School",
        postcode: "66801-1234",
      }),
    ).toEqual(["host:ehs.example", "tel:6203412365", "nz:emporia high school|66801"]);
    expect(recordMergeKeys({ phone: "+16203412365", name: "X" })).toEqual(["tel:6203412365"]);
    expect(recordMergeKeys({ phone: "341-2365", name: "X", postcode: "6680" })).toEqual([]);
    expect(zip5("668012")).toBeNull();
  });

  it("T-DOM-04 (A02/D045) shared hosts: page:<host>/<segment> or no website key; names gate host collisions", () => {
    expect(websiteKey("https://www.facebook.com/FirstBaptistEmporia?ref=x")).toBe(
      "page:facebook.com/firstbaptistemporia",
    );
    expect(websiteKey("https://m.facebook.com/")).toBeNull();
    expect(websiteKey("https://sites.google.com/view/lionsclub/home")).toBe("page:sites.google.com/view");
    expect(websiteKey("https://linktr.ee/boosters")).toBe("page:linktr.ee/boosters");
    expect(websiteKey("https://grace.wixsite.com/church")).toBe("page:grace.wixsite.com/church");
    expect(websiteKey("https://ehs.example/about")).toBe("host:ehs.example");
    expect(isSharedHost("notfacebook.com")).toBe(false);
    // the prospect key of a page-less shared website falls back to the name key
    expect(prospectDedupeKey({ website: "https://facebook.com/", name: "Lions Club", location: "Emporia" })).toBe(
      "name:lions club|emporia",
    );
    expect(recordMergeKeys({ website: "https://facebook.com/lionsclubemporia", name: "Lions Club" })).toEqual([
      "page:facebook.com/lionsclubemporia",
    ]);
    // the name gate: equal or token prefix after normalisation
    expect(namesMatch("First Baptist", "FIRST BAPTIST CHURCH")).toBe(true);
    expect(namesMatch("Emporia High School", "Emporia Middle School")).toBe(false);
    expect(namesMatch("Org 1", "Org 10")).toBe(false);
    expect(namesMatch("", "x")).toBe(false);
    // the store-side resolution: a holder of another name sends the prospect to its name key
    const held = new Map([["host:usd253.example", { id: 1, name: "Lowther North", deletedAt: null }]]);
    const find = (k: string) => held.get(k) ?? null;
    expect(resolveProspectKey({ website: "https://usd253.example/", name: "Lowther South" }, find)).toEqual({
      key: "name:lowther south|",
      existing: null,
    });
    expect(resolveProspectKey({ website: "usd253.example", name: "Lowther North Campus" }, find).existing?.id).toBe(1);
    // within-run: first wins, a same-host item of another name is new
    expect(
      firstWinsDuplicates([
        { website: "https://a.example/", name: "Grace Church" },
        { website: "https://a.example/x", name: "Grace Church" },
        { website: "https://a.example/", name: "Grace Academy" },
        { name: "Grace Academy" },
      ]),
    ).toEqual([-1, 0, -1, 2]);
  });

  it("T-DOM-04 (A02/D045) merge grouping: the review's R4 pair stays apart; a district domain keeps its schools apart", () => {
    const rec = (name: string, website: string | null, phone: string | null = null) => ({
      record: { name, website, phone, postcode: null } as unknown as NormalisedRecord,
    });
    const groups = (xs: ReturnType<typeof rec>[]) => groupByMergeKeys(xs).map((g) => g.map((x) => x.record.name));
    expect(
      groups([
        rec("First Baptist", "https://www.facebook.com/firstbaptistemporia"),
        rec("Lions Club", "https://facebook.com/lionsclubemporia"),
      ]),
    ).toEqual([["First Baptist"], ["Lions Club"]]);
    expect(
      groups([
        rec("Lowther North", "https://usd253.example/"),
        rec("Lowther South", "https://usd253.example/"),
        rec("Lowther South Middle School", "https://usd253.example/"),
        rec("Emporia High", null, "620-341-2365"),
        rec("EHS Booster Club", "https://usd253.example/", "(620) 341-2365"),
      ]),
    ).toEqual([
      ["Lowther North"],
      ["Lowther South", "Lowther South Middle School"],
      ["Emporia High", "EHS Booster Club"],
    ]);
  });

  it("T-DOM-05 denylist matches host or dot-suffix, never substrings", () => {
    expect(isDenylistedHost("facebook.com")).toBe(true);
    expect(isDenylistedHost("m.facebook.com")).toBe(true);
    expect(isDenylistedHost("notfacebook.com")).toBe(false);
    expect(isDenylistedHost("x.com")).toBe(true);
    expect(isDenylistedHost("www.linkedin.com")).toBe(true);
    expect(isDenylistedHost("WWW.YELP.COM.")).toBe(true);
    expect(isDenylistedHost("facebook.com.evil.example")).toBe(false);
  });

  it("T-DOM-11 redactor: raw, URL-encoded, credential params, inside an Error; idempotent", () => {
    const r = new Redactor();
    const llm = "sk-SENTINEL-0001";
    const serper = "serper-SENTINEL-0002";
    const serpapi = "serpapi SENTINEL/0003+x";
    r.register(llm);
    r.register(serper);
    r.register(serpapi);
    const samples = [
      `invalid x-api-key ${llm}`,
      `Authorization: Bearer ${serper}`,
      `https://serpapi.com/search.json?q=a&api_key=${encodeURIComponent(serpapi)}`,
      `GET /customsearch/v1?key=gcse-SENTINEL-0004&cx=abc&q=x`,
      `token=unregistered-value-123 and api_key=zzz`,
      `{"key":"${serper}"}`,
      // URL-encoded secrets outside any credential parameter (review A02 F9): a path segment and a JSON body
      `GET /v1/accounts/${encodeURIComponent(serpapi)}/usage`,
      `{"detail":"bad credential ${encodeURIComponent(serpapi)}"}`,
    ];
    for (const s of samples) {
      const out = r.redact(s);
      for (const secret of [
        llm,
        serper,
        serpapi,
        encodeURIComponent(serpapi),
        "gcse-SENTINEL-0004",
        "unregistered-value-123",
        "zzz",
      ])
        expect(out).not.toContain(secret);
      expect(out).toContain(REDACTED);
      expect(r.redact(out)).toBe(out);
    }
    expect(r.redact("?q=a&api_key=abc&num=5")).toBe("?q=a&api_key=***&num=5");
    expect(r.redact("monkey=banana")).toBe("monkey=banana");
    const err = new Error(`request failed for ${llm}`, { cause: new Error(`inner ${serper}`) });
    const msg = r.redactError(err);
    expect(msg).toBe("Error: request failed for *** (cause: Error: inner ***)");
    const re = r.toRedactedError(err);
    expect(re.message).not.toContain(llm);
    expect(re.stack ?? "").not.toContain(llm);
    expect(redactAndTruncate(r, "x".repeat(600)).length).toBe(501);
    // an empty redactor still strips credential parameters
    expect(new Redactor().redact("x?token=abc")).toBe("x?token=***");
  });

  it("T-DOM-12 IP policy: every non-public range refused with a reason; public allowed", () => {
    const refused = [
      ...NON_PUBLIC_V4.map(([cidr]) => cidr.split("/")[0] as string),
      "10.1.2.3",
      "100.64.0.1",
      "100.100.100.200",
      "127.0.0.1",
      "169.254.169.254",
      "172.31.255.255",
      "192.0.0.8",
      "192.168.1.1",
      "198.19.0.1",
      "224.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
      ...NON_PUBLIC_V6.map(([cidr]) => cidr.split("/")[0] as string),
      "fd00::1",
      "fe80::1",
      "ff02::1",
      "2001:db8::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:10.0.0.1",
      "64:ff9b::a9fe:a9fe",
      "64:ff9b::7f00:1",
      "[::1]",
      "not-an-ip",
      "fe80::1%eth0",
    ];
    for (const ip of refused) {
      const c = classifyIp(ip);
      expect(c.public, ip).toBe(false);
      expect(c.reason.length, ip).toBeGreaterThan(0);
    }
    expect(classifyIp("::ffff:169.254.169.254").reason).toMatch(/IPv4-mapped: link-local/);
    expect(classifyIp("64:ff9b::a9fe:a9fe").reason).toMatch(/NAT64: link-local/);
    expect(classifyIp("93.184.215.14")).toEqual({ public: true, reason: "public" });
    expect(classifyIp("2606:2800:21f:cb07:6820:80da:af6b:8b2c")).toEqual({ public: true, reason: "public" });
    expect(classifyIp("::ffff:93.184.215.14").public).toBe(true);
  });

  it("T-DOM-13 host-name rules", () => {
    for (const h of [
      "localhost",
      "a.localhost",
      "printer.local",
      "db.internal",
      "nas.lan",
      "router.home.arpa",
      "localhost.",
    ]) {
      expect(refusedHostName(h), h).not.toBeNull();
    }
    for (const h of ["example.com", "localhost.example.com", "lan.example", "internal.example.org"]) {
      expect(refusedHostName(h), h).toBeNull();
    }
  });

  it("T-DOM-16 CSV writer: formula guard, RFC 4180 quoting, CRLF", () => {
    expect(csvField('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvField("+1")).toBe("'+1");
    expect(csvField("-2")).toBe("'-2");
    expect(csvField("@a")).toBe("'@a");
    expect(csvField("a,b")).toBe('"a,b"');
    expect(csvField('a"b')).toBe('"a""b"');
    expect(csvField("line1\nline2")).toBe('"line1\nline2"');
    expect(csvField("\tx")).toBe("'\tx");
    expect(csvField("\rx")).toBe(`"'\rx"`);
    expect(csvField("plain")).toBe("plain");
    expect(csvField(null)).toBe("");
    expect(
      csvWrite([
        ["a", "b"],
        ["1", "x,y"],
      ]),
    ).toBe('a,b\r\n1,"x,y"\r\n');
  });

  it("T-DOM-17 transition tables: SM1 and SM3 exactly as §State machines", () => {
    for (const from of PROSPECT_STATUSES) {
      for (const to of PROSPECT_STATUSES) {
        expect(prospectTransition(from, to, false)).toEqual({ ok: true, noop: from === to });
        expect(prospectTransition(from, to, true)).toEqual({ ok: false, reason: "trashed" });
      }
    }
    expect(prospectTransition("new", "customer", false)).toEqual({ ok: false, reason: "unknown_status" });
    const allowed: Record<string, OutreachStatus | "removed"> = {
      "drafted:edit": "drafted",
      "drafted:delete": "removed",
      "drafted:mark_sent": "sent",
      "sent:mark_replied": "replied",
      "sent:mark_bounced": "bounced",
    };
    for (const from of OUTREACH_STATUSES) {
      for (const ev of OUTREACH_EVENTS as OutreachEvent[]) {
        expect(outreachTransition(from, ev), `${from}:${ev}`).toBe(allowed[`${from}:${ev}`] ?? null);
      }
    }
  });

  it("text normalisers (email, phone)", () => {
    expect(normaliseEmail(" Pat@X.Example ")).toBe("pat@x.example");
    expect(normaliseEmail("mailto:a@b.example")).toBe("a@b.example");
    expect(normaliseEmail("not an email")).toBeNull();
    expect(normaliseEmail("a@b")).toBeNull();
    expect(normalisePhone("(620)341-2365")).toBe("+16203412365");
    expect(normalisePhone("1-620-341-2365")).toBe("+16203412365");
    expect(normalisePhone("341-2365")).toBe("3412365");
    expect(normalisePhone("n/a")).toBeNull();
  });
});
