ALTER TABLE delegations
  ADD COLUMN created_by_principal_id text,
  ADD COLUMN released_to_principal_id text;
UPDATE delegations d SET
  created_by_principal_id = COALESCE((SELECT p.actor_principal_id FROM delegations p WHERE p.id = d.parent_id), d.initiating_principal_id),
  released_to_principal_id = d.initiating_principal_id;
ALTER TABLE delegations
  ALTER COLUMN created_by_principal_id SET NOT NULL,
  ALTER COLUMN released_to_principal_id SET NOT NULL,
  ADD FOREIGN KEY (tenant_id, created_by_principal_id) REFERENCES principals (tenant_id, id),
  ADD FOREIGN KEY (tenant_id, released_to_principal_id) REFERENCES principals (tenant_id, id);
