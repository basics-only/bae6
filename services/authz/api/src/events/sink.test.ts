import assert from "node:assert/strict";
import { test } from "node:test";
import { httpSink, SinkRejected } from "./sink.js";

test("posts the events as JSON with the bearer token", async () => {
  const seen: { url: string; init: RequestInit }[] = [];
  const sink = httpSink({
    url: "http://sink.test/events",
    token: "secret",
    fetch: async (url, init) => {
      seen.push({ url: String(url), init: init as RequestInit });
      return new Response(null, { status: 202 });
    },
  });
  await sink([{ eventId: "e1" }]);
  const [call] = seen;
  assert.equal(call?.url, "http://sink.test/events");
  assert.equal(call?.init.method, "POST");
  assert.deepEqual(JSON.parse(String(call?.init.body)), {
    events: [{ eventId: "e1" }],
  });
  assert.equal(
    (call?.init.headers as Record<string, string>).authorization,
    "Bearer secret",
  );
});

test("rejects when the sink answers with an error status", async () => {
  const sink = httpSink({
    url: "http://sink.test/events",
    fetch: async () => new Response(null, { status: 503 }),
  });
  await assert.rejects(() => sink([{ eventId: "e1" }]), /HTTP 503/);
});

test("tells a rejected event from an outage by the HTTP status", async () => {
  const answering = (status: number) =>
    httpSink({
      url: "http://sink.test/events",
      fetch: async () => new Response(null, { status }),
    })([{ eventId: "e1" }]);
  await assert.rejects(() => answering(400), SinkRejected);
  for (const status of [429, 503])
    await assert.rejects(
      () => answering(status),
      (err) => !(err instanceof SinkRejected),
    );
});
