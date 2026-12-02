-- Owner exports (spec §18 POST /v1/exports, §25): approved fields, encrypted, short TTL, single download.
CREATE TABLE exports (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id), user_ref text NOT NULL,
  fields text NOT NULL, row_count int NOT NULL, payload_enc bytea, created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL, downloaded_at timestamptz
);
-- Draft provenance for the config lifecycle DRAFT -> VALIDATED -> ACTIVE -> RETIRED.
ALTER TABLE policy_versions ADD COLUMN base_version int;
ALTER TABLE policy_versions ADD COLUMN created_by text;
