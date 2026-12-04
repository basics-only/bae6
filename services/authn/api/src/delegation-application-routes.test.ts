import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import type pg from "pg";
import { migratedTestDatabase } from "./db/test-database.js";
import { createDelegationApplicationRoutes } from "./delegation-application-routes.js";
import { createAuthnApi } from "./server.js";

const url = process.env.BAE6_DATABASE_URL;
const skip = url ? false : "BAE6_DATABASE_URL not set";
const SECRET = "d".repeat(40);
const PLACEMENT_SECRET = "p".repeat(40);
let db: pg.Pool;
let close: () => Promise<void>;
let server: ReturnType<typeof createAuthnApi>;
let base: string;

before(async () => {
  if (skip) return;
  ({ pool: db, close } = await migratedTestDatabase(
    url as string,
    "authn_dla",
  ));
  server = createAuthnApi({
    ping: async () => {},
    requestTimeoutMs: 5000,
    routes: createDelegationApplicationRoutes({
      db,
      clientSecret: async (client) =>
        ({
          "delegation-admin": SECRET,
          placement: PLACEMENT_SECRET,
        })[client],
    }),
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  if (skip) return;
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  await close();
});

const entry = (path: string, method: string, secret: string | null = SECRET) =>
  fetch(`${base}/admin/tenants/${path}`, {
    method,
    headers: secret ? { authorization: `Bearer ${secret}` } : {},
  });
const allowed = async () =>
  (
    await db.query(
      "SELECT tenant_id, client_application_id, application_id FROM delegation_applications ORDER BY 1, 2, 3",
    )
  ).rows;

test(
  "the delegation-admin client grants and withdraws an allowlist entry",
  { skip },
  async () => {
    const path = "acme/delegation-applications/console/helper";
    const granted = await entry(path, "PUT");
    assert.equal(granted.status, 200);
    assert.deepEqual(await granted.json(), {
      tenantId: "acme",
      clientApplicationId: "console",
      applicationId: "helper",
    });
    assert.equal((await entry(path, "PUT")).status, 200);
    assert.deepEqual(await allowed(), [
      {
        tenant_id: "acme",
        client_application_id: "console",
        application_id: "helper",
      },
    ]);
    assert.equal((await entry(path, "DELETE")).status, 200);
    assert.deepEqual(await allowed(), []);
    const again = await entry(path, "DELETE");
    assert.equal(again.status, 404);
    assert.equal((await again.json()).code, "not_found");
  },
);

test(
  "each grant and withdrawal is recorded with its actor, a repeated grant is not, and the record cannot be edited",
  { skip },
  async () => {
    const path = "initech/delegation-applications/console/helper";
    await entry(path, "PUT");
    await entry(path, "PUT");
    await entry(path, "DELETE");
    await entry(path, "DELETE");
    const events = () =>
      db.query(
        "SELECT type, actor, client_application_id, application_id FROM delegation_application_events WHERE tenant_id = 'initech' ORDER BY id",
      );
    assert.deepEqual((await events()).rows, [
      {
        type: "allowed",
        actor: "client:delegation-admin",
        client_application_id: "console",
        application_id: "helper",
      },
      {
        type: "withdrawn",
        actor: "client:delegation-admin",
        client_application_id: "console",
        application_id: "helper",
      },
    ]);
    await assert.rejects(
      db.query(
        "UPDATE delegation_application_events SET type = 'allowed' WHERE tenant_id = 'initech'",
      ),
      /append-only/,
    );
    await assert.rejects(
      db.query(
        "DELETE FROM delegation_application_events WHERE tenant_id = 'initech'",
      ),
      /append-only/,
    );
  },
);

test(
  "an entry for one tenant does not touch another tenant's entries",
  { skip },
  async () => {
    await entry("acme/delegation-applications/console/helper", "PUT");
    await entry("globex/delegation-applications/console/helper", "PUT");
    assert.equal(
      (await entry("acme/delegation-applications/console/helper", "DELETE"))
        .status,
      200,
    );
    assert.deepEqual(await allowed(), [
      {
        tenant_id: "globex",
        client_application_id: "console",
        application_id: "helper",
      },
    ]);
    await entry("globex/delegation-applications/console/helper", "DELETE");
  },
);

test(
  "the allowlist refuses callers without the delegation-admin secret",
  { skip },
  async () => {
    const path = "acme/delegation-applications/console/helper";
    for (const secret of [null, PLACEMENT_SECRET, "wrong"]) {
      for (const method of ["PUT", "DELETE"]) {
        const res = await entry(path, method, secret);
        assert.equal(res.status, 401);
        assert.equal(res.headers.get("www-authenticate"), "Bearer");
      }
    }
    assert.deepEqual(await allowed(), []);
  },
);

test(
  "the allowlist refuses other methods and ignores malformed paths",
  { skip },
  async () => {
    const get = await entry(
      "acme/delegation-applications/console/helper",
      "GET",
    );
    assert.equal(get.status, 405);
    assert.equal(get.headers.get("allow"), "PUT, DELETE");
    for (const path of [
      "Acme/delegation-applications/console/helper",
      "acme/delegation-applications/console/Helper",
      "acme/delegation-applications/console/helper/extra",
      "acme/delegation-applications/console",
      "acme/delegation-applications/-bad/helper",
    ]) {
      assert.equal((await entry(path, "PUT")).status, 404, path);
    }
    assert.deepEqual(await allowed(), []);
  },
);
