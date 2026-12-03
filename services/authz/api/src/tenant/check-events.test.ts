import assert from "node:assert/strict";
import { test } from "node:test";
import type { OpenFgaClient } from "@openfga/sdk";
import type pg from "pg";
import type { AuthorizationEvent } from "../events/authorization.js";
import { createTenantService } from "./service.js";

const ALICE = `prn_${"a".repeat(32)}`;
const BOT = `prn_${"b".repeat(32)}`;
const context = {
  tenantId: "acme",
  principalId: ALICE,
  actorId: ALICE,
  applicationId: "support-bot",
  requestId: "req-1",
};

function setup(check: (user: string) => Promise<{ allowed: boolean }>) {
  const events: AuthorizationEvent[] = [];
  const asked: string[] = [];
  const service = createTenantService({
    pool: {} as pg.Pool,
    client: {
      check: async ({ user }: { user: string }) => {
        asked.push(user);
        return check(user);
      },
    } as unknown as OpenFgaClient,
    organization: "acme",
    events: { policyVersion: "model-7", record: (e) => events.push(e) },
  });
  return { service, events, asked };
}

test("an allowed check records an allow event carrying the caller's context", async () => {
  const { service, events } = setup(async () => ({ allowed: true }));
  assert.equal(
    await service.check(`user:${ALICE}`, "model", "gpt", undefined, context),
    true,
  );
  const [event] = events;
  assert.equal(events.length, 1);
  assert.deepEqual(
    {
      ...event,
      eventId: undefined,
      occurredAt: undefined,
      latencyMs: undefined,
    },
    {
      eventId: undefined,
      eventType: "authorization.decision",
      schemaVersion: 1,
      occurredAt: undefined,
      ...context,
      resource: "model:gpt",
      action: "model:invoke",
      decision: "allow",
      reasonCode: "granted",
      policyVersion: "model-7",
      latencyMs: undefined,
    },
  );
  assert.match(String(event?.eventId), /^[0-9a-f-]{36}$/);
  assert.ok((event?.latencyMs ?? -1) >= 0);
});

test("a denied check records a deny event with no_relation", async () => {
  const { service, events } = setup(async () => ({ allowed: false }));
  assert.equal(
    await service.check(`user:${ALICE}`, "model", "gpt", undefined, context),
    false,
  );
  assert.deepEqual(
    [events[0]?.decision, events[0]?.reasonCode],
    ["deny", "no_relation"],
  );
});

test("a delegated check outside the delegated scope is denied without asking OpenFGA", async () => {
  const { service, events, asked } = setup(async () => ({ allowed: true }));
  const delegation = {
    actor: `agent:${BOT}`,
    resources: ["model:other"],
    actions: ["model:invoke"],
  };
  const delegationId = `dlg_${"c".repeat(32)}`;
  assert.equal(
    await service.check(`user:${ALICE}`, "model", "gpt", delegation, {
      ...context,
      actorId: BOT,
      delegationId,
    }),
    false,
  );
  assert.deepEqual(asked, []);
  assert.deepEqual(
    [events[0]?.decision, events[0]?.reasonCode, events[0]?.delegationId],
    ["deny", "delegation_scope", delegationId],
  );
});

test("an OpenFGA outage still raises and records an indeterminate event", async () => {
  const { service, events } = setup(async () => {
    throw new Error("openfga down");
  });
  await assert.rejects(
    () => service.check(`user:${ALICE}`, "model", "gpt", undefined, context),
    { code: "authorization_unavailable" },
  );
  assert.deepEqual(
    [events[0]?.decision, events[0]?.reasonCode],
    ["indeterminate", "unavailable"],
  );
});

test("a check without execution context records nothing", async () => {
  const { service, events } = setup(async () => ({ allowed: true }));
  await service.check(`user:${ALICE}`, "model", "gpt");
  assert.deepEqual(events, []);
});

test("a recorder that throws neither changes the decision nor masks an outage", async () => {
  const withBrokenRecorder = (check: () => Promise<{ allowed: boolean }>) =>
    createTenantService({
      pool: {} as pg.Pool,
      client: { check } as unknown as OpenFgaClient,
      organization: "acme",
      events: {
        policyVersion: "model-7",
        record: () => {
          throw new Error("recorder broke");
        },
      },
    });
  await withBrokenRecorder(async () => ({ allowed: true })).check(
    `user:${ALICE}`,
    "model",
    "gpt",
    undefined,
    context,
  );
  const down = withBrokenRecorder(async () => {
    throw new Error("openfga down");
  });
  await assert.rejects(
    () => down.check(`user:${ALICE}`, "model", "gpt", undefined, context),
    { code: "authorization_unavailable" },
  );
});
