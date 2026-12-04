import type { IncomingMessage, ServerResponse } from "node:http";
import type pg from "pg";
import { HttpError, send } from "./http.js";
import { clientAuthenticated, type TokenRouteDeps } from "./token-routes.js";

export const DELEGATION_ADMIN_CLIENT = "delegation-admin";
const SLUG = "([a-z0-9][a-z0-9-]{0,62})";
const PATH = new RegExp(
  `^/admin/tenants/${SLUG}/delegation-applications/${SLUG}/${SLUG}$`,
);

export function createDelegationApplicationRoutes(deps: {
  db: pg.Pool;
  clientSecret: TokenRouteDeps["clientSecret"];
}) {
  return async function route(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    const match = PATH.exec(url.pathname);
    if (!match) return false;
    const [, tenantId, clientApplicationId, applicationId] = match;
    if (req.method !== "PUT" && req.method !== "DELETE") {
      res.setHeader("allow", "PUT, DELETE");
      throw new HttpError(405, "method_not_allowed", "Use PUT or DELETE.");
    }
    if (
      !(await clientAuthenticated(deps.clientSecret, req, [
        DELEGATION_ADMIN_CLIENT,
      ]))
    ) {
      res.setHeader("www-authenticate", "Bearer");
      throw new HttpError(401, "unauthorized", "Invalid client credentials.");
    }
    const key = [
      tenantId,
      clientApplicationId,
      applicationId,
      `client:${DELEGATION_ADMIN_CLIENT}`,
    ];
    if (req.method === "PUT") {
      await deps.db.query(
        `WITH added AS (
           INSERT INTO delegation_applications (tenant_id, client_application_id, application_id)
           VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING 1
         )
         INSERT INTO delegation_application_events (tenant_id, client_application_id, application_id, type, actor)
         SELECT $1, $2, $3, 'allowed', $4 FROM added`,
        key,
      );
    } else {
      const { rowCount } = await deps.db.query(
        `WITH removed AS (
           DELETE FROM delegation_applications
            WHERE tenant_id = $1 AND client_application_id = $2 AND application_id = $3
           RETURNING 1
         )
         INSERT INTO delegation_application_events (tenant_id, client_application_id, application_id, type, actor)
         SELECT $1, $2, $3, 'withdrawn', $4 FROM removed`,
        key,
      );
      if (!rowCount)
        throw new HttpError(404, "not_found", "No such allowlist entry.");
    }
    send(res, 200, { tenantId, clientApplicationId, applicationId });
    return true;
  };
}
