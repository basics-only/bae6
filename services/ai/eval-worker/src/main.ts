import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { Authn } from "@bae6/authn";
import { tenantGuard } from "@bae6/authz/middleware";
import pg from "pg";
import { createExecutor } from "./execute.js";
import { fromGuard } from "./identity.js";
import { migrate } from "./migrate.js";
import { createRunner } from "./runner.js";
import { createWorkerServer } from "./server.js";
import { createStore } from "./store.js";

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

const authn = new Authn({
  baseUrl: required("BAE6_AUTHN_URL"),
  credentials: readFileSync(
    required("BAE6_AUTHN_CLIENT_SECRET_FILE"),
    "utf8",
  ).trim(),
});
const authorize = fromGuard(
  tenantGuard({
    authz: { baseUrl: required("BAE6_AUTHZ_URL"), application: "bae6-ai" },
    includeExecutionContext: true,
    exchange: (subjectToken) =>
      authn.exchangeToken({
        subjectToken,
        subjectTokenType: "jwt",
        audience: "bae6-authz",
      }),
  }),
);

const gatewayUrl = required("BAE6_AI_GATEWAY_URL").replace(/\/+$/, "");
const tokenFile = required("BAE6_WORKER_TOKEN_FILE");
const port = int("PORT", 8082, 1, 65535);
const concurrency = int("BAE6_WORKER_CONCURRENCY", 2, 1, 64);
const leaseMs = int("BAE6_LEASE_MS", 60_000, 1000, 600_000);
const maxAttempts = int("BAE6_MAX_ATTEMPTS", 3, 1, 10);
const maxUnfinished = int("BAE6_MAX_UNFINISHED_PER_ORG", 20, 1, 10_000);
const maxCases = int("BAE6_MAX_CASES", 500, 1, 10_000);
const evalConcurrency = int("BAE6_EVAL_CONCURRENCY", 4, 1, 16);
const caseTimeoutMs = int("BAE6_CASE_TIMEOUT_MS", 60_000, 1000, 600_000);
const modelTimeoutMs = int("BAE6_MODEL_TIMEOUT_MS", 60_000, 1000, 300_000);
const maxOutputTokens = int("BAE6_MODEL_MAX_OUTPUT_TOKENS", 512, 1, 100_000);
const poolMax = int("BAE6_DB_POOL_MAX", 10, 1, 100);
const shutdownDelayMs = int("BAE6_SHUTDOWN_DELAY_MS", 0, 0, 15_000);
const databaseUrl = required("BAE6_DATABASE_URL");

const pool = new pg.Pool({
  connectionString: databaseUrl,
  max: poolMax,
  connectionTimeoutMillis: 5000,
  statement_timeout: 10_000,
});
pool.on("error", (err) => log({ msg: "pool_error", error: err.name }));
const client = await pool.connect();
try {
  await migrate(client);
} finally {
  client.release();
}
const store = createStore(pool);

const runner = createRunner({
  store,
  concurrency,
  leaseMs,
  heartbeatMs: Math.floor(leaseMs / 3),
  pollMs: 1000,
  maxAttempts,
  log,
  execute: createExecutor({
    baseUrl: gatewayUrl,
    token: async () => (await readFile(tokenFile, "utf8")).trim(),
    maxOutputTokens,
    requestTimeoutMs: modelTimeoutMs,
    concurrency: evalConcurrency,
    caseTimeoutMs,
  }),
});

const server = createWorkerServer({
  authorize,
  store,
  maxCases,
  maxUnfinishedPerOrg: maxUnfinished,
  log,
  ready: async () => {
    await pool.query("SELECT 1");
    return true;
  },
});
server.listen(port, "0.0.0.0", () => log({ msg: "listening", port }));
runner.start();

process.once("SIGTERM", () => {
  server.drain();
  runner.pause();
  setTimeout(() => {
    server.close();
    server.closeIdleConnections();
    // Interrupted runs keep their lease and are retried by another replica.
    runner
      .stop()
      .finally(() => pool.end())
      .finally(() => process.exit(0));
    setTimeout(() => process.exit(1), 10_000).unref();
  }, shutdownDelayMs).unref();
});
