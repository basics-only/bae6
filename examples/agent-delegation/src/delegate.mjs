const CHECK_TIMEOUT_MS = 5000;

export async function runDelegation({
  authn,
  authzUrl,
  userToken,
  agentPrincipalId,
  applicationId,
  permittedModel,
  otherModel,
  send = fetch,
}) {
  const delegation = await authn.createDelegation(userToken, {
    actorPrincipalId: agentPrincipalId,
    applicationId,
    taskId: "summarize",
    allowedResources: [`model:${permittedModel}`],
    allowedActions: ["model:invoke"],
    expiresInSeconds: 120,
    audience: "bae6-authz",
  });

  const agentMayInvoke = async (model) => {
    const response = await send(`${authzUrl}/v1/tenant/check`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${delegation.token.accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ resourceType: "model", resourceId: model }),
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    if (response.status !== 200)
      throw new Error(`authz answered HTTP ${response.status}`);
    return (await response.json()).allowed === true;
  };

  let result;
  let failure;
  try {
    result = {
      delegationId: delegation.delegationId,
      permittedModel: await agentMayInvoke(permittedModel),
      otherModel: await agentMayInvoke(otherModel),
    };
  } catch (err) {
    failure = err;
  }
  try {
    await authn.revokeDelegation(delegation.delegationId, userToken);
  } catch (err) {
    throw new Error(
      `delegation ${delegation.delegationId} was not revoked and stays valid until it expires`,
      { cause: failure ?? err },
    );
  }
  if (failure) throw failure;
  return result;
}
