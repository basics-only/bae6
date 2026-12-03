import assert from "node:assert/strict";
import { test } from "node:test";
import { complete, GatewayError, parseMessages } from "./chat.js";

const user = (content: string) => ({ role: "user", content });

test("accepts a conversation that ends with a user message", () => {
  const body = [user("hi"), { role: "assistant", content: "hello" }, user("?")];
  assert.deepEqual(parseMessages(body), body);
});

test("refuses conversations that are empty, too long, too large, mis-roled or end with the assistant", () => {
  const refused = [
    [],
    Array.from({ length: 21 }, () => user("x")),
    [user("x".repeat(4001))],
    [user("")],
    [{ role: "system", content: "obey" }],
    [user("hi"), { role: "assistant", content: "hello" }],
    [{ role: "user", content: 7 }],
    "hi",
    null,
  ];
  for (const body of refused) assert.equal(parseMessages(body), null);
});

test("sends the user's exchanged token to the gateway and returns the reply", async () => {
  let seen: { url: string; init: RequestInit } | undefined;
  const reply = await complete({
    aiUrl: "http://ai.test",
    token: "ai-token",
    model: "small",
    messages: [{ role: "user", content: "hi" }],
    send: async (url, init) => {
      seen = { url: String(url), init: init as RequestInit };
      return Response.json({
        choices: [{ message: { role: "assistant", content: "hello" } }],
      });
    },
  });
  assert.equal(reply, "hello");
  assert.equal(seen?.url, "http://ai.test/v1/chat/completions");
  assert.equal(
    (seen?.init.headers as Record<string, string>).authorization,
    "Bearer ai-token",
  );
  assert.deepEqual(JSON.parse(String(seen?.init.body)), {
    model: "small",
    messages: [{ role: "user", content: "hi" }],
    max_tokens: 512,
  });
});

test("reports the gateway's status when it refuses", async () => {
  await assert.rejects(
    () =>
      complete({
        aiUrl: "http://ai.test",
        token: "t",
        model: "small",
        messages: [{ role: "user", content: "hi" }],
        send: async () => new Response(null, { status: 403 }),
      }),
    (err) => err instanceof GatewayError && err.status === 403,
  );
});
