import assert from "node:assert/strict";
import { test } from "node:test";
import { Authz, AuthzAuthError } from "./index.js";

const resource = (id: number) => ({
  resourceType: "model",
  resourceId: `m${id}`,
});

const authzWith = (fetch: typeof globalThis.fetch) =>
  new Authz({
    baseUrl: "https://authz.example",
    credentials: "t",
    application: "crm",
    fetch,
  });

const idOf = (init: RequestInit | undefined) =>
  Number((JSON.parse(String(init?.body)).resourceId as string).slice(1));

test("batch returns one decision per resource in input order with at most 10 in flight", async () => {
  let inFlight = 0;
  let peak = 0;
  const authz = authzWith(async (_url, init) => {
    peak = Math.max(peak, ++inFlight);
    await new Promise((r) => setTimeout(r, 5 - (idOf(init) % 5)));
    inFlight--;
    return Response.json({ allowed: idOf(init) % 2 === 0 });
  });
  const results = await authz.batch(
    Array.from({ length: 25 }, (_, i) => resource(i)),
  );
  assert.deepEqual(
    results.map((r) => r.status),
    Array.from({ length: 25 }, (_, i) => (i % 2 === 0 ? "allow" : "deny")),
  );
  assert.equal(peak, 10);
});

test("batch marks an item authz could not decide indeterminate and still decides the rest", async () => {
  const authz = authzWith(async (_url, init) =>
    idOf(init) === 1
      ? Response.json(
          { code: "authorization_unavailable", message: "x", requestId: "r" },
          { status: 503 },
        )
      : Response.json({ allowed: true }),
  );
  const results = await authz.batch([resource(0), resource(1), resource(2)]);
  assert.deepEqual(
    results.map((r) => [r.allowed, r.status]),
    [
      [true, "allow"],
      [false, "indeterminate"],
      [true, "allow"],
    ],
  );
});

test("batch raises when the credential is refused instead of denying every item", async () => {
  const authz = authzWith(async () =>
    Response.json(
      { code: "forbidden", message: "x", requestId: "r" },
      { status: 403 },
    ),
  );
  await assert.rejects(authz.batch([resource(0), resource(1)]), AuthzAuthError);
});

test("batch refuses an empty or oversized list without calling authz", async () => {
  const authz = authzWith(async () => {
    throw new Error("must not be called");
  });
  await assert.rejects(authz.batch([]), RangeError);
  await assert.rejects(
    authz.batch(Array.from({ length: 51 }, (_, i) => resource(i))),
    RangeError,
  );
});
