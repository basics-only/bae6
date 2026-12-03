import assert from "node:assert/strict";
import { generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { test } from "node:test";
import { Authn, AuthnAuthError, AuthnTransportError } from "./index.js";

const ISSUER = "https://authn.example";
const AUDIENCE = "bae6-ai";
const SUB = `prn_${"a".repeat(32)}`;
const ACTOR = `prn_${"b".repeat(32)}`;
const expected = { issuer: ISSUER, audience: AUDIENCE };

const b64 = (v: unknown) =>
  Buffer.from(JSON.stringify(v)).toString("base64url");
const newKey = () => generateKeyPairSync("ec", { namedCurve: "P-256" });

function mint(
  signer: KeyObject,
  claims: Record<string, unknown> = {},
  header: Record<string, unknown> = {},
) {
  const input = `${b64({ alg: "ES256", kid: "k1", typ: "bae6+jwt", ...header })}.${b64(
    {
      iss: ISSUER,
      aud: AUDIENCE,
      sub: SUB,
      exp: Math.floor(Date.now() / 1000) + 300,
      jti: "j",
      txn: "t",
      tenant_id: "acme",
      org_path: ["acme", "finance"],
      principal_type: "user",
      ...claims,
    },
  )}`;
  const sig = sign("sha256", Buffer.from(input), {
    key: signer,
    dsaEncoding: "ieee-p1363",
  });
  return `${input}.${sig.toString("base64url")}`;
}

function authnWith(publicKey: KeyObject, kid = "k1") {
  const calls: string[] = [];
  let failing = false;
  const authn = new Authn({
    baseUrl: "https://authn.example",
    credentials: "secret",
    fetch: async (url) => {
      calls.push(String(url));
      if (failing) throw new TypeError("offline");
      return Response.json({
        keys: [
          {
            ...publicKey.export({ format: "jwk" }),
            kid,
            alg: "ES256",
            use: "sig",
          },
        ],
      });
    },
  });
  return {
    authn,
    calls,
    fail: () => {
      failing = true;
    },
  };
}

const request = (token: string) => ({
  headers: new Headers({ authorization: `Bearer ${token}` }),
});

test("authenticate returns the claims of a token signed by a published key, from either request shape", async () => {
  const { publicKey, privateKey } = newKey();
  const { authn } = authnWith(publicKey);
  const token = mint(privateKey);
  const claims = await authn.authenticate(request(token), expected);
  assert.equal(claims.sub, SUB);
  assert.deepEqual(claims.org_path, ["acme", "finance"]);
  const node = { headers: { authorization: `Bearer ${token}` } };
  assert.equal((await authn.authenticate(node, expected)).tenant_id, "acme");
});

test("authenticate fetches the JWKS once for many tokens", async () => {
  const { publicKey, privateKey } = newKey();
  const { authn, calls } = authnWith(publicKey);
  await authn.authenticate(request(mint(privateKey)), expected);
  await authn.authenticate(request(mint(privateKey)), expected);
  assert.deepEqual(calls, ["https://authn.example/.well-known/jwks.json"]);
});

test("authenticate refuses a missing header and every kind of invalid token with a 401", async () => {
  const { publicKey, privateKey } = newKey();
  const other = newKey().privateKey;
  const { authn } = authnWith(publicKey);
  const past = Math.floor(Date.now() / 1000) - 10;
  const future = Math.floor(Date.now() / 1000) + 600;
  const delegation = {
    act: { sub: ACTOR, principal_type: "agent" },
    delegation_id: `dlg_${"c".repeat(32)}`,
    delegated_resources: ["model:llm"],
    delegated_actions: ["model:invoke"],
  };
  const refused = [
    mint(privateKey, { aud: "other" }),
    mint(privateKey, { iss: "https://evil.example" }),
    mint(privateKey, { exp: past }),
    mint(privateKey, { nbf: future }),
    mint(privateKey, { org_path: ["finance"] }),
    mint(privateKey, { sub: "alice@example.com" }),
    mint(other),
    mint(privateKey, {}, { alg: "none" }),
    mint(privateKey, {}, { typ: "JWT" }),
    mint(privateKey, {}, { kid: "unknown" }),
    mint(privateKey, delegation),
    mint(privateKey, {
      ...delegation,
      task_id: "task",
      act: { sub: SUB, principal_type: "agent" },
    }),
    "not.a.jwt",
    "x",
  ];
  await assert.rejects(
    authn.authenticate({ headers: new Headers() }, expected),
    {
      status: 401,
      code: "unauthenticated",
    },
  );
  for (const token of refused) {
    await assert.rejects(
      authn.authenticate(request(token), expected),
      (err: unknown) =>
        err instanceof AuthnAuthError &&
        err.status === 401 &&
        err.code === "invalid_token",
      token,
    );
  }
  const ok = mint(privateKey, { ...delegation, task_id: "task" });
  assert.equal(
    (await authn.authenticate(request(ok), expected)).delegation_id,
    delegation.delegation_id,
  );
});

test("authenticate refetches an unknown kid at most once per cooldown", async () => {
  const { publicKey, privateKey } = newKey();
  const { authn, calls } = authnWith(publicKey);
  const unknown = mint(privateKey, {}, { kid: "rotated" });
  for (let i = 0; i < 3; i++) {
    await assert.rejects(
      authn.authenticate(request(unknown), expected),
      AuthnAuthError,
    );
  }
  assert.equal(calls.length, 1);
});

test("authenticate raises a transport error, not a 401, when keys cannot be loaded", async () => {
  const { privateKey } = newKey();
  const authn = new Authn({
    baseUrl: "https://authn.example",
    credentials: "secret",
    fetch: async () => {
      throw new TypeError("offline");
    },
  });
  await assert.rejects(
    authn.authenticate(request(mint(privateKey)), expected),
    AuthnTransportError,
  );
});

test("authenticate keeps verifying with cached keys for an hour while authn is unreachable", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { publicKey, privateKey } = newKey();
  const { authn, fail } = authnWith(publicKey);
  const exp = Math.floor(Date.now() / 1000) + 4 * 3600;
  const token = mint(privateKey, { exp });
  await authn.authenticate(request(token), expected);
  fail();
  t.mock.timers.tick(11 * 60_000);
  assert.equal((await authn.authenticate(request(token), expected)).sub, SUB);
  t.mock.timers.tick(61 * 60_000);
  await assert.rejects(
    authn.authenticate(request(token), expected),
    AuthnTransportError,
  );
});
