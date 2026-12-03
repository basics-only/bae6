export type Message = { role: "user" | "assistant"; content: string };

const MAX_MESSAGES = 20;
const MAX_CONTENT_CHARS = 4000;
const MAX_REPLY_TOKENS = 512;
const COMPLETION_TIMEOUT_MS = 60_000;

export class GatewayError extends Error {
  constructor(readonly status: number) {
    super(`the gateway answered HTTP ${status}`);
  }
}

export function parseMessages(body: unknown): Message[] | null {
  if (!Array.isArray(body) || body.length < 1 || body.length > MAX_MESSAGES)
    return null;
  const messages: Message[] = [];
  for (const entry of body) {
    if (typeof entry !== "object" || entry === null) return null;
    const { role, content } = entry as Record<string, unknown>;
    if (
      (role !== "user" && role !== "assistant") ||
      typeof content !== "string" ||
      content === "" ||
      content.length > MAX_CONTENT_CHARS
    )
      return null;
    messages.push({ role, content });
  }
  return messages.at(-1)?.role === "user" ? messages : null;
}

export async function complete(options: {
  aiUrl: string;
  token: string;
  model: string;
  messages: Message[];
  send?: typeof fetch;
}): Promise<string> {
  const { aiUrl, token, model, messages, send = fetch } = options;
  const response = await send(`${aiUrl}/v1/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ model, messages, max_tokens: MAX_REPLY_TOKENS }),
    signal: AbortSignal.timeout(COMPLETION_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new GatewayError(response.status);
  }
  const body = (await response.json()) as {
    choices?: { message?: { content?: unknown } }[];
  };
  const reply = body.choices?.[0]?.message?.content;
  if (typeof reply !== "string")
    throw new Error("the gateway returned an unusable completion");
  return reply;
}
