import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { workloadToken } from "../acme.mjs";

const runtime = process.env.BAE6_CONTAINER_RUNTIME ?? "podman";
const compose = (...args) =>
  execFileSync(
    runtime,
    [
      "compose",
      "-f",
      "deploy/compose.yaml",
      "-f",
      "deploy/compose/authz-tenant.yaml",
      "--profile",
      "all",
      "--profile",
      "replicas",
      ...args,
    ],
    { stdio: "ignore" },
  );

const listRuns = async (jwt) =>
  (
    await fetch("http://127.0.0.1:8087/v1/agent-runs", {
      headers: { authorization: `Bearer ${jwt}` },
    })
  ).status;

async function recovers() {
  for (const deadline = Date.now() + 90_000; ; ) {
    try {
      if (
        (await listRuns(
          await workloadToken("research-agent", "agent-worker"),
        )) === 200
      )
        return;
    } catch {
      // a dependency is still restarting
    }
    assert.ok(Date.now() < deadline, "the stack did not recover");
    await new Promise((r) => setTimeout(r, 1000));
  }
}

async function during(service, check) {
  const jwt = await workloadToken("research-agent", "agent-worker");
  assert.equal(await listRuns(jwt), 200);
  const fresh = await workloadToken("research-agent", "agent-worker");
  compose("stop", service);
  try {
    await check(fresh);
  } finally {
    compose("start", service);
  }
  await recovers();
}

test("with OpenFGA down a gated call is unavailable, never allowed", async () => {
  await during("openfga", async (jwt) =>
    assert.equal(await listRuns(jwt), 503),
  );
});

test("with authn down a token not yet exchanged is unavailable, never allowed", async () => {
  await during("authn", async (jwt) => assert.equal(await listRuns(jwt), 503));
});

for (const service of ["authn", "authn-replica"]) {
  test(`with the ${service} service of two authn replicas down gated calls keep working`, async () => {
    compose("up", "-d", "--wait", "authn-replica");
    try {
      const tokens = await Promise.all(
        Array.from({ length: 20 }, () =>
          workloadToken("research-agent", "agent-worker"),
        ),
      );
      compose("stop", service);
      const statuses = [];
      for (const jwt of tokens) statuses.push(await listRuns(jwt));
      assert.deepEqual(statuses.slice(-10), Array(10).fill(200), `${statuses}`);
    } finally {
      compose("start", "authn");
      compose("rm", "-sf", "authn-replica");
    }
    await recovers();
  });
}

test("with Postgres down a gated call is never allowed", async () => {
  await during("postgres", async (jwt) => {
    assert.notEqual(await listRuns(jwt), 200);
  });
});
