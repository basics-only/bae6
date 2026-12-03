import { json } from "@sveltejs/kit";
import { complete, GatewayError, parseMessages } from "$lib/server/chat";
import { required } from "$lib/server/context";
import type { RequestHandler } from "./$types";

export const POST: RequestHandler = async ({ request, locals }) => {
  if (!locals.aiToken)
    return json({ error: "unauthenticated" }, { status: 401 });
  const messages = parseMessages(await request.json().catch(() => null));
  if (!messages) return json({ error: "invalid_messages" }, { status: 400 });
  try {
    const reply = await complete({
      aiUrl: required("BAE6_AI_URL").replace(/\/$/, ""),
      token: locals.aiToken,
      model: required("BAE6_CHAT_MODEL"),
      messages,
    });
    return json({ reply });
  } catch (err) {
    if (err instanceof GatewayError && [401, 403, 429].includes(err.status))
      return json({ error: "refused" }, { status: err.status });
    console.error(JSON.stringify({ msg: "chat failed", error: String(err) }));
    return json({ error: "unavailable" }, { status: 502 });
  }
};
