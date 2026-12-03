import { type ClientOptions, parseJson, Transport } from "@bae6/sdk-core";

/** `credentials` identifies this workload to authz. `timeoutMs` defaults to 5000. */
export interface AuthzOptions extends ClientOptions {
  application: string;
}

export interface ExecutionContext {
  tenantId: string;
  orgPath: readonly string[];
  principalId: string;
  principalType: string;
  actorId: string;
  requestId: string;
  applicationId?: string;
  sessionId?: string;
  taskId?: string;
  delegationId?: string;
  traceId?: string;
  costCenterId?: string;
}

export interface Check {
  action: string;
  resource: string;
}

/**
 * `higher_consistency` sees revocations already committed, at more cost. Unset uses
 * authz's default, `minimize_latency`, which may serve a briefly cached answer.
 */
export type Consistency = "minimize_latency" | "higher_consistency";

/** `allowed` is true only for `allow`; an undecidable check raises instead. */
export interface Decision {
  allowed: boolean;
  status: "allow" | "deny";
  requestId: string;
  modelId?: string;
}

export interface ItemDecision {
  allowed: boolean;
  status: "allow" | "deny" | "indeterminate";
}

export interface BatchDecision {
  requestId: string;
  modelId?: string;
  /** One per input check, in input order. */
  results: ItemDecision[];
}

export interface ObjectPage {
  requestId: string;
  modelId?: string;
  /** Ascending `type:id` objects the user holds the action on. */
  objects: string[];
  /** Pass as `cursor` for the next page; absent on the last page. */
  nextCursor?: string;
}

export class AuthzError extends Error {
  readonly requestId: string | undefined;
  constructor(message: string, requestId?: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    this.requestId = requestId;
  }
}

/** authz answered with something other than a decision. */
export class AuthzApiError extends AuthzError {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
    requestId?: string,
  ) {
    super(message, requestId);
  }
}

/** 401 or 403: bad workload or end-user credentials, or a missing scope. */
export class AuthzAuthError extends AuthzApiError {}

/** 400: authz rejected the request. */
export class AuthzValidationError extends AuthzApiError {}

/** authz could not decide (for example its authorization backend timed out). */
export class AuthzIndeterminateError extends AuthzError {
  constructor(
    readonly code: string | undefined,
    requestId: string,
  ) {
    super(
      `authz could not decide${code ? ` (${code})` : ""}; treat as denied`,
      requestId,
    );
  }
}

/** authz was not reached or did not answer. */
export class AuthzTransportError extends AuthzError {}

export class AuthzTimeoutError extends AuthzTransportError {}

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : undefined);

function httpError(status: number, bytes: Uint8Array): AuthzApiError {
  const parsed = parseJson(bytes);
  const body = isObject(parsed) ? parsed : {};
  const Err =
    status === 400
      ? AuthzValidationError
      : status === 401 || status === 403
        ? AuthzAuthError
        : AuthzApiError;
  return new Err(
    status,
    str(body.code),
    str(body.message) ?? `authz returned HTTP ${status}`,
    str(body.requestId),
  );
}

const invalidResponse = () =>
  new AuthzApiError(
    200,
    "invalid_response",
    "authz returned an unusable response",
  );

// Anything that is not `allow` is not an allow; `indeterminate` is kept apart.
function itemDecision(status: string | undefined): ItemDecision {
  if (status === "allow") return { allowed: true, status };
  if (status === undefined || status === "indeterminate") {
    return { allowed: false, status: "indeterminate" };
  }
  return { allowed: false, status: "deny" };
}

const MAX_TENANT_BATCH = 50;
const TENANT_BATCH_CONCURRENCY = 10;

const isUndecided = (error: unknown) =>
  error instanceof AuthzTransportError ||
  (error instanceof AuthzApiError && error.status >= 500 && error.status < 600);

export class Authz {
  readonly #http: Transport;
  readonly #application: string;

  constructor({ application, ...options }: AuthzOptions) {
    this.#application = application;
    this.#http = new Transport(options, {
      timeoutMs: 5000,
      errors: {
        timeout: (ms) =>
          new AuthzTimeoutError(`authz did not answer within ${ms} ms`),
        unreachable: (name) =>
          new AuthzTransportError(`could not reach authz (${name})`),
        tooLarge: () =>
          new AuthzTransportError("the authz response is too large"),
        api: httpError,
      },
    });
  }

  /**
   * Whether `endUserToken`'s user holds `action` on `resource`. Raises
   * AuthzIndeterminateError when authz cannot decide; never resolves to allow then.
   */
  async check(
    input: Check & { endUserToken: string; consistency?: Consistency },
  ): Promise<Decision> {
    const body = await this.#post("/v1/check", input.endUserToken, {
      application: this.#application,
      relation: input.action,
      object: input.resource,
      ...(input.consistency === undefined
        ? {}
        : { consistency: input.consistency }),
    });
    const status = str(body.status);
    const requestId = str(body.requestId);
    if (status === undefined || requestId === undefined) {
      throw invalidResponse();
    }
    if (status === "indeterminate") {
      throw new AuthzIndeterminateError(str(body.code), requestId);
    }
    const allowed = status === "allow";
    const modelId = str(body.modelId);
    return {
      allowed,
      status: allowed ? "allow" : "deny",
      requestId,
      ...(modelId === undefined ? {} : { modelId }),
    };
  }

  /** At most 100 checks (authz may allow fewer). One item being indeterminate does not affect the rest. */
  async batchCheck(
    checks: readonly Check[],
    options: { endUserToken: string; consistency?: Consistency },
  ): Promise<BatchDecision> {
    const body = await this.#post("/v1/batch-check", options.endUserToken, {
      application: this.#application,
      checks: checks.map((c, i) => ({
        correlationId: String(i),
        relation: c.action,
        object: c.resource,
      })),
      ...(options.consistency === undefined
        ? {}
        : { consistency: options.consistency }),
    });
    const requestId = str(body.requestId);
    if (requestId === undefined || !Array.isArray(body.results)) {
      throw invalidResponse();
    }
    const byId = new Map<string, string | undefined>();
    for (const r of body.results) {
      if (isObject(r) && typeof r.correlationId === "string") {
        // A repeated ID is ambiguous, so neither answer is used.
        byId.set(
          r.correlationId,
          byId.has(r.correlationId) ? undefined : str(r.status),
        );
      }
    }
    const modelId = str(body.modelId);
    return {
      requestId,
      ...(modelId === undefined ? {} : { modelId }),
      results: checks.map((_, i) => itemDecision(byId.get(String(i)))),
    };
  }

  /**
   * One page of the `type` objects `endUserToken`'s user holds `action` on. Raises
   * AuthzIndeterminateError when authz cannot list; never returns a partial guess then.
   */
  async listObjects(input: {
    action: string;
    type: string;
    endUserToken: string;
    limit?: number;
    cursor?: string;
    consistency?: Consistency;
  }): Promise<ObjectPage> {
    const { action, endUserToken, ...rest } = input;
    const body = await this.#post("/v1/list-objects", endUserToken, {
      application: this.#application,
      relation: action,
      ...rest,
    });
    const requestId = str(body.requestId);
    const { objects } = body;
    if (
      requestId === undefined ||
      !Array.isArray(objects) ||
      !objects.every((o) => typeof o === "string")
    ) {
      throw invalidResponse();
    }
    if (body.code !== undefined) {
      throw new AuthzIndeterminateError(str(body.code), requestId);
    }
    const modelId = str(body.modelId);
    const nextCursor = str(body.nextCursor);
    return {
      requestId,
      ...(modelId === undefined ? {} : { modelId }),
      objects,
      ...(nextCursor === undefined ? {} : { nextCursor }),
    };
  }

  /** Places a principal in an org unit of the caller's tenant; the credential must be a bae6 token for authz. */
  async placePrincipal(input: {
    principalId: string;
    principalType: "user" | "service" | "agent" | "application";
    unit: string;
  }): Promise<void> {
    const { principalId, ...body } = input;
    const parsed = await this.#http.json(
      "PUT",
      `/v1/tenant/principals/${encodeURIComponent(principalId)}/unit`,
      { body },
    );
    if (!isObject(parsed) || parsed.unit !== input.unit)
      throw invalidResponse();
  }

  async placeTenantResource(input: {
    resourceType: string;
    resourceId: string;
    unit: string;
  }): Promise<string> {
    const parsed = await this.#http.json("PUT", "/v1/tenant/resources/unit", {
      body: input,
    });
    if (!isObject(parsed) || typeof parsed.auditEventId !== "string")
      throw invalidResponse();
    return parsed.auditEventId;
  }

  /** Whether the credential's own principal may use the tenant resource. Anything but a 200 raises; treat it as denied. */
  async tenantCheck(input: {
    resourceType: string;
    resourceId: string;
  }): Promise<boolean> {
    const parsed = await this.#http.json("POST", "/v1/tenant/check", {
      body: input,
    });
    if (!isObject(parsed) || typeof parsed.allowed !== "boolean")
      throw invalidResponse();
    return parsed.allowed;
  }

  /**
   * `tenantCheck` for 1 to 50 resources, at most 10 in flight; results are in input order.
   * An item authz cannot decide (5xx, timeout, unreachable) is `indeterminate`, never
   * allowed. Anything that means the credential or response is wrong throws instead.
   */
  async batch(
    resources: readonly { resourceType: string; resourceId: string }[],
  ): Promise<ItemDecision[]> {
    if (resources.length < 1 || resources.length > MAX_TENANT_BATCH) {
      throw new RangeError(
        `batch takes 1 to ${MAX_TENANT_BATCH} resources, got ${resources.length}`,
      );
    }
    const results: ItemDecision[] = [];
    const queue = resources.entries();
    let failed: { error: unknown } | undefined;
    const worker = async () => {
      for (const [i, resource] of queue) {
        if (failed) return;
        try {
          const allowed = await this.tenantCheck(resource);
          results[i] = { allowed, status: allowed ? "allow" : "deny" };
        } catch (error) {
          if (!isUndecided(error)) failed ??= { error };
          results[i] = { allowed: false, status: "indeterminate" };
        }
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(TENANT_BATCH_CONCURRENCY, resources.length) },
        worker,
      ),
    );
    if (failed) throw failed.error;
    return results;
  }

  async tenantCheckWithContext(input: {
    resourceType: string;
    resourceId: string;
  }): Promise<ExecutionContext | undefined> {
    const parsed = await this.#http.json("POST", "/v1/tenant/check", {
      body: { ...input, includeExecutionContext: true },
    });
    if (!isObject(parsed) || typeof parsed.allowed !== "boolean")
      throw invalidResponse();
    if (!parsed.allowed) return undefined;
    const context = parsed.executionContext;
    const required = [
      "tenantId",
      "principalId",
      "principalType",
      "actorId",
      "requestId",
    ] as const;
    const optional = [
      "applicationId",
      "sessionId",
      "taskId",
      "delegationId",
      "traceId",
      "costCenterId",
    ] as const;
    if (
      !isObject(context) ||
      !required.every((field) => typeof context[field] === "string") ||
      !Array.isArray(context.orgPath) ||
      context.orgPath.length < 1 ||
      context.orgPath.length > 32 ||
      context.orgPath[0] !== context.tenantId ||
      !context.orgPath.every((unit) => typeof unit === "string") ||
      !optional.every(
        (field) =>
          context[field] === undefined || typeof context[field] === "string",
      ) ||
      (context.delegationId !== undefined && context.taskId === undefined)
    )
      throw invalidResponse();
    const fields = [...required, ...optional].filter(
      (field) => context[field] !== undefined,
    );
    return Object.fromEntries([
      ["orgPath", [...context.orgPath]],
      ...fields.map((field) => [field, context[field]]),
    ]) as ExecutionContext;
  }

  async require(input: {
    resourceType: string;
    resourceId: string;
  }): Promise<ExecutionContext> {
    const context = await this.tenantCheckWithContext(input);
    if (!context) throw new AuthzAuthError(403, "forbidden", "Not permitted.");
    return context;
  }

  async #post(
    path: string,
    endUserToken: string,
    payload: Json,
  ): Promise<Json> {
    const parsed = await this.#http.json("POST", path, {
      body: payload,
      headers: { "bae6-end-user-token": endUserToken },
    });
    if (!isObject(parsed)) throw invalidResponse();
    return parsed;
  }
}
