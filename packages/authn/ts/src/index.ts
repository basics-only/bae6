import {
  type Bae6TokenClaims,
  type ClientOptions,
  type Principal,
  parseJson,
  Transport,
} from "@bae6/sdk-core";
import {
  checkSignature,
  claimsOf,
  decode,
  InvalidToken,
  type Jwk,
  keyFromJwk,
} from "./authenticate.js";

export type AuthnOptions = ClientOptions;

const BEARER = /^Bearer ([\x21-\x7e]{1,4096})$/;
const TOKEN_TYPE = "bae6+jwt";
const MAX_JWKS_KEYS = 20;
const JWKS_MAX_AGE_MS = 10 * 60_000;
const JWKS_COOLDOWN_MS = 30_000;
const JWKS_MAX_STALE_MS = 60 * 60_000;

/** A fetch `Request` (or anything with `Headers`) or a `node:http` request. */
export interface IncomingRequest {
  headers: Headers | Record<string, string | string[] | undefined>;
}

const SUBJECT_TYPES = {
  session: "urn:bae6:params:oauth:token-type:session",
  jwt: "urn:ietf:params:oauth:token-type:jwt",
  access_token: "urn:ietf:params:oauth:token-type:access_token",
} as const;

export interface Token {
  accessToken: string;
  expiresIn: number;
}

export interface Me {
  principal: Principal;
  orgPath: string[];
}

export interface DelegationApplicationEntry {
  tenantId: string;
  clientApplicationId: string;
  applicationId: string;
}

export class AuthnError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class AuthnApiError extends AuthnError {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
  ) {
    super(message);
  }
}

export class AuthnAuthError extends AuthnApiError {}

export class AuthnValidationError extends AuthnApiError {}

export class AuthnTransportError extends AuthnError {}

export class AuthnTimeoutError extends AuthnTransportError {}

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : undefined);

function httpError(status: number, bytes: Uint8Array): AuthnApiError {
  const parsed = parseJson(bytes);
  const body = isObject(parsed) ? parsed : {};
  const code = str(body.error) ?? str(body.code);
  const Err =
    status === 400
      ? AuthnValidationError
      : status === 401 || status === 403
        ? AuthnAuthError
        : AuthnApiError;
  return new Err(
    status,
    code,
    `authn returned HTTP ${status}${code ? ` (${code})` : ""}`,
  );
}

const PRINCIPAL_TYPES = new Set([
  "user",
  "group",
  "service",
  "application",
  "agent",
]);
const PRINCIPAL_STATUSES = new Set(["active", "disabled", "deprovisioned"]);

const isPrincipal = (v: unknown): v is Json =>
  isObject(v) &&
  typeof v.id === "string" &&
  typeof v.tenantId === "string" &&
  PRINCIPAL_TYPES.has(v.type as string) &&
  PRINCIPAL_STATUSES.has(v.status as string);

const refused = (code: "unauthenticated" | "invalid_token") =>
  new AuthnAuthError(401, code, `authn token refused (${code})`);

const invalidResponse = () =>
  new AuthnApiError(
    200,
    "invalid_response",
    "authn returned an unusable response",
  );

export class Authn {
  readonly #http: Transport;
  #keys = new Map<string, Jwk>();
  #fetchedAt = 0;
  #nextRefresh = 0;
  #loading: Promise<void> | undefined;

  constructor(options: AuthnOptions) {
    this.#http = new Transport(options, {
      timeoutMs: 5000,
      errors: {
        timeout: (ms) =>
          new AuthnTimeoutError(`authn did not answer within ${ms} ms`),
        unreachable: (name) =>
          new AuthnTransportError(`could not reach authn (${name})`),
        tooLarge: () =>
          new AuthnTransportError("the authn response is too large"),
        api: httpError,
      },
    });
  }

  /**
   * Verifies the request's bae6 bearer token locally against authn's JWKS and returns its
   * claims; authn is called only to load or refresh keys, never per request. Throws
   * AuthnAuthError (401) for a missing or invalid token. Keys are cached for 10 minutes and
   * an unknown `kid` refetches at most every 30 s; if authn is unreachable, cached keys keep
   * working for up to an hour.
   */
  async authenticate(
    request: IncomingRequest,
    expected: { issuer: string; audience: string },
  ): Promise<Bae6TokenClaims> {
    const header =
      request.headers instanceof Headers
        ? request.headers.get("authorization")
        : request.headers.authorization;
    const token = BEARER.exec(typeof header === "string" ? header : "")?.[1];
    if (!token) throw refused("unauthenticated");
    try {
      const decoded = decode(token);
      const kid = decoded.header.kid;
      if (decoded.header.typ !== TOKEN_TYPE || typeof kid !== "string")
        throw new InvalidToken("bad header");
      const jwk = await this.#keyFor(kid);
      if (!jwk || decoded.header.alg !== jwk.alg)
        throw new InvalidToken("unknown key");
      checkSignature(decoded, jwk);
      return claimsOf(decoded.payload, expected);
    } catch (err) {
      if (err instanceof InvalidToken) throw refused("invalid_token");
      throw err;
    }
  }

  async #keyFor(kid: string): Promise<Jwk | undefined> {
    const now = Date.now();
    const unknown = !this.#keys.has(kid);
    if (unknown || now - this.#fetchedAt > JWKS_MAX_AGE_MS) {
      if (!this.#loading && now >= this.#nextRefresh) {
        this.#nextRefresh = now + JWKS_COOLDOWN_MS;
        this.#loading = this.#refreshKeys().finally(() => {
          this.#loading = undefined;
        });
      }
      try {
        await this.#loading;
      } catch (err) {
        if (unknown || now - this.#fetchedAt > JWKS_MAX_STALE_MS) throw err;
      }
    }
    return this.#keys.get(kid);
  }

  async #refreshKeys(): Promise<void> {
    const body = await this.#http.json("GET", "/.well-known/jwks.json");
    if (!isObject(body) || !Array.isArray(body.keys)) throw invalidResponse();
    const keys = new Map<string, Jwk>();
    for (const raw of body.keys.slice(0, MAX_JWKS_KEYS)) {
      const jwk = keyFromJwk(raw);
      if (jwk) keys.set(jwk.kid, jwk);
    }
    this.#keys = keys;
    this.#fetchedAt = Date.now();
  }

  async exchangeToken(input: {
    subjectToken: string;
    subjectTokenType: keyof typeof SUBJECT_TYPES;
    audience: string;
  }): Promise<Token> {
    if (!Object.hasOwn(SUBJECT_TYPES, input.subjectTokenType)) {
      throw new TypeError(
        'subjectTokenType must be "session", "jwt" or "access_token"',
      );
    }
    const body = await this.#http.json("POST", "/auth/token", {
      retry: true,
      form: {
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        subject_token: input.subjectToken,
        subject_token_type: SUBJECT_TYPES[input.subjectTokenType],
        audience: input.audience,
      },
    });
    if (
      !isObject(body) ||
      typeof body.access_token !== "string" ||
      body.token_type !== "Bearer" ||
      !Number.isInteger(body.expires_in) ||
      (body.expires_in as number) < 1
    ) {
      throw invalidResponse();
    }
    return {
      accessToken: body.access_token,
      expiresIn: body.expires_in as number,
    };
  }

  async me(token: string): Promise<Me> {
    if (token === "") throw new TypeError("token must not be empty");
    const body = await this.#http.json("GET", "/auth/me", {
      headers: { authorization: `Bearer ${token}` },
    });
    if (
      !isObject(body) ||
      !isPrincipal(body.principal) ||
      !Array.isArray(body.orgPath) ||
      body.orgPath.length < 1 ||
      body.orgPath.length > 32 ||
      !body.orgPath.every((p) => typeof p === "string")
    ) {
      throw invalidResponse();
    }
    return {
      principal: body.principal as unknown as Principal,
      orgPath: body.orgPath,
    };
  }

  async revokeDelegation(delegationId: string, token: string): Promise<void> {
    if (!/^dlg_[0-9a-f]{32}$/.test(delegationId) || token === "")
      throw new TypeError("A delegation ID and bearer token are required.");
    const { status } = await this.#http.raw(
      "POST",
      `/v1/delegations/${delegationId}/revoke`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    if (status !== 204) throw invalidResponse();
  }

  async createDelegation(
    token: string,
    input: {
      actorPrincipalId: string;
      applicationId: string;
      taskId: string;
      parentDelegationId?: string;
      allowedResources: string[];
      allowedActions: string[];
      approvedActions?: string[];
      expiresInSeconds: number;
      audience: string;
    },
  ): Promise<{ delegationId: string; expiresAt: string; token: Token }> {
    if (token === "") throw new TypeError("token must not be empty");
    const body = await this.#http.json("POST", "/v1/delegations", {
      headers: { authorization: `Bearer ${token}` },
      body: input,
    });
    if (
      !isObject(body) ||
      typeof body.delegationId !== "string" ||
      !/^dlg_[0-9a-f]{32}$/.test(body.delegationId) ||
      typeof body.expiresAt !== "string" ||
      !isObject(body.token) ||
      typeof body.token.access_token !== "string" ||
      !Number.isInteger(body.token.expires_in) ||
      (body.token.expires_in as number) < 1
    ) {
      throw invalidResponse();
    }
    return {
      delegationId: body.delegationId,
      expiresAt: body.expiresAt,
      token: {
        accessToken: body.token.access_token,
        expiresIn: body.token.expires_in as number,
      },
    };
  }

  async placePrincipal(input: {
    tenantId: string;
    principalId: string;
    principalType: string;
    orgPath: string[];
  }): Promise<string[]> {
    const body = await this.#http.json(
      "PUT",
      `/admin/principals/${encodeURIComponent(input.principalId)}/org-path`,
      {
        body: {
          tenantId: input.tenantId,
          principalType: input.principalType,
          orgPath: input.orgPath,
        },
      },
    );
    if (
      !isObject(body) ||
      !Array.isArray(body.orgPath) ||
      !body.orgPath.every((p) => typeof p === "string")
    ) {
      throw invalidResponse();
    }
    return body.orgPath;
  }

  allowDelegationApplication(input: DelegationApplicationEntry): Promise<void> {
    return this.#delegationApplication("PUT", input);
  }

  withdrawDelegationApplication(
    input: DelegationApplicationEntry,
  ): Promise<void> {
    return this.#delegationApplication("DELETE", input);
  }

  async #delegationApplication(
    method: "PUT" | "DELETE",
    input: DelegationApplicationEntry,
  ): Promise<void> {
    const [tenant, client, application] = [
      input.tenantId,
      input.clientApplicationId,
      input.applicationId,
    ].map(encodeURIComponent);
    const body = await this.#http.json(
      method,
      `/admin/tenants/${tenant}/delegation-applications/${client}/${application}`,
    );
    if (
      !isObject(body) ||
      body.tenantId !== input.tenantId ||
      body.clientApplicationId !== input.clientApplicationId ||
      body.applicationId !== input.applicationId
    ) {
      throw invalidResponse();
    }
  }
}
