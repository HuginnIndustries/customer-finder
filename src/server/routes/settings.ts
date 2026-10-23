// spec-M34 routes — session, config (secrets write-only, spec-R016), secret backend, connection tests, provider health.
import { z } from "zod";
import { isServiceError } from "../../domain/model/index.js";
import { HttpError, readJson } from "../body.js";
import { type Api, accepted, type RouteDeps } from "./common.js";

export function settingsRoutes(api: Api, { app }: RouteDeps): void {
  api.get("/api/v1/session", (c) => {
    const s = c.get("session");
    return c.json({ csrfToken: s?.csrfToken, version: app.version, schemaVersion: app.store.schemaVersion });
  });

  api.get("/api/v1/config", async (c) => {
    const status = app.secretsStatus();
    try {
      const view = await app.settings.view();
      return c.json({ ...view, secretsStatus: status });
    } catch (e) {
      if (!isServiceError(e, "config_error")) throw e;
      return c.json({
        config: app.settings.current(),
        secrets: {},
        secretBackend: "unavailable",
        secretsStatus: status,
      });
    }
  });

  api.put("/api/v1/config", async (c) => {
    const body = await readJson(c, z.record(z.string(), z.unknown()));
    const current = app.settings.current().secrets.backend;
    const next = (body.secrets as { backend?: unknown } | undefined)?.backend ?? current;
    if (next !== current) {
      throw new HttpError(422, "validation", "Change the secret backend with PUT /api/v1/secrets-backend", [
        { path: "secrets.backend", message: "Use PUT /api/v1/secrets-backend" },
      ]);
    }
    return c.json(app.settings.save(body));
  });

  api.put("/api/v1/secrets/:slot", async (c) => {
    const { value } = await readJson(c, z.strictObject({ value: z.string().min(1).max(10_000) }));
    await app.settings.setSecret(c.req.param("slot"), value);
    return c.body(null, 204);
  });

  api.delete("/api/v1/secrets/:slot", async (c) => {
    await app.settings.clearSecret(c.req.param("slot"));
    return c.body(null, 204);
  });

  api.put("/api/v1/secrets-backend", async (c) => {
    const b = await readJson(
      c,
      z.strictObject({ backend: z.enum(["auto", "keychain", "file"]), acknowledgePlaintext: z.boolean().optional() }),
    );
    const r = await app.setSecretBackend(b.backend, { acknowledgePlaintext: b.acknowledgePlaintext === true });
    return c.json({ ...r, secretsStatus: app.secretsStatus() });
  });

  api.post("/api/v1/settings/test-llm", (c) => accepted(c, app.settings.testLlm()));
  api.post("/api/v1/settings/test-search", (c) => accepted(c, app.settings.testSearch()));
  api.get("/api/v1/health/providers", (c) => c.json(app.settings.health()));
}
