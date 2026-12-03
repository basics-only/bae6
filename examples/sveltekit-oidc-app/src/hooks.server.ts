import type { Handle, HandleServerError } from "@sveltejs/kit";
import { redirect } from "@sveltejs/kit";
import { aiTokenFor, SESSION_COOKIE } from "$lib/server/context";

const PUBLIC_PATHS = new Set(["/login"]);

export const handle: Handle = async ({ event, resolve }) => {
  if (
    !["GET", "HEAD", "OPTIONS"].includes(event.request.method) &&
    event.request.headers.get("origin") !== event.url.origin
  ) {
    return new Response("Cross-site request refused.", { status: 403 });
  }

  const isPublic = PUBLIC_PATHS.has(event.url.pathname);
  const cookie = event.cookies.get(SESSION_COOKIE);
  event.locals.aiToken = cookie && !isPublic ? await aiTokenFor(cookie) : null;
  if (!event.locals.aiToken && !isPublic) {
    if (event.url.pathname.startsWith("/api/"))
      return new Response("Sign in required.", { status: 401 });
    redirect(303, "/login");
  }

  const response = await resolve(event);
  response.headers.set("cache-control", "no-store");
  return response;
};

export const handleError: HandleServerError = ({ error, status }) => {
  console.error(
    JSON.stringify({ msg: "chatbot error", status, error: String(error) }),
  );
  return { message: "Something went wrong." };
};
