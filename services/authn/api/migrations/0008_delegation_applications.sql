CREATE TABLE delegation_applications (
  tenant_id text NOT NULL CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  client_application_id text NOT NULL CHECK (client_application_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  application_id text NOT NULL CHECK (application_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  PRIMARY KEY (tenant_id, client_application_id, application_id)
);
