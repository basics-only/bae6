import assert from "node:assert/strict";
import { test } from "node:test";
import { runDelegation } from "../src/delegate.mjs";

const USER_TOKEN = "user-authn-token";
const AGENT_TOKEN = "agent-delegated-token";
const DELEGATION_ID = `dlg_${"a".repeat(32)}`;

function setup() {
  const calls = { created: [], revoked: [], checks: [] };
  const authn = {
    createDelegation: async (token, input) => {
      calls.created.push({ token, input });
      return {
        delegationId: DELEGATION_ID,
        token: { accessToken: AGENT_TOKEN },
      };
    },
    revokeDelegation: async (id, token) => {
      calls.revoked.push({ id, token });
    },
  };
  const send = async (url, init) => {
    const { resourceId } = JSON.parse(init.body);
    calls.checks.push({
      url,
      authorization: init.headers.authorization,
      resourceId,
    });
    return Response.json({ allowed: resourceId === "gpt-small" });
  };
  return { calls, authn, send };
}

const input = {
  authzUrl: "http://authz.test",
  userToken: USER_TOKEN,
  agentPrincipalId: `prn_${"b".repeat(32)}`,
  applicationId: "agent-app",
  permittedModel: "gpt-small",
  otherModel: "gpt-large",
};

test("the agent may use only the delegated model and the delegation is revoked afterwards", async () => {
  const { calls, authn, send } = setup();
  const result = await runDelegation({ ...input, authn, send });
  assert.deepEqual(calls.created[0].input.allowedResources, [
    "model:gpt-small",
  ]);
  assert.deepEqual(
    calls.checks.map((c) => [c.authorization, c.resourceId]),
    [
      [`Bearer ${AGENT_TOKEN}`, "gpt-small"],
      [`Bearer ${AGENT_TOKEN}`, "gpt-large"],
    ],
  );
  assert.deepEqual(result, {
    delegationId: DELEGATION_ID,
    permittedModel: true,
    otherModel: false,
  });
  assert.deepEqual(calls.revoked, [{ id: DELEGATION_ID, token: USER_TOKEN }]);
});

test("the delegation is revoked even when authz cannot answer", async () => {
  const { calls, authn } = setup();
  const send = async () => new Response(null, { status: 503 });
  await assert.rejects(
    () => runDelegation({ ...input, authn, send }),
    /HTTP 503/,
  );
  assert.equal(calls.revoked.length, 1);
});

test("a failed revoke is reported with the delegation id and keeps the original error as its cause", async () => {
  const { authn } = setup();
  authn.revokeDelegation = async () => {
    throw new Error("authn unreachable");
  };
  const send = async () => new Response(null, { status: 503 });
  await assert.rejects(
    () => runDelegation({ ...input, authn, send }),
    (err) =>
      err.message.includes(DELEGATION_ID) && /HTTP 503/.test(err.cause.message),
  );
});
