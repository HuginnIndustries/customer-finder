// MS14 exit gate (local server, spec-M34): T-SRV-01..08, T-SRV-10..12, T-SRV-14, T-SEC-04, T-SEC-08, T-ARCH-06 and
// T-CLI-06 (moved here from MS13, recheck N3e). In-process: the real container + the real HTTP server on 127.0.0.1:0,
// a raw node:http client (any Host / Origin header). T-SRV-09 / T-SRV-13 (signals, server.json) are in process.test.ts.
import dns from "node:dns";
import { readdirSync, readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SqliteStore } from "../../src/adapters/sqlite/index.js";
import { createApp } from "../../src/app/container.js";
import { startServer } from "../../src/server/index.js";
import { CSP } from "../../src/server/security.js";
import { CliHarness } from "../testkit/cli.js";
import { FakeLlm } from "../testkit/fake-llm.js";
import { MemoryKeyring } from "../testkit/memory-keyring.js";
import { raw, ServerHarness } from "../testkit/server.js";
import { dialTo, StubWebServer, stubIsPublic } from "../testkit/stub-web-server.js";

const LOC = "Springfield, IL";
const SERPER = "https://google.serper.dev";
const LLM_KEY = "sk-ant-server-test-0123456789abcdef";
const SEARCH_KEY = "serper-server-test-0123456789abcdef";
const ORGS = [1, 2, 3].map((n) => ({ name: `Springfield Org ${n}`, host: `org${n}.example` }));
const ORG_RESULTS = {
  organic: ORGS.map((o, i) => ({
    title: `${o.name} - home`,
    link: `https://${o.host}/`,
    snippet: o.name,
    position: i + 1,
  })),
};
const discoverAnswer = () =>
  FakeLlm.text(
    JSON.stringify({
      prospects: ORGS.map((o, i) => ({
        name: o.name,
        type: "school",
        location: LOC,
        website: `https://${o.host}/`,
        source_ids: [`R${i + 1}`],
      })),
    }),
  );

const live: { dispose(): Promise<void> }[] = [];
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
  for (const x of live.splice(0)) await x.dispose();
});

async function server(h?: CliHarness): Promise<ServerHarness> {
  const s = new ServerHarness(h);
  live.push(s);
  await s.start();
  return s;
}

function serveSerper(h: CliHarness, reply: () => { status: number; body: unknown }) {
  h.agent
    .get(SERPER)
    .intercept({ path: "/search", method: "POST" })
    .reply(() => {
      const r = reply();
      return {
        statusCode: r.status,
        data: JSON.stringify(r.body),
        responseOptions: { headers: { "content-type": "application/json" } },
      };
    })
    .persist();
}

async function configureViaApi(s: ServerHarness, o: { search?: boolean; enrichment?: number } = {}) {
  expect((await s.api("PUT", "/api/v1/secrets/llm:anthropic", { value: LLM_KEY })).status).toBe(204);
  if (o.search ?? true)
    expect((await s.api("PUT", "/api/v1/secrets/search:serper", { value: SEARCH_KEY })).status).toBe(204);
  const cfg = (await s.api("GET", "/api/v1/config")).json<{ config: Record<string, Record<string, unknown>> }>().config;
  cfg.llm = { ...cfg.llm, provider: "anthropic", model: "claude-test" };
  if (o.search ?? true) cfg.search = { ...cfg.search, provider: "serper" };
  cfg.budgets = { ...cfg.budgets, enrichmentLookups: o.enrichment ?? 0 };
  cfg.business = { ...cfg.business, kind: "a sign and banner shop", offering: "custom signs and banners" };
  const r = await s.api("PUT", "/api/v1/config", cfg);
  expect(r.status, r.text).toBe(200);
}

const sec = (r: { headers: Record<string, unknown> }) =>
  Object.keys(r.headers).filter((k) => k.startsWith("access-control-"));

describe("MS14 local server — port-H3 hardening", () => {
  it("T-SRV-01 binds 127.0.0.1 only", async () => {
    const s = await server();
    expect(s.srv.address.address).toBe("127.0.0.1");
    expect(s.srv.address.family).toBe("IPv4");
    expect(s.srv.launchUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/launch\?token=[A-Za-z0-9_-]{43}$/);
  });

  it("T-SRV-02 Host check (DNS rebinding): evil.test:<port> and 127.0.0.1:<other> → 403 on /, /launch, /assets, /api", async () => {
    const s = await server();
    const token = new URL(s.srv.launchUrl).searchParams.get("token") as string;
    for (const host of [
      `evil.test:${s.port}`,
      `127.0.0.1:${s.port + 1}`,
      "127.0.0.1",
      `localhost.evil.test:${s.port}`,
    ]) {
      for (const p of ["/", `/launch?token=${token}`, "/assets/x.js", "/api/v1/session", "/api/v1/prospects"]) {
        const r = await raw(s.port, { path: p, headers: { host } });
        expect(r.status, `${host}${p}`).toBe(403);
        expect(r.headers["set-cookie"]).toBeUndefined();
      }
    }
    expect((await raw(s.port, { path: "/assets/x.js", headers: { host: `localhost:${s.port}` } })).status).toBe(404);
  });

  it("T-SRV-03 launch: no cookie 401; wrong token 403; right token 303 + HttpOnly SameSite=Strict cookie; 6 wrong tokens in a minute → 429 (A04 F6: the right token still works)", async () => {
    const s = await server();
    expect((await raw(s.port, { path: "/api/v1/prospects" })).status).toBe(401);
    expect((await raw(s.port, { path: "/" })).status).toBe(401);
    expect((await raw(s.port, { path: "/launch?token=wrong" })).status).toBe(403);
    const token = new URL(s.srv.launchUrl).searchParams.get("token") as string;
    const ok = await raw(s.port, { path: `/launch?token=${token}` });
    expect(ok.status).toBe(303);
    expect(ok.headers.location).toBe("/");
    expect(ok.headers["set-cookie"]?.[0]).toMatch(/^cf_session=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Strict; Path=\/$/);
    const cookie = String(ok.headers["set-cookie"]?.[0]).split(";")[0] as string;
    expect((await raw(s.port, { path: "/api/v1/prospects", headers: { cookie } })).status).toBe(200);
    const fresh = await server();
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) codes.push((await raw(fresh.port, { path: `/launch?token=bad${i}` })).status);
    expect(codes).toEqual([403, 403, 403, 403, 403, 429]);
    const right = new URL(fresh.srv.launchUrl).searchParams.get("token") as string;
    // A04 F6: a third-party page cannot lock the genuine launch link out — only wrong tokens are refused while limited
    expect((await raw(fresh.port, { path: `/launch?token=${right}` })).status).toBe(303);
    expect((await raw(fresh.port, { path: "/launch?token=bad7" })).status).toBe(429);
  });

  it("T-SRV-03 lockout window: after a minute wrong tokens get 403 again; the right token works throughout", async () => {
    let now = 1_000_000;
    const s = new ServerHarness();
    live.push(s);
    await s.start({ now: () => now });
    for (let i = 0; i < 6; i++) await raw(s.port, { path: `/launch?token=bad${i}` });
    const token = new URL(s.srv.launchUrl).searchParams.get("token") as string;
    expect((await raw(s.port, { path: "/launch?token=bad9" })).status).toBe(429);
    expect((await raw(s.port, { path: `/launch?token=${token}` })).status).toBe(303);
    now += 61_000;
    expect((await raw(s.port, { path: "/launch?token=bad10" })).status).toBe(403);
    expect((await raw(s.port, { path: `/launch?token=${token}` })).status).toBe(303);
  });

  it("T-SRV-04 CSRF: no X-CSRF-Token 403; foreign Origin 403; Sec-Fetch-Site cross-site 403; text/plain 415", async () => {
    const s = await server();
    await s.login();
    const body = JSON.stringify({ name: "Acme" });
    const base = { cookie: s.cookie, "content-type": "application/json" };
    expect((await raw(s.port, { method: "POST", path: "/api/v1/prospects", headers: base, body })).status).toBe(403);
    const withToken = { ...base, "x-csrf-token": s.csrf };
    expect(
      (
        await raw(s.port, {
          method: "POST",
          path: "/api/v1/prospects",
          headers: { ...withToken, origin: "https://evil.test" },
          body,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await raw(s.port, {
          method: "POST",
          path: "/api/v1/prospects",
          headers: { ...withToken, "sec-fetch-site": "cross-site" },
          body,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await raw(s.port, {
          method: "POST",
          path: "/api/v1/prospects",
          headers: { ...withToken, "content-type": "text/plain" },
          body,
        })
      ).status,
    ).toBe(415);
    expect(
      (
        await raw(s.port, {
          method: "POST",
          path: "/api/v1/prospects",
          headers: { ...withToken, "x-csrf-token": "x".repeat(43) },
          body,
        })
      ).status,
    ).toBe(403);
    const good = await raw(s.port, {
      method: "POST",
      path: "/api/v1/prospects",
      headers: { ...withToken, origin: `http://127.0.0.1:${s.port}`, "sec-fetch-site": "same-origin" },
      body,
    });
    expect(good.status).toBe(201);
    expect(
      (
        await raw(s.port, {
          method: "POST",
          path: "/api/v1/prospects",
          headers: { "content-type": "application/json" },
          body,
        })
      ).status,
    ).toBe(401);
  });

  it("T-SRV-05 no CORS: OPTIONS → 403 without Access-Control-*; no response ever carries one", async () => {
    const s = await server();
    await s.login();
    const pre = await raw(s.port, {
      method: "OPTIONS",
      path: "/api/v1/prospects",
      headers: { origin: "https://evil.test", "access-control-request-method": "POST" },
    });
    expect(pre.status).toBe(403);
    expect(sec(pre)).toEqual([]);
    for (const p of ["/api/v1/session", "/api/v1/prospects", "/", "/nope"]) {
      const r = await raw(s.port, { path: p, headers: { cookie: s.cookie, origin: "https://evil.test" } });
      expect(sec(r), p).toEqual([]);
    }
  });

  it("T-SRV-06 headers: CSP on HTML, nosniff / no-referrer / DENY everywhere, no-store on the API", async () => {
    const s = await server();
    await s.login();
    const page = await raw(s.port, { path: "/", headers: { cookie: s.cookie } });
    expect(page.status).toBe(200);
    expect(page.headers["content-security-policy"]).toBe(CSP);
    expect(CSP).toBe(
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    for (const r of [page, await s.api("GET", "/api/v1/session"), await raw(s.port, { path: "/api/v1/session" })]) {
      expect(r.headers["x-content-type-options"]).toBe("nosniff");
      expect(r.headers["referrer-policy"]).toBe("no-referrer");
      expect(r.headers["x-frame-options"]).toBe("DENY");
    }
    expect((await s.api("GET", "/api/v1/session")).headers["cache-control"]).toBe("no-store");
    expect((await raw(s.port, { path: "/api/v1/session" })).headers["cache-control"]).toBe("no-store");
  });

  it("T-SRV-07 body limits: 2 MiB → 413; invalid body → 422 with field errors; malformed JSON → 422", async () => {
    const s = await server();
    await s.login();
    const big = JSON.stringify({ name: "x", notes: "y".repeat(2 * 1024 * 1024) });
    const r = await s.api("POST", "/api/v1/prospects", undefined, { "content-type": "application/json" });
    expect(r.status).toBe(422);
    const h = { cookie: s.cookie, "x-csrf-token": s.csrf, "content-type": "application/json" };
    expect((await raw(s.port, { method: "POST", path: "/api/v1/prospects", headers: h, body: big })).status).toBe(413);
    // A04 (review F11/M10): the same body chunked — no Content-Length to check, only the streaming cap can stop it
    const chunked = await raw(s.port, {
      method: "POST",
      path: "/api/v1/prospects",
      headers: h,
      body: big,
      chunked: true,
    });
    expect(chunked.status).toBe(413);
    const bad = await s.api("POST", "/api/v1/prospects", { name: 5 });
    expect(bad.status).toBe(422);
    expect(bad.json<{ error: { fields: { path: string }[] } }>().error.fields.map((f) => f.path)).toContain("name");
    expect((await raw(s.port, { method: "POST", path: "/api/v1/prospects", headers: h, body: "{nope" })).status).toBe(
      422,
    );
    const sec2 = await s.api("PUT", "/api/v1/secrets/llm:anthropic", { value: 42 });
    expect(sec2.status).toBe(422);
  });

  it("T-SRV-08 per launch: after a restart the old cookie is 401 and the old token 403", async () => {
    const s = await server();
    await s.login();
    const oldCookie = s.cookie;
    const oldToken = new URL(s.srv.launchUrl).searchParams.get("token") as string;
    await s.srv.close();
    s.srv = await startServer(s.app);
    expect((await raw(s.port, { path: "/api/v1/prospects", headers: { cookie: oldCookie } })).status).toBe(401);
    expect((await raw(s.port, { path: `/launch?token=${oldToken}` })).status).toBe(403);
  });

  it("T-SRV-10 SSE: progress events in SM4 order then done; session required", async () => {
    const h = new CliHarness();
    serveSerper(h, () => ({ status: 200, body: ORG_RESULTS }));
    const s = await server(h);
    await s.login();
    await configureViaApi(s);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    h.llm.push(async () => {
      await gate;
      return discoverAnswer();
    });
    const run = await s.api("POST", "/api/v1/discovery/runs", { location: LOC, mode: "web", types: [], confirm: true });
    expect(run.status, run.text).toBe(202);
    const { operationId } = run.json<{ operationId: string }>();
    expect((await raw(s.port, { path: `/api/v1/operations/${operationId}/events` })).status).toBe(401);
    const res = await fetch(`http://127.0.0.1:${s.port}/api/v1/operations/${operationId}/events`, {
      headers: { cookie: s.cookie },
    });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    setTimeout(release, 50);
    const text = await res.text();
    const events = text
      .split("\n\n")
      .filter((b) => b.includes("event:"))
      .map((b) => ({
        event: /event: (.*)/.exec(b)?.[1] as string,
        data: JSON.parse(/data: (.*)/.exec(b)?.[1] ?? "{}") as { event?: string; report?: { status: string } },
      }));
    const progress = events.filter((e) => e.event === "progress").map((e) => e.data.event as string);
    const order = ["planned", "searched", "extracting", "persisting"];
    const firstIdx = order.map((n) => progress.indexOf(n));
    expect(
      firstIdx.every((i) => i >= 0),
      JSON.stringify(progress),
    ).toBe(true);
    expect([...firstIdx].sort((a, b) => a - b)).toEqual(firstIdx);
    const last = events.at(-1);
    expect(last?.event).toBe("done");
    expect(last?.data.report?.status).toBe("succeeded");
  });

  it("T-SRV-11 DB write failure (read-only) → 500 envelope with the message, no stack", async () => {
    const s = await server();
    await s.login();
    const id = (await s.api("POST", "/api/v1/prospects", { name: "Acme" })).json<{ id: number }>().id;
    (s.app.store as SqliteStore).db.pragma("query_only = ON");
    const r = await s.api("PATCH", `/api/v1/prospects/${id}`, { notes: "x" });
    expect(r.status).toBe(500);
    const e = r.json<{ error: { kind: string; message: string } }>();
    expect(e.error.kind).toBe("internal");
    expect(e.error.message).toMatch(/readonly|read-only|query_only/i);
    expect(r.text).not.toMatch(/\n\s+at |\.ts:\d+/);
    (s.app.store as SqliteStore).db.pragma("query_only = OFF");
  });

  it("T-SRV-12 error hygiene: a provider / internal error with a sentinel is redacted, no stack", async () => {
    const h = new CliHarness();
    serveSerper(h, () => ({ status: 401, body: { message: `invalid key ${SEARCH_KEY}` } }));
    const s = await server(h);
    await s.login();
    await configureViaApi(s);
    const op = (await s.api("POST", "/api/v1/settings/test-search")).json<{ operationId: string }>().operationId;
    const fin = await s.finished(op);
    expect(fin.report.status).toBe("failed");
    expect(JSON.stringify(fin)).not.toContain(SEARCH_KEY);
    const original = s.app.pipeline.list.bind(s.app.pipeline);
    s.app.pipeline.list = () => {
      throw new Error(`database exploded near ${LLM_KEY}`);
    };
    const r = await s.api("GET", "/api/v1/prospects");
    s.app.pipeline.list = original;
    expect(r.status).toBe(500);
    expect(r.text).not.toContain(LLM_KEY);
    expect(r.json<{ error: { message: string } }>().error.message).toContain("database exploded");
    expect(r.text).not.toMatch(/\n\s+at /);
  });

  it("T-SRV-14 A01 routes need the CSRF token; CSV upload 10 MiB → 200 preview, 60 MiB → 413; text/csv elsewhere → 415", async () => {
    const s = await server();
    await s.login();
    const a01: [string, string][] = [
      ["POST", "/api/v1/catalogue/restore-builtins"],
      ["POST", "/api/v1/catalogue/types/school/mappings"],
      ["PATCH", "/api/v1/catalogue/mappings/1"],
      ["DELETE", "/api/v1/catalogue/mappings/1"],
      ["POST", "/api/v1/catalogue/suggest"],
      ["POST", "/api/v1/catalogue/suggestions/approve"],
      ["PATCH", "/api/v1/sources/osm_extract"],
      ["PUT", "/api/v1/sources/overpass"],
      ["PUT", "/api/v1/sources/npi"],
      ["POST", "/api/v1/coverage"],
      ["POST", "/api/v1/datasets/nces_ccd/import"],
      ["POST", "/api/v1/datasets/nces_ccd/update"],
      ["DELETE", "/api/v1/datasets/nces_ccd"],
      ["POST", "/api/v1/osm/regions/import"],
      ["POST", "/api/v1/osm/regions/update"],
      ["DELETE", "/api/v1/osm/regions"],
      ["POST", "/api/v1/imports/csv"],
      ["POST", "/api/v1/imports/csv/x/commit"],
      ["POST", "/api/v1/imports/csv/x/matches"],
      ["POST", "/api/v1/imports/1/undo"],
      ["POST", "/api/v1/records/promote"],
    ];
    for (const [method, p] of a01) {
      const r = await raw(s.port, {
        method,
        path: p,
        headers: { cookie: s.cookie, "content-type": "application/json" },
        body: "{}",
      });
      expect(r.status, `${method} ${p}`).toBe(403);
    }
    const header = "Organization,Web,Phone,City,State,Postal\r\n";
    const row = (i: number) =>
      `Org ${i},https://org${i}.example,620-555-${String(i % 10000).padStart(4, "0")},Emporia,KS,66801\r\n`;
    const parts = [header];
    let size = header.length;
    for (let i = 0; size < 10 * 1024 * 1024; i++) {
      const r = row(i);
      parts.push(r);
      size += r.length;
    }
    const csv = parts.join("");
    const up = await raw(s.port, {
      method: "POST",
      path: "/api/v1/imports/csv",
      headers: { cookie: s.cookie, "x-csrf-token": s.csrf, "content-type": "text/csv", "x-file-name": "list.csv" },
      body: csv,
    });
    expect(up.status, up.text.slice(0, 300)).toBe(200);
    // A04 (review F11/M11): the CSV route refuses any other content type (415), even with the CSRF token
    const asJson = await raw(s.port, {
      method: "POST",
      path: "/api/v1/imports/csv",
      headers: { cookie: s.cookie, "x-csrf-token": s.csrf, "content-type": "application/json", "x-file-name": "x.csv" },
      body: header,
    });
    expect(asJson.status).toBe(415);
    const preview = up.json<{
      uploadId: string;
      suggestedMapping: Record<string, string>;
      preview: { rows: unknown[] };
    }>();
    expect(preview.suggestedMapping).toMatchObject({ name: "Organization", website: "Web" });
    expect(preview.preview.rows.length).toBeGreaterThan(0);
    expect(readdirSync(s.app.paths.imports)).toEqual([`${preview.uploadId}.csv`]);
    const wrong = await raw(s.port, {
      method: "POST",
      path: "/api/v1/prospects",
      headers: { cookie: s.cookie, "x-csrf-token": s.csrf, "content-type": "text/csv" },
      body: "a,b\r\n",
    });
    expect(wrong.status).toBe(415);
  });

  it("T-SRV-14 a 60 MiB upload → 413: announced by Content-Length (refused before reading) and streamed chunked (cut at 50 MiB, nothing kept)", async () => {
    const s = await server();
    await s.login();
    const statusOf = (chunked: boolean) =>
      new Promise<number>((resolve, reject) => {
        const sock = net.connect(s.port, "127.0.0.1", async () => {
          const head =
            `POST /api/v1/imports/csv HTTP/1.1\r\nHost: 127.0.0.1:${s.port}\r\nCookie: ${s.cookie}\r\nX-CSRF-Token: ${s.csrf}\r\n` +
            `Content-Type: text/csv\r\n${chunked ? "Transfer-Encoding: chunked" : `Content-Length: ${60 * 1024 * 1024}`}\r\n\r\n`;
          sock.write(head);
          if (!chunked) return;
          const mib = Buffer.alloc(1024 * 1024, 0x61);
          for (let i = 0; i < 60 && !done; i++) {
            sock.write(`${mib.length.toString(16)}\r\n`);
            sock.write(mib);
            if (!sock.write("\r\n")) await new Promise((r) => sock.once("drain", r));
          }
        });
        let done = false;
        let buf = "";
        sock.on("data", (d) => {
          buf += String(d);
          const m = /^HTTP\/1\.1 (\d+)/.exec(buf);
          if (m && !done) {
            done = true;
            resolve(Number(m[1]));
            sock.destroy();
          }
        });
        sock.on("error", (e) => (done ? undefined : reject(e)));
      });
    expect(await statusOf(false)).toBe(413);
    expect(await statusOf(true)).toBe(413);
    expect(readdirSync(s.app.paths.imports)).toEqual([]);
  });

  it("T-SEC-04 no read path: no API response contains a secret value; config shows presence only", async () => {
    const h = new CliHarness();
    serveSerper(h, () => ({ status: 200, body: ORG_RESULTS }));
    const s = await server(h);
    await s.login();
    await configureViaApi(s);
    h.llm.push(discoverAnswer());
    const op = (
      await s.api("POST", "/api/v1/discovery/runs", { location: LOC, mode: "web", types: [], confirm: true })
    ).json<{
      operationId: string;
    }>().operationId;
    await s.finished(op);
    const cfg = (await s.api("GET", "/api/v1/config")).json<{ secrets: Record<string, { present: boolean }> }>();
    expect(cfg.secrets["llm:anthropic"]).toEqual({ present: true });
    expect(cfg.secrets["search:serper"]).toEqual({ present: true });
    const id = (await s.api("GET", "/api/v1/prospects")).json<{ items: { id: number }[] }>().items[0]?.id;
    const gets = [
      "/api/v1/session",
      "/api/v1/config",
      "/api/v1/health/providers",
      "/api/v1/catalogue",
      "/api/v1/catalogue/types/school/mappings",
      "/api/v1/sources",
      "/api/v1/datasets",
      "/api/v1/osm/regions",
      "/api/v1/imports",
      "/api/v1/records",
      "/api/v1/attribution",
      "/api/v1/runs",
      `/api/v1/operations/${op}`,
      "/api/v1/prospects",
      "/api/v1/prospects/stats",
      `/api/v1/prospects/${id}`,
      "/api/v1/export/prospects.csv",
      "/api/v1/export/contacts.csv",
      `/api/v1/export/prospects/${id}.json`,
      "/api/v1/export/all.json",
      "/api/v1/usage",
    ];
    for (const p of gets) {
      const r = await s.api("GET", p);
      expect(r.status, p).toBe(200);
      for (const k of [LLM_KEY, SEARCH_KEY]) expect(r.text, p).not.toContain(k);
    }
    for (const [m, p, b] of [
      ["POST", "/api/v1/settings/test-llm", undefined],
      ["POST", "/api/v1/settings/test-search", undefined],
      ["POST", "/api/v1/discovery/plan", { location: LOC, mode: "web", types: [] }],
      ["PUT", "/api/v1/secrets-backend", { backend: "keychain" }],
    ] as [string, string, unknown][]) {
      const r = await s.api(m, p, b);
      for (const k of [LLM_KEY, SEARCH_KEY]) expect(r.text, p).not.toContain(k);
    }
  });

  it("T-SEC-08 personal data in the log only with privacy.verboseLog, never secrets", async () => {
    const stub = await StubWebServer.start();
    cleanup.push(() => stub.close());
    const h = new CliHarness({ fetchTestOnly: { classifyResolved: stubIsPublic, dial: dialTo(stub.port) } });
    const page = (who: string) =>
      `<html><body><h1>Welcome</h1><p>Our principal ${who} answers at ${who.toLowerCase().replace(" ", ".")}@school.example. ${"Community programs and events for families. ".repeat(4)}</p></body></html>`;
    for (const [host, who] of [
      ["quiet.example", "Quinn Quiet"],
      ["loud.example", "Vera Verbose"],
    ] as const) {
      h.resolver.set(host, ["127.0.0.1"]);
      stub.route(`${host}/`, { body: page(who) });
    }
    const s = await server(h);
    await s.login();
    await configureViaApi(s, { search: false });
    const mk = async (name: string, host: string) =>
      (await s.api("POST", "/api/v1/prospects", { name, website: `https://${host}/` })).json<{ id: number }>().id;
    const answer = (who: string) =>
      FakeLlm.text(
        JSON.stringify({
          contacts: [
            {
              name: who,
              title: "Principal",
              email: `${who.toLowerCase().replace(" ", ".")}@school.example`,
              phone: null,
            },
          ],
          general: null,
        }),
      );
    const quiet = await mk("Quiet School", "quiet.example");
    h.llm.push(answer("Quinn Quiet"));
    await s.finished(
      (await s.api("POST", `/api/v1/prospects/${quiet}/find-contacts`)).json<{ operationId: string }>().operationId,
    );
    const logFile = path.join(s.app.paths.logs, "customer-finder.log");
    const normal = readFileSync(logFile, "utf8");
    for (const pii of ["Quinn Quiet", "quinn.quiet@school.example", "Community programs"])
      expect(normal).not.toContain(pii);
    const cfg = (await s.api("GET", "/api/v1/config")).json<{ config: Record<string, Record<string, unknown>> }>()
      .config;
    cfg.privacy = { ...cfg.privacy, verboseLog: true };
    expect((await s.api("PUT", "/api/v1/config", cfg)).status).toBe(200);
    const loud = await mk("Loud School", "loud.example");
    h.llm.push(answer("Vera Verbose"));
    await s.finished(
      (await s.api("POST", `/api/v1/prospects/${loud}/find-contacts`)).json<{ operationId: string }>().operationId,
    );
    const verbose = readFileSync(logFile, "utf8");
    expect(verbose).toContain("Vera Verbose");
    expect(verbose).toContain("Community programs");
    for (const k of [LLM_KEY, SEARCH_KEY]) expect(verbose).not.toContain(k);
  });

  it("T-ARCH-06 no egress at startup: container + server start and idle API use open no outbound connection", async () => {
    const h = new CliHarness();
    live.push(h);
    const outbound: string[] = [];
    const origConnect = net.Socket.prototype.connect;
    const origLookup = dns.lookup;
    const origFetch = globalThis.fetch;
    let serverPort = -1;
    net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
      const first = Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0];
      const o = first as { port?: number; host?: string; path?: string } | number;
      const port = typeof o === "object" ? Number(o.port) : Number(o);
      const host = typeof o === "object" ? o.host : (args[1] as string | undefined);
      const local = port === serverPort && (host === "127.0.0.1" || host === undefined);
      if (!local && !(typeof o === "object" && o.path)) outbound.push(`${host}:${port}`);
      return (origConnect as (...a: unknown[]) => net.Socket).apply(this, args);
    } as typeof net.Socket.prototype.connect;
    (dns as { lookup: unknown }).lookup = (...args: unknown[]) => {
      outbound.push(`dns:${String(args[0])}`);
      return (origLookup as (...a: unknown[]) => void)(...args);
    };
    globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
      outbound.push(`fetch:${String(args[0])}`);
      return origFetch(...args);
    }) as typeof fetch;
    try {
      // real adapters, no test dispatcher: only the keychain is in memory
      const app = await createApp({
        dataDir: h.dir,
        access: "write",
        lockMode: "serve",
        longRunning: true,
        test: { keyring: new MemoryKeyring() },
      });
      const srv = await startServer(app);
      serverPort = srv.port;
      const token = new URL(srv.launchUrl).searchParams.get("token") as string;
      const l = await raw(srv.port, { path: `/launch?token=${token}` });
      const cookie = String(l.headers["set-cookie"]?.[0]).split(";")[0] as string;
      for (const p of [
        "/",
        "/api/v1/session",
        "/api/v1/config",
        "/api/v1/sources",
        "/api/v1/catalogue",
        "/api/v1/prospects",
        "/api/v1/runs",
      ]) {
        expect((await raw(srv.port, { path: p, headers: { cookie } })).status, p).toBe(200);
      }
      await raw(srv.port, {
        method: "POST",
        path: "/api/v1/discovery/plan",
        headers: {
          cookie,
          "x-csrf-token": (await raw(srv.port, { path: "/api/v1/session", headers: { cookie } })).json<{
            csrfToken: string;
          }>().csrfToken,
          "content-type": "application/json",
        },
        body: JSON.stringify({ location: "Emporia, KS", types: [] }),
      });
      await srv.close();
      await app.close();
    } finally {
      net.Socket.prototype.connect = origConnect;
      (dns as { lookup: unknown }).lookup = origLookup;
      globalThis.fetch = origFetch;
    }
    expect(outbound.filter((o) => o !== "dns:127.0.0.1")).toEqual([]);
  });
});

describe("MS14 T-CLI-06 shell parity", () => {
  it("T-CLI-06 the same scripted discovery via CLI and via HTTP gives identical prospect rows (ignoring ids / timestamps)", async () => {
    const strip = (rows: Record<string, unknown>[]) =>
      rows
        .map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !/(^id$|Id$|At$)/.test(k))))
        .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    // CLI
    const cliH = new CliHarness();
    live.push(cliH);
    serveSerper(cliH, () => ({ status: 200, body: ORG_RESULTS }));
    await cliH.ok(["secret", "set", "llm:anthropic"], { stdin: LLM_KEY });
    await cliH.ok(["secret", "set", "search:serper"], { stdin: SEARCH_KEY });
    for (const [k, v] of [
      ["llm.provider", '"anthropic"'],
      ["llm.model", '"claude-test"'],
      ["search.provider", '"serper"'],
      ["budgets.enrichmentLookups", "0"],
    ])
      await cliH.ok(["config", "set", k as string, v as string]);
    await cliH.ok(["profile", "set", "--kind", "a sign and banner shop", "--offering", "custom signs and banners"]);
    cliH.llm.push(discoverAnswer());
    await cliH.ok(["discover", "--location", LOC, "--mode", "web", "--yes"]);
    const viaCli = (await cliH.ok(["list", "--json"])).json<Record<string, unknown>[]>();
    // HTTP
    const httpH = new CliHarness();
    serveSerper(httpH, () => ({ status: 200, body: ORG_RESULTS }));
    const s = await server(httpH);
    await s.login();
    await configureViaApi(s);
    httpH.llm.push(discoverAnswer());
    const op = (
      await s.api("POST", "/api/v1/discovery/runs", { location: LOC, mode: "web", types: [], confirm: true })
    ).json<{
      operationId: string;
    }>().operationId;
    expect((await s.finished(op)).report.status).toBe("succeeded");
    const viaHttp = (await s.api("GET", "/api/v1/prospects")).json<{ items: Record<string, unknown>[] }>().items;
    expect(viaCli).toHaveLength(3);
    expect(strip(viaHttp)).toEqual(strip(viaCli));
    expect(cliH.llm.requests[0]?.user).toBe(httpH.llm.requests[0]?.user);
  });
});

describe("MS15 API additions for the web UI", () => {
  it("MS15 opt-in disclosures travel with GET /sources; geocode candidates carry their stored resolution", async () => {
    const h = new CliHarness();
    const nominatim = readFileSync(
      path.resolve(import.meta.dirname, "../fixtures/sources/nominatim/emporia-ks.json"),
      "utf8",
    );
    h.agent
      .get("https://nominatim.openstreetmap.org")
      .intercept({ path: (p) => p.startsWith("/search?"), method: "GET" })
      .reply(() => ({
        statusCode: 200,
        data: nominatim,
        responseOptions: { headers: { "content-type": "application/json" } },
      }))
      .persist();
    const s = await server(h);
    await s.login();
    const list = (await s.api("GET", "/api/v1/sources")).json<{ id: string; disclosure?: string }[]>();
    const byId = new Map(list.map((x) => [x.id, x.disclosure]));
    expect(byId.get("osm_overpass")).toMatch(/^The public Overpass server \(overpass-api\.de\) is run by volunteers/);
    expect(byId.get("npi_registry")).toMatch(/city and state and the type's taxonomy description .* to CMS/);
    expect(byId.get("nces_ccd")).toBeUndefined();
    const op = (await s.api("POST", "/api/v1/geocode", { text: "Emporia, KS" })).json<{ operationId: string }>();
    const done = await s.finished<{ candidates: { shortName: string; resolved: Record<string, unknown> }[] }>(
      op.operationId,
    );
    const c = done.value.candidates[0];
    expect(c?.resolved).toMatchObject({ osm_type: "relation", short_name: c?.shortName, state_code: "KS" });
    // the resolution is accepted back unchanged by the plan route (ResolvedSchema)
    const plan = await s.api("POST", "/api/v1/discovery/plan", { location: c?.shortName, resolved: c?.resolved });
    expect(plan.status).toBe(200);
  });
});

describe("MS21a A05 §10 API additions", () => {
  it("PATCH /prospects/:id edits email / phone / address (field_sources manual); notes/append; merge with dryRun; CSRF required", async () => {
    const s = await server();
    await s.login();
    const k = (await s.api("POST", "/api/v1/prospects", { name: "Keeper", location: LOC, notes: "k" })).json<{
      id: number;
    }>().id;
    const m = (await s.api("POST", "/api/v1/prospects", { name: "Loser", location: LOC, address: "1 Main St" })).json<{
      id: number;
    }>().id;
    // the new routes are state-changing: no CSRF token → 403
    for (const [method, p] of [
      ["POST", `/api/v1/prospects/${k}/notes/append`],
      ["POST", `/api/v1/prospects/${k}/merge`],
    ] as const) {
      const r = await raw(s.port, {
        method,
        path: p,
        headers: { cookie: s.cookie, "content-type": "application/json" },
        body: "{}",
      });
      expect(r.status, `${method} ${p}`).toBe(403);
    }
    // PATCH: the new fields, normalised, recorded as manual edits; an invalid email → 422 with the field
    const patched = await s.api("PATCH", `/api/v1/prospects/${k}`, {
      mainEmail: " Office@Keeper.EXAMPLE ",
      mainPhone: "620 555 0100",
      address: "9 Elm St",
    });
    expect(patched.status, patched.text).toBe(200);
    expect(patched.json()).toMatchObject({
      mainEmail: "office@keeper.example",
      mainPhone: "620 555 0100",
      address: "9 Elm St",
      fieldSources: { main_email: "manual", main_phone: "manual", address: "manual" },
    });
    const bad = await s.api("PATCH", `/api/v1/prospects/${k}`, { mainEmail: "nope" });
    expect(bad.status).toBe(422);
    expect(bad.json<{ error: { fields: { path: string }[] } }>().error.fields[0]?.path).toBe("mainEmail");
    // the editor is the shell's decision, never a body field
    expect((await s.api("PATCH", `/api/v1/prospects/${k}`, { notes: "x", editor: "agent" })).status).toBe(422);
    // notes/append
    const app1 = await s.api("POST", `/api/v1/prospects/${k}/notes/append`, { text: "Called." });
    expect(app1.status, app1.text).toBe(200);
    expect(app1.json<{ notes: string }>().notes).toBe("k\n\nCalled.");
    expect((await s.api("POST", `/api/v1/prospects/${k}/notes/append`, { text: "" })).status).toBe(422);
    expect((await s.api("POST", `/api/v1/prospects/${k}/notes/append`, { text: "x".repeat(5_001) })).status).toBe(422);
    expect((await s.api("POST", "/api/v1/prospects/999/notes/append", { text: "x" })).status).toBe(404);
    // merge: dry run first (nothing written), then the merge; the loser is trashed
    const dry = await s.api("POST", `/api/v1/prospects/${k}/merge`, { mergeId: m, dryRun: true });
    expect(dry.status, dry.text).toBe(200);
    expect(dry.json()).toMatchObject({ keepId: k, mergeId: m, dryRun: true, filledFields: [] });
    expect((await s.api("GET", `/api/v1/prospects/${m}`)).status).toBe(200);
    const done = await s.api("POST", `/api/v1/prospects/${k}/merge`, { mergeId: m });
    expect(done.status, done.text).toBe(200);
    expect(done.json()).toMatchObject({ dryRun: false, conflicts: [{ field: "name" }, { field: "address" }] });
    expect((await s.api("GET", `/api/v1/prospects/${m}`)).status).toBe(404);
    const keeper = (await s.api("GET", `/api/v1/prospects/${k}`)).json<{ prospect: { notes: string } }>().prospect;
    expect(keeper.notes).toBe(`k\n\nCalled.\n\nMerged from #${m} (Loser)`);
    // trashed loser → 409; itself → 422; a malformed body → 422
    expect((await s.api("POST", `/api/v1/prospects/${k}/merge`, { mergeId: m })).status).toBe(409);
    expect((await s.api("POST", `/api/v1/prospects/${k}/merge`, { mergeId: k })).status).toBe(422);
    expect((await s.api("POST", `/api/v1/prospects/${k}/merge`, { mergeId: "x" })).status).toBe(422);
  });

  it("T-DISC-24 (API) POST /discovery/plan returns the destinations", async () => {
    const s = await server();
    await s.login();
    await configureViaApi(s, { enrichment: 2 });
    const r = await s.api("POST", "/api/v1/discovery/plan", { location: LOC, mode: "web", types: ["school"] });
    expect(r.status, r.text).toBe(200);
    const plan = r.json<{ destinations: { host: string; egressClass: number; maxRequests: number }[] }>();
    expect(plan.destinations.map((d) => [d.host, d.egressClass])).toEqual([
      ["google.serper.dev", 3],
      ["api.anthropic.com", 2],
      ["prospect websites (hosts known at run time)", 1],
    ]);
    expect(plan.destinations[2]?.maxRequests).toBe(2);
  });
});
