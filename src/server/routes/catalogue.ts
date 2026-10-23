// spec-M34 routes — organisation types, templates, per-source mappings (A01, spec-R213 / R214), restore built-ins,
// AI type suggestions (spec-R217: nothing saved until approved).
import { z } from "zod";
import { readJson } from "../body.js";
import { type Api, accepted, idParam, type RouteDeps } from "./common.js";

const Any = z.record(z.string(), z.unknown());

export function catalogueRoutes(api: Api, { app }: RouteDeps): void {
  const cat = () => app.catalogue;
  api.get("/api/v1/catalogue", (c) => c.json(cat().list()));
  api.post("/api/v1/catalogue/types", async (c) => c.json(cat().addType(await readJson(c, Any)), 201));
  api.patch("/api/v1/catalogue/types/:id", async (c) =>
    c.json(cat().updateType(c.req.param("id"), await readJson(c, Any))),
  );
  api.delete("/api/v1/catalogue/types/:id", (c) => {
    cat().deleteType(c.req.param("id"));
    return c.body(null, 204);
  });
  api.post("/api/v1/catalogue/types/:id/templates", async (c) =>
    c.json(cat().addTemplate(c.req.param("id"), await readJson(c, Any)), 201),
  );
  api.patch("/api/v1/catalogue/templates/:tid", async (c) =>
    c.json(cat().updateTemplate(idParam(c, "tid"), await readJson(c, Any))),
  );
  api.delete("/api/v1/catalogue/templates/:tid", (c) => {
    cat().deleteTemplate(idParam(c, "tid"));
    return c.body(null, 204);
  });
  api.post("/api/v1/catalogue/restore-builtins", (c) => c.json(cat().restoreBuiltins()));
  api.get("/api/v1/catalogue/types/:id/mappings", (c) => {
    cat().getType(c.req.param("id"));
    return c.json(cat().mappings({ orgTypeId: c.req.param("id") }));
  });
  api.post("/api/v1/catalogue/types/:id/mappings", async (c) =>
    c.json(cat().addMapping(c.req.param("id"), await readJson(c, Any)), 201),
  );
  api.patch("/api/v1/catalogue/mappings/:mid", async (c) =>
    c.json(cat().updateMapping(idParam(c, "mid"), await readJson(c, Any))),
  );
  api.delete("/api/v1/catalogue/mappings/:mid", (c) => {
    cat().deleteMapping(idParam(c, "mid"));
    return c.body(null, 204);
  });
  api.post("/api/v1/catalogue/suggest", async (c) => accepted(c, await app.suggest.suggest()));
  api.post("/api/v1/catalogue/suggestions/approve", async (c) => {
    const { items } = await readJson(c, z.strictObject({ items: z.array(z.unknown()).min(1).max(20) }));
    return c.json({ saved: app.suggest.approve(items) }, 201);
  });
}
