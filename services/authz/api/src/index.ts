import { readFileSync } from "node:fs";
import { join } from "node:path";
import { transformer } from "@openfga/syntax-transformer";
import pg from "pg";
import { createAdminAuthorizer } from "./admin/authorizer.js";
import { withAdminScopes } from "./admin/elevate.js";
import { explorerRoutes } from "./admin/explorerRoutes.js";
import { modelRoutes } from "./admin/modelRoutes.js";
import { createModelService } from "./admin/models.js";
import { relationshipRoutes } from "./admin/relationshipRoutes.js";
import { createRelationshipService } from "./admin/relationships.js";
import { adminRoutes } from "./admin/routes.js";
import { createAdminService } from "./admin/service.js";
import { bae6Authenticator, firstOf } from "./auth/bae6.js";
import {
  authenticatorFromEnv,
  endUserVerifierFromEnv,
  issuersFromEnv,
  oidcAuthFromEnv,
  type Principal,
} from "./auth/index.js";
import { workloadRoutes } from "./auth/workloadRoutes.js";
import { createBindingStore } from "./auth/workloads.js";
import { ttlCached } from "./cache.js";
import { createResolver, dbLookup } from "./checks/resolver.js";
import { checkRoutes } from "./checks/routes.js";
import {
  createCheckService,
  LIST_OBJECTS_MAX_RESULTS,
} from "./checks/service.js";
import { migrate } from "./db/migrate.js";
import { createEventOutbox } from "./events/outbox.js";
import { httpSink } from "./events/sink.js";
import { readiness } from "./health.js";
import { HttpError } from "./http.js";
import { setupObservability } from "./observability.js";
import { providerRoutes } from "./providers/routes.js";
import { createProviderService } from "./providers/service.js";
import { createApp } from "./server.js";
import { drain } from "./shutdown.js";
import { authnPlacements } from "./tenant/authn-placements.js";
import { tenantRoutes } from "./tenant/routes.js";
import { createTenantService, tenantClient } from "./tenant/service.js";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

setupObservability(process.env);

const pool = new pg.Pool({
  connectionString: required("BAE6_DATABASE_URL"),
  // A saturated pool must fail a request, not hang it.
  connectionTimeoutMillis: 5000,
});
// An idle-client error (e.g. Postgres restart) must not crash the process.
pool.on("error", () => console.error(JSON.stringify({ msg: "pool error" })));

// Bounds how long an unbind or model rebind can lag on the check path; 0 turns the cache off.
const lookupCacheMs = Number(process.env.BAE6_LOOKUP_CACHE_MS ?? 5000);
if (!Number.isInteger(lookupCacheMs) || lookupCacheMs < 0) {
  throw new Error("BAE6_LOOKUP_CACHE_MS must be a non-negative integer");
}

const bindings = createBindingStore(pool);
const { authenticate: workloadAuthenticate, verifyEndUser } =
  process.env.BAE6_AUTH_MODE === "oidc"
    ? oidcAuthFromEnv(
        process.env,
        ttlCached(bindings.lookup, lookupCacheMs, (ids) => ids.length > 0),
      )
    : {
        authenticate: authenticatorFromEnv(process.env),
        verifyEndUser: endUserVerifierFromEnv(process.env),
      };

const tenantOrganization =
  process.env.BAE6_AUTHN_ISSUER === undefined
    ? undefined
    : required("BAE6_TENANT_ORGANIZATION");
const tenantMode = tenantOrganization !== undefined;
const authenticate = tenantMode
  ? firstOf(
      bae6Authenticator({
        issuer: required("BAE6_AUTHN_ISSUER"),
        jwksUri: required("BAE6_AUTHN_JWKS_URI"),
        audience: process.env.BAE6_AUTHN_AUDIENCE ?? "bae6-authz",
        organization: tenantOrganization,
      }),
      workloadAuthenticate,
    )
  : workloadAuthenticate;

// Fixture principals carry their scopes; an oidc workload's admin scopes come from the bae6-admin store.
const withAdmin: (p: Principal) => Promise<Principal> =
  process.env.BAE6_AUTH_MODE === "oidc"
    ? withAdminScopes(
        createAdminAuthorizer({
          apiUrl: required("OPENFGA_API_URL"),
          storeId: required("BAE6_ADMIN_STORE_ID"),
          modelId: required("BAE6_ADMIN_MODEL_ID"),
        }),
      )
    : async (p) => p;

const migrator = await pool.connect();
try {
  await migrate(migrator);
} finally {
  migrator.release();
}

// Migration 003 put pre-tenancy rows in `default`; without an issuer for it they vanish.
if (
  process.env.BAE6_AUTH_MODE === "oidc" &&
  !issuersFromEnv(process.env).some((i) => i.organization === "default")
) {
  const legacy = await pool.query(
    "SELECT 1 FROM applications WHERE organization_id = 'default' LIMIT 1",
  );
  if (legacy.rowCount) {
    throw new Error(
      "applications from before tenancy belong to organization `default`, which no BAE6_OIDC_ISSUERS entry maps to; map their issuer to `default`",
    );
  }
}

const baseModel = transformer.transformDSLToJSONObject(
  readFileSync(join(import.meta.dirname, "../models/openfga/base.fga"), "utf8"),
);
const admin = createAdminService({
  pool,
  apiUrl: required("OPENFGA_API_URL"),
  baseModel,
});

const checkTimeoutMs = Number(process.env.BAE6_CHECK_TIMEOUT_MS ?? 2000);
if (!Number.isInteger(checkTimeoutMs) || checkTimeoutMs < 1) {
  throw new Error("BAE6_CHECK_TIMEOUT_MS must be a positive integer");
}
// The contract caps a batch at 100; operators may only lower it.
const maxBatchSize = Number(process.env.BAE6_BATCH_MAX ?? 100);
if (!Number.isInteger(maxBatchSize) || maxBatchSize < 1 || maxBatchSize > 100) {
  throw new Error("BAE6_BATCH_MAX must be an integer from 1 to 100");
}
// Must equal what OpenFGA runs with, or a capped list looks complete.
const listObjectsMaxResults = Number(
  process.env.OPENFGA_LIST_OBJECTS_MAX_RESULTS ?? LIST_OBJECTS_MAX_RESULTS,
);
if (!Number.isInteger(listObjectsMaxResults) || listObjectsMaxResults < 1) {
  throw new Error(
    "OPENFGA_LIST_OBJECTS_MAX_RESULTS must be a positive integer",
  );
}
const resolver = createResolver(dbLookup(pool), required("OPENFGA_API_URL"));
const checkService = createCheckService({
  resolver: createResolver(
    ttlCached(
      dbLookup(pool),
      lookupCacheMs,
      (found) => found !== null && found.modelId !== null,
    ),
    required("OPENFGA_API_URL"),
  ),
  timeoutMs: checkTimeoutMs,
  listObjectsMaxResults,
});
const checks = checkRoutes({
  maxBatchSize,
  service: checkService,
  verifyEndUser,
});
const explorerHandler = explorerRoutes({ checks: checkService, pool });
const adminHandler = adminRoutes(admin);
const relationshipsHandler = relationshipRoutes(
  createRelationshipService({ pool, resolver }),
);
const modelsHandler = modelRoutes(
  createModelService({
    pool,
    lookup: dbLookup(pool),
    apiUrl: required("OPENFGA_API_URL"),
    core: readFileSync(
      join(import.meta.dirname, "../models/openfga/core.fga"),
      "utf8",
    ),
  }),
);
const bindingsHandler = workloadRoutes(bindings);
const providersHandler = providerRoutes(createProviderService({ pool }));
const eventSinkUrl = process.env.BAE6_EVENT_SINK_URL;
// Its own pool, so event writes and delivery can never starve request handlers of connections.
const eventPool =
  tenantMode && eventSinkUrl
    ? new pg.Pool({
        connectionString: required("BAE6_DATABASE_URL"),
        max: 3,
        connectionTimeoutMillis: 5000,
      })
    : undefined;
eventPool?.on("error", () =>
  console.error(JSON.stringify({ msg: "event pool error" })),
);
const eventToken = process.env.BAE6_EVENT_SINK_TOKEN_FILE
  ? readFileSync(process.env.BAE6_EVENT_SINK_TOKEN_FILE, "utf8").trim()
  : undefined;
if (eventToken === "") {
  throw new Error("BAE6_EVENT_SINK_TOKEN_FILE is empty");
}
const eventOutbox =
  eventPool && eventSinkUrl
    ? createEventOutbox({
        pool: eventPool,
        sink: httpSink({
          url: eventSinkUrl,
          ...(eventToken && { token: eventToken }),
        }),
      })
    : undefined;
if (tenantMode && !eventOutbox) {
  console.log(
    JSON.stringify({
      msg: "authorization events off: BAE6_EVENT_SINK_URL unset",
    }),
  );
}
const tenantService = tenantMode
  ? (() => {
      const client = tenantClient({
        apiUrl: required("OPENFGA_API_URL"),
        storeId: required("BAE6_TENANT_STORE_ID"),
        authorizationModelId: required("BAE6_TENANT_MODEL_ID"),
      });
      const placements = authnPlacements({
        baseUrl: required("BAE6_AUTHN_URL"),
        secret: readFileSync(
          required("BAE6_AUTHN_PLACEMENT_SECRET_FILE"),
          "utf8",
        ).trim(),
      });
      return createTenantService({
        pool,
        client,
        organization: tenantOrganization,
        placements,
        ...(eventOutbox && {
          events: {
            policyVersion: required("BAE6_TENANT_MODEL_ID"),
            record: eventOutbox.record,
          },
        }),
      });
    })()
  : undefined;
const tenantHandler = tenantService
  ? tenantRoutes((organization) => {
      if (organization !== tenantOrganization)
        throw new HttpError(403, "forbidden", "Unknown tenant.");
      return tenantService;
    })
  : undefined;
let reconcileTimer: NodeJS.Timeout | undefined;
let eventTimer: NodeJS.Timeout | undefined;
let stopReconciliation = false;
if (eventOutbox) {
  const deliverEvents = async () => {
    try {
      // Bounded per tick; a backlog drains over successive ticks.
      for (let i = 0; i < 20 && !stopReconciliation; i++)
        if ((await eventOutbox.deliver()) === 0) break;
    } catch (err) {
      console.error(
        JSON.stringify({
          msg: "authorization event delivery failed",
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
    if (!stopReconciliation)
      eventTimer = setTimeout(deliverEvents, 1000).unref();
  };
  eventTimer = setTimeout(deliverEvents, 1000).unref();
}
if (tenantService) {
  const reconcile = async () => {
    try {
      // shortcut: 100 rows/s per replica covers ~30k resources at the 300s recheck; batch the claim beyond that.
      for (let i = 0; i < 100 && !stopReconciliation; i++)
        if (!(await tenantService.reconcileResource())) break;
    } catch (err) {
      console.error(
        JSON.stringify({
          msg: "tenant resource reconciliation failed",
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
    if (!stopReconciliation)
      reconcileTimer = setTimeout(reconcile, 1000).unref();
  };
  reconcileTimer = setTimeout(reconcile, 1000).unref();
}
const readyTimeoutMs = Number(process.env.BAE6_READY_TIMEOUT_MS ?? 1000);
if (!Number.isInteger(readyTimeoutMs) || readyTimeoutMs < 1) {
  throw new Error("BAE6_READY_TIMEOUT_MS must be a positive integer");
}

const ADMIN_PATH =
  /^\/v1\/(me|applications|audit|models|providers|relationships|workload-bindings|explorer)(\/|$)/;

const port = Number(process.env.PORT ?? 8080);
const dependenciesDown = readiness({
  pool,
  openfgaUrl: required("OPENFGA_API_URL"),
  timeoutMs: readyTimeoutMs,
});
let draining = false;
const server = createApp({
  authenticate,
  readiness: async () => (draining ? ["shutting_down"] : dependenciesDown()),
  routes: async (req, res, principal, url) => {
    // Checks first and with the caller as authenticated: the check path never waits on the admin store.
    if (await checks(req, res, principal, url)) return true;
    if (tenantHandler && (await tenantHandler(req, res, principal, url)))
      return true;
    // Unknown paths fall through to a 404 without asking the admin store.
    if (!ADMIN_PATH.test(url.pathname)) return false;
    const admin = await withAdmin(principal);
    return (
      (await adminHandler(req, res, admin, url)) ||
      (await relationshipsHandler(req, res, admin, url)) ||
      (await modelsHandler(req, res, admin, url)) ||
      (await explorerHandler(req, res, admin, url)) ||
      (await bindingsHandler(req, res, admin, url)) ||
      (await providersHandler(req, res, admin, url))
    );
  },
});
server.listen(port, "0.0.0.0", () => {
  console.log(JSON.stringify({ msg: "authz api listening", port }));
});

// Kubernetes sends SIGTERM, then SIGKILL after 30s by default; finish before that.
// Budget: the delay, then draining, then closing the pool (POOL_CLOSE_MS).
const SHUTDOWN_TOTAL_MS = 25_000;
const POOL_CLOSE_MS = 2000;
// While unready but still listening, the load balancer sees /health/ready fail and stops
// routing here. Set it to about the readiness period times its failure threshold.
const shutdownDelayMs = Number(process.env.BAE6_SHUTDOWN_DELAY_MS ?? 0);
if (
  !Number.isInteger(shutdownDelayMs) ||
  shutdownDelayMs < 0 ||
  shutdownDelayMs > SHUTDOWN_TOTAL_MS - POOL_CLOSE_MS - 1000
) {
  throw new Error("BAE6_SHUTDOWN_DELAY_MS must be an integer from 0 to 22000");
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, async () => {
    console.log(JSON.stringify({ msg: "authz api draining", signal }));
    draining = true;
    stopReconciliation = true;
    clearTimeout(reconcileTimer);
    clearTimeout(eventTimer);
    try {
      await sleep(shutdownDelayMs);
      await drain(server, SHUTDOWN_TOTAL_MS - POOL_CLOSE_MS - shutdownDelayMs);
      await eventOutbox?.stop();
      // Cut handlers may still hold a client, and pool.end() waits for them.
      await Promise.race([
        Promise.all([pool.end(), eventPool?.end()]),
        sleep(POOL_CLOSE_MS),
      ]);
      process.exit(0);
    } catch {
      console.error(JSON.stringify({ msg: "shutdown failed" }));
      process.exit(1);
    }
  });
}
