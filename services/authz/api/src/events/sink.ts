export type EventSink = (events: readonly unknown[]) => Promise<void>;

export class SinkRejected extends Error {}

export function httpSink(options: {
  url: string;
  token?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}): EventSink {
  const { url, token, timeoutMs = 5000, fetch: send = fetch } = options;
  return async (events) => {
    const response = await send(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token && { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify({ events }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    await response.body?.cancel();
    if (response.ok) return;
    const message = `event sink answered HTTP ${response.status}`;
    const permanent =
      response.status >= 400 &&
      response.status < 500 &&
      response.status !== 408 &&
      response.status !== 429;
    throw permanent ? new SinkRejected(message) : new Error(message);
  };
}
