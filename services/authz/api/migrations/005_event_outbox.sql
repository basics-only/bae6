CREATE TABLE event_outbox (
  seq bigserial PRIMARY KEY,
  event_id text NOT NULL UNIQUE,
  event jsonb NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  due_at timestamptz NOT NULL DEFAULT now(),
  dead_at timestamptz
);

CREATE INDEX event_outbox_due ON event_outbox (due_at, seq) WHERE dead_at IS NULL;
CREATE INDEX event_outbox_dead ON event_outbox (dead_at) WHERE dead_at IS NOT NULL;
