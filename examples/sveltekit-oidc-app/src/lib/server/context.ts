import { Authn, AuthnValidationError } from "@bae6/authn";
import { env } from "$env/dynamic/private";

export const SESSION_COOKIE = "__Host-bae6-session";
export const AI_AUDIENCE = "bae6-ai";

export function required(name: string): string {
  const value = env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

let client: Authn | undefined;
function authn(): Authn {
  client ??= new Authn({
    baseUrl: required("BAE6_AUTHN_URL"),
    credentials: required("BAE6_AUTHN_CLIENT_SECRET"),
  });
  return client;
}

export async function aiTokenFor(
  sessionCookie: string,
): Promise<string | null> {
  try {
    const { accessToken } = await authn().exchangeToken({
      subjectToken: sessionCookie,
      subjectTokenType: "session",
      audience: AI_AUDIENCE,
    });
    return accessToken;
  } catch (err) {
    if (err instanceof AuthnValidationError && err.code === "invalid_request")
      return null;
    throw err;
  }
}
