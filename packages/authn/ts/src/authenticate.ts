import {
  createPublicKey,
  type JsonWebKey,
  type KeyObject,
  verify,
} from "node:crypto";
import type { Bae6TokenClaims } from "@bae6/sdk-core";

export type SigningAlg = "ES256" | "EdDSA";

export interface Jwk {
  kid: string;
  alg: SigningAlg;
  key: KeyObject;
}

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const PRINCIPAL_TYPES = new Set([
  "user",
  "group",
  "service",
  "application",
  "agent",
]);
const PRINCIPAL_ID = /^prn_[0-9a-f]{32}$/;
const DELEGATION_ID = /^dlg_[0-9a-f]{32}$/;
const RESOURCE =
  /^(application|api|model|agent|prompt|mcp_server|tool|dataset|document|service):[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ACTION = /^[a-z][a-z0-9_]{0,31}:[a-z][a-z0-9_]{0,31}$/;

export class InvalidToken extends Error {}

const bad = (reason: string): never => {
  throw new InvalidToken(reason);
};

export function keyFromJwk(jwk: unknown): Jwk | undefined {
  if (!isObject(jwk) || typeof jwk.kid !== "string") return undefined;
  const alg = jwk.alg;
  if (alg !== "ES256" && alg !== "EdDSA") return undefined;
  try {
    const key = createPublicKey({
      key: jwk as JsonWebKey,
      format: "jwk",
    });
    const pinned =
      alg === "ES256"
        ? key.asymmetricKeyType === "ec" &&
          key.asymmetricKeyDetails?.namedCurve === "prime256v1"
        : key.asymmetricKeyType === "ed25519";
    return pinned ? { kid: jwk.kid, alg, key } : undefined;
  } catch {
    return undefined;
  }
}

export function decode(token: string): {
  header: Json;
  payload: Json;
  signingInput: string;
  signature: Buffer;
} {
  const parts = token.split(".");
  if (parts.length !== 3) return bad("not a compact JWT");
  const [h, p, s] = parts as [string, string, string];
  try {
    const header: unknown = JSON.parse(Buffer.from(h, "base64url").toString());
    const payload: unknown = JSON.parse(Buffer.from(p, "base64url").toString());
    if (!isObject(header) || !isObject(payload)) return bad("not a JWT");
    return {
      header,
      payload,
      signingInput: `${h}.${p}`,
      signature: Buffer.from(s, "base64url"),
    };
  } catch (err) {
    if (err instanceof InvalidToken) throw err;
    return bad("not a JWT");
  }
}

export function checkSignature(
  decoded: ReturnType<typeof decode>,
  { alg, key }: Jwk,
): void {
  const data = Buffer.from(decoded.signingInput);
  const ok =
    alg === "ES256"
      ? verify(
          "sha256",
          data,
          { key, dsaEncoding: "ieee-p1363" },
          decoded.signature,
        )
      : verify(null, data, key, decoded.signature);
  if (!ok) bad("bad signature");
}

const scopeList = (value: unknown, pattern: RegExp): value is string[] =>
  Array.isArray(value) &&
  value.length >= 1 &&
  value.length <= 16 &&
  new Set(value).size === value.length &&
  value.every((v) => typeof v === "string" && pattern.test(v));

export function claimsOf(
  payload: Json,
  { issuer, audience }: { issuer: string; audience: string },
): Bae6TokenClaims {
  const now = Date.now() / 1000;
  const { exp, nbf, sub, jti, txn } = payload;
  if (payload.iss !== issuer) bad("wrong issuer");
  if (payload.aud !== audience) bad("wrong audience");
  if (typeof exp !== "number" || exp <= now) bad("expired");
  if (nbf !== undefined && (typeof nbf !== "number" || nbf > now))
    bad("not yet valid");
  if (typeof sub !== "string" || !PRINCIPAL_ID.test(sub)) bad("bad subject");
  if (typeof jti !== "string" || typeof txn !== "string")
    bad("bad identifiers");
  const { tenant_id: tenant, org_path: path } = payload;
  if (
    typeof tenant !== "string" ||
    !Array.isArray(path) ||
    path.length < 1 ||
    path.length > 32 ||
    !path.every((u) => typeof u === "string") ||
    path[0] !== tenant
  )
    bad("bad tenant");
  if (!PRINCIPAL_TYPES.has(payload.principal_type as string))
    bad("bad principal type");
  const { act, delegation_id: id, delegated_resources: res } = payload;
  const actions = payload.delegated_actions;
  if ([act, id, res, actions].some((c) => c !== undefined)) {
    const actor = act as { sub?: unknown; principal_type?: unknown } | null;
    if (
      typeof id !== "string" ||
      !DELEGATION_ID.test(id) ||
      typeof payload.task_id !== "string" ||
      !isObject(actor) ||
      typeof actor.sub !== "string" ||
      !PRINCIPAL_ID.test(actor.sub) ||
      actor.sub === sub ||
      (actor.principal_type !== "agent" &&
        actor.principal_type !== "service") ||
      !scopeList(res, RESOURCE) ||
      !scopeList(actions, ACTION)
    )
      bad("bad delegation");
  }
  return payload as unknown as Bae6TokenClaims;
}
