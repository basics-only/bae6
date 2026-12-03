import { randomUUID } from "node:crypto";

export type Decision = "allow" | "deny" | "indeterminate";
export type ReasonCode =
  | "granted"
  | "no_relation"
  | "delegation_scope"
  | "unavailable";

export interface EventContext {
  tenantId: string;
  principalId: string;
  actorId: string;
  applicationId?: string;
  taskId?: string;
  delegationId?: string;
  traceId?: string;
  requestId: string;
  costCenterId?: string;
}

export interface AuthorizationEvent extends EventContext {
  eventId: string;
  eventType: "authorization.decision";
  schemaVersion: 1;
  occurredAt: string;
  resource: string;
  action: string;
  decision: Decision;
  reasonCode: ReasonCode;
  policyVersion: string;
  latencyMs: number;
}

export function authorizationEvent(
  context: EventContext,
  decision: {
    resource: string;
    action: string;
    decision: Decision;
    reasonCode: ReasonCode;
    policyVersion: string;
    latencyMs: number;
  },
): AuthorizationEvent {
  const {
    tenantId,
    principalId,
    actorId,
    applicationId,
    taskId,
    delegationId,
    traceId,
    requestId,
    costCenterId,
  } = context;
  return {
    eventId: randomUUID(),
    eventType: "authorization.decision",
    schemaVersion: 1,
    occurredAt: new Date().toISOString(),
    tenantId,
    principalId,
    actorId,
    ...(applicationId !== undefined && { applicationId }),
    ...(taskId !== undefined && { taskId }),
    ...(delegationId !== undefined && { delegationId }),
    ...(traceId !== undefined && { traceId }),
    requestId,
    ...(costCenterId !== undefined && { costCenterId }),
    ...decision,
  };
}
