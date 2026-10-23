// spec-M34 routes — operations: final report, SSE progress (spec-R160), cancel (spec-R141; the UI's view-close
// cancel uses `fetch(…, {keepalive: true})`, spec-R142).
import { HttpError } from "../body.js";
import { operationEvents } from "../sse.js";
import type { Api, RouteDeps } from "./common.js";

export function operationRoutes(api: Api, { app }: RouteDeps, heartbeatMs?: number): void {
  api.get("/api/v1/operations/:id", (c) => {
    const info = app.ops.get(c.req.param("id"));
    if (!info) throw new HttpError(404, "not_found", "Unknown operation");
    return c.json(info);
  });
  api.get("/api/v1/operations/:id/events", (c) => operationEvents(c, app, c.req.param("id"), heartbeatMs));
  api.post("/api/v1/operations/:id/cancel", (c) => {
    const id = c.req.param("id");
    if (!app.ops.get(id)) throw new HttpError(404, "not_found", "Unknown operation");
    app.ops.cancel(id);
    return c.json({ operationId: id }, 202);
  });
}
