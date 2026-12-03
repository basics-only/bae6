import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { migrate } from "../db/migrate.js";
import { createEventOutbox } from "./outbox.js";
import { SinkRejected } from "./sink.js";

const url = process.env.BAE6_DATABASE_URL;
const opts = { skip: url ? false : "BAE6_DATABASE_URL not set" };

let pool: pg.Pool;

before(async () => {
  if (!url) return;
  pool = new pg.Pool({ connectionString: url });
  const client = await pool.connect();
  try {
    await migrate(client);
  } finally {
    client.release();
  }
});

after(() => pool?.end());

const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

async function rowsFor(eventId: string) {
  const { rows } = await pool.query<{ attempts: number; dead_at: Date | null }>(
    "SELECT attempts, dead_at FROM event_outbox WHERE event_id = $1",
    [eventId],
  );
  return rows;
}

test("delivers a recorded event once and removes it", opts, async () => {
  const sent: unknown[][] = [];
  const outbox = createEventOutbox({
    pool,
    sink: async (events) => {
      sent.push([...events]);
    },
  });
  const event = { eventId: randomUUID(), eventType: "authorization.decision" };
  outbox.record(event);
  await settle();
  await outbox.deliver();
  assert.ok(
    sent.flat().some((e) => (e as typeof event).eventId === event.eventId),
  );
  assert.deepEqual(await rowsFor(event.eventId), []);
});

test(
  "keeps retrying events through a long sink outage instead of parking them",
  opts,
  async () => {
    const outbox = createEventOutbox({
      pool,
      sink: async () => {
        throw new Error("sink down");
      },
    });
    const event = { eventId: randomUUID() };
    outbox.record(event);
    await settle();
    await assert.rejects(() => outbox.deliver(), /sink down/);
    await pool.query(
      "UPDATE event_outbox SET attempts = 50, due_at = now() WHERE event_id = $1",
      [event.eventId],
    );
    await assert.rejects(() => outbox.deliver(), /sink down/);
    const [row] = await rowsFor(event.eventId);
    assert.equal(row?.attempts, 51);
    assert.equal(row?.dead_at, null);
  },
);

test(
  "parks only the event the sink rejects and still delivers the rest of the batch",
  opts,
  async () => {
    const poison = { eventId: randomUUID() };
    const good = { eventId: randomUUID() };
    const delivered: string[] = [];
    const outbox = createEventOutbox({
      pool,
      sink: async (events) => {
        const ids = events.map((e) => (e as { eventId: string }).eventId);
        if (ids.includes(poison.eventId)) throw new SinkRejected("bad event");
        delivered.push(...ids);
      },
    });
    outbox.record(poison);
    outbox.record(good);
    await settle();
    await outbox.deliver().catch(() => {});
    assert.ok(delivered.includes(good.eventId));
    assert.deepEqual(await rowsFor(good.eventId), []);
    const [row] = await rowsFor(poison.eventId);
    assert.notEqual(row?.dead_at, null);
  },
);

test(
  "backs a failed event off instead of retrying it immediately",
  opts,
  async () => {
    let calls = 0;
    const outbox = createEventOutbox({
      pool,
      sink: async (events) => {
        if (
          events.some(
            (e) => (e as { eventId: string }).eventId === event.eventId,
          )
        )
          calls++;
        throw new Error("sink down");
      },
    });
    const event = { eventId: randomUUID() };
    outbox.record(event);
    await settle();
    await assert.rejects(() => outbox.deliver());
    await outbox.deliver().catch(() => {});
    assert.equal(calls, 1);
    const [row] = await rowsFor(event.eventId);
    assert.equal(row?.dead_at, null);
  },
);

test("two deliverers never send the same event", opts, async () => {
  const seen: string[] = [];
  const sink = async (events: readonly unknown[]) => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    seen.push(...events.map((e) => (e as { eventId: string }).eventId));
  };
  const outbox = createEventOutbox({ pool, sink, batchSize: 5 });
  const ids: string[] = Array.from({ length: 10 }, () => randomUUID());
  for (const eventId of ids) outbox.record({ eventId });
  await settle();
  await Promise.all([outbox.deliver(), outbox.deliver()]);
  const mine = seen.filter((id) => ids.includes(id));
  assert.equal(new Set(mine).size, mine.length);
});

test(
  "counts parked rows toward the cap so the table stays bounded",
  opts,
  async () => {
    await pool.query("DELETE FROM event_outbox");
    const outbox = createEventOutbox({
      pool,
      maxRows: 2,
      sink: async () => {
        throw new SinkRejected("bad event");
      },
    });
    for (let i = 0; i < 2; i++) outbox.record({ eventId: randomUUID() });
    await settle();
    await outbox.deliver().catch(() => {});
    const overflow = { eventId: randomUUID() };
    outbox.record(overflow);
    await settle();
    assert.deepEqual(await rowsFor(overflow.eventId), []);
  },
);
