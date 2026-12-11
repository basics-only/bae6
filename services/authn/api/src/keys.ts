import {
  createHash,
  createPrivateKey,
  createPublicKey,
  type JsonWebKey,
  type KeyObject,
  sign,
} from "node:crypto";
import type { Pool } from "pg";

export const TOKEN_TTL_SECONDS = 300;
export const CLOCK_SKEW_SECONDS = 60;
export const JWKS_MAX_AGE_SECONDS = 300;
export const MAX_PUBLISHED_KEYS = 10;
const KEY_CACHE_MS = 5_000;
const ABANDONED_NEXT_SECONDS = 2 * (JWKS_MAX_AGE_SECONDS + CLOCK_SKEW_SECONDS);

export type SigningAlg = "ES256" | "EdDSA";

export interface PublicJwk extends JsonWebKey {
  kid: string;
  alg: SigningAlg;
  use: "sig";
}

export interface Signer {
  readonly kid: string;
  readonly alg: SigningAlg;
  readonly publicJwk: PublicJwk;
  sign(input: Uint8Array): Promise<Uint8Array>;
}

export class KeyError extends Error {}

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

function thumbprint(jwk: JsonWebKey): string {
  const members =
    jwk.kty === "EC"
      ? { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }
      : { crv: jwk.crv, kty: jwk.kty, x: jwk.x };
  return b64url(createHash("sha256").update(JSON.stringify(members)).digest());
}

function algFor(key: KeyObject): SigningAlg {
  const details = key.asymmetricKeyDetails;
  if (key.asymmetricKeyType === "ec" && details?.namedCurve === "prime256v1")
    return "ES256";
  if (key.asymmetricKeyType === "ed25519") return "EdDSA";
  throw new KeyError("signing keys must be P-256 or Ed25519");
}

export function localSigner(privateKeyPem: string): Signer {
  const privateKey = createPrivateKey(privateKeyPem);
  const alg = algFor(privateKey);
  const jwk = createPublicKey(privateKey).export({ format: "jwk" });
  const kid = thumbprint(jwk);
  return {
    kid,
    alg,
    publicJwk: { ...jwk, kid, alg, use: "sig" },
    sign: async (input) =>
      alg === "ES256"
        ? sign("sha256", input, { key: privateKey, dsaEncoding: "ieee-p1363" })
        : sign(null, input, privateKey),
  };
}

export interface KmsClient {
  publicKey(): Promise<Uint8Array>;
  sign(message: Uint8Array): Promise<Uint8Array>;
}

function derToP1363(der: Uint8Array): Uint8Array {
  const bad = () => new KeyError("KMS returned a malformed ECDSA signature");
  let at = 0;
  const byte = () => {
    const b = der[at++];
    if (b === undefined) throw bad();
    return b;
  };
  const length = () => {
    const b = byte();
    return b < 0x80 ? b : b === 0x81 ? byte() : Number.NaN;
  };
  if (byte() !== 0x30 || length() !== der.length - at) throw bad();
  const out = new Uint8Array(64);
  for (const offset of [0, 32]) {
    const len = byte() === 0x02 ? length() : Number.NaN;
    if (!(len >= 1 && len <= 33) || at + len > der.length) throw bad();
    const int = der.subarray(at, at + len);
    at += len;
    const digits = int[0] === 0 ? int.subarray(1) : int;
    if (digits.length > 32 || (int[0] ?? 0) > 0x7f) throw bad();
    out.set(digits, offset + 32 - digits.length);
  }
  if (at !== der.length) throw bad();
  return out;
}

export async function kmsSigner(client: KmsClient): Promise<Signer> {
  const publicKey = createPublicKey({
    key: Buffer.from(await client.publicKey()),
    format: "der",
    type: "spki",
  });
  if (algFor(publicKey) !== "ES256")
    throw new KeyError("KMS signing keys must be P-256");
  const jwk = publicKey.export({ format: "jwk" });
  const kid = thumbprint(jwk);
  return {
    kid,
    alg: "ES256",
    publicJwk: { ...jwk, kid, alg: "ES256", use: "sig" },
    sign: async (input) => derToP1363(await client.sign(input)),
  };
}

const keyCache = new WeakMap<
  Pool,
  { at: number; keys: Promise<PublicJwk[]> }
>();

export const dropKeyCache = (db: Pool) => keyCache.delete(db);

export async function registerKey(db: Pool, signer: Signer): Promise<void> {
  if ("d" in signer.publicJwk) throw new KeyError("public JWK carries d");
  try {
    const { rows } = await db.query<{ status: string }>(
      `WITH ins AS (
         INSERT INTO signing_keys (kid, alg, public_jwk, status)
         VALUES ($1, $2, $3, 'next') ON CONFLICT (kid) DO NOTHING RETURNING status)
       SELECT status FROM ins
       UNION ALL SELECT status FROM signing_keys WHERE kid = $1 AND NOT EXISTS (SELECT 1 FROM ins)`,
      [signer.kid, signer.alg, signer.publicJwk],
    );
    if (rows[0]?.status !== "next")
      throw new KeyError(`key ${signer.kid} is already ${rows[0]?.status}`);
    keyCache.delete(db);
  } catch (err) {
    if ((err as { code?: string }).code === "23505")
      throw new KeyError("another next key is already published", {
        cause: err,
      });
    throw err;
  }
}

export async function promoteNextKey(
  db: Pool,
  signers: ReadonlyMap<string, Signer>,
): Promise<string> {
  const client = await db.connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{ kid: string }>(
      `SELECT kid FROM signing_keys
        WHERE status = 'next' AND created_at <= now() - make_interval(secs => $1)
        FOR UPDATE`,
      [JWKS_MAX_AGE_SECONDS + CLOCK_SKEW_SECONDS],
    );
    const next = rows[0];
    if (!next) throw new KeyError("no next key has been published long enough");
    if (!signers.has(next.kid))
      throw new KeyError(`no signer configured for next key ${next.kid}`);
    await client.query(
      "UPDATE signing_keys SET status = 'retired', retired_at = now() WHERE status = 'active'",
    );
    await client.query(
      "UPDATE signing_keys SET status = 'active' WHERE kid = $1",
      [next.kid],
    );
    await client.query("COMMIT");
    keyCache.delete(db);
    return next.kid;
  } catch (err) {
    await client.query("ROLLBACK").catch((rollbackErr: Error) => {
      broken = rollbackErr;
    });
    throw err;
  } finally {
    client.release(broken);
  }
}

export async function revokeKey(db: Pool, kid: string): Promise<void> {
  const client = await db.connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN");
    const next = await client.query<{ kid: string; aged: boolean }>(
      `SELECT kid, created_at <= now() - make_interval(secs => $1) AS aged
         FROM signing_keys WHERE status = 'next' FOR UPDATE`,
      [JWKS_MAX_AGE_SECONDS + CLOCK_SKEW_SECONDS],
    );
    const { rows } = await client.query<{ status: string }>(
      "SELECT status FROM signing_keys WHERE kid = $1 FOR UPDATE",
      [kid],
    );
    const status = rows[0]?.status;
    if (!status) throw new KeyError(`key ${kid} is not in signing_keys`);
    if (status === "revoked")
      throw new KeyError(`key ${kid} is already revoked`);
    let successor: string | undefined;
    if (status === "active") {
      successor = next.rows.find((r) => r.aged)?.kid;
      if (!successor)
        throw new KeyError(
          `key ${kid} is active and no next key has been published long enough to take over`,
        );
    }
    await client.query(
      "UPDATE signing_keys SET status = 'revoked', retired_at = NULL WHERE kid = $1",
      [kid],
    );
    if (successor)
      await client.query(
        "UPDATE signing_keys SET status = 'active' WHERE kid = $1",
        [successor],
      );
    await client.query("COMMIT");
    keyCache.delete(db);
  } catch (err) {
    await client.query("ROLLBACK").catch((rollbackErr: Error) => {
      broken = rollbackErr;
    });
    throw err;
  } finally {
    client.release(broken);
  }
}

export async function unretireKey(db: Pool, kid: string): Promise<void> {
  try {
    const { rowCount } = await db.query(
      `UPDATE signing_keys SET status = 'next', retired_at = NULL, created_at = now()
        WHERE kid = $1 AND status = 'retired'`,
      [kid],
    );
    keyCache.delete(db);
    if (rowCount !== 1) {
      const { rows } = await db.query<{ status: string }>(
        "SELECT status FROM signing_keys WHERE kid = $1",
        [kid],
      );
      throw new KeyError(
        rows[0]?.status === "revoked"
          ? `key ${kid} is revoked and can never be restored`
          : `key ${kid} is not retired`,
      );
    }
  } catch (err) {
    if ((err as { code?: string }).code === "23505")
      throw new KeyError("another next key is already published", {
        cause: err,
      });
    throw err;
  }
}

export async function syncKeys(
  db: Pool,
  signers: ReadonlyMap<string, Signer>,
  activeKid: string,
): Promise<Record<string, string>> {
  const wanted = signers.get(activeKid);
  if (!wanted) throw new KeyError(`no signer configured for ${activeKid}`);
  const register = (signer: Signer) =>
    registerKey(db, signer).catch((err) => {
      if (!(err instanceof KeyError)) throw err;
    });
  await db.query(
    `DELETE FROM signing_keys
      WHERE status = 'next' AND kid <> $1
        AND (NOT EXISTS (SELECT 1 FROM signing_keys WHERE status <> 'next')
             OR (kid <> ALL($2) AND created_at <= now() - make_interval(secs => $3)))`,
    [activeKid, [...signers.keys()], ABANDONED_NEXT_SECONDS],
  );
  await register(wanted);
  await db.query(
    `UPDATE signing_keys SET status = 'active'
      WHERE status = 'next' AND kid = $1
        AND NOT EXISTS (SELECT 1 FROM signing_keys WHERE status <> 'next')`,
    [activeKid],
  );
  for (const signer of signers.values())
    if (signer !== wanted) await register(signer);
  const kids = [...signers.keys()];
  await promoteNextKey(db, new Map([[activeKid, wanted]])).catch((err) => {
    if (!(err instanceof KeyError)) throw err;
  });
  keyCache.delete(db);
  const { rows } = await db.query<{ kid: string; status: string }>(
    "SELECT kid, status FROM signing_keys WHERE kid = ANY($1)",
    [kids],
  );
  const status = new Map(rows.map((r) => [r.kid, r.status]));
  const wantedStatus = status.get(activeKid) ?? "unpublished";
  if (wantedStatus === "retired")
    throw new KeyError(
      `configured active key ${activeKid} is retired; to rotate back to it, run "node dist/keys-cli.js unretire ${activeKid}" and keep the current active key in BAE6_AUTHN_SIGNING_KEYS until ${activeKid} is promoted`,
    );
  if (wantedStatus !== "active" && wantedStatus !== "next")
    throw new KeyError(`configured active key ${activeKid} is ${wantedStatus}`);
  return Object.fromEntries(
    kids.map((kid) => [kid, status.get(kid) ?? "unpublished"]),
  );
}

async function queryPublishedKeys(db: Pool): Promise<PublicJwk[]> {
  const { rows } = await db.query<{ public_jwk: PublicJwk }>(
    `SELECT public_jwk FROM signing_keys
      WHERE status NOT IN ('retired', 'revoked')
         OR (status = 'retired' AND retired_at > now() - make_interval(secs => $1))
      ORDER BY status = 'active' DESC, created_at DESC LIMIT $2`,
    [TOKEN_TTL_SECONDS + CLOCK_SKEW_SECONDS, MAX_PUBLISHED_KEYS],
  );
  return rows.map((r) => r.public_jwk);
}

export function publishedKeys(db: Pool): Promise<PublicJwk[]> {
  const hit = keyCache.get(db);
  if (hit && Date.now() - hit.at < KEY_CACHE_MS) return hit.keys;
  const entry = { at: Date.now(), keys: queryPublishedKeys(db) };
  keyCache.set(db, entry);
  entry.keys.catch(() => {
    if (keyCache.get(db) === entry) keyCache.delete(db);
  });
  return entry.keys;
}

export async function activeSigner(
  db: Pool,
  signers: ReadonlyMap<string, Signer>,
): Promise<Signer> {
  const { rows } = await db.query<{ kid: string }>(
    "SELECT kid FROM signing_keys WHERE status = 'active'",
  );
  const kid = rows[0]?.kid;
  if (!kid) throw new KeyError("no active signing key");
  const signer = signers.get(kid);
  if (!signer) throw new KeyError(`no signer configured for active key ${kid}`);
  return signer;
}
