import assert from "node:assert/strict";
import { test } from "node:test";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { checkConnection, graphMemberGroups } from "./adapters.js";
import { OidcProvider } from "./oidc.js";

const KINDS = ["entra", "okta", "pingfederate"] as const;
type Kind = (typeof KINDS)[number];

const listed = (process.env.BAE6_LIVE_IDP ?? "")
  .split(",")
  .map((k) => k.trim())
  .filter(Boolean);
const unknown = listed.filter((k) => !KINDS.includes(k as Kind));
if (unknown.length)
  throw new Error(`BAE6_LIVE_IDP lists unknown providers: ${unknown}`);

function setting(kind: Kind, name: string): string {
  const key = `BAE6_LIVE_${kind.toUpperCase()}_${name}`;
  const value = process.env[key];
  if (!value)
    throw new Error(`${key} is required when BAE6_LIVE_IDP lists ${kind}`);
  return value;
}

function connect(kind: Kind) {
  const issuer = setting(kind, "ISSUER");
  checkConnection({ kind, issuer });
  return OidcProvider.discover({
    issuer,
    clientId: setting(kind, "CLIENT_ID"),
    clientSecret: setting(kind, "CLIENT_SECRET"),
    redirectUri: "https://localhost/callback",
  });
}

for (const kind of KINDS) {
  const skip = !listed.includes(kind) && `BAE6_LIVE_IDP does not list ${kind}`;

  test(
    `${kind} discovery, login URL and a client credentials token verify against the real tenant`,
    { skip },
    async () => {
      const provider = await connect(kind);
      assert.ok(provider.jwksUri?.startsWith("https://"));
      const { url } = await provider.beginLogin();
      assert.equal(url.searchParams.get("code_challenge_method"), "S256");
      const token = await provider.clientCredentials(setting(kind, "SCOPE"));
      const { payload } = await jwtVerify(
        token,
        createRemoteJWKSet(new URL(provider.jwksUri as string)),
        { issuer: setting(kind, "ISSUER") },
      );
      assert.ok(payload.sub);
    },
  );
}

test(
  "entra group lookup through Microsoft Graph returns group ids",
  {
    skip: !listed.includes("entra") && "BAE6_LIVE_IDP does not list entra",
  },
  async () => {
    const provider = await connect("entra");
    const appToken = await provider.clientCredentials(
      "https://graph.microsoft.com/.default",
    );
    const groups = await graphMemberGroups(
      appToken,
      setting("entra", "USER_OID"),
    );
    assert.ok(Array.isArray(groups));
    assert.ok(groups.every((g) => typeof g === "string"));
  },
);
