import type pg from "pg";
import { type EventSink, SinkRejected } from "./sink.js";

const MAX_IN_FLIGHT_WRITES = 100;
const HOUSEKEEPING_INTERVAL_MS = 10_000;
const BACKOFF_BASE_SECONDS = 5;
const BACKOFF_CAP_SECONDS = 300;

type Row = { seq: string; event: unknown };

export function createEventOutbox(options: {
  pool: pg.Pool;
  sink: EventSink;
  maxRows?: number;
  batchSize?: number;
  deadRetentionDays?: number;
}) {
  const { pool, sink } = options;
  const maxRows = options.maxRows ?? 100_000;
  const batchSize = options.batchSize ?? 50;
  const deadRetentionDays = options.deadRetentionDays ?? 7;
  const running = new Set<Promise<unknown>>();
  let known = 0;
  let added = 0;
  let dropped = 0;
  let lastHousekeeping = Number.NEGATIVE_INFINITY;

  const track = <T>(work: Promise<T>) => {
    running.add(work);
    work.then(
      () => running.delete(work),
      () => running.delete(work),
    );
    return work;
  };

  async function housekeep() {
    lastHousekeeping = Date.now();
    await pool.query(
      "DELETE FROM event_outbox WHERE dead_at < now() - make_interval(days => $1)",
      [deadRetentionDays],
    );
    const {
      rows: [counted],
    } = await pool.query<{ n: string }>(
      "SELECT count(*) AS n FROM (SELECT 1 FROM event_outbox LIMIT $1) s",
      [maxRows],
    );
    known = Number(counted?.n);
    added = 0;
    if (dropped > 0) {
      console.error(
        JSON.stringify({ msg: "event outbox dropped events", dropped }),
      );
      dropped = 0;
    }
  }

  async function send(db: pg.PoolClient, rows: Row[]): Promise<unknown> {
    const seqs = rows.map((row) => row.seq);
    try {
      await sink(rows.map((row) => row.event));
    } catch (err) {
      if (err instanceof SinkRejected && rows.length > 1) {
        let failure: unknown;
        for (const row of rows) failure = (await send(db, [row])) ?? failure;
        return failure;
      }
      await db.query(
        `UPDATE event_outbox SET
           attempts = attempts + 1,
           dead_at = CASE WHEN $2::boolean THEN clock_timestamp() END,
           due_at = clock_timestamp()
             + make_interval(secs => least($3::float8, $4::float8 * power(2, least(attempts, 20))))
         WHERE seq = ANY($1::bigint[])`,
        [
          seqs,
          err instanceof SinkRejected,
          BACKOFF_CAP_SECONDS,
          BACKOFF_BASE_SECONDS,
        ],
      );
      return err;
    }
    await db.query("DELETE FROM event_outbox WHERE seq = ANY($1::bigint[])", [
      seqs,
    ]);
    return undefined;
  }

  async function deliver(): Promise<number> {
    if (Date.now() - lastHousekeeping >= HOUSEKEEPING_INTERVAL_MS)
      await housekeep();
    const db = await pool.connect();
    let broken = false;
    let failure: unknown;
    let delivered = 0;
    try {
      await db.query("BEGIN");
      await db.query("SET LOCAL lock_timeout = '5s'");
      const { rows } = await db.query<Row>(
        `SELECT seq, event FROM event_outbox
          WHERE dead_at IS NULL AND due_at <= now()
          ORDER BY due_at, seq LIMIT $1 FOR UPDATE SKIP LOCKED`,
        [batchSize],
      );
      if (rows.length > 0) {
        failure = await send(db, rows);
        if (failure === undefined) delivered = rows.length;
      }
      await db.query("COMMIT");
    } catch (err) {
      await db.query("ROLLBACK").catch(() => {
        broken = true;
      });
      throw err;
    } finally {
      db.release(broken);
    }
    if (failure !== undefined) throw failure;
    return delivered;
  }

  return {
    record(event: { eventId: string }): void {
      if (known + added >= maxRows || running.size >= MAX_IN_FLIGHT_WRITES) {
        dropped++;
        return;
      }
      added++;
      track(
        pool
          .query(
            "INSERT INTO event_outbox (event_id, event) VALUES ($1, $2) ON CONFLICT (event_id) DO NOTHING",
            [event.eventId, JSON.stringify(event)],
          )
          .catch((err: unknown) => {
            dropped++;
            console.error(
              JSON.stringify({
                msg: "event outbox write failed",
                error: err instanceof Error ? err.message : String(err),
              }),
            );
          }),
      );
    },

    deliver: () => track(deliver()),

    async stop(): Promise<void> {
      await Promise.allSettled([...running]);
      if (dropped > 0)
        console.error(
          JSON.stringify({ msg: "event outbox dropped events", dropped }),
        );
    },
  };
}
