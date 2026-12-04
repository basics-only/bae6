CREATE TABLE delegation_application_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id text NOT NULL CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  client_application_id text NOT NULL CHECK (client_application_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  application_id text NOT NULL CHECK (application_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  type text NOT NULL CHECK (type IN ('allowed', 'withdrawn')),
  actor text NOT NULL CHECK (length(actor) BETWEEN 1 AND 128),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX delegation_application_events_tenant ON delegation_application_events (tenant_id, id);

CREATE FUNCTION delegation_application_events_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'delegation_application_events is append-only';
END $$;
CREATE TRIGGER delegation_application_events_append_only BEFORE UPDATE OR DELETE ON delegation_application_events
  FOR EACH ROW EXECUTE FUNCTION delegation_application_events_append_only();
