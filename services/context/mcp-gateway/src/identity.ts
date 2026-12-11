import {
  type Authorize,
  fromGuard as audienceGuard,
  type TenantResource,
  type Verdict,
} from "@bae6/authz/middleware";

export type { Authorize, Decision, Identity } from "@bae6/authz/middleware";

const AUDIENCE = "bae6-context";

export const fromGuard = (
  guard: (
    authorization: string | undefined,
    resource: TenantResource,
  ) => Promise<Verdict>,
): Authorize => audienceGuard(AUDIENCE, guard);
