import { Authn } from "@bae6/authn";
import { runDelegation } from "./delegate.mjs";

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

const result = await runDelegation({
  authn: new Authn({
    baseUrl: required("BAE6_AUTHN_URL"),
    credentials: required("BAE6_AUTHN_CLIENT_SECRET"),
  }),
  authzUrl: required("BAE6_API_URL"),
  userToken: required("BAE6_USER_AUTHN_TOKEN"),
  agentPrincipalId: required("BAE6_AGENT_PRINCIPAL_ID"),
  applicationId: required("BAE6_AGENT_APPLICATION"),
  permittedModel: required("BAE6_PERMITTED_MODEL"),
  otherModel: required("BAE6_OTHER_MODEL"),
});
console.log(JSON.stringify(result, null, 2));
