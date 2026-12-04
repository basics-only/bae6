import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createRemoteJWKSet, type JWTVerifyGetKey } from "jose";
import pg from "pg";
import { AUTHN_AUDIENCE, createBffRoutes } from "./bff.js";
import { migrate } from "./db/migrate.js";
import {
  createDelegationApplicationRoutes,
  DELEGATION_ADMIN_CLIENT,
} from "./delegation-application-routes.js";
import { parseTokenTargets } from "./exchange.js";
import {
  activeSigner,
  KeyError,
  localSigner,
  MAX_PUBLISHED_KEYS,
  type Signer,
  syncKeys,
} from "./keys.js";
import { OidcError, OidcProvider } from "./oidc.js";
import { createPlacementRoutes, PLACEMENT_CLIENT } from "./placement-routes.js";
import type { ConnectionPolicy } from "./principals.js";
import { createAuthnApi } from "./server.js";
import { MAX_SESSION_TTL_SECONDS } from "./sessions.js";
import { createTokenRoutes } from "./token-routes.js";
import { ACTION } from "./tokens.js";

const env = process.env;
const log = (e: Record<string, unknown>) => console.log(JSON.stringify(e));

function int(name: string, fallback: number, min: number, max: number) {
  const v = Number(env[name] ?? fallback);
  if (!Number.isInteger(v) || v < min || v > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}`);
  }
  return v;
}

function required(name: string) {
  const v = env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
}

const allowHttp = env.BAE6_AUTHN_ALLOW_HTTP === "true";
if (allowHttp && env.NODE_ENV !== "development")
  throw new Error("BAE6_AUTHN_ALLOW_HTTP needs NODE_ENV=development");
if (allowHttp) log({ msg: "insecure_dev_flag", flag: "BAE6_AUTHN_ALLOW_HTTP" });

const httpOrigin = env.BAE6_AUTHN_HTTP_ORIGIN === "true";
if (httpOrigin && env.NODE_ENV !== "development")
  throw new Error("BAE6_AUTHN_HTTP_ORIGIN needs NODE_ENV=development");
if (httpOrigin)
  log({ msg: "insecure_dev_flag", flag: "BAE6_AUTHN_HTTP_ORIGIN" });

const port = int("PORT", 8080, 1, 65535);
const poolMax = int("BAE6_AUTHN_DB_POOL_MAX", 10, 1, 100);
const shutdownDelayMs = int("BAE6_SHUTDOWN_DELAY_MS", 0, 0, 15_000);
const requestTimeoutMs = int("BAE6_REQUEST_TIMEOUT_MS", 30_000, 1000, 30_000);
const databaseUrl = required("BAE6_AUTHN_DATABASE_URL");
const secretsDir = required("BAE6_AUTHN_SECRETS_DIR");
const sessionTtlSeconds = int(
  "BAE6_AUTHN_SESSION_TTL_SECONDS",
  28_800,
  300,
  MAX_SESSION_TTL_SECONDS,
);
const HOST =
  /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:(?!443$)[1-9][0-9]{0,4})?$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
const ADMIN_CLIENTS = [PLACEMENT_CLIENT, DELEGATION_ADMIN_CLIENT];
const tenantsByHost = new Map(
  required("BAE6_AUTHN_TENANT_HOSTS")
    .split(",")
    .map((pair) => {
      const [host = "", tenant = "", ...rest] = pair.trim().split("=");
      if (rest.length || !HOST.test(host) || !SLUG.test(tenant))
        throw new Error(
          "BAE6_AUTHN_TENANT_HOSTS must be host[:port]=tenant pairs, e.g. console.acme.example=acme",
        );
      return [host, tenant] as const;
    }),
);
const issuer = required("BAE6_AUTHN_ISSUER");
if (!/^https?:\/\/[^\s/?#]+(\/[^\s/?#]+)*$/.test(issuer))
  throw new Error(
    "BAE6_AUTHN_ISSUER must be an http(s) URL without a trailing slash",
  );
if (tenantsByHost.has(new URL(issuer).host))
  throw new Error(
    "BAE6_AUTHN_ISSUER's host must not also be a BAE6_AUTHN_TENANT_HOSTS host",
  );
const audiences = new Set(
  required("BAE6_AUTHN_AUDIENCES")
    .split(",")
    .map((a) => a.trim()),
);
if (audiences.size > 64 || ![...audiences].every((a) => SLUG.test(a)))
  throw new Error("BAE6_AUTHN_AUDIENCES must be up to 64 service slugs");
for (const reserved of ADMIN_CLIENTS)
  if (audiences.has(reserved))
    throw new Error(`${reserved} is reserved for an admin client`);
if (!audiences.has(AUTHN_AUDIENCE))
  throw new Error(
    `BAE6_AUTHN_AUDIENCES must include ${AUTHN_AUDIENCE}, the audience /auth/me bearer tokens need`,
  );

const reexchangeTargets = parseTokenTargets(
  env.BAE6_AUTHN_TOKEN_TARGETS ?? "",
  audiences,
);

const SECRET_REF = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;
const MAX_SECRET_BYTES = 8192;
const MIN_CLIENT_SECRET_LENGTH = 32;

const keysDir = required("BAE6_AUTHN_KEYS_DIR");
if (resolve(keysDir) === resolve(secretsDir))
  throw new Error(
    "BAE6_AUTHN_KEYS_DIR must differ from BAE6_AUTHN_SECRETS_DIR",
  );

async function readSecret(ref: string, dir = secretsDir): Promise<string> {
  if (!SECRET_REF.test(ref)) throw new Error("invalid secret name");
  const path = join(dir, ref);
  if ((await stat(path)).size > MAX_SECRET_BYTES)
    throw new Error("secret file too large");
  return (await readFile(path, "utf8")).trim();
}

const keyRefs = required("BAE6_AUTHN_SIGNING_KEYS").split(",");
if (keyRefs.length > MAX_PUBLISHED_KEYS)
  throw new Error(
    `BAE6_AUTHN_SIGNING_KEYS takes at most ${MAX_PUBLISHED_KEYS} keys`,
  );
const activeRef =
  env.BAE6_AUTHN_ACTIVE_SIGNING_KEY ||
  (keyRefs.length === 1 ? keyRefs[0]?.trim() : undefined);
if (!activeRef || !keyRefs.map((r) => r.trim()).includes(activeRef))
  throw new Error(
    "BAE6_AUTHN_ACTIVE_SIGNING_KEY must name one of BAE6_AUTHN_SIGNING_KEYS",
  );
const signers = new Map<string, Signer>();
let activeKid = "";
for (const ref of keyRefs.map((r) => r.trim())) {
  const signer = localSigner(await readSecret(ref, keysDir));
  signers.set(signer.kid, signer);
  if (ref === activeRef) activeKid = signer.kid;
}

const sessionClients = (env.BAE6_AUTHN_SESSION_CLIENTS ?? "")
  .split(",")
  .map((c) => c.trim())
  .filter(Boolean);
if (sessionClients.length > 16 || !sessionClients.every((c) => SLUG.test(c)))
  throw new Error("BAE6_AUTHN_SESSION_CLIENTS must be up to 16 client slugs");
for (const reserved of ADMIN_CLIENTS)
  if (sessionClients.includes(reserved))
    throw new Error(`${reserved} is reserved for an admin client`);

async function clientSecret(client: string): Promise<string | undefined> {
  let secret: string;
  try {
    secret = await readSecret(`token-client-${client}`, keysDir);
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") return undefined;
    throw err;
  }
  if (secret.length < MIN_CLIENT_SECRET_LENGTH)
    throw new Error(`token client secret for ${client} is too short`);
  return secret;
}

const migrator = new pg.Client({
  connectionString: databaseUrl,
  connectionTimeoutMillis: 5000,
  statement_timeout: 300_000,
});
await migrator.connect();
try {
  log({ msg: "migrations applied", applied: await migrate(migrator) });
} finally {
  await migrator.end();
}

const pool = new pg.Pool({
  connectionString: databaseUrl,
  max: poolMax,
  connectionTimeoutMillis: 5000,
  statement_timeout: 15_000,
});
pool.on("error", (err) => log({ msg: "pool_error", error: err.name }));

const MAX_CACHED_PROVIDERS = 256;
const providers = new Map<string, OidcProvider>();

async function provider(
  connection: Pick<ConnectionPolicy, "tenantId" | "id" | "issuer">,
  redirectUri: string,
): Promise<OidcProvider> {
  const { rows } = await pool.query<{ clientId: string; secretRef: string }>(
    `SELECT client_id AS "clientId", client_secret_ref AS "secretRef"
       FROM provider_connections WHERE tenant_id = $1 AND id = $2`,
    [connection.tenantId, connection.id],
  );
  const row = rows[0];
  if (!row) throw new OidcError("provider_misconfigured");
  const clientSecret = await readSecret(row.secretRef).catch((err) => {
    throw new OidcError("provider_misconfigured", { cause: err });
  });
  const key = JSON.stringify([
    connection.tenantId,
    connection.id,
    connection.issuer,
    row.clientId,
    createHash("sha256").update(clientSecret).digest("base64url"),
    redirectUri,
  ]);
  const cached = providers.get(key);
  if (cached) return cached;
  const discovered = await OidcProvider.discover(
    {
      issuer: connection.issuer,
      clientId: row.clientId,
      clientSecret,
      redirectUri,
    },
    { allowHttp },
  );
  if (providers.size >= MAX_CACHED_PROVIDERS)
    providers.delete(providers.keys().next().value as string);
  providers.set(key, discovered);
  return discovered;
}

const workloadKeySets = new Map<string, JWTVerifyGetKey>();

async function workloadKeys(
  connection: Pick<ConnectionPolicy, "tenantId" | "id" | "issuer">,
): Promise<JWTVerifyGetKey> {
  const uri = (await provider(connection, "")).jwksUri;
  if (!uri || !(new URL(uri).protocol === "https:" || allowHttp))
    throw new OidcError("provider_misconfigured");
  let keys = workloadKeySets.get(uri);
  if (!keys) {
    keys = createRemoteJWKSet(new URL(uri), {
      timeoutDuration: 5_000,
      cooldownDuration: 30_000,
      cacheMaxAge: 600_000,
    });
    if (workloadKeySets.size >= MAX_CACHED_PROVIDERS)
      workloadKeySets.delete(workloadKeySets.keys().next().value as string);
    workloadKeySets.set(uri, keys);
  }
  return keys;
}

let keyState = "";
async function rotateKeys() {
  try {
    const keys = await syncKeys(pool, signers, activeKid);
    const state = JSON.stringify(keys);
    if (state !== keyState) log({ msg: "signing_keys", keys });
    keyState = state;
  } catch (err) {
    log({
      msg: "signing_keys_error",
      error: err instanceof KeyError ? err.message : (err as Error).name,
    });
  }
}
await rotateKeys();
const rotation = setInterval(rotateKeys, 60_000);
rotation.unref();

const policyVersion = env.BAE6_TENANT_MODEL_ID;
const highImpact = new Set(
  (env.BAE6_DELEGATION_HIGH_IMPACT_ACTIONS ?? "")
    .split(",")
    .map((a) => a.trim())
    .filter(Boolean),
);
if (highImpact.size > 50 || ![...highImpact].every((a) => ACTION.test(a)))
  throw new Error(
    "BAE6_DELEGATION_HIGH_IMPACT_ACTIONS must be up to 50 type:verb actions",
  );
const delegation = policyVersion
  ? {
      signers,
      audiences,
      policyVersion,
      limits: {
        maxLifetimeSeconds: int(
          "BAE6_DELEGATION_MAX_LIFETIME_SECONDS",
          3600,
          60,
          86_400,
        ),
        maxDepth: int("BAE6_DELEGATION_MAX_DEPTH", 3, 1, 8),
        highImpact: (action: string) => highImpact.has(action),
      },
    }
  : undefined;
if (policyVersion && policyVersion.length > 64)
  throw new Error("BAE6_TENANT_MODEL_ID must be at most 64 characters");

const bff = createBffRoutes({
  db: pool,
  provider,
  tenantsByHost,
  sessionTtlSeconds,
  issuer,
  allowHttp,
  httpOrigin,
  ...(delegation && { delegation }),
});
const tokens = createTokenRoutes({
  db: pool,
  signers,
  issuer,
  audiences,
  reexchangeTargets,
  sessionClients,
  clientSecret,
  workloadKeys,
});
const placement = createPlacementRoutes({ db: pool, clientSecret });
const delegationApplications = createDelegationApplicationRoutes({
  db: pool,
  clientSecret,
});
const server = createAuthnApi({
  ping: async () => void (await activeSigner(pool, signers)),
  requestTimeoutMs,
  log,
  routes: async (req, res, url) =>
    (await tokens(req, res, url)) ||
    (await placement(req, res, url)) ||
    (await delegationApplications(req, res, url)) ||
    bff(req, res, url),
});
server.listen(port, "0.0.0.0", () => log({ msg: "listening", port }));

let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  clearInterval(rotation);
  server.drain();
  setTimeout(() => {
    server.close(async () => {
      await pool.end().catch(() => {});
      process.exit(0);
    });
    server.closeIdleConnections();
    setTimeout(() => process.exit(1), requestTimeoutMs + 5000).unref();
  }, shutdownDelayMs).unref();
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
